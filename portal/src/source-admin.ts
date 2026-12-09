/**
 * Административные изменения источников — через ветку и PR в main платформы.
 * Портал не пишет в рабочую копию и не получает секреты: Gitea выполняет атомарный коммит,
 * гейтвей отдельно проверяет, что инициатор — участник sandbox-admins.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, parseDocument } from 'yaml';
import { parseRegistry } from '@sandbox/manifest';
import { gitea, gatewayTools, mainTools, sourceTools, type Pull } from './data.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');
const TEMPLATES = join(ROOT, 'templates', 'new-connector');
const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const OWNER = /^[a-z][a-z0-9._-]{1,63}$/;
const KINDS = ['sql', 'api', 'mcp'] as const;

export type SourceKind = (typeof KINDS)[number];
export interface SourceInput { name: string; title: string; owner: string; kind: SourceKind }
export interface ChangeFile { operation: 'create' | 'update'; path: string; content: string; sha?: string }
export interface SourceChange {
  source: string; branch: string; title: string; body: string; files: ChangeFile[];
}
export interface SourcePr { source: string; branch: string; number: number; url: string }

function validName(name: string): string {
  const value = name.trim();
  if (!NAME.test(value) || value.length < 3 || value.length > 40) {
    throw new Error('Имя коннектора: 3–40 символов, латиница в нижнем регистре, цифры и одиночные дефисы');
  }
  return value;
}

function validSource(source: string): string {
  const value = source.trim();
  if (!NAME.test(value) || value.length < 3 || value.length > 64) throw new Error('Некорректный идентификатор источника');
  return value;
}

function validOwner(owner: string): string {
  const value = owner.trim();
  if (!OWNER.test(value)) throw new Error('Владелец: логин или группа из справочника, например ivan.petrov');
  return value;
}

function documentOf(text: string) {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`Реестр в main невалиден: ${doc.errors.map((e) => e.message).join('; ')}`);
  return doc;
}

function lockWithConnector(lockText: string, packageText: string, name: string): string {
  const lock = JSON.parse(lockText) as { packages?: Record<string, unknown> };
  const pkg = JSON.parse(packageText) as {
    name: string; version: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
  };
  if (!lock.packages || pkg.name !== `@sandbox/connector-${name}`) throw new Error('Не удалось обновить package-lock.json');
  const path = `connectors/${name}`;
  const link = `node_modules/${pkg.name}`;
  if (lock.packages[path] || lock.packages[link]) throw new Error(`Пакет ${pkg.name} уже есть в package-lock.json`);
  lock.packages[path] = {
    name: pkg.name, version: pkg.version,
    ...(pkg.dependencies ? { dependencies: pkg.dependencies } : {}),
    ...(pkg.devDependencies ? { devDependencies: pkg.devDependencies } : {}),
  };
  lock.packages[link] = { resolved: path, link: true };
  return `${JSON.stringify(lock, null, 2)}\n`;
}

/** Готовит атомарный коммит создания: реестр, шаблон коннектора и workspace в lock-файле. */
export function buildSourceCreation(p: {
  input: SourceInput; actor: string; registryText: string; registrySha: string; lockText: string; lockSha: string;
  templateRoot?: string; now?: Date;
}): SourceChange {
  const name = validName(p.input.name);
  const title = p.input.title.trim();
  const owner = validOwner(p.input.owner);
  if (title.length < 3 || title.length > 200 || /[\r\n]/.test(title)) throw new Error('Название источника: одна строка, 3–200 символов');
  if (!KINDS.includes(p.input.kind)) throw new Error('Шаблон должен быть sql, api или mcp');
  const actor = validOwner(p.actor);
  const source = `${name}-readonly`;
  const tokenEnv = `CONNECTOR_${name.toUpperCase().replaceAll('-', '_')}_TOKEN`;
  const templateDir = join(p.templateRoot ?? TEMPLATES, p.input.kind);
  const replacements: Record<string, string> = {
    __NAME__: name, __SOURCE__: source, __TITLE__: title.replaceAll('"', "'"), __OWNER__: owner,
    __TOKEN_ENV__: tokenEnv, __PREFIX__: name,
  };
  const render = (text: string, yamlTitle = false) => Object.entries({
    ...replacements, __TITLE__: yamlTitle ? JSON.stringify(title) : replacements.__TITLE__!,
  }).reduce((out, [key, value]) => out.replaceAll(key, value), text);
  const templateFiles = readdirSync(templateDir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => {
      const path = join(f.parentPath, f.name).slice(templateDir.length + 1);
      return { path, content: render(readFileSync(join(f.parentPath, f.name), 'utf8'), path === 'registry.draft.yaml') };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  const draftText = templateFiles.find((f) => f.path === 'registry.draft.yaml')?.content;
  const packageText = templateFiles.find((f) => f.path === 'package.json')?.content;
  if (!draftText || !packageText) throw new Error('В шаблоне нет registry.draft.yaml или package.json');
  const draft = parse(draftText) as { sources?: Record<string, Record<string, unknown>> };
  const definition = draft.sources?.[source];
  if (!definition) throw new Error('В шаблоне нет описания нового источника');

  const doc = documentOf(p.registryText);
  if (doc.getIn(['sources', source])) throw new Error(`Источник ${source} уже есть в main`);
  doc.setIn(['sources', source], {
    ...definition, title, owner, approved_by: actor,
    approved_at: (p.now ?? new Date()).toISOString().slice(0, 10),
  });
  const registryText = doc.toString();
  parseRegistry(registryText);
  const branch = `source/create-${name}`;
  return {
    source, branch, title: `Источник: создать ${name} по шаблону ${p.input.kind}`,
    body: `## Что делает PR\n\nСоздаёт коннектор \`connectors/${name}\` по шаблону \`${p.input.kind}\` и добавляет источник \`${source}\` в реестр. Решение администратора: \`${actor}\`.\n\n## Перед мержем\n\n- Замените демо-набор \`items\` и демо-запись на наборы и действия системы.\n- Проверьте \`make validate-connector NAME=${name}\`.\n- Добавьте сервис и сеть коннектора в \`docker-compose.yml\`, токен \`${tokenEnv}\` — в \`infra/init-env.sh\`.\n- Задайте боевую учётную запись через окружение и поднимите изменения через \`make up\`.\n\nДемо-право записи остаётся только в \`registry.draft.yaml\`; в основной реестр оно не переносится.`,
    files: [
      { operation: 'update', path: 'registry/sources.yaml', content: registryText, sha: p.registrySha },
      { operation: 'update', path: 'package-lock.json', content: lockWithConnector(p.lockText, packageText, name), sha: p.lockSha },
      ...templateFiles.map((f) => ({ operation: 'create' as const, path: `connectors/${name}/${f.path}`, content: f.content })),
    ],
  };
}

/** Готовит удаление источника и всех его прав записи. Код коннектора намеренно сохраняется. */
export function buildSourceDeletion(p: {
  source: string; actor: string; registryText: string; registrySha: string;
}): SourceChange {
  const source = validSource(p.source);
  const actor = validOwner(p.actor);
  const doc = documentOf(p.registryText);
  if (!doc.getIn(['sources', source])) throw new Error(`Источника ${source} нет в main`);
  const current = parse(p.registryText) as { writes?: Record<string, { source?: string }> };
  const writes = Object.entries(current.writes ?? {}).filter(([, w]) => w.source === source).map(([id]) => id);
  doc.deleteIn(['sources', source]);
  for (const id of writes) doc.deleteIn(['writes', id]);
  const registryText = doc.toString();
  parseRegistry(registryText);
  const branch = `source/delete-${source}`;
  return {
    source, branch, title: `Источник: удалить ${source}`,
    body: `Решение администратора: \`${actor}\`.\n\nУдаляет источник \`${source}\` и его права записи из реестра${writes.length ? `: ${writes.map((w) => `\`${w}\``).join(', ')}` : ' (прав записи нет)'}.\n\nКод коннектора и данные системы не удаляются.`,
    files: [{ operation: 'update', path: 'registry/sources.yaml', content: registryText, sha: p.registrySha }],
  };
}

interface RepoFile { content: string; sha: string }
const repoFile = (path: string) => gitea<RepoFile>(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=main`)
  .then((f) => ({ ...f, content: Buffer.from(f.content, 'base64').toString('utf8') }));

async function openSourcePr(change: SourceChange): Promise<SourcePr> {
  await gitea('/contents', {
    method: 'POST',
    body: {
      branch: 'main', new_branch: change.branch, message: change.title,
      files: change.files.map((f) => ({
        operation: f.operation, path: f.path, sha: f.sha,
        content: Buffer.from(f.content).toString('base64'),
      })),
    },
  });
  let pr: Pull;
  try {
    pr = await gitea<Pull>('/pulls', {
      method: 'POST', body: { base: 'main', head: change.branch, title: change.title, body: change.body },
    });
  } catch (e) {
    throw new Error(`Ветка ${change.branch} создана, но PR не открылся: ${(e as Error).message}`);
  }
  return { source: change.source, branch: change.branch, number: pr.number, url: pr.html_url };
}

export async function createSourceFromTemplate(input: SourceInput, actor: string): Promise<SourcePr> {
  const [registry, lock] = await Promise.all([repoFile('registry/sources.yaml'), repoFile('package-lock.json')]);
  return openSourcePr(buildSourceCreation({
    input, actor, registryText: registry.content, registrySha: registry.sha, lockText: lock.content, lockSha: lock.sha,
  }));
}

export async function deleteSource(source: string, actor: string): Promise<SourcePr> {
  const [registry, gw, main] = await Promise.all([repoFile('registry/sources.yaml'), gatewayTools(), mainTools()]);
  const users = sourceTools(source, gw, main);
  if (users.length) {
    throw new Error(`Нельзя удалить ${source}: его используют ${users.map((u) => u.name).join(', ')}. Сначала уберите источник из манифестов инструментов`);
  }
  return openSourcePr(buildSourceDeletion({ source, actor, registryText: registry.content, registrySha: registry.sha }));
}
