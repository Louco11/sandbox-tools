/**
 * Деплоер: единственный, кто выкатывает тулы. Доверенный сервис платформы, а не джоба CI.
 *
 * CI в Gitea только проверяет ветку (контракт допуска, типы) — без секретов и без Docker,
 * потому что workflow берётся из самой ветки и его может переписать кто угодно с правом пуша.
 * Деплоер ждёт зелёный CI по коммиту и выкатывает его своим кодом: charts/tool-base/deploy.ts
 * и Dockerfile — из образа деплоера (main на момент сборки стенда), из репозитория берётся только дерево тула.
 *
 * Модель «репозиторий = тул»: деплоер находит тулы по topic `sandbox-tool` в Gitea.
 *   main репозитория тула          → прод этого тула
 *   ветка preview/<тул>            → превью <тул>--preview (одно на тул)
 *   main монорепозитория платформы → публикация пакетов каркаса в npm-registry Gitea
 *
 * Итог пишется в Gitea статусом коммита «sandbox / deploy», лог — GET /deploys/<sha> (порт 18090 на localhost).
 * Ветку превью удалили или забросили — превью отзывается в гейтвее; репозиторий удалили — отзывается и прод.
 * Уведомления (через сервис уведомлений): выкатка упала — автору коммита и владельцу тула; PR с зелёной выкаткой
 * ждёт одобрения — одобряющим; превью брошенной ветки убрано — автору ветки и владельцу тула.
 * Без npm-зависимостей: fetch, git, node:http.
 */
import http from 'node:http';
import { diagnoseLog, findPipeline, runUrl, type ActionTask } from '../ci-diagnostics.ts';
import { actionsReader } from './actions.ts';
import { syncFrameworkPackages } from './framework-packages.ts';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findFirstIssue, mergedFirstIssuePull, mergedPullBranch, withRevisionProgress, type FirstIssueDetails, type IssuePull, type RevisionProgress } from '../tool-issue.ts';
import { readToolTlsConfig, requestToolTls, toolTlsHost } from './tool-tls.ts';

const GITEA_URL = process.env.GITEA_URL ?? 'http://gitea:3000';
const REPO = 'platform/internal-tools'; // монорепозиторий платформы: только публикация пакетов каркаса
const TOOL_TOPIC = 'sandbox-tool';
const GITEA_AUTH = Buffer.from(`${process.env.GITEA_DEPLOYER_USER}:${process.env.GITEA_DEPLOYER_PASSWORD}`).toString('base64');
const PUBLIC_URL = process.env.DEPLOYER_PUBLIC_URL ?? 'http://localhost:18090';
const STATE_DIR = process.env.STATE_DIR ?? '/state';
const WORK_ROOT = process.env.WORK_DIR ?? '/work';
const DEPLOY_SCRIPT = join(import.meta.dirname, '..', '..', 'charts', 'tool-base', 'deploy.ts');
const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://gateway:8080';
const DEPLOY_TOKEN = process.env.GATEWAY_DEPLOY_TOKEN;
const POLL_MS = Number(process.env.POLL_SECONDS ?? 5) * 1000;
// Ветка без коммитов столько дней — брошена: превью не выкатывается, живое отзывается. Новый коммит оживляет.
const PREVIEW_STALE_DAYS = Number(process.env.PREVIEW_STALE_DAYS ?? 7);
const NOTIFIER_URL = process.env.NOTIFIER_URL ?? 'http://notifier:8080';
const NOTIFY_TOKEN = process.env.NOTIFY_DEPLOYER_TOKEN ?? '';
const GITEA_PUBLIC = process.env.GITEA_PUBLIC_URL ?? 'http://localhost:13000';
const DOMAIN = process.env.SANDBOX_DOMAIN ?? 'tools.localhost';
const toolTls = readToolTlsConfig(process.env);
const deployerOrigin = process.env.DEPLOYER_PUBLIC_URL ? new URL(PUBLIC_URL) : new URL('http://localhost:18000');
// Сервисные учётки Gitea — не люди: уведомления об их коммитах идут по e-mail автора и владельцам тулов.
const SERVICE_USERS = new Set(['sandbox-agent', 'sandbox-deployer', 'sandbox-admin', process.env.GITEA_DEPLOYER_USER]);
const readJob = actionsReader(GITEA_URL, GITEA_PUBLIC, process.env.GITEA_DEPLOYER_USER!, process.env.GITEA_DEPLOYER_PASSWORD!);
const CI_CONTEXT = 'tools / pipeline (push)';
const DEPLOY_CONTEXT = 'sandbox / deploy';

