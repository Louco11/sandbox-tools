/**
 * Публикация каркаса в npm-registry Gitea — для standalone-репозиториев тулов.
 * Вызывает деплоер после обработки main; вручную: node infra/deployer/publish-packages.ts (cwd — корень монорепо).
 *
 * Версия общая для всех пакетов и детерминированная: 0.1.0-<дерево packages>.<дерево registry>.
 * Пока содержимое не менялось, версия уже опубликована — выходим без работы. Изменились пакеты или
 * реестр — новая версия уходит тегом latest; тулы фиксируют точную версию своим package-lock.json.
 *
 * В монорепо пакеты остаются dev-ориентированными (сырые .ts через workspaces); перед публикацией
 * package.json переписывается на собранный dist — только в рабочей копии деплоера, не в git.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = process.env.WORK_DIR ?? resolve(import.meta.dirname, '..', '..');
const GITEA_URL = process.env.GITEA_URL ?? 'http://gitea:3000';
const NPM_REGISTRY = process.env.NPM_REGISTRY_URL ?? `${GITEA_URL}/api/packages/platform/npm`;
const AUTH = Buffer.from(`${process.env.GITEA_DEPLOYER_USER}:${process.env.GITEA_DEPLOYER_PASSWORD}`).toString('base64');
const PACKAGES = ['registry', 'manifest', 'sdk', 'ui-kit'] as const; // порядок = порядок публикации (зависимости раньше)

function run(cmd: string, args: string[], cwd = ROOT, extraEnv: Record<string, string> = {}): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', ...extraEnv } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}:\n${r.stdout ?? ''}${r.stderr ?? ''}`.slice(-4000));
  return (r.stdout ?? '').trim();
}

/** Деревья packages/ и registry/ из HEAD: одна и та же версия для одного и того же содержимого. */
function contentVersion(): string {
  const pkgTree = run('git', ['rev-parse', 'HEAD:packages']).slice(0, 8);
  const regTree = run('git', ['rev-parse', 'HEAD:registry']).slice(0, 8);
  return `0.1.0-${pkgTree}.${regTree}`;
}

async function alreadyPublished(version: string): Promise<boolean> {
  const res = await fetch(`${NPM_REGISTRY}/@sandbox%2fsdk`, { headers: { Authorization: `Basic ${AUTH}` } });
  if (res.status === 404) return false; // пакета ещё нет в registry — публикуем
  if (!res.ok) throw new Error(`npm-registry Gitea: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 500));
  const packument = (await res.json()) as { versions?: Record<string, unknown> };
  return !!packument.versions?.[version];
}

async function main(): Promise<void> {
  // Прошлый запуск мог переписать package.json под публикацию — начинаем с чистого дерева коммита.
  run('git', ['restore', '.']);
  const version = contentVersion();
  if (await alreadyPublished(version)) {
    console.log(`пакеты каркаса ${version} уже опубликованы — пропуск`);
    return;
  }
  console.log(`пакеты каркаса: версия ${version}`);

  // Полная установка монорепо: tsc и все типы зависимостей для сборки declarations.
  // Кэш npm — на томе состояния деплоера, чтобы повторные публикации были быстрыми.
  const cache = process.env.NPM_CACHE_DIR;
  run('npm', ['ci', '--no-audit', '--no-fund', ...(cache ? ['--cache', cache] : [])]);

  for (const p of ['sdk', 'ui-kit', 'manifest']) {
    run('npx', ['tsc', '-p', `packages/${p}/tsconfig.build.json`]);
    console.log(`  собран @sandbox/${p} → packages/${p}/dist`);
  }
  copyFileSync(join(ROOT, 'registry', 'sources.yaml'), join(ROOT, 'packages', 'registry', 'sources.yaml'));
  copyFileSync(join(ROOT, 'registry', 'directory.yaml'), join(ROOT, 'packages', 'registry', 'directory.yaml'));

  for (const p of PACKAGES) {
    const file = join(ROOT, 'packages', p, 'package.json');
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & {
      name: string;
      version: string;
      description?: string;
      dependencies?: Record<string, string>;
    };
    pkg.version = version;
    delete pkg.private;
    if (p !== 'registry') {
      pkg.types = './dist/index.d.ts';
      pkg.exports = { '.': { types: './dist/index.d.ts', default: './dist/index.js' } };
      pkg.files = ['dist'];
    }
    if (p === 'manifest') {
      pkg.bin = { 'sandbox-manifest': './dist/cli.js' };
      pkg.dependencies!['@sandbox/registry'] = version;
    }
    if (p === 'sdk') pkg.dependencies!['@sandbox/manifest'] = version;
    writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');

    await publishNpm(pkg, join(ROOT, 'packages', p));
    console.log(`  опубликован @sandbox/${p}@${version}`);
  }
  console.log(`пакеты каркаса ${version}: готово`);
}

/**
 * Публикация прямым PUT по npm-протоколу, без `npm publish`: CLI в workspaces-окружении
 * деплоера капризен к конфигу авторизации, а сырой API Gitea с той же учёткой работает.
 * Тарболл и контрольные суммы — штатный `npm pack`.
 */
async function publishNpm(pkg: Record<string, unknown> & { name: string; version: string; description?: string }, dir: string): Promise<void> {
  const out = mkdtempSync(join(tmpdir(), 'sandbox-pack-'));
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', out], dir)) as {
    filename: string; shasum: string; integrity: string;
  }[];
  const { filename, shasum, integrity } = packed[0]!;
  const tarball = readFileSync(join(out, filename));
  const name = pkg.name;
  const manifest = {
    ...pkg,
    _id: `${name}@${pkg.version}`,
    dist: { shasum, integrity, tarball: `${NPM_REGISTRY}/${name}/-/${filename}` },
  };
  const res = await fetch(`${NPM_REGISTRY}/${name.replace('/', '%2f')}`, {
    method: 'PUT',
    headers: { Authorization: `Basic ${AUTH}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      _id: name,
      name,
      description: pkg.description ?? '',
      'dist-tags': { latest: pkg.version },
      versions: { [pkg.version]: manifest },
      _attachments: {
        [filename]: { content_type: 'application/octet-stream', data: tarball.toString('base64'), length: tarball.length },
      },
    }),
  });
  if (!res.ok) throw new Error(`npm publish ${name}: ${res.status} ${(await res.text()).slice(0, 500)}`);
}

main().catch((e: Error) => {
  console.error(`✗ публикация пакетов: ${e.message}`);
  process.exit(1);
});
