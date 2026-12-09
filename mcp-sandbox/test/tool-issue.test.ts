import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIRST_ISSUE_MARKER, mergedFirstIssuePull, mergedPullBranch, withFirstIssueReference, withRevisionProgress } from '../../infra/tool-issue.ts';

process.env.GITEA_ADMIN_USER = 'test-admin';
process.env.GITEA_ADMIN_PASSWORD = 'test-password';
const { provisionToolRepo } = await import('../../infra/identity/src/forge.ts');
const { service } = await import('../../infra/identity/src/db.ts');

test('provisions exactly one repo and issue, then recovers an existing repo after a Gitea failure', async (t) => {
  const repos = new Map<string, { protected: boolean; issues: { number: number; body: string; state: string }[] }>();
  const denied = new Set<string>();
  let repoCreates = 0;
  let issueCreates = 0;
  let failure: 'before' | 'after' | undefined;

  // Model acquisition/release of the PostgreSQL advisory lock across concurrent clients.
  const tails = new Map<string, Promise<void>>();
  t.mock.method(service, 'connect', async () => {
    let unlock: (() => void) | undefined;
    return { async query(sql: string, values?: string[]) {
      if (sql.includes('pg_advisory_xact_lock')) {
        const key = values!.join(':');
        const prior = tails.get(key);
        tails.set(key, new Promise<void>((resolve) => { unlock = resolve; }));
        await prior;
      } else if (sql === 'ROLLBACK') unlock?.();
    }, release() {} };
  });
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname.replace('/api/v1', '');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === '/orgs/platform/repos') {
      assert.equal(body.private, true);
      assert.equal(body.default_branch, 'main');
      assert.equal(repos.has(body.name), false);
      repoCreates++;
      repos.set(body.name, { protected: false, issues: [] });
      return Response.json({}, { status: 201 });
    }
    if (path === '/users/owner-agent' || path.startsWith('/repos/platform/internal-tools/collaborators/')) return Response.json({});
    const match = /^\/repos\/platform\/([^/]+)(.*)$/.exec(path);
    assert.ok(match, path);
    const repo = repos.get(match[1]!);
    if (!repo) return Response.json({}, { status: 404 });
    const route = match[2];
    if (route === '/branch_protections') {
      assert.equal(body.enable_push, false);
      assert.equal(body.required_approvals, 1);
      repo.protected = true;
    }
    if (route === '/topics' && init?.method === 'GET') return Response.json({ topics: ['sandbox-tool'] });
    if (route?.endsWith('/permission')) return Response.json({ permission: denied.has(match[1]!) ? 'read' : 'write' });
    if (route === '/branches/main') return Response.json({ commit: { id: 'a'.repeat(40) } });
    if (route === '/issues') {
      assert.equal(repo.protected, true);
      if (init?.method !== 'POST') return Response.json(url.searchParams.get('page') === '1' ? repo.issues : []);
      if (failure === 'before') return Response.json({}, { status: 503 });
      const issue = { number: ++issueCreates, state: 'open', body: body.body };
      repo.issues.push(issue);
      if (failure === 'after') throw new Error('response lost');
      return Response.json(issue, { status: 201 });
    }
    return Response.json({});
  });

  const task = { goal: 'Обзор процессов', requirements: ['Показать процессы'], acceptance_criteria: ['Доска открывается'] };
  const inputs = { name: 'new-board', title: 'Board', description: 'Показать процессы команды', task,
    files: [{ path: 'tool.yaml', content: '' }], previewFirst: true };
  const [first, parallel] = await Promise.all([provisionToolRepo('owner', inputs), provisionToolRepo('owner', inputs)]);
  assert.equal(first.status, 'ok');
  assert.ok(first.issue);
  assert.deepEqual(parallel.issue, first.issue);
  assert.deepEqual((await provisionToolRepo('owner', inputs)).issue, first.issue);
  assert.equal(repoCreates, 1);
  assert.equal(issueCreates, 1);
  const firstIssue = repos.get(inputs.name)!.issues[0]!;
  assert.match(firstIssue.body, /- \[ \] Доска открывается/);
  firstIssue.state = 'closed';
  assert.deepEqual((await provisionToolRepo('owner', inputs)).issue, first.issue);

  const bpmBoard = { ...inputs, name: 'bpm-board' };
  failure = 'before';
  const partial = await provisionToolRepo('owner', bpmBoard);
  assert.equal(partial.status, 'partial_success');
  assert.match(partial.retry ?? '', /recover_tool_issue/);
  assert.equal(repos.get('bpm-board')!.issues.length, 0);
  failure = 'after';
  const recovery = await provisionToolRepo('owner', { ...bpmBoard, files: undefined });
  assert.equal(recovery.status, 'ok');
  assert.ok(recovery.issue?.url.endsWith('/platform/bpm-board/issues/2'));
  assert.deepEqual((await provisionToolRepo('owner', bpmBoard)).issue, recovery.issue);
  assert.equal(repoCreates, 2);
  assert.equal(issueCreates, 2);
  denied.add('bpm-board');
  await assert.rejects(provisionToolRepo('owner', { ...bpmBoard, files: undefined }), /доступ на запись/);
  failure = undefined;
  const legacy = { ...inputs, name: 'legacy-board', task: undefined };
  assert.equal((await provisionToolRepo('owner', legacy)).status, 'ok');
  assert.match(repos.get(legacy.name)!.issues[0]!.body, /Показать процессы команды/);
  assert.match(repos.get(legacy.name)!.issues[0]!.body, /Реализовать первую версию «Board»/);
});