type State = 'waiting' | 'running' | 'success' | 'failure' | 'skipped';
interface Deploy { sha: string; repo: string; branch: string; state: State; started_at?: string; finished_at?: string; log: string }

const log = (event: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));

// ---------- состояние: какой коммит какой ветки какого репозитория уже обработан ------------------

mkdirSync(join(STATE_DIR, 'deploys'), { recursive: true });
const DONE_FILE = join(STATE_DIR, 'done.json');
const done: Record<string, string> = existsSync(DONE_FILE) ? JSON.parse(readFileSync(DONE_FILE, 'utf8')) : {};
// Старый формат (модель монорепозитория): ключ — просто ветка. Дописываем репозиторий платформы.
for (const key of Object.keys(done)) {
  if (!key.includes('/') || !key.includes(':')) {
    done[`${REPO}:${key}`] = done[key]!;
    delete done[key];
  }
}
const markDone = (repo: string, branch: string, sha: string) => {
  done[`${repo}:${branch}`] = sha;
  writeFileSync(DONE_FILE, JSON.stringify(done, null, 2));
};
const deployFile = (sha: string) => join(STATE_DIR, 'deploys', `${sha}.json`);
const saveDeploy = (d: Deploy) => writeFileSync(deployFile(d.sha), JSON.stringify(d));
const loadDeploy = (sha: string): Deploy | null => (existsSync(deployFile(sha)) ? JSON.parse(readFileSync(deployFile(sha), 'utf8')) as Deploy : null);

// TLS не считается частью сборки: при сбое ACME тул остаётся развёрнутым, а попытка повторяется с паузой.
const TLS_FILE = join(STATE_DIR, 'tool-tls.json');
const tlsReady: Record<string, string> = existsSync(TLS_FILE) ? JSON.parse(readFileSync(TLS_FILE, 'utf8')) : {};
const tlsRetry = new Map<string, number>();

// ---------- Gitea -------------------------------------------------------------------------

