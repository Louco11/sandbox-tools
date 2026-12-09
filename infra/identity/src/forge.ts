/**
 * Доступ агента к Gitea от имени его человека (шаг Б6).
 *
 * Раньше все агенты пушили под одной учётной записью `sandbox-agent`, а её пароль лежал в `.env` на машине
 * разработчика. Теперь у каждого человека свой бот `<логин>-agent`, а пароль администратора Gitea остаётся
 * на сервере — в этом сервисе. Агент приходит с личным ключом своего человека и получает короткоживущий
 * токен бота: в истории репозитория видно, чей агент что сделал, а отзыв ключа обрывает и токен.
 *
 * Права бота ровно те же, что были у общего агента: писать ветки и открывать PR. В `main` он не пишет —
 * это защита ветки, а не доверие.
 */
import { service } from './db.ts';
import { findFirstIssue, FIRST_ISSUE_MARKER, type FirstIssueDetails } from '../../tool-issue.ts';

const GITEA_URL = process.env.GITEA_URL ?? 'http://gitea:3000';
const REPO = process.env.GITEA_REPO ?? 'platform/internal-tools';
/** Агент работает с машины человека, поэтому адрес репозитория — публичный, а не внутренний `gitea:3000`. */
const GITEA_PUBLIC = process.env.GITEA_PUBLIC_URL ?? 'http://localhost:13000';
const ADMIN_USER = process.env.GITEA_ADMIN_USER ?? '';
const ADMIN_PASSWORD = process.env.GITEA_ADMIN_PASSWORD ?? '';
/** Токен живёт часы: хватает на «собрал → превью → PR», но не остаётся жить на ноутбуке. */
export const FORGE_TOKEN_HOURS = Number(process.env.FORGE_TOKEN_HOURS ?? 4);
const TOKEN_PREFIX = 'sandbox-mcp';
/** Бот принадлежит человеку и называется по нему: в истории git видно, чей это агент. */
export const botOf = (owner: string) => `${owner}-agent`;

const log = (event: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));

function adminAuth(): string {
  if (!ADMIN_USER || !ADMIN_PASSWORD) throw new Error('у сервиса личности нет учётной записи администратора Gitea');
  return Buffer.from(`${ADMIN_USER}:${ADMIN_PASSWORD}`).toString('base64');
}

