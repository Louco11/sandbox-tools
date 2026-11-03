/**
 * Миграция тулов монорепозитория в отдельные репозитории platform/<тул>.
 * Запуск на сервере стенда, из ветки с этим скриптом, пока tools/ ещё в рабочей копии:
 *   node --disable-warning=ExperimentalWarning infra/migrate-tools.ts [тул …]
 *
 * Для каждого тула: собирает файлы репозитория (код тула + tsconfig/CI/.gitignore из шаблона),
 * создаёт репозиторий в Gitea админской учёткой (та же механика, что /forge/repo у сервиса личности),
 * ставит topic, защиту main и доступ сервисам; локально заменяет каталог клоном нового репозитория.
 * Старые каталоги складывает в /tmp — после проверки выкатки их можно удалить.
 *
 * После миграции: коммит «тулы переехали в репозитории» (убирает tools/ из монорепозитория) → CI → мерж.
 * Прод-инстансы пересоберутся из репозиториев тем же деплоером.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

function envOr(key: string): string | undefined {
  if (!existsSync(join(ROOT, '.env'))) return undefined;
  const line = readFileSync(join(ROOT, '.env'), 'utf8').split('\n').find((l) => l.startsWith(`${key}=`));
  return line?.slice(key.length + 1).trim() || undefined;
}
const HOST = process.env.SANDBOX_HOST ?? envOr('SANDBOX_HOST') ?? 'localhost';
const GITEA_URL = process.env.GITEA_URL ?? `http://${HOST}:13000`;
const ADMIN_USER = process.env.GITEA_ADMIN_USER ?? 'sandbox-admin';
const ADMIN_PASSWORD = process.env.GITEA_ADMIN_PASSWORD ?? envOr('GITEA_ADMIN_PASSWORD') ?? '';
const AUTH = Buffer.from(`${ADMIN_USER}:${ADMIN_PASSWORD}`).toString('base64');
const ORG = 'platform';
const HUMAN = process.env.SANDBOX_HUMAN ?? envOr('GITEA_HUMAN_USER') ?? '';
const SKIP = new Set(['node_modules', 'dist', '.git', 'package-lock.json']);

async function gitea<T>(path: string, init?: { method: string; body?: unknown }): Promise<T | null> {
  const res = await fetch(`${GITEA_URL}/api/v1${path}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: `Basic ${AUTH}`, 'Content-Type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Gitea ${init?.method ?? 'GET'} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : ({} as T);
}

interface FileSpec { path: string; content: string }

/** Файлы репозитория тула: содержимое tools/<тул> + каркасные файлы из шаблона standalone-репозитория. */
function toolFiles(name: string): FileSpec[] {
  const dir = join(ROOT, 'tools', name);
  const files: FileSpec[] = [];
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || SKIP.has(f.name) || f.parentPath.split('/').some((p) => SKIP.has(p))) continue;
    const path = relative(dir, join(f.parentPath, f.name));
    files.push({ path, content: Buffer.from(readFileSync(join(f.parentPath, f.name), 'utf8')).toString('base64') });
  }
  // package.json: каркас — из npm-registry версиями, добавляем devDeps для standalone-сборки.
  const pkg = JSON.parse(Buffer.from(files.find((f) => f.path === 'package.json')!.content, 'base64').toString('utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  pkg.dependencies = { ...pkg.dependencies, '@sandbox/sdk': 'latest', '@sandbox/ui-kit': 'latest' };
  if (files.some((f) => f.path.startsWith('ui/'))) pkg.dependencies!['preact'] ??= '^10.29.8';
  pkg.devDependencies = {
    ...pkg.devDependencies,
    '@types/node': '^22.20.3',
    esbuild: '^0.28.2',
    typescript: '^7.0.2',
  };
  files.splice(files.findIndex((f) => f.path === 'package.json'), 1,
    { path: 'package.json', content: Buffer.from(JSON.stringify(pkg, null, 2) + '\n').toString('base64') });
  // Файлы каркаса, которых нет в старой папке тула.
  const template = join(ROOT, 'templates', 'new-tool');
  for (const f of readdirSync(template, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const path = relative(template, join(f.parentPath, f.name));
    if (path === 'package.json' || files.some((x) => x.path === path)) continue;
    files.push({ path, content: Buffer.from(readFileSync(join(f.parentPath, f.name), 'utf8')).toString('base64') });
  }
  return files;
}

async function migrate(name: string): Promise<void> {
  const dir = join(ROOT, 'tools', name);
  if (!existsSync(join(dir, 'tool.yaml'))) throw new Error(`в tools/${name} нет tool.yaml`);
  const repo = `${ORG}/${name}`;
  if (await gitea(`/repos/${repo}`)) throw new Error(`репозиторий ${repo} уже существует — пропуск`);

  const files = toolFiles(name);
  await gitea(`/orgs/${ORG}/repos`, { method: 'POST', body: { name, description: `Тул песочницы: ${name}`, private: true, default_branch: 'main' } });
  try {
    await gitea(`/repos/${repo}/contents`, {
      method: 'POST',
      body: { files: files.map((f) => ({ path: f.path, content: f.content, operation: 'create' })), message: `${name}: миграция из монорепозитория платформы`, branch: 'main' },
    });
    await gitea(`/repos/${repo}/topics`, { method: 'PUT', body: { topics: ['sandbox-tool'] } });
    // main закрываем сразу: в репозитории всё, что нужно (package-lock не коммитим — см. шаблон).
    await gitea(`/repos/${repo}/branch_protections`, {
      method: 'POST',
      body: {
        rule_name: 'main', enable_push: false, enable_merge_whitelist: true,
        merge_whitelist_usernames: [HUMAN], merge_whitelist_teams: ['approvers'],
        required_approvals: 1, enable_approvals_whitelist: true,
        approvals_whitelist_username: [HUMAN], approvals_whitelist_teams: ['approvers'],
        enable_status_check: true, status_check_contexts: ['tools / pipeline (push)'],
        block_on_rejected_reviews: true, block_on_outdated_branch: false,
        dismiss_stale_approvals: true, block_admin_merge_override: true,
      },
    });
    // Доступ: боты всех разработчиков (они уже есть в Gitea), деплоер — выкатка, главная — чтение.
    const users = await gitea<{ login: string }[]>('/admin/users?limit=200') ?? [];
    for (const u of users) {
      if (u.login.endsWith('-agent')) {
        await gitea(`/repos/${repo}/collaborators/${encodeURIComponent(u.login)}`, { method: 'PUT', body: { permission: 'write' } });
      }
    }
    for (const [user, permission] of [
      [process.env.GITEA_DEPLOYER_USER ?? envOr('GITEA_DEPLOYER_USER') ?? 'sandbox-deployer', 'write'],
      [process.env.GITEA_AGENT_USER ?? envOr('GITEA_AGENT_USER') ?? 'sandbox-agent', 'read'],
    ] as const) {
      await gitea(`/repos/${repo}/collaborators/${encodeURIComponent(user)}`, { method: 'PUT', body: { permission } });
    }
  } catch (e) {
    await gitea(`/repos/${repo}`, { method: 'DELETE' }).catch(() => null);
    throw e;
  }

  // Локально: старый каталог — в /tmp, на его месте — клон нового репозитория.
  const backup = mkdtempSync(join(tmpdir(), `sandbox-migrate-${name}-`));
  renameSync(dir, join(backup, name));
  const clone = spawnSync('git', [
    '-c', `http.extraHeader=Authorization: Basic ${AUTH}`, 'clone', `${GITEA_URL}/${repo}.git`, dir,
  ], { encoding: 'utf8' });
  if (clone.status !== 0) {
    renameSync(join(backup, name), dir);
    throw new Error(`клон ${repo} не удался: ${clone.stderr.trim()}`);
  }
  writeFileSync(join(dir, '.npmrc'), `@sandbox:registry=http://localhost:13000/api/packages/${ORG}/npm\n`);
  const install = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8' });
  if (install.status !== 0) throw new Error(`npm install в ${dir}: ${install.stderr.slice(-500)}`);
  console.log(`✓ ${name}: ${repo}, клон в tools/${name}, старый каталог в ${backup}`);
}

const names = process.argv.slice(2);
const all = readdirSync(join(ROOT, 'tools'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(ROOT, 'tools', d.name, 'tool.yaml'))).map((d) => d.name);
const todo = names.length ? names : all;
if (!todo.length) { console.log('тулы для миграции не найдены'); process.exit(0); }
let failed = 0;
for (const name of todo) {
  try {
    await migrate(name);
  } catch (e) {
    failed++;
    console.error(`✗ ${name}: ${(e as Error).message}`);
  }
}
console.log(failed ? `\nне перенесено: ${failed}` : '\nготово: уберите tools/ из монорепозитория коммитом и влейте в main');
process.exit(failed ? 1 : 0);