async function gitea<T>(path: string, body?: unknown, repo?: string, method = body ? 'POST' : 'GET'): Promise<T> {
  const res = await fetch(`${GITEA_URL}/api/v1${repo ? `/repos/${repo}` : ''}${path}`, {
    method,
    headers: { Authorization: `Basic ${GITEA_AUTH}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw Object.assign(
    new Error(`Gitea ${repo ?? ''}${path}: ${res.status} ${await res.text().catch(() => '')}`.trim()),
    { status: res.status },
  );
  return ((res.headers.get('content-type') ?? '').includes('json') ? await res.json() : await res.text()) as T;
}

/** Тулы — репозитории с topic sandbox-tool. Деплоер видит те, куда его допустили при создании. */
async function toolRepos(): Promise<string[]> {
  const res = await gitea<{ data: { full_name: string }[] }>(`/repos/search?topic=${TOOL_TOPIC}&limit=100`);
  return res.data.map((r) => r.full_name);
}

interface Branch { name: string; commit: { id: string; timestamp: string } }
interface CombinedStatus { statuses: { context: string; status: string }[] | null }
interface NumberedIssuePull extends IssuePull { number: number }

const nextIssueCheck = new Map<string, number>();
const nextMergedBranchCheck = new Map<string, number>();
const deletedMergedPulls = new Set<string>();

/** После мержа в main удаляем исходную ветку. Отзыв её превью выполняет dropGone на этом же цикле. */
async function dropMergedBranches(repo: string): Promise<void> {
  if ((nextMergedBranchCheck.get(repo) ?? 0) > Date.now()) return;
  nextMergedBranchCheck.set(repo, Date.now() + 15_000);
  for (let page = 1; ; page++) {
    const pulls = await gitea<NumberedIssuePull[]>(`/pulls?state=closed&limit=50&page=${page}`, undefined, repo);
    if (!pulls.length) break;
    for (const pull of pulls) {
      const branch = mergedPullBranch(pull, repo);
      if (!branch) continue;
      // Номер PR важен: после мержа разработчик может завести новую ветку с тем же именем.
      const key = `${repo}:${pull.number}`;
      if (deletedMergedPulls.has(key)) continue;
      try {
        const path = `/branches/${encodeURIComponent(branch)}`;
        const current = await gitea<Branch>(path, undefined, repo);
        // После перезапуска здесь видны все старые PR. Если имя ветки использовали заново,
        // старый PR не должен удалить новые коммиты: удаляем только ту ревизию, которую мержили.
        if (!mergedPullBranch(pull, repo, current.commit.id)) {
          deletedMergedPulls.add(key);
          log({ type: 'merged_branch_kept', repo, branch, pull: pull.number, reason: 'у ветки другой SHA' });
          continue;
        }
        await gitea(path, undefined, repo, 'DELETE');
      } catch (error) {
        // Ветка могла быть удалена самой Gitea или человеком: цель уже достигнута.
        if ((error as { status?: number }).status === 404) {
          deletedMergedPulls.add(key);
          log({ type: 'merged_branch_absent', repo, branch, pull: pull.number });
          continue;
        }
        log({ type: 'merged_branch_delete_failed', repo, branch, error: (error as Error).message });
        continue; // Не запоминаем ошибку: следующий штатный проход повторит удаление.
      }
      deletedMergedPulls.add(key);
      log({ type: 'merged_branch_deleted', repo, branch, pull: pull.number });
    }
  }
}

async function syncToolIssue(repo: string, branch: Branch | undefined, expired: boolean) {
  if ((nextIssueCheck.get(repo) ?? 0) > Date.now()) return;
  nextIssueCheck.set(repo, Date.now() + 15_000);
  const issue = await findFirstIssue((path) => gitea<FirstIssueDetails[]>(path, undefined, repo));
  if (!issue || issue.state !== 'open') return;
  for (let page = 1; ; page++) {
    const pulls = await gitea<IssuePull[]>(`/pulls?state=closed&limit=50&page=${page}`, undefined, repo);
    if (!pulls.length) break;
    if (pulls.some((pull) => mergedFirstIssuePull(pull, repo, issue.number))) {
      await gitea(`/issues/${issue.number}`, { state: 'closed' }, repo, 'PATCH');
      return;
    }
  }
  if (!branch) return;
  const sha = branch.commit.id;
  const progress: RevisionProgress = { sha, state: expired ? 'expired' : 'waiting_ci' };
  if (!expired) {
    const run = await findPipeline(async page => (await gitea<{ workflow_runs: ActionTask[] }>(
      '/actions/tasks?limit=50&page=' + page, undefined, repo)).workflow_runs, branch.name, sha);
    if (run) {
      progress.ci = runUrl(run, GITEA_PUBLIC, repo);
      if (['failure', 'cancelled', 'skipped'].includes(run.status)) {
        progress.state = 'ci_failed';
        progress.status = run.status;
        Object.assign(progress, await readJob(repo, run, 'Basic ' + GITEA_AUTH));
      } else if (run.status === 'success') {
        progress.state = 'waiting_deploy';
        const deploy = loadDeploy(sha);
        if (deploy?.repo === repo && deploy.branch === branch.name) {
          const tool = repo.split('/')[1]!;
          if (deploy.state === 'success' && deploy.log.includes(`▶ ${tool} `)) {
            progress.state = 'ready';
            const port = deployerOrigin.port ? `:${deployerOrigin.port}` : '';
            progress.preview = `${deployerOrigin.protocol}//${tool}--preview.${DOMAIN}${port}`;
          } else if (['failure', 'skipped', 'success'].includes(deploy.state)) {
            progress.state = 'deploy_failed';
            progress.diagnostics = `${PUBLIC_URL}/deploys/${sha}`;
            Object.assign(progress, diagnoseLog(deploy.log, 'Выкатка превью'));
          }
        }
      } else progress.status = run.status;
    }
  }
  const body = withRevisionProgress(issue.body, `${GITEA_PUBLIC}/${repo}/commit/${sha}`, progress);
  if (body === issue.body) return;
  const current = await gitea<Branch>(`/branches/${encodeURIComponent(branch.name)}`, undefined, repo);
  if (current.commit.id === sha) await gitea(`/issues/${issue.number}`, { body }, repo, 'PATCH');
}

async function ciStatus(repo: string, sha: string): Promise<string | null> {
  const s = await gitea<CombinedStatus>(`/commits/${sha}/status`, undefined, repo);
  return s.statuses?.find((x) => x.context === CI_CONTEXT)?.status ?? null;
}