test('records failing CI without duplicate status, and replaces it with preview when ready', () => {
  const issue = `${FIRST_ISSUE_MARKER}\n\n## Цель\nДоска процессов`;
  const sha = 'a'.repeat(40);
  const ci = 'https://git.example.test/platform/bpm-board/actions/runs/4';
  const commit = `https://git.example.test/platform/bpm-board/commit/${sha}`;
  const failed = { sha, state: 'ci_failed', status: 'failure', ci, diagnostics: ci, log_available: false };
  const body = withRevisionProgress(issue, commit, failed);
  assert.ok(body.startsWith(issue));
  assert.ok(body.includes(ci));
  assert.match(body, /CI не пройден.*failure/);
  assert.match(body, /Лог пока недоступен/);
  assert.equal(withRevisionProgress(body, commit, failed), body);
  const ready = withRevisionProgress(body, commit, { sha, state: 'ready', ci, preview: 'https://preview.example.test' });
  assert.equal(ready.match(/## Реализация/g)?.length, 1);
  assert.match(ready, /Превью готово/);
  assert.doesNotMatch(ready, /CI не пройден|Лог пока недоступен/);
});

test('links the pull once and closes only for an accepted merge into main of the same repo', () => {
  const repo = 'platform/bpm-board';
  const body = withFirstIssueReference('Первая версия доски', 4);
  assert.match(body, /Refs #4/);
  assert.equal(withFirstIssueReference(body, 4), body);
  const pull = { body, merged: false, base: { ref: 'main', repo: { full_name: repo } } };
  assert.equal(mergedFirstIssuePull(pull, repo, 4), false);
  assert.equal(mergedFirstIssuePull({ ...pull, merged: true, base: { ...pull.base, ref: 'other' } }, repo, 4), false);
  assert.equal(mergedFirstIssuePull({ ...pull, merged: true }, 'platform/other', 4), false);
  assert.equal(mergedFirstIssuePull({ ...pull, merged: true }, repo, 99), false);
  assert.equal(mergedFirstIssuePull({ ...pull, merged: true }, repo, 4), true);
});

test('selects only a merged non-main branch from the same repository for deletion', () => {
  const repo = 'platform/bpm-board';
  const pull = {
    body: '', merged: true,
    base: { ref: 'main', repo: { full_name: repo } },
    head: { ref: 'preview/bpm-board', sha: 'merged-sha', repo: { full_name: repo } },
  };
  assert.equal(mergedPullBranch(pull, repo), 'preview/bpm-board');
  assert.equal(mergedPullBranch(pull, repo, 'merged-sha'), 'preview/bpm-board');
  assert.equal(mergedPullBranch(pull, repo, 'new-work-sha'), null);
  assert.equal(mergedPullBranch({ ...pull, merged: false }, repo), null);
  assert.equal(mergedPullBranch({ ...pull, base: { ...pull.base, ref: 'develop' } }, repo), null);
  assert.equal(mergedPullBranch({ ...pull, base: { ...pull.base, repo: { full_name: 'platform/other' } } }, repo), null);
  assert.equal(mergedPullBranch({ ...pull, head: { ...pull.head, repo: { full_name: 'fork/bpm-board' } } }, repo), null);
  assert.equal(mergedPullBranch({ ...pull, head: { ...pull.head, ref: 'main' } }, repo), null);
  assert.equal(mergedPullBranch({ ...pull, head: { ...pull.head, ref: '' } }, repo), null);
});
