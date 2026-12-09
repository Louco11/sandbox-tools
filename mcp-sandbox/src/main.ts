/**
 * mcp-sandbox — песочница как MCP-сервер для build-time агента.
 * Глаголы вместо знания про Docker, сети, секреты и CI:
 *   тул:        list_sources → scaffold_tool → validate_manifest → deploy_preview → get_logs → open_pull_request
 *   коннектор:  scaffold_connector → validate_connector → open_pull_request (источник одобряет человек)
 *
 * У этого сервера нет доступа к данным и нет сервисных токенов гейтвея. Превью выкатывает деплоер
 * после зелёного CI в Gitea — тех же проверок, что и для любого коммита.
 *
 * Запуск (stdio, из корня репозитория): node mcp-sandbox/src/main.ts
 */
import { createServer } from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { UI_MODES, loadRegistry, validateManifest } from '@sandbox/manifest';
import { sync as syncAgentConfigs } from '../../infra/agents/sync.ts';
import { loadKey, KEY_ENV } from '../../infra/mcp-key.ts';

import { revisionFiles, submitRevision } from './revision.ts';
import { diagnoseLog, unavailable, findPipeline, runUrl, type ActionTask, type Diagnostic } from '../../infra/ci-diagnostics.ts';
import { findFirstIssue, withFirstIssueReference, withRevisionProgress, type FirstIssueDetails, type RevisionProgress } from '../../infra/tool-issue.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');

function envOr(key: string): string | undefined {
  if (!existsSync(join(ROOT, '.env'))) return undefined;
  const line = readFileSync(join(ROOT, '.env'), 'utf8').split('\n').find((l) => l.startsWith(`${key}=`));
  return line?.slice(key.length + 1).trim() || undefined;
}
function env(key: string): string {
  const v = envOr(key);
  if (!v) throw new Error(`нет ${key} в .env — стенд поднят через make up (или рабочая копия подключена через infra/remote.sh)?`);
  return v;
}

// Стенд — на этом устройстве (localhost) или на другом в локальной сети (SANDBOX_HOST из make lan / infra/remote.sh).
const HOST = process.env.SANDBOX_HOST ?? envOr('SANDBOX_HOST') ?? 'localhost';
const DOMAIN = process.env.SANDBOX_DOMAIN ?? envOr('SANDBOX_DOMAIN') ?? 'tools.localhost';
const GATEWAY_URL = process.env.GATEWAY_URL ?? `http://${HOST}:18080`;
const GITEA_URL = process.env.GITEA_URL ?? `http://${HOST}:13000`;
const GITEA_PUBLIC = process.env.GITEA_PUBLIC_URL ?? GITEA_URL;
const REPO = 'platform/internal-tools';
const PUBLIC_PORT = '18000';
const SCHEME = process.env.SANDBOX_SCHEME ?? 'http';
const PORT_SUFFIX = process.env.SANDBOX_PORT_SUFFIX ?? `:${PUBLIC_PORT}`;
const origin = (host: string) => `${SCHEME}://${host}${PORT_SUFFIX}`;

const taskSchema = z.object({
  goal: z.string().trim().min(1).max(4000).describe('цель первой версии'),
  requirements: z.array(z.string().trim().min(1).max(1000)).min(1).max(30).describe('требования к реализации'),
  acceptance_criteria: z.array(z.string().trim().min(1).max(1000)).min(1).max(30).describe('проверяемые критерии приёмки'),
});

interface FirstIssue { number: number; url: string }
interface ProvisionedRepo {
  status: 'ok' | 'partial_success'; repo: string; html_url: string; clone_url: string;
  existing: boolean; issue: FirstIssue | null; base_sha?: string; issue_error?: string; retry?: string;
}

class GiteaError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function run(cmd: string, args: string[], cwd = ROOT) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
});
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });
const guard = async (fn: () => Promise<ReturnType<typeof ok | typeof fail>>) => {
  try {
    return await fn();
  } catch (e) {
    return fail((e as Error).message);
  }
};

const toolDir = (name: string) => join(ROOT, 'tools', name);
const toolRepo = (name: string) => `platform/${name}`;
const nameSchema = z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/).min(3).max(40);

/** Реестр npm-пакетов каркаса для локальной установки в клоне тула; CI и Docker пишут свой .npmrc. */
function ensureNpmrc(dir: string): void {
  const file = join(dir, '.npmrc');
  if (!existsSync(file)) writeFileSync(file, `@sandbox:registry=http://${HOST}:13000/api/packages/platform/npm\n`);
}

// ---------- доступ к репозиторию: от имени человека, а не общей учётки ---------------------------

/**
 * Шаг Б6: у каждого человека свой бот `<логин>-agent`. Агент приходит с личным ключом человека
 * (`bin/sandbox-mcp login`), сервис личности проверяет группу `sandbox-developers` и выдаёт короткоживущий
 * токен бота. Пароля администратора Gitea и общей учётки `sandbox-agent` на машине разработчика больше нет,
 * а в истории репозитория видно, чей агент пушил.
 */