async function report(repo: string, sha: string, state: 'pending' | 'success' | 'failure', description: string) {
  await gitea(`/statuses/${sha}`, { state, context: DEPLOY_CONTEXT, description: description.slice(0, 250), target_url: `${PUBLIC_URL}/deploys/${sha}` }, repo)
    .catch((e: Error) => log({ type: 'status_failed', repo, sha, error: e.message }));
}

// ---------- уведомления ---------------------------------------------------------------------

/** Кому сообщать о коммите: логин автора в Gitea (если это человек) и его e-mail — справочник разберётся. */
async function authorOf(repo: string, sha: string): Promise<string[]> {
  const c = await gitea<{ author: { login: string } | null; commit: { author: { email: string } } }>(`/git/commits/${sha}`, undefined, repo).catch(() => null);
  if (!c) return [];
  return [c.author && !SERVICE_USERS.has(c.author.login) ? c.author.login : null, c.commit.author.email].filter((x): x is string => !!x);
}

/** Владелец тула из tool.yaml в корне его репозитория (манифест плоский — хватает регулярного выражения). */
function ownerOf(repo: string): string | null {
  const f = join(workDir(repo), 'tool.yaml');
  return existsSync(f) ? (readFileSync(f, 'utf8').match(/^owner:\s*([a-z][a-z0-9._-]+)/m)?.[1] ?? null) : null;
}

/** Ошибка уведомления не ломает выкатку: в лог, повтор при следующем событии; key не даёт задвоить. */
async function notify(n: { to: string[]; event: string; key: string; subject: string; text: string; link: string }) {
  try {
    const res = await fetch(`${NOTIFIER_URL}/notify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${NOTIFY_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(n),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return true;
  } catch (e) {
    log({ type: 'notify_failed', event: n.event, key: n.key, error: (e as Error).message });
    return false;
  }
}

async function notifyFailure(d: Deploy): Promise<void> {
  const owner = d.repo === REPO ? null : ownerOf(d.repo);
  const reason = (d.log.match(/✗ (.+)/)?.[1] ?? 'ошибка').replace(/[\s:]+$/, '');
  await notify({
    to: [...(await authorOf(d.repo, d.sha)), ...(owner ? [owner] : []), ...(d.branch === 'main' ? ['sandbox-admins'] : [])],
    event: 'deploy.failed', key: `deploy-failed:${d.sha}`, link: `${PUBLIC_URL}/deploys/${d.sha}`,
    subject: `Выкатка ${d.branch === 'main' ? 'прода' : `ветки ${d.branch}`} упала: ${d.repo}`,
    text: `Коммит ${d.sha.slice(0, 7)}: ${reason}. Полный лог — по ссылке; агенту — get_logs. ${d.branch === 'main' ? 'Прод остался на предыдущей версии.' : 'Превью не обновилось.'}`,
  });
}

async function syncToolTls(repo: string, branch: string): Promise<void> {
  if (!toolTls.enabled) return;
  const host = toolTlsHost(repo, branch, toolTls.domain);
  if (!host || tlsReady[host] || (tlsRetry.get(host) ?? 0) > Date.now()) return;
  log({ type: 'tool_tls_started', repo, branch, host });
  let result: { ok: boolean; output: string };
  try {
    result = await requestToolTls(toolTls, host);
  } catch (error) {
    result = { ok: false, output: (error as Error).message };
  }
  if (!result.ok) {
    tlsRetry.set(host, Date.now() + 5 * 60_000);
    log({ type: 'tool_tls_failed', repo, branch, host, error: result.output.slice(-2000) });
    const owner = ownerOf(repo);
    await notify({
      to: [...(owner ? [owner] : []), 'sandbox-admins'], event: 'tool.tls_failed', key: `tool-tls:${host}`,
      link: `https://${host}`, subject: `Не удалось выпустить сертификат: ${host}`,
      text: 'Инструмент выкачен, но внешний HTTPS пока не готов. Деплоер повторит запрос через 5 минут. Подробности — в журнале деплоера.',
    });
    return;
  }
  tlsReady[host] = new Date().toISOString();
  writeFileSync(TLS_FILE, JSON.stringify(tlsReady, null, 2));
  log({ type: 'tool_tls_ready', repo, branch, host });
}

interface Pull { number: number; title: string; html_url: string; head: { ref: string; sha: string } }
interface Review { state: string; stale?: boolean; dismissed?: boolean }
const prNotified = new Set<string>();

