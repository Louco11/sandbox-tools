import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const pathPattern = /^(?:tool\.yaml|(?:src|ui)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+)$/;
export const revisionFiles = z.array(z.object({
  path: z.string().max(250).regex(pathPattern),
  content: z.string().max(256_000),
})).min(1).max(64).refine(
  (files) => files.reduce((bytes, file) => bytes + Buffer.byteLength(file.content), 0) <= 512_000
    && new Set(files.map((file) => file.path)).size === files.length,
  'файлы должны иметь уникальные пути и занимать не больше 512 КБ',
);

interface Revision {
  url: string;
  branch: string;
  auth: string;
  actor: string;
  base: string;
  key: string;
  files: z.infer<typeof revisionFiles>;
  validate: (manifest: string) => void;
}

/** Работает с Git-объектами без checkout и запуска кода тула. Lease проверяет HEAD на стороне Gitea. */
export function submitRevision(input: Revision): string {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-revision-'));
  const ref = `refs/heads/${input.branch}`;
  function git(args: string[], stdin?: string, allowMissing = false): string {
    const result = spawnSync('git', args, {
      cwd: dir, input: stdin, encoding: 'utf8', timeout: 20_000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${input.auth}`,
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: '',
        GIT_CONFIG_KEY_2: 'core.hooksPath',
        GIT_CONFIG_VALUE_2: '/dev/null',
        GIT_AUTHOR_NAME: input.actor,
        GIT_AUTHOR_EMAIL: `${input.actor}@sandbox.localhost`,
        GIT_COMMITTER_NAME: input.actor,
        GIT_COMMITTER_EMAIL: `${input.actor}@sandbox.localhost`,
      },
    });
    if (allowMissing && result.status === 1) return '';
    if (result.status !== 0) {
      if (args[0] === 'push') throw new Error('Gitea отклонила отправку. Проверьте права и текущую ревизию, затем повторите запрос.');
      throw new Error(`Не удалось выполнить git ${args[0]} для ревизии`);
    }
    return result.stdout.trimEnd();
  }

  try {
    git(['init', '--bare', '--quiet']);
    git(['fetch', '--quiet', '--no-tags', input.url, 'refs/heads/main:refs/heads/main', `refs/heads/*:refs/remotes/sandbox/*`]);
    const preview = git(['rev-parse', '--verify', '--quiet', `refs/remotes/sandbox/${input.branch}`], undefined, true);
    const base = preview || git(['rev-parse', 'refs/heads/main']);
    const files = [...input.files].sort((a, b) => a.path.localeCompare(b.path));
    const key = createHash('sha256').update(JSON.stringify([input.actor, input.key])).digest('hex');
    const digest = createHash('sha256').update(JSON.stringify([input.base, files])).digest('hex');

    if (preview) {
      const match = git(['log', '-1', '--fixed-strings', `--grep=Sandbox-Request: ${key}`, '--format=%H%n%B', preview]);
      if (match) {
        const [sha] = match.split('\n');
        if (!match.split('\n').includes(`Sandbox-Content: ${digest}`)) {
          throw new Error('ключ идемпотентности уже использован для другого запроса');
        }
        return sha!;
      }
    }
    if (input.base !== base) throw new Error(`Базовая ревизия устарела. Текущий base_sha: ${base}`);

    git(['read-tree', base]);
    const oldManifest = git(['ls-tree', '--name-only', base, '--', 'tool.yaml'])
      ? git(['show', `${base}:tool.yaml`])
      : '';
    const manifestFile = files.find((file) => file.path === 'tool.yaml');
    if (!manifestFile && !oldManifest) throw new Error('В первую ревизию включите tool.yaml');
    const marker = (oldManifest || git(['show', `${base}:tool.yaml.example`])).split('\n')[0]!;
    const submittedManifest = manifestFile?.content ?? oldManifest;
    const manifest = manifestFile && marker.startsWith('# начат:')
      ? `${marker}\n${submittedManifest.replace(/^# начат:[^\n]*\n?/, '')}`
      : submittedManifest;
    input.validate(manifest);
    for (const { path, content } of files) {
      const blob = git(['hash-object', '-w', '--stdin'], path === 'tool.yaml' ? manifest : content);
      git(['update-index', '--add', '--cacheinfo', '100644', blob, path]);
    }
    const tree = git(['write-tree']);
    const message = `Обновить превью тула\n\nSandbox-Request: ${key}\nSandbox-Content: ${digest}`;
    const sha = git(['commit-tree', tree, '-p', base, '-m', message]);
    git(['push', `--force-with-lease=${ref}:${preview}`, input.url, `${sha}:${ref}`]);
    return sha;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
