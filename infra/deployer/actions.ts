import { diagnoseLog, redact, unavailable, runUrl, type ActionTask, type Diagnostic } from '../ci-diagnostics.ts';

// Gitea 1.24 exposes task IDs in REST, but job IDs in the repository-scoped Actions view.
// Use the service's own web session only to resolve this mapping. Read the log with the caller's credentials.
export function actionsReader(base: string, publicOrigin: string, user: string, password: string) {
  let session: Promise<Map<string, string>> | undefined;
  async function request(path: string, jar: Map<string, string>, init: RequestInit = {}) {
    const cookie = Array.from(jar, ([k, v]) => k + '=' + v).join('; ');
    const res = await fetch(base + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { Cookie: cookie, ...init.headers } });
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(';')[0]!;
      const index = pair.indexOf('=');
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return res;
  }
  async function login() {
    const jar = new Map<string, string>();
    const page = await request('/user/login', jar);
    const csrf = (await page.text()).match(/name="_csrf"\s+value="([^"]+)"/)?.[1];
    if (!csrf) throw new Error('Форма входа Gitea недоступна');
    const response = await request('/user/login', jar, { method: 'POST',
      body: new URLSearchParams({ _csrf: csrf, user_name: user, password }) });
    if (response.status !== 303 && response.status !== 302) throw new Error('Gitea отклонила вход');
    return jar;
  }
  async function view(path: string) {
    for (let attempt = 0; ; attempt++) {
      session ??= login().catch(e => { session = undefined; throw e; });
      const jar = await session;
      const res = await request(path, jar, { method: 'POST', headers: {
        'X-Csrf-Token': jar.get('_csrf') ?? '', 'Content-Type': 'application/json' }, body: '{}' });
      if (attempt || (res.ok && res.headers.get('content-type')?.includes('application/json'))) return res;
      session = undefined;
    }
  }
  return async function diagnostics(repo: string, task: ActionTask, authorization: string): Promise<Diagnostic> {
    const ci = runUrl(task, publicOrigin, repo);
    const meta = { diagnostics: ci, run_number: task.run_number, task_id: task.id };
    try {
      const path = new URL(ci).pathname;
      const first = await view(path);
      if (!first.ok) return { ...meta, ...unavailable(first.status) };
      type Page = { state: { run: { commit: { link: string }; jobs: { id: number; name: string }[] };
        currentJob: { steps: { status: string; summary: string }[] } } };
      let data: Page = await first.json();
      const run = data.state.run;
      if (run.commit.link !== '/' + repo + '/commit/' + task.head_sha) throw new Error('Unexpected commit');
      const index = run.jobs.findIndex(j => j.name === task.name);
      const job = run.jobs[index];
      if (!job || !Number.isSafeInteger(job.id)) return { ...meta, ...unavailable(404) };
      const jobPath = path + '/jobs/' + index;
      if (index !== 0) {
        const response = await view(jobPath);
        if (!response.ok) return { ...meta, ...unavailable(response.status) };
        data = await response.json();
        if (data.state.run.jobs[index]?.id !== job.id || data.state.run.commit.link !== run.commit.link) throw new Error('Unexpected job');
      }
      const step = data.state.currentJob.steps.find(s => s.status === 'failure')?.summary;
      const info = { ...meta, diagnostics: new URL(jobPath, publicOrigin).href, job_id: job.id, step: step ? redact(step) : undefined };
      const log = await fetch(base + '/api/v1/repos/' + repo + '/actions/jobs/' + job.id + '/logs', {
        headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (log.status !== 200) return { ...info, ...unavailable(log.status) };
      const raw = await log.text();
      return { ...info, ...(raw.trim() ? diagnoseLog(raw, step) : unavailable(204)) };
    } catch { return { ...meta, ...unavailable() }; }
  };
}
