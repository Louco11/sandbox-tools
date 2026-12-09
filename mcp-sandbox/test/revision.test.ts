import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { revisionFiles, submitRevision } from '../src/revision.ts';

test('submissions update only the preview and can be retried safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-revision-test-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Tester', '-c', 'user.email=test@sandbox.local', ...args,
  ], { cwd: dir, encoding: 'utf8' }).trim();

  try {
    git('init', '--quiet', '-b', 'main');
    writeFileSync(join(dir, 'tool.yaml.example'), '# начат: initial\nname: probe\n');
    git('add', 'tool.yaml.example');
    git('commit', '--quiet', '-m', 'seed');
    git('clone', '--quiet', '--bare', '.', 'remote.git');
    const base = git('rev-parse', 'HEAD');
    const input = {
      url: join(dir, 'remote.git'),
      branch: 'preview/probe',
      auth: 'unused',
      actor: 'tester-agent',
      base,
      key: 'first',
      files: [{ path: 'tool.yaml', content: 'name: probe\n' }],
      validate: (content: string) => assert.match(content, /^# начат: initial\nname: probe/),
    };
    const first = submitRevision(input);
    assert.equal(submitRevision(input), first);
    assert.throws(() => submitRevision({ ...input, files: [{ path: 'tool.yaml', content: 'name: different' }] }), /идемпотентности/);
    assert.throws(() => submitRevision({ ...input, key: 'stale' }), /устарела/);

    const next = submitRevision({
      ...input, base: first, key: 'next', files: [{ path: 'src/server.ts', content: 'export {};\n' }],
    });
    assert.notEqual(next, first);
    assert.equal(submitRevision(input), first);
    assert.equal(git('--git-dir=remote.git', 'rev-parse', 'refs/heads/main'), base);
    assert.equal(git('--git-dir=remote.git', 'rev-parse', 'refs/heads/preview/probe'), next);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepts source files and rejects workflow paths and duplicates', () => {
  const file = { path: 'src/report.ts', content: '' };
  assert.equal(revisionFiles.safeParse([file]).success, true);
  assert.equal(revisionFiles.safeParse([file, file]).success, false);
  assert.equal(revisionFiles.safeParse([{ ...file, path: 'src/../.gitea/workflows/tools.yml' }]).success, false);
});