/** PR с зелёным CI и выкаткой превью, но без одобрения — одобряющим песочницы. На каждый новый коммит — заново. */
async function notifyPendingPulls(repo: string): Promise<void> {
  const pulls = await gitea<Pull[]>('/pulls?state=open&limit=50', undefined, repo);
  for (const p of pulls) {
    const key = `pr:${repo}:${p.number}:${p.head.sha}`;
    if (prNotified.has(key) || done[`${repo}:${p.head.ref}`] !== p.head.sha || loadDeploy(p.head.sha)?.state !== 'success') continue;
    const reviews = await gitea<Review[]>(`/pulls/${p.number}/reviews`, undefined, repo);
    const approved = reviews.some((r) => r.state === 'APPROVED' && !r.stale && !r.dismissed);
    const previews = [...(loadDeploy(p.head.sha)?.log ?? '').matchAll(/web: (\S+)/g)].map((m) => m[1]);
    if (approved || await notify({
      to: ['sandbox-approvers'], event: 'pr.waiting', key, link: p.html_url,
      subject: `PR #${p.number} ждёт одобрения: ${p.title}`,
      text: `CI зелёный${previews.length ? `, превью: ${previews.join(' ')}` : ', превью у ветки нет'}. Посмотрите, одобрите и влейте в Gitea — после мержа деплоер выкатит прод.`,
    })) prNotified.add(key);
  }
}

// ---------- выкатка -----------------------------------------------------------------------

const workDir = (repo: string) => join(WORK_ROOT, repo.replaceAll('/', '--'));