const IDENTITY_URL = process.env.IDENTITY_URL ?? `http://id.${DOMAIN}:${PUBLIC_PORT}`;
interface Forge { user: string; token: string; expires_at: string; owner: string }


function personalKey(): string {
  const key = loadKey(`${DOMAIN}:${PUBLIC_PORT}`);
  if (!key) {
    throw new Error(
      `нет личного ключа MCP. Один раз выполните: bin/sandbox-mcp login\n`
      + `Ключ ляжет в Keychain (или ~/.sandbox); в конфигах агента его нет. Можно передать и через ${KEY_ENV}.`,
    );
  }
  return key;
}

async function exchangeKey(key: string): Promise<{ status: number; body: { error?: string } & Forge }> {
  const res = await fetch(`${IDENTITY_URL}/forge/token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: await res.json() };
}

function platformServer(remote?: { key: string; forge: Forge }) {
  let forge = remote?.forge;
  const key = () => remote?.key ?? personalKey();

  async function forgeAccess(): Promise<Forge> {
    if (forge && new Date(forge.expires_at).getTime() > Date.now() + 60_000) return forge;
    const { status, body } = await exchangeKey(key());
    if (status !== 200) throw new Error(body.error ?? `сервис личности: ${status}`);
    forge = body;
    return body;
  }

  /** Для Gitea и деплоера — Basic с токеном бота: так же, как человек ходил бы своей учёткой. */
  const forgeAuth = async () => {
    const f = await forgeAccess();
    return Buffer.from(`${f.user}:${f.token}`).toString('base64');
  };

  async function provision(input: Record<string, unknown>): Promise<ProvisionedRepo> {
    const res = await fetch(`${IDENTITY_URL}/forge/repo`, {
      method: 'POST', headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input), signal: AbortSignal.timeout(90_000),
    });
    const result = await res.json().catch(() => ({})) as ProvisionedRepo & { error?: string };
    if (!res.ok || !result.clone_url) throw new Error(result.error ?? `создание репозитория: ${res.status}`);
    return result;
  }

  async function gitea<T>(path: string, init?: { method: string; body: unknown }, repo = REPO): Promise<T> {
    const res = await fetch(`${GITEA_URL}/api/v1/repos/${repo}${path}`, {
      method: init?.method ?? 'GET',
      headers: { Authorization: `Basic ${await forgeAuth()}`, 'Content-Type': 'application/json' },
      body: init ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new GiteaError(res.status, `Gitea ${repo}${path}: ${res.status} ${await res.text().catch(() => '')}`.trim());
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('json') ? await res.json() : await res.text()) as T;
  }

  function pipeline(repo: string, branch: string, sha?: string) {
    return findPipeline(async page => (await gitea<{ workflow_runs: ActionTask[] }>(
      '/actions/tasks?limit=50&page=' + page, undefined, repo)).workflow_runs, branch, sha);
  }

  async function waitRun(sha: string, repo: string, timeoutMs = 10 * 60_000): Promise<ActionTask> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const r = await pipeline(repo, 'preview/' + repo.split('/')[1], sha);
      if (r && ['success', 'failure', 'cancelled', 'skipped'].includes(r.status)) return r;
      await new Promise((res) => setTimeout(res, 3000));
    }
    throw new Error('CI не завершился за 10 минут');
  }

  // ---------- деплоер ----------------------------------------------------------------

  const DEPLOYER_URL = process.env.DEPLOYER_URL ?? `http://${HOST}:18090`;

  interface Deploy { repo?: string; branch?: string; state: 'waiting' | 'running' | 'success' | 'failure' | 'skipped'; log?: string }

  async function deployOf(sha: string): Promise<Deploy> {
    const res = await fetch(`${DEPLOYER_URL}/deploys/${sha}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res) throw new Error(`деплоер недоступен (${DEPLOYER_URL}) — стенд поднят через make up?`);
    return (await res.json()) as Deploy;
  }

  /** Деплоер подхватывает коммит после зелёного CI; ждём, пока он закончит выкатку. */
  async function waitDeploy(sha: string, timeoutMs = 10 * 60_000): Promise<Deploy> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const d = await deployOf(sha);
      if (['success', 'failure', 'skipped'].includes(d.state)) return d;
      await new Promise((res) => setTimeout(res, 3000));
    }
    throw new Error('деплоер не закончил выкатку за 10 минут');
  }

  async function runLog(task: ActionTask, repo: string): Promise<Diagnostic> {
    try {
      const response = await fetch(DEPLOYER_URL + '/ci/' + repo.split('/')[1] + '/' + task.head_sha, {
        headers: { Authorization: 'Basic ' + await forgeAuth() }, redirect: 'error', signal: AbortSignal.timeout(30000) });
      return response.ok ? await response.json() as Diagnostic : unavailable(response.status);
    } catch { return unavailable(); }
  }

  // ---------- сервер -----------------------------------------------------------------

  const server = new McpServer({ name: 'mcp-sandbox', version: '0.1.0' });

  server.registerTool(
    'list_sources',
    {
      description:
        'Реестр одобренных источников данных и прав на запись: наборы, поля, уровень чувствительности. Тул может использовать только то, что здесь есть',
    },
    () =>
      guard(async () => {
        const res = await fetch(`${GATEWAY_URL}/v1/registry`).catch(() => null);
        if (res?.ok) return ok(await res.json());
        const reg = loadRegistry(join(ROOT, 'registry', 'sources.yaml'));
        return ok({ note: 'гейтвей недоступен, показан локальный реестр', ...reg });
      }),
  );

  server.registerTool(
    'scaffold_tool',
    {
      description: 'Подготовить защищённый репозиторий тула и одну задачу на первую версию. Передайте цель, требования и критерии приёмки в task. Покажите человеку ссылку на репозиторий и Issue URL. Повтор с тем же name возвращает ту же задачу.'
        + (remote ? ' Возвращает шаблон и базовый SHA для submit_revision.' : ' Клонирует репозиторий в tools/<name>.'),
      inputSchema: {
        name: nameSchema.describe('slug тула, например team-workload-report'),
        title: z.string().min(3).describe('название для людей'),
        description: z.string().min(10).describe('какую задачу бизнеса решает'),
        task: taskSchema.optional().describe('задача на первую версию. Без поля задача формируется из title и description'),
        owner: z.string().min(2).optional().describe('владелец тула. По умолчанию человек, которому принадлежит личный ключ MCP'),
        sources: z.array(z.string()).describe('id источников из list_sources'),
        writes: z.array(z.string()).default([]).describe('id прав на запись из list_sources, если нужны'),
        ui_modes: z.array(z.enum(UI_MODES)).default(['web', 'mcp-app']),
        ttl_days: z.number().int().positive().default(30),
      },
    },
    (input) =>
      guard(async () => {
        const registry = loadRegistry(join(ROOT, 'registry', 'sources.yaml'));
        const manifest = {
          name: input.name,
          owner: input.owner ?? (await forgeAccess()).owner,
          ttl_days: input.ttl_days,
          sources: input.sources,
          writes: input.writes,
          ui: { mode: input.ui_modes },
        };
        const check = validateManifest(manifest, registry);
        if (!check.ok) return fail(`Манифест не пройдёт контракт допуска:\n${check.errors.map((e) => `- ${e.path}: ${e.message}`).join('\n')}`);

        const dir = toolDir(input.name);

        // Файлы шаблона — в новый репозиторий platform/<name>; создаёт его сервис личности (шаг Б6),
        // у агента нет админских прав Gitea.
        const exampleSource = input.sources[0];
        const exampleDataset = exampleSource ? Object.keys(registry.sources[exampleSource]!.datasets)[0]! : '';
        const templateDir = join(ROOT, 'templates', 'new-tool');
        const files = readdirSync(templateDir, { recursive: true, withFileTypes: true })
          .filter((f) => f.isFile())
          .map((f) => {
            const path = relative(templateDir, join(f.parentPath, f.name));
            const text = readFileSync(join(f.parentPath, f.name), 'utf8')
              .replaceAll('__TOOL_NAME__', input.name)
              .replaceAll('__TITLE__', input.title.replaceAll("'", "\\'"))
              .replaceAll('__DESCRIPTION__', input.description.replaceAll("'", "\\'"))
              .replaceAll('__EXAMPLE_SOURCE__', exampleSource ?? '')
              .replaceAll('__EXAMPLE_DATASET__', exampleDataset);
            return { path, content: Buffer.from(text, 'utf8').toString('base64') };
          });
        // Отметка начала работы — для метрики «время от задачи до превью» на главной. Комментарий, не поле контракта.
        files.push({
          path: 'tool.yaml',
          content: Buffer.from(`# начат: ${new Date().toISOString()}\n${stringify(manifest)}`, 'utf8').toString('base64'),
        });

        const created = await provision({ name: input.name, title: input.title, description: input.description, task: input.task,
          files, preview_first: !!remote });
        const issue = { status: created.status, issue: created.issue, issue_error: created.issue_error, retry: created.retry };
        if (created.status === 'partial_success') return ok({ tool_id: input.name, repo: created.html_url, ...issue });

        if (remote) {
          const text = (path: string) => Buffer.from(files.find((f) => f.path === path)!.content, 'base64').toString('utf8');
          return ok({
            tool_id: input.name,
            repo: created.html_url,
            base_sha: created.base_sha,
            ...issue,
            existing: created.existing,
            instructions: text('AGENTS.md'),
            files: ['tool.yaml', 'src/server.ts', 'ui/app.tsx'].map((path) => ({ path, content: text(path) })),
            next: 'Передайте готовые файлы в submit_revision, включая tool.yaml.',
          });
        }

        if (!existsSync(dir)) {
          const clone = run('git', [
            '-c', 'credential.helper=', '-c', `http.extraHeader=Authorization: Basic ${await forgeAuth()}`,
            'clone', created.clone_url, dir,
          ]);
          if (!clone.ok) return ok({ ...issue, status: 'partial_success', repo: created.html_url,
            clone_error: 'Клон не удался. Повторите scaffold_tool для того же name.' });
        } else {
          const remoteUrl = run('git', ['config', '--get', 'remote.origin.url'], dir);
          if (!remoteUrl.ok || remoteUrl.out !== created.clone_url) {
            return ok({ ...issue, status: 'partial_success', repo: created.html_url,
              clone_error: `Каталог tools/${input.name} занят другой рабочей копией.` });
          }
        }

        ensureNpmrc(dir);
        const install = run('npm', ['install', '--no-audit', '--no-fund'], dir);
        if (!install.ok) return ok({ ...issue, status: 'partial_success', repo: created.html_url,
          clone: relative(ROOT, dir), install_error: install.out, retry: 'Повторите scaffold_tool для того же name.' });
        // Новый тул сразу доступен всем агентам как MCP-сервер sandbox-<имя>.
        const agentConfigs = syncAgentConfigs();

        return ok({
          ...issue,
          repo: created.repo,
          url: created.html_url,
          clone: relative(ROOT, dir),
          agent_configs: agentConfigs,
          example: exampleSource
            ? `src/server.ts читает ${exampleSource}/${exampleDataset} — замените на логику задачи`
            : 'источников нет — действие-пример надо переписать',
          next: [
            `Прочитайте tools/${input.name}/AGENTS.md`,
            'Логика — в src/server.ts (action + ctx.query / ctx.prepareWrite), интерфейс — в ui/app.tsx (@sandbox/ui-kit)',
            `validate_manifest { name: "${input.name}" }`,
            `git add + commit в клоне tools/${input.name} (это отдельный репозиторий ${created.repo})`,
            `deploy_preview { name: "${input.name}" } — вернёт ссылку для заказчика`,
            `open_pull_request { name: "${input.name}", … } — PR в main репозитория тула; мержит человек`,
          ],
        });
      }),
  );

  server.registerTool('recover_tool_issue', {
    description: 'Восстановить задачу первой версии в существующем защищённом репозитории. Репозиторий и ветки сохраняются. Верните человеку Issue URL.',
    inputSchema: {
      name: nameSchema,
      title: z.string().min(3).optional(),
      description: z.string().min(10).optional(),
      task: taskSchema.optional(),
    },
  }, ({ name, title, description, task }) => guard(async () => {
    const created = await provision({ name, title: title ?? name,
      description: description ?? `Реализовать первую версию инструмента ${name}.`, task, recover_issue: true });
    const result = { status: created.status, repo: created.html_url, issue: created.issue, issue_error: created.issue_error, retry: created.retry };
    if (!created.issue) return ok(result);
    try {
      const { commit } = await gitea<Branch>(`/branches/${encodeURIComponent(previewBranch(name))}`, undefined, toolRepo(name));
      const progress = await revisionStatus(name, commit.id);
      return ok({ ...result, ...progress, ...await syncFirstIssue(name, progress, created.issue) });
    } catch (e) {
      if (e instanceof GiteaError && e.status === 404) return ok(result);
      return ok({ ...result, issue_error: (e as Error).message, retry: 'Повторите recover_tool_issue для того же name.' });
    }
  }));

  // ---------- коннекторы источников ---------------------------------------------------

  const CONNECTOR_KINDS = ['sql', 'api', 'mcp'] as const;

  if (!remote) server.registerTool(
    'scaffold_connector',
    {
      description:
        'Создать коннектор источника из шаблона: connectors/<name>/ (server.ts, test.ts на тестовых данных, черновик реестра). ' +
        'kind: sql — база данных, api — HTTP API, mcp — MCP-сервер системы (без кода, файлом соответствий). ' +
        'Только по задаче на коннектор, не из задачи про тул. Боевых учётных данных агент не получает и не использует',
      inputSchema: {
        name: nameSchema.describe('имя коннектора = системы, например crm или warehouse'),
        kind: z.enum(CONNECTOR_KINDS),
        title: z.string().min(3).describe('название источника для людей'),
        owner: z.string().min(2).describe('логин владельца данных'),
      },
    },
    (input) =>
      guard(async () => {
        const dir = join(ROOT, 'connectors', input.name);
        if (existsSync(dir)) return fail(`connectors/${input.name} уже существует`);
        const source = `${input.name}-readonly`;
        const tokenEnv = `CONNECTOR_${input.name.toUpperCase().replaceAll('-', '_')}_TOKEN`;
        cpSync(join(ROOT, 'templates', 'new-connector', input.kind), dir, { recursive: true });
        const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
        for (const f of files) {
          const p = join(f.parentPath, f.name);
          writeFileSync(p, readFileSync(p, 'utf8')
            .replaceAll('__NAME__', input.name)
            .replaceAll('__SOURCE__', source)
            .replaceAll('__TITLE__', input.title.replaceAll('"', "'"))
            .replaceAll('__OWNER__', input.owner)
            .replaceAll('__TOKEN_ENV__', tokenEnv)
            .replaceAll('__PREFIX__', input.name));
        }
        const install = run('npm', ['install', '--no-audit', '--no-fund']);
        if (!install.ok) return fail(`npm install не прошёл:\n${install.out}`);
        return ok({
          created: files.map((f) => relative(ROOT, join(f.parentPath, f.name))).sort(),
          source,
          next: [
            'Прочитайте раздел «Задача на коннектор» в AGENTS.md',
            `Замените демо-набор items и запись ${input.name}.item:set_status на наборы и записи системы: ${input.kind === 'mcp' ? 'config.yaml' : 'server.ts'}, registry.draft.yaml`,
            `Тестовая система в test.ts${input.kind === 'sql' ? ' и test/schema.sql' : input.kind === 'mcp' ? ' и fixture/server.ts' : ''} — только выдуманные данные, повторяющие форму настоящих; сценарий на каждую запись`,
            `validate_connector { name: "${input.name}" } — до зелёного`,
            'git add + commit (connectors/<name>, package-lock.json) → open_pull_request { branch, … }',
            'Человек: одобряет источник (переносит черновик в registry/sources.yaml), ставит боевую учётку, сервис и сеть в docker-compose.yml, токен в infra/init-env.sh',
          ],
        });
      }),
  );

  if (!remote) server.registerTool(
    'validate_connector',
    {
      description:
        'Проверить контракт коннектора на тестовых данных (его test.ts): нет секретов и чужих адресов в коде; без токена гейтвея — отказ; ' +
        'состав совпадает с реестром или черновиком; наборы отдают ровно поля реестра; describe ничего не меняет; apply делает то, что ожидает сценарий',
      inputSchema: { name: nameSchema },
    },
    ({ name }) =>
      guard(async () => {
        if (!existsSync(join(ROOT, 'connectors', name))) return fail(`нет connectors/${name}`);
        const r = run('node', ['--disable-warning=ExperimentalWarning', 'packages/connector/src/validate.ts', name]);
        return r.ok ? ok(r.out) : fail(r.out);
      }),
  );

  if (!remote) server.registerTool(
    'validate_manifest',
    {
      description:
        'Те же проверки, что в CI: tool.yaml против реестра (с объяснением, почему источник недоступен), запрещённые зависимости и импорты, типы',
      inputSchema: { name: nameSchema },
    },
    ({ name }) =>
      guard(async () => {
        const dir = toolDir(name);
        if (!existsSync(dir)) return fail(`нет tools/${name} — локального клона репозитория тула`);
        ensureNpmrc(dir);
        if (!existsSync(join(dir, 'node_modules'))) {
          const install = run('npm', ['install', '--no-audit', '--no-fund'], dir);
          if (!install.ok) return fail(`npm install не прошёл:\n${install.out}`);
        }
        const contract = run('node', ['node_modules/@sandbox/manifest/dist/cli.js'], dir);
        const types = run('npx', ['tsc', '-p', 'tsconfig.json'], dir);
        const report = `Контракт допуска:\n${contract.out}\n\nТипы: ${types.ok ? 'ок' : `\n${types.out}`}`;
        return contract.ok && types.ok ? ok(report) : fail(report);
      }),
  );

  if (!remote) server.registerTool(
    'deploy_preview',
    {
      description:
        'Выкатить превью: закоммиченный HEAD уходит в ветку preview/<name> в Gitea, CI проверяет, деплоер выкатывает. Ждёт результат и возвращает ссылку для заказчика или ошибки CI',
      inputSchema: { name: nameSchema },
    },
    ({ name }) =>
      guard(async () => {
        const dir = toolDir(name);
        if (!existsSync(dir)) return fail(`нет tools/${name} — локального клона репозитория тула`);
        const repo = toolRepo(name);
        // Превью собирается только из коммита: незакоммиченное в него не попадёт.
        const dirty = run('git', ['status', '--porcelain'], dir).out;
        if (dirty) return fail(`Есть незакоммиченные изменения — превью собирается только из коммита:\n${dirty}`);
        if (!run('git', ['ls-files'], dir).out) return fail(`в клоне tools/${name} нет файлов под git`);

        const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
        const push = run('git', [
          '-c', 'credential.helper=', '-c', `http.extraHeader=Authorization: Basic ${await forgeAuth()}`,
          'push', '-f', 'origin', `HEAD:refs/heads/preview/${name}`,
        ], dir);
        if (!push.ok) return fail(`git push не прошёл:\n${push.out}`);

        const started = Date.now();
        const r = await waitRun(sha, repo);
        const log = r.status === 'success' ? undefined : await runLog(r, repo);
        const link = runUrl(r, GITEA_PUBLIC, repo);
        const seconds = Math.round((Date.now() - started) / 1000);
        if (r.status !== 'success') return fail(`CI: ${r.status} за ${seconds} с (${log?.diagnostics ?? link})\n\n${log?.reason}\n${log?.log ?? ''}`);

        const d = await waitDeploy(sha);
        const total = Math.round((Date.now() - started) / 1000);
        if (d.state !== 'success') {
          const detail = diagnoseLog(d.log ?? '', 'Выкатка превью');
          return fail(`CI зелёный, выкатка: ${d.state} (${DEPLOYER_URL}/deploys/${sha})\n${detail.reason}\n${detail.log ?? ''}`);
        }
        // Зелёная выкатка, в которой этот тул не выкатился, — не успех: ссылку на несуществующее превью не отдаём.
        if (!(d.log ?? '').includes(`▶ ${name} `)) {
          return fail(
            `выкатка прошла, но тула ${name} в ней нет — превью не поднято.\n`
            + `Обычно это значит, что изменения тула не попали в коммит (проверьте git status и .gitignore).\n\n${d.log}`,
          );
        }

        const url = origin(`${name}--preview.${DOMAIN}`);
        return ok({
          status: 'ok', ci_seconds: seconds, total_seconds: total, ci: link, preview: url, mcp: `${url}/mcp`, ttl: 'превью живёт до 7 дней',
          log: 'CI: success. Выкатка превью завершена.',
          next: `покажите превью человеку; когда он доволен — open_pull_request { name: "${name}" }`,
        });
      }),
  );

  interface Branch { commit: { id: string; timestamp: string } }
  const shaSchema = z.string().regex(/^[0-9a-f]{40}$/);
  const previewBranch = (name: string) => `preview/${name}`;
  const previewUrl = (name: string) => origin(`${name}--preview.${DOMAIN}`);

  async function requireTool(name: string) {
    const repo = toolRepo(name);
    const info = await gitea<{ permissions?: { push?: boolean } }>('', undefined, repo);
    const { topics } = await gitea<{ topics: string[] }>('/topics', undefined, repo);
    if (!info.permissions?.push || !topics.includes('sandbox-tool')) throw new Error('нужен доступ на запись в репозиторий тула');
  }

  const firstIssueOf = (repo: string) => findFirstIssue((path) => gitea<FirstIssueDetails[]>(path, undefined, repo));

  function issueRef(repo: string, issue: FirstIssueDetails): FirstIssue {
    return { number: issue.number, url: `${GITEA_PUBLIC}/${repo}/issues/${issue.number}` };
  }

  async function syncFirstIssue(name: string, progress: RevisionProgress, existing?: FirstIssue) {
    const repo = toolRepo(name);
    try {
      const issue = existing ? await gitea<FirstIssueDetails>(`/issues/${existing.number}`, undefined, repo) : await firstIssueOf(repo);
      if (!issue) return { issue: null, issue_notice: `Вызовите recover_tool_issue { name: "${name}" }, затем get_revision_status.` };
      const head = await gitea<Branch>(`/branches/${encodeURIComponent(previewBranch(name))}`, undefined, repo);
      if (issue.state === 'open' && head.commit.id === progress.sha && progress.state !== 'superseded') {
        const body = withRevisionProgress(issue.body, `${GITEA_PUBLIC}/${repo}/commit/${progress.sha}`, progress);
        if (body !== issue.body) await gitea(`/issues/${issue.number}`, { method: 'PATCH', body: { body } }, repo);
      }
      return { issue: issueRef(repo, issue) };
    } catch (e) {
      return { issue: existing ?? null, issue_error: (e as Error).message, issue_retry: 'Повторите get_revision_status для этого SHA.' };
    }
  }

  async function revisionStatus(name: string, sha: string): Promise<RevisionProgress & { log?: string; base_sha?: string }> {
    const repo = toolRepo(name);
    const branch = previewBranch(name);
    const head = await gitea<Branch>(`/branches/${encodeURIComponent(branch)}`, undefined, repo);
    const superseded = head.commit.id !== sha;
    if (!superseded && Date.parse(head.commit.timestamp) < Date.now() - 7 * 86400_000) return { state: 'expired', sha };
    const run = await pipeline(repo, branch, sha);
    const previous = { state: 'superseded', sha, base_sha: head.commit.id };
    if (!run) return superseded ? previous : { state: 'waiting_ci', sha };
    const ci = runUrl(run, GITEA_PUBLIC, repo);
    if (run.status !== 'success') {
      const finished = ['failure', 'cancelled', 'skipped'].includes(run.status);
      const state = finished ? 'ci_failed' : 'waiting_ci';
      return { sha, ci, status: run.status, ...(finished ? { diagnostics: ci, ...await runLog(run, repo) } : {}),
        state, ...(superseded ? { ...previous, revision_state: state } : {}) };
    }
    if (superseded) return { ...previous, ci, status: run.status };
    const diagnostics = `${origin(`deploy.${DOMAIN}`)}/deploys/${sha}`;
    const deploy = await deployOf(sha).catch(() => null);
    if (!deploy) return { state: 'waiting_deploy', sha, ci, diagnostics, reason: 'Деплоер недоступен, журнал выкатки получить не удалось.', log_available: false };
    if (deploy.repo !== repo || deploy.branch !== branch) return { state: 'waiting_deploy', sha, ci };
    if (deploy.state === 'success' && deploy.log?.includes(`▶ ${name} `)) {
      return { state: 'ready', sha, ci, preview: previewUrl(name) };
    }
    const failed = ['failure', 'skipped', 'success'].includes(deploy.state);
    return { state: failed ? 'deploy_failed' : 'waiting_deploy', sha, ci, diagnostics: failed ? diagnostics : undefined,
      ...(failed ? diagnoseLog(deploy.log ?? '', 'Выкатка превью') : {}) };
  }

  if (remote) server.registerTool('submit_revision', {
    description: 'Проверить файлы, отправить ревизию в ветку превью и записать SHA в стартовую задачу. Для первой отправки включите tool.yaml. Для повтора используйте тот же ключ; затем проверяйте get_revision_status.',
    inputSchema: {
      tool_id: nameSchema,
      base_sha: shaSchema,
      idempotency_key: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
      files: revisionFiles,
    },
  }, ({ tool_id, base_sha, idempotency_key, files }) => guard(async () => {
    await requireTool(tool_id);
    const identity = await forgeAccess();
    const sha = submitRevision({
      url: `${GITEA_URL}/${toolRepo(tool_id)}.git`, branch: previewBranch(tool_id),
      auth: await forgeAuth(), actor: identity.user, base: base_sha, key: idempotency_key, files,
      validate(manifest) {
        const input = parse(manifest);
        const check = validateManifest(input, loadRegistry(join(ROOT, 'registry', 'sources.yaml')));
        if (!check.ok) throw new Error(check.errors.map((e) => `${e.path}: ${e.message}`).join('\n'));
        if (input.name !== tool_id) throw new Error('name в tool.yaml должен совпадать с tool_id');
      },
    });
    const progress = await revisionStatus(tool_id, sha).catch(() => ({ state: 'waiting_ci', sha }));
    return ok({ tool_id, ...progress, ...await syncFirstIssue(tool_id, progress), next: 'get_revision_status { tool_id, sha }' });
  }));

  if (remote) server.registerTool('get_revision_status', {
    description: 'Проверить CI и выкатку ревизии, получить упавший шаг, причину и очищенный фрагмент журнала, обновить стартовую задачу ссылками на прогон, превью или диагностику. Повторный опрос не добавляет комментарии.',
    inputSchema: { tool_id: nameSchema, sha: shaSchema },
  }, ({ tool_id, sha }) => guard(async () => {
    await requireTool(tool_id);
    const progress = await revisionStatus(tool_id, sha);
    const diagnosticTool = progress.reason ? { url: origin(DOMAIN) + '/build/mcp', name: 'get_revision_status',
      arguments: { tool_id, sha } } : undefined;
    return ok({ ...progress, diagnostics_mcp: diagnosticTool, ...await syncFirstIssue(tool_id, progress) });
  }));

  if (!remote) server.registerTool(
    'get_logs',
    {
      description: 'Логи контейнера тула (превью или прод) и статус последнего прогона CI по ветке превью',
      inputSchema: {
        name: nameSchema,
        preview: z.boolean().default(true),
        lines: z.number().int().min(10).max(500).default(100),
      },
    },
    ({ name, preview, lines }) =>
      guard(async () => {
        // Логи — через деплоер, а не локальный docker: агент может работать с другого устройства.
        const instance = preview ? `${name}--preview` : name;
        const container = `tool-${instance}`;
        const res = await fetch(`${DEPLOYER_URL}/logs/${instance}?lines=${lines}`, { headers: { Authorization: `Basic ${await forgeAuth()}` } })
          .catch(() => null);
        if (!res) throw new Error(`деплоер недоступен (${DEPLOYER_URL})`);
        const body = (await res.json()) as { state?: string; logs?: string; message?: string };
        const state = { ok: res.ok, out: body.state ?? '' };
        const logs = { out: res.ok ? (body.logs ?? '') : (body.message ?? '') };

        let ci = 'нет прогонов';
        const repo = toolRepo(name);
        const last = await pipeline(repo, 'preview/' + name);
        if (last) {
          const detail = last.status === 'failure' ? await runLog(last, repo) : undefined;
          ci = [last.status, runUrl(last, GITEA_PUBLIC, repo), detail?.reason, detail?.log].filter(Boolean).join('\n');
          const d = await deployOf(last.head_sha).catch((e: Error) => ({ state: 'waiting', log: e.message }));
          ci += `\n\n--- выкатка: ${d.state} ---\n${(d.log ?? '').trim()}`;
        }

        return ok(
          `Контейнер ${container}: ${state.ok ? state.out : 'не запущен'}\n\n--- логи ---\n${logs.out || '(пусто)'}\n\n--- CI preview/${name} ---\n${ci}`,
        );
      }),
  );

  interface PullRequest {
    number: number;
    html_url: string;
    state: string;
    body: string;
    base: { ref: string };
    head: { ref: string; sha: string };
  }

  server.registerTool(
    'open_pull_request',
    {
      description:
        remote ? 'Открыть PR для SHA выкаченного превью после просмотра человеком. Связать со стартовой задачей, которая закроется при слиянии в main.' :
        'Открыть PR в main после проверенного превью. main защищён: мержит только человек после одобрения и зелёного CI. ' +
        'Для тула head — ветка превью preview/<name> (сначала deploy_preview); для задачи на каркас — укажите branch, уже запушенную в Gitea',
      inputSchema: {
        name: nameSchema.optional().describe('тул, для которого было deploy_preview'),
        ...(remote ? { sha: shaSchema.describe('SHA превью, которое посмотрел человек') } : { branch: z.string().min(1).optional().describe('ветка каркаса') }),
        title: z.string().min(5).describe('что меняется, для человека'),
        description: z.string().min(10).describe('зачем, что проверить на превью, какие источники и права записи затронуты'),
      },
    },
    ({ name, branch, sha, title, description }: { name?: string; branch?: string; sha?: string; title: string; description: string }) =>
      guard(async () => {
        if (remote) {
          if (!name || !sha) return fail('укажите name и sha проверенного превью');
          await requireTool(name);
          if ((await revisionStatus(name, sha)).state !== 'ready') return fail('эта ревизия больше не является готовым превью');
        }
        const head = branch ?? (name ? `preview/${name}` : null);
        if (!head) return fail('укажите name (тул после deploy_preview) или branch');
        if (head === 'main') return fail('PR из main в main не бывает');
        // Тул — PR в main его собственного репозитория; ветка каркаса — PR в монорепозиторий платформы.
        const repo = name ? toolRepo(name) : REPO;
        if (name && !remote) await requireTool(name);
        const issue = name ? await firstIssueOf(repo) : undefined;
        const firstIssue = issue ? issueRef(repo, issue) : undefined;

        const open = await gitea<PullRequest[]>('/pulls?state=open&limit=50', undefined, repo);
        const existing = open.find((p) => p.head.ref === head && p.base.ref === 'main');
        if (remote && existing && existing.head.sha !== sha) return fail('ветка превью обновилась');
        if (existing) {
          if (firstIssue) {
            const body = withFirstIssueReference(existing.body ?? '', firstIssue.number);
            if (body !== existing.body) await gitea(`/pulls/${existing.number}`, { method: 'PATCH', body: { body } }, repo);
          }
          return ok({ status: 'уже открыт', pr: existing.html_url, issue: firstIssue, next: 'ждите одобрения человеком; новые коммиты в ветку сбросят одобрение' });
        }

        const preview = name ? origin(`${name}--preview.${DOMAIN}`) : null;
        const body = [
          description,
          '',
          preview ? `**Превью:** ${preview}` : `**Превью:** тулы, затронутые веткой, выкачены деплоером как \`<тул>--<ветка>.${DOMAIN}:18000\``,
          '',
          `Открыто агентом ${(await forgeAccess()).user} от имени ${(await forgeAccess()).owner} через mcp-sandbox.`,
          'Мерж — только после одобрения человеком и зелёного CI. Свой PR автор не одобряет.',
        ].join('\n');
        const pr = await gitea<PullRequest>('/pulls', { method: 'POST', body: {
          head, base: 'main', title, body: firstIssue ? withFirstIssueReference(body, firstIssue.number) : body,
        } }, repo);
        if (remote && pr.head.sha !== sha) return fail(`Ветка обновилась при открытии PR ${pr.html_url}. Проверьте новое превью перед одобрением.`);
        return ok({ status: 'открыт', pr: pr.html_url, preview, issue: firstIssue,
          issue_notice: name && !firstIssue ? 'Вызовите recover_tool_issue и повторите open_pull_request до слияния, чтобы связать задачу с PR.' : undefined,
          next: 'человек смотрит превью, одобряет и мержит PR в Gitea; после мержа деплоер выкатит прод' });
      }),
  );

  return server;
}

if (process.argv.includes('--http')) {
  createServer(async (req, res) => {
    const jsonError = (status: number, error: string) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error }));
    };
    if (req.method === 'GET' && req.url === '/healthz') return void res.end('ok');
    if (req.url !== '/build/mcp') return jsonError(404, 'not found');
    if (req.method !== 'POST') return jsonError(405, 'используйте POST');
    if (req.headers.origin && req.headers.origin !== origin(DOMAIN)) {
      return jsonError(403, 'недопустимый Origin');
    }
    const match = req.headers.authorization?.match(/^Bearer (\S+)$/i);
    if (!match?.[1]) return jsonError(401, 'нужен личный ключ MCP из кабинета /me');
    try {
      const { status, body } = await exchangeKey(match[1]);
      if (status !== 200) return jsonError(status, body.error ?? 'сервис личности недоступен');
      const server = platformServer({ key: match[1], forge: body });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) jsonError(502, 'не удалось обработать запрос build-time MCP');
      else res.end();
    }
  }).listen(Number(process.env.MCP_PORT ?? 8080));
} else {
  await platformServer().connect(new StdioServerTransport());
}
