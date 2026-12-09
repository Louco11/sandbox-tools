import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionsReader } from '../../infra/deployer/actions.ts';
import { diagnoseLog, findPipeline, runUrl, unavailable } from '../../infra/ci-diagnostics.ts';

const sha = 'a'.repeat(40);
const repo = 'platform/board';
const path = '/' + repo + '/actions/runs/3';
const task = { id: 89, name: 'pipeline', run_number: 3, url: 'https://git.test' + path,
  workflow_id: 'tools.yml', head_sha: sha, head_branch: 'preview/board', status: 'failure' };

test('selects by workflow, branch and SHA across pages', async () => {
  const other = { ...task, head_branch: 'main' };
  const found = await findPipeline(async page => page === 1 ? [other] : [{ ...task, id: 86 }], task.head_branch, sha);
  assert.equal(found?.id, 86);
  assert.equal(runUrl(task, 'https://git.test', repo), 'https://git.test' + path);
});

test('metadata and runner boilerplate are not logs, failure lines are redacted', () => {
  assert.equal(diagnoseLog('Set up job\n❌ Failure - Main Типы').log_available, false);
  assert.equal(unavailable(403).log_available, false);
  assert.match(unavailable(410).reason, /удалён/);
  const detail = diagnoseLog('npm error code E401\nnpm error Authorization: Bearer private-token\nnpm error NPM_TOKEN=secret');
  assert.match(detail.reason, /E401/);
  assert.doesNotMatch(detail.log!, /private-token|=secret/);
});

test('resolves a job ID independently of task ID, run number and UI index', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const route = new URL(input).pathname;
    calls.push(route);
    if (route === '/user/login') return init?.method === 'POST'
      ? new Response('', { status: 303 }) : new Response('<input name="_csrf" value="csrf">');
    if (route === path || route === path + '/jobs/1') return Response.json({state:{
      run: {commit:{link:'/' + repo + '/commit/' + sha}, jobs:[{id:19,name:'lint'},{id:53,name:'pipeline'}]},
      currentJob:{steps:[{status:'failure',summary:'Зависимости'}]} }});
    assert.equal(route, '/api/v1/repos/' + repo + '/actions/jobs/53/logs');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer caller');
    return new Response('npm error code E401');
  });
  const result = await actionsReader('https://internal', 'https://git.test', 'service', 'test')(repo, task, 'Bearer caller');
  assert.equal(result.job_id, 53);
  assert.equal(result.diagnostics, task.url + '/jobs/1');
  assert.equal(result.step, 'Зависимости');
  assert.equal(result.log_available, true);
  assert.ok(calls.includes(path + '/jobs/1'));
});