async function gitea<T>(path: string, init?: { method: string; body?: unknown }): Promise<T | null> {
  const res = await fetch(`${GITEA_URL}/api/v1${path}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: `Basic ${adminAuth()}`, 'Content-Type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Gitea ${init?.method ?? 'GET'} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : ({} as T);
}

/** Бот существует и допущен к репозиторию. Пароль ему не нужен: он входит только токеном. */
async function ensureBot(owner: string): Promise<string> {
  const bot = botOf(owner);
  const found = await gitea<{ login: string }>(`/users/${encodeURIComponent(bot)}`);
  if (!found) {
    await gitea('/admin/users', {
      method: 'POST',
      body: {
        username: bot,
        email: `${bot}@sandbox.local`,
        password: `${TOKEN_PREFIX}-${crypto.randomUUID()}`,
        must_change_password: false,
        visibility: 'private',
      },
    });
    log({ type: 'forge_bot_created', owner, bot });
  }
  // Право писать ветки в репозиторий песочницы. `main` закрыт защитой ветки для всех, включая ботов.
  await gitea(`/repos/${REPO}/collaborators/${encodeURIComponent(bot)}`, { method: 'PUT', body: { permission: 'write' } });
  return bot;
}

/** Убрать токены бота: и в Gitea, и в учёте. Возвращает, сколько убрано. */
async function dropTokens(owner: string, bot: string, reason: string): Promise<number> {
  const live = await service.query<{ id: number; token_id: string }>(
    'SELECT id, token_id FROM identity.forge_tokens WHERE owner = $1 AND revoked_at IS NULL',
    [owner],
  );
  let gone = 0;
  for (const row of live.rows) {
    try {
      await gitea(`/users/${encodeURIComponent(bot)}/tokens/${row.token_id}`, { method: 'DELETE' });
    } catch (e) {
      log({ type: 'forge_token_delete_failed', owner, token_id: row.token_id, error: (e as Error).message });
    }
    await service.query('UPDATE identity.forge_tokens SET revoked_at = now() WHERE id = $1', [row.id]);
    gone++;
  }
  if (gone) log({ type: 'forge_tokens_dropped', owner, count: gone, reason });
  return gone;
}

export interface ForgeToken {
  user: string;
  token: string;
  repo_url: string;
  expires_at: string;
}

/**
 * Токен для агента этого человека. Прежний токен отзывается: один человек — один живой токен,
 * поэтому украденный со старой машины перестаёт работать при следующем входе.
 */
export async function forgeToken(owner: string): Promise<ForgeToken> {
  const bot = await ensureBot(owner);
  await dropTokens(owner, bot, 'перевыпуск');

  const name = `${TOKEN_PREFIX}-${crypto.randomUUID()}`;
  const created = await gitea<{ id: number; sha1: string }>(`/users/${encodeURIComponent(bot)}/tokens`, {
    method: 'POST',
    // read:user — чтобы деплоер мог проверить, что это действительно учётная запись Gitea, а не чужой токен.
    body: { name, scopes: ['write:repository', 'write:issue', 'read:user'] },
  });
  if (!created?.sha1) throw new Error('Gitea не выдала токен агенту');

  const expires = new Date(Date.now() + FORGE_TOKEN_HOURS * 3600_000);
  await service.query(
    'INSERT INTO identity.forge_tokens (owner, bot, token_id, token_name, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [owner, bot, created.id, name, expires],
  );
  log({ type: 'forge_token_issued', owner, bot, expires_at: expires.toISOString() });
  return { user: bot, token: created.sha1, repo_url: `${GITEA_PUBLIC}/${REPO}.git`, expires_at: expires.toISOString() };
}

/**
 * Скрипт рабочей копии (`infra/remote.sh`) из закрытого репозитория. Иначе курица и яйцо: чтобы развернуть
 * копию на ноутбуке, нужен доступ к репозиторию, а его выдаёт как раз этот сервис. Учётка администратора
 * остаётся здесь — на ноутбук уезжает только личный ключ человека.
 */
export async function remoteScript(): Promise<string> {
  const res = await fetch(`${GITEA_URL}/api/v1/repos/${REPO}/raw/infra/remote.sh?ref=main`, {
    headers: { Authorization: `Basic ${adminAuth()}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Gitea не отдала infra/remote.sh: ${res.status}`);
  return res.text();
}

/** Отзыв ключа человека обрывает и доступ его агента к репозиторию. */
export async function dropForgeTokens(owner: string, reason: string): Promise<number> {
  return dropTokens(owner, botOf(owner), reason);
}

// ---------- репозиторий на тул -----------------------------------------------------------

export interface ToolRepoFile {
  /** Относительный путь в репозитории (tool.yaml, src/server.ts, …). */
  path: string;
  /** Содержимое в base64 — так ждёт Gitea contents API. */
  content: string;
}

export interface ToolRepo {
  repo: string;
  html_url: string;
  clone_url: string;
}

export interface FirstTask {
  goal: string;
  requirements: string[];
  acceptance_criteria: string[];
}

// Every entry point (HTTP, stdio and recovery) uses the same lock in the identity database.
async function withToolRepoLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
  const client = await service.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', ['sandbox-tool-repo', name]);
    return await operation();
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}

async function ensureFirstIssue(repo: string, title: string, task: FirstTask) {
  const search = () => findFirstIssue((path) => gitea<FirstIssueDetails[]>(`/repos/${repo}${path}`));
  const existing = await search();
  if (existing) return { number: existing.number, url: `${GITEA_PUBLIC}/${repo}/issues/${existing.number}` };
  const body = [FIRST_ISSUE_MARKER, '## Цель', task.goal, '## Требования', task.requirements.map((item) => `- ${item}`).join('\n'),
    '## Критерии приёмки', task.acceptance_criteria.map((item) => `- [ ] ${item}`).join('\n')].join('\n\n');
  // The POST may have committed even if the response was lost. Resolve it by marker before releasing the lock.
  const issue = await gitea<FirstIssueDetails>(`/repos/${repo}/issues`, { method: 'POST', body: { title: `Первая версия: ${title}`.slice(0, 250), body } })
    .catch(async (error: unknown) => {
      const recovered = await search().catch(() => undefined);
      if (!recovered) throw error;
      return recovered;
    });
  if (!issue?.number) throw new Error('Gitea не вернула номер задачи');
  return { number: issue.number, url: `${GITEA_PUBLIC}/${repo}/issues/${issue.number}` };
}

export async function provisionToolRepo(owner: string, input: {
  name: string; title: string; description: string; files?: ToolRepoFile[]; previewFirst?: boolean; task?: FirstTask;
}) {
  return withToolRepoLock(input.name, async () => {
    const repo = `platform/${input.name}`;
    const found = await gitea<{ name: string }>(`/repos/${repo}`);
    if (found) {
      const bot = encodeURIComponent(botOf(owner));
      const [access, topics] = await Promise.all([
        gitea<{ permission: string }>(`/repos/${repo}/collaborators/${bot}/permission`),
        gitea<{ topics: string[] }>(`/repos/${repo}/topics`),
      ]);
      if (!['write', 'admin', 'owner'].includes(access?.permission ?? '') || !topics?.topics.includes('sandbox-tool')) {
        throw new Error('нужен доступ на запись в репозиторий тула');
      }
    } else {
      if (!input.files) throw new Error('репозиторий тула не найден; сначала вызовите scaffold_tool');
      await createToolRepo(owner, { ...input, files: input.files });
    }
    const result = { repo, html_url: `${GITEA_PUBLIC}/${repo}`, clone_url: `${GITEA_PUBLIC}/${repo}.git`, existing: !!found };
    try {
      const branch = await gitea<{ commit: { id: string } }>(`/repos/${repo}/branches/main`);
      if (!branch?.commit.id) throw new Error('Gitea не вернула SHA main');
      const task = input.task ?? {
        goal: input.description,
        requirements: [`Реализовать первую версию «${input.title}».`],
        acceptance_criteria: ['Первая версия выполняет описанную задачу, проходит CI и доступна для проверки на превью.'],
      };
      const issue = await ensureFirstIssue(repo, input.title, task);
      return { ...result, status: 'ok' as const, base_sha: branch.commit.id, issue };
    } catch (e) {
      return { ...result, status: 'partial_success' as const, issue: null, issue_error: (e as Error).message,
        retry: 'Повторите scaffold_tool с тем же name или вызовите recover_tool_issue для существующего репозитория.' };
    }
  });
}

/**
 * Репозиторий нового тула `platform/<slug>`: шаблон первым коммитом, topic `sandbox-tool`
 * (по нему деплоер и главная находят тулы), защита main как у монорепо платформы.
 * Создаётся только сервисом личности: админская учётка Gitea остаётся на сервере,
 * агент получает готовый репозиторий и пишет туда ветки своим ботом.
 */
async function createToolRepo(owner: string, input: { name: string; title: string; description: string; files: ToolRepoFile[]; previewFirst?: boolean }): Promise<ToolRepo> {
  const bot = await ensureBot(owner);
  const repo = `platform/${input.name}`;
  await gitea('/orgs/platform/repos', {
    method: 'POST',
    body: { name: input.name, description: input.title, private: true, default_branch: 'main' },
  });
  try {
    await gitea(`/repos/${repo}`, { method: 'PATCH', body: { has_issues: true } });
    await gitea(`/repos/${repo}/contents`, {
      method: 'POST',
      body: {
        files: input.files.map((f) => ({ path: input.previewFirst && f.path === 'tool.yaml' ? 'tool.yaml.example' : f.path, content: f.content, operation: 'create' })),
        message: `${input.name}: тул из шаблона${input.previewFirst ? ' [skip ci]' : ''}\n\n${input.description}`,
        branch: 'main',
      },
    });
    await gitea(`/repos/${repo}/topics`, { method: 'PUT', body: { topics: ['sandbox-tool'] } });
    // Та же защита, что у монорепо (infra/bootstrap.sh): пуш в main запрещён всем, мерж — после
    // одобрения человеком и зелёного CI, новые коммиты сбрасывают одобрение.
    await gitea(`/repos/${repo}/branch_protections`, {
      method: 'POST',
      body: {
        rule_name: 'main',
        enable_push: false,
        enable_merge_whitelist: true,
        merge_whitelist_usernames: [process.env.SANDBOX_HUMAN ?? ''],
        merge_whitelist_teams: ['approvers'],
        required_approvals: 1,
        enable_approvals_whitelist: true,
        approvals_whitelist_username: [process.env.SANDBOX_HUMAN ?? ''],
        approvals_whitelist_teams: ['approvers'],
        enable_status_check: true,
        status_check_contexts: ['tools / pipeline (push)'],
        block_on_rejected_reviews: true,
        block_on_outdated_branch: false,
        dismiss_stale_approvals: true,
        block_admin_merge_override: true,
      },
    });
    // Бот человека пишет ветки; деплоеру — статусы коммитов и выкатка, главной — чтение.
    await gitea(`/repos/${repo}/collaborators/${encodeURIComponent(bot)}`, { method: 'PUT', body: { permission: 'write' } });
    for (const [user, permission] of [
      [process.env.GITEA_DEPLOYER_USER ?? 'sandbox-deployer', 'write'],
      [process.env.GITEA_AGENT_USER ?? 'sandbox-agent', 'read'],
    ] as const) {
      await gitea(`/repos/${repo}/collaborators/${encodeURIComponent(user)}`, { method: 'PUT', body: { permission } });
    }
  } catch (e) {
    // Недособранный репозиторий не оставляем: следующая попытка начнёт с чистого листа.
    await gitea(`/repos/${repo}`, { method: 'DELETE' }).catch(() => null);
    throw e;
  }
  log({ type: 'forge_repo_created', owner, repo, bot });
  return { repo, html_url: `${GITEA_PUBLIC}/${repo}`, clone_url: `${GITEA_PUBLIC}/${repo}.git` };
}

/** Удаление репозитория тула — по решению его владельца (проверяет вызывающий в main.ts). */
export async function deleteToolRepo(name: string): Promise<void> {
  await gitea(`/repos/platform/${name}`, { method: 'DELETE' });
  log({ type: 'forge_repo_deleted', repo: `platform/${name}` });
}

/** Просроченные токены удаляются сами: срок должен что-то значить, а не украшать ответ. */
export async function sweepForgeTokens(): Promise<number> {
  const { rows } = await service.query<{ owner: string }>(
    'SELECT DISTINCT owner FROM identity.forge_tokens WHERE revoked_at IS NULL AND expires_at <= now()',
  );
  let gone = 0;
  for (const r of rows) gone += await dropTokens(r.owner, botOf(r.owner), 'истёк срок');
  return gone;
}