function git(repo: string, args: string[]): void {
  const r = spawnSync('git', ['-c', `http.extraHeader=Authorization: Basic ${GITEA_AUTH}`, ...args], { cwd: workDir(repo), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args[0]} (${repo}): ${r.stderr.trim()}`);
}

function checkout(repo: string, sha: string): void {
  const dir = workDir(repo);
  if (!existsSync(join(dir, '.git'))) {
    mkdirSync(dir, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['remote', 'add', 'origin', `${GITEA_URL}/${repo}.git`]);
  }
  git(repo, ['fetch', '-q', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
  git(repo, ['checkout', '-q', '-f', '--detach', sha]);
  git(repo, ['clean', '-q', '-fdx']);
}

function runDeploy(d: Deploy): Promise<boolean> {
  const tool = d.repo.split('/')[1]!;
  const args = d.branch === 'main' ? [tool] : [tool, '--preview', d.branch];
  return new Promise((resolve) => {
    const child = spawn('node', ['--disable-warning=ExperimentalWarning', DEPLOY_SCRIPT, ...args], {
      cwd: workDir(d.repo),
      env: process.env,
    });
    const append = (chunk: Buffer) => {
      d.log += chunk.toString();
      saveDeploy(d);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('close', (code) => resolve(code === 0));
  });
}

/** Монорепозиторий платформы: тулов в нём больше нет, из main публикуются только пакеты каркаса. */
function runPublish(d: Deploy): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('node', [join(import.meta.dirname, 'publish-packages.ts')], {
      cwd: workDir(REPO),
      env: { ...process.env, WORK_DIR: workDir(REPO), NPM_CACHE_DIR: join(STATE_DIR, 'npm-cache') },
    });
    const append = (chunk: Buffer) => {
      d.log += chunk.toString();
      saveDeploy(d);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('close', (code) => resolve(code === 0));
  });
}

async function process1(repo: string, branch: string, sha: string): Promise<void> {
  const ci = await ciStatus(repo, sha);
  if (ci === null || ci === 'pending') return; // CI ещё не закончил — вернёмся на следующем цикле

  if (ci !== 'success') {
    saveDeploy({ sha, repo, branch, state: 'skipped', finished_at: new Date().toISOString(), log: `CI: ${ci} — коммит не выкатывается\n` });
    markDone(repo, branch, sha);
    log({ type: 'skipped', repo, branch, sha, ci });
    return;
  }

  const d: Deploy = { sha, repo, branch, state: 'running', started_at: new Date().toISOString(), log: '' };
  saveDeploy(d);
  await report(repo, sha, 'pending', `выкатка ${branch === 'main' ? 'прода' : 'превью'}…`);
  log({ type: 'deploy_started', repo, branch, sha });

  let ok = false;
  try {
    checkout(repo, sha);
    ok = repo === REPO ? await runPublish(d) : await runDeploy(d);
  } catch (e) {
    d.log += `\n✗ ${(e as Error).message}\n`;
  }
  d.state = ok ? 'success' : 'failure';
  d.finished_at = new Date().toISOString();
  saveDeploy(d);
  markDone(repo, branch, sha);

  const urls = [...d.log.matchAll(/web: (\S+)/g)].map((m) => m[1]);
  const summary = ok ? (urls.length ? urls.join(' ') : repo === REPO ? 'пакеты каркаса опубликованы' : 'готово') : (d.log.match(/✗ (.+)/)?.[1] ?? 'ошибка');
  await report(repo, sha, ok ? 'success' : 'failure', summary);
  log({ type: 'deploy_finished', repo, branch, sha, state: d.state });
  if (!ok) await notifyFailure(d);
}

// ---------- отзыв превью и прода -------------------------------------------------------------

async function revoke(instance: string, reason: string): Promise<boolean> {
  const res = await fetch(`${GATEWAY_URL}/v1/admin/tools/${instance}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${DEPLOY_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  // 404 — уже отозван или удалён: цель достигнута.
  if (!res.ok && res.status !== 404) {
    log({ type: 'revoke_failed', instance, status: res.status });
    return false;
  }
  log({ type: 'revoked', instance, reason });
  return true;
}

/**
 * У репозитория тула детерминированные инстансы: прод <тул> и превью <тул>--preview.
 * Ветку превью удалили или забросили — превью отзываем; репозиторий исчез — отзываем и прод.
 * Легаси монорепозитория (превью <тул>--<ветка> из старой модели) разбираем по логам выкаток.
 */
async function dropGone(repo: string, alive: Set<string>, stale: Map<string, string>): Promise<void> {
  const tool = repo.split('/')[1]!;
  const previewBranch = `preview/${tool}`;
  if (!alive.has(previewBranch) && done[`${repo}:${previewBranch}`]) {
    if (await revoke(`${tool}--preview`, stale.has(previewBranch)
      ? `ветка ${previewBranch} без коммитов ${PREVIEW_STALE_DAYS} дн. — брошена`
      : `ветка ${previewBranch} удалена`)) {
      const head = stale.get(previewBranch);
      if (head) {
        const owner = ownerOf(repo);
        await notify({
          to: [...(await authorOf(repo, head)), ...(owner ? [owner] : [])],
          event: 'preview.dropped', key: `preview-dropped:${repo}:${head}`, link: `${GITEA_PUBLIC}/${repo}/src/branch/${previewBranch}`,
          subject: `Превью ${tool}--preview убрано: ${PREVIEW_STALE_DAYS} дн. без коммитов`,
          text: 'Ветка осталась — новый коммит выкатит превью заново. Не нужна — удалите ветку.',
        });
      }
      delete done[`${repo}:${previewBranch}`];
      writeFileSync(DONE_FILE, JSON.stringify(done, null, 2));
    }
  }
}

/** Репозиторий тула исчез из Gitea (удалили) — его прод и превью больше не должны работать. */
async function dropGoneRepos(alive: Set<string>): Promise<void> {
  const known = new Set<string>();
  for (const key of Object.keys(done)) {
    const repo = key.slice(0, key.indexOf(':'));
    if (repo !== REPO) known.add(repo);
  }
  for (const f of readdirSync(join(STATE_DIR, 'deploys'))) {
    const d = JSON.parse(readFileSync(join(STATE_DIR, 'deploys', f), 'utf8')) as Deploy;
    if (d.repo && d.repo !== REPO) known.add(d.repo);
  }
  for (const repo of known) {
    if (alive.has(repo)) continue;
    const tool = repo.split('/')[1]!;
    await revoke(tool, `репозиторий ${repo} удалён`);
    await revoke(`${tool}--preview`, `репозиторий ${repo} удалён`);
  }
}

/** Превью старой модели монорепозитория: инстансы <тул>--<ветка> из логов выкаток. */
async function dropLegacyPreviews(): Promise<void> {
  const branches = await gitea<Branch[]>('/branches?limit=100', undefined, REPO).catch(() => [] as Branch[]);
  const alive = new Set(branches.map((b) => b.name));
  const instancesOf = (d: Deploy) => [...d.log.matchAll(/инстанс (\S+?--\S+?),/g)].map((m) => m[1]!);
  const byBranch = new Map<string, { files: string[]; instances: Set<string> }>();
  for (const f of readdirSync(join(STATE_DIR, 'deploys'))) {
    const d = JSON.parse(readFileSync(join(STATE_DIR, 'deploys', f), 'utf8')) as Deploy;
    if (d.repo !== REPO || d.branch === 'main' || !d.branch || alive.has(d.branch)) continue;
    const entry = byBranch.get(d.branch) ?? { files: [], instances: new Set<string>() };
    entry.files.push(f);
    for (const i of instancesOf(d)) entry.instances.add(i);
    byBranch.set(d.branch, entry);
  }
  for (const [branch, { files, instances }] of byBranch) {
    let ok = true;
    for (const instance of instances) ok = (await revoke(instance, `ветка ${branch} монорепозитория удалена (старая модель)`)) && ok;
    if (!ok) continue;
    for (const f of files) unlinkSync(join(STATE_DIR, 'deploys', f));
    delete done[`${REPO}:${branch}`];
    writeFileSync(DONE_FILE, JSON.stringify(done, null, 2));
    log({ type: 'legacy_previews_dropped', branch, instances: [...instances] });
  }
}

async function sweep(): Promise<void> {
  // Монорепозиторий платформы: main → публикация пакетов каркаса.
  await dropMergedBranches(REPO).catch((e: Error) => log({ type: 'merged_branch_cleanup_failed', repo: REPO, error: e.message }));
  const main = await gitea<Branch>('/branches/main', undefined, REPO);
  if (done[`${REPO}:main`] !== main.commit.id) await process1(REPO, 'main', main.commit.id);

  // Тулы: репозитории с topic sandbox-tool.
  const repos = await toolRepos();
  for (const repo of nextIssueCheck.keys()) if (!repos.includes(repo)) nextIssueCheck.delete(repo);
  for (const repo of nextMergedBranchCheck.keys()) if (!repos.includes(repo) && repo !== REPO) nextMergedBranchCheck.delete(repo);
  await dropGoneRepos(new Set(repos));
  const staleBefore = Date.now() - PREVIEW_STALE_DAYS * 86_400_000;
  for (const repo of repos) {
    const tool = repo.split('/')[1]!;
    await dropMergedBranches(repo).catch((e: Error) => log({ type: 'merged_branch_cleanup_failed', repo, error: e.message }));
    const branches = await gitea<Branch[]>('/branches?limit=100', undefined, repo);
    const wanted = branches.filter((b) => b.name === 'main' || b.name === `preview/${tool}`);
    const alive = new Set(wanted.filter((b) => b.name === 'main' || new Date(b.commit.timestamp).getTime() > staleBefore).map((b) => b.name));
    const stale = new Map(wanted.filter((b) => !alive.has(b.name)).map((b) => [b.name, b.commit.id]));
    await dropGone(repo, alive, stale);
    wanted.sort((a, b) => Number(b.name === 'main') - Number(a.name === 'main'));
    for (const b of wanted) {
      if (!alive.has(b.name)) continue;
      if (done[`${repo}:${b.name}`] !== b.commit.id) await process1(repo, b.name, b.commit.id);
      if (done[`${repo}:${b.name}`] === b.commit.id && loadDeploy(b.commit.id)?.state === 'success') {
        await syncToolTls(repo, b.name).catch((e: Error) => log({ type: 'tool_tls_failed', repo, branch: b.name, error: e.message }));
      }
    }
    const preview = wanted.find((b) => b.name === `preview/${tool}`);
    await syncToolIssue(repo, preview, !!preview && !alive.has(preview.name))
      .catch((e: Error) => log({ type: 'issue_sync_failed', repo, error: e.message }));
    await notifyPendingPulls(repo).catch((e: Error) => log({ type: 'pulls_check_failed', repo, error: e.message }));
  }
  await dropLegacyPreviews().catch((e: Error) => log({ type: 'legacy_cleanup_failed', error: e.message }));
}

// ---------- лог выкатки для агента и человека (только чтение) ---------------------------

// Логи тула — для get_logs агента, в том числе с другого устройства. Только по учётке Gitea: логи тулов
// содержат логины людей и ошибки с данными. Проверка — запрос к Gitea с теми же Basic-учётными данными.
const authCache = new Map<string, number>();
async function giteaUser(header: string | undefined): Promise<boolean> {
  if (!header?.startsWith('Basic ')) return false;
  if ((authCache.get(header) ?? 0) > Date.now()) return true;
  const res = await fetch(`${GITEA_URL}/api/v1/user`, { headers: { Authorization: header } }).catch(() => null);
  if (!res?.ok) return false;
  authCache.set(header, Date.now() + 60_000);
  return true;
}

function toolLogs(instance: string, lines: number): { state: string; logs: string } | null {
  const container = `tool-${instance}`;
  // Только контейнеры тулов: по метке каркаса, а не по имени из запроса.
  const label = spawnSync('docker', ['inspect', '-f', '{{index .Config.Labels "sandbox.instance"}}', container], { encoding: 'utf8' });
  if (label.status !== 0 || label.stdout.trim() !== instance) return null;
  const state = spawnSync('docker', ['inspect', '-f', '{{.State.Status}} / health={{.State.Health.Status}}', container], { encoding: 'utf8' }).stdout.trim();
  const out = spawnSync('docker', ['logs', '--tail', String(lines), container], { encoding: 'utf8' });
  return { state, logs: `${out.stdout}${out.stderr}` };
}

http
  .createServer(async (req, res) => {
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    if (req.url === '/healthz') {
      res.end('ok');
      return;
    }
    const url = new URL(req.url ?? '/', 'http://deployer');
    const ci = /^\/ci\/([a-z0-9][a-z0-9-]{0,62})\/([0-9a-f]{40})$/.exec(url.pathname);
    if (ci) {
      const authorization = req.headers.authorization;
      if (!authorization?.startsWith('Basic ')) return void json(401, { error: 'unauthorized' });
      const repo = 'platform/' + ci[1];
      try {
        // Check the caller's Actions access to this private repo and SHA before resolving a job ID.
        const task = await findPipeline(async page => {
          const response = await fetch(GITEA_URL + '/api/v1/repos/' + repo + '/actions/tasks?limit=50&page=' + page,
            { headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(10000) });
          if (!response.ok) throw Object.assign(new Error('Gitea Actions'), { status: response.status });
          return (await response.json()).workflow_runs;
        }, 'preview/' + ci[1], ci[2]);
        if (!task) return void json(404, { error: 'no_run' });
        return void json(200, await readJob(repo, task, authorization));
      } catch (e) { return void json((e as { status?: number }).status ?? 502, { error: 'actions_unavailable' }); }
    }
    const logsMatch = url.pathname.match(/^\/logs\/([a-z0-9][a-z0-9-]{0,80})$/);
    if (logsMatch) {
      if (!(await giteaUser(req.headers.authorization))) {
        json(401, { error: 'unauthorized', message: 'нужна учётная запись Gitea (Basic)' });
        return;
      }
      const lines = Math.min(Math.max(Number(url.searchParams.get('lines')) || 100, 10), 500);
      const l = toolLogs(logsMatch[1]!, lines);
      if (!l) json(404, { error: 'not_found', message: `контейнера тула ${logsMatch[1]} нет` });
      else json(200, l);
      return;
    }
    // Последние выкатки — для главной (страница «Платформа»): без логов, лог — по /deploys/<sha>.
    if (url.pathname === '/deploys') {
      const recent = readdirSync(join(STATE_DIR, 'deploys'))
        .map((f) => JSON.parse(readFileSync(join(STATE_DIR, 'deploys', f), 'utf8')) as Deploy)
        .sort((a, b) => String(b.finished_at ?? b.started_at ?? '').localeCompare(String(a.finished_at ?? a.started_at ?? '')))
        .slice(0, 15)
        .map(({ log: _, ...d }) => d);
      json(200, { deploys: recent });
      return;
    }
    const m = url.pathname.match(/^\/deploys\/([0-9a-f]{7,40})$/);
    const d = m ? loadDeploy(m[1]!) : null;
    if (!d) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ state: 'waiting', message: 'выкатки этого коммита ещё не было' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(d));
  })
  .listen(8080);

log({ type: 'started', poll_seconds: POLL_MS / 1000, handled: Object.keys(done).length });
let nextPackageSync = 0;
const loop = async () => {
  if (Date.now() >= nextPackageSync) {
    nextPackageSync = Date.now() + 60_000;
    await syncFrameworkPackages('/framework-packages', process.env.NPM_REGISTRY_URL ?? GITEA_URL + '/api/packages/platform/npm', 'Basic ' + GITEA_AUTH)
      .catch((e: Error) => log({ type: 'framework_packages_unavailable', error: e.message }));
  }
  await sweep().catch((e: Error) => log({ type: 'error', error: e.message }));
  setTimeout(loop, POLL_MS);
};
void loop();
