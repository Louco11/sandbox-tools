import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let builtVersion = '';

// Materialize only the published framework packages. Jobs receive an image containing the four verified archives.
export async function syncFrameworkPackages(root: string, registry: string, authorization: string) {
  const request = async (url: string) => {
    const response = await fetch(url, { headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`registry HTTP ${response.status}`);
    return response;
  };
  const metadata = async (name: string) => (await request(`${registry}/@sandbox%2f${name}`)).json();
  const sdk = await metadata('sdk');
  const version = sdk['dist-tags'].latest;
  if (!/^0\.1\.0-[a-f0-9]+\.[a-f0-9]+$/.test(version)) throw new Error('Unexpected framework version');
  mkdirSync(root, { recursive: true });
  const dir = join(root, version);
  const current = join(root, 'current');
  if (builtVersion === version && existsSync(current) && readlinkSync(current) === version) return;
  const tmp = mkdtempSync(join(root, '.update-'));
  try {
    if (!existsSync(dir)) {
      for (const name of ['registry', 'manifest', 'sdk', 'ui-kit']) {
        const info = name === 'sdk' ? sdk : await metadata(name);
        const dist = info.versions[version]?.dist;
        if (!dist) throw new Error(`Missing @sandbox/${name}@${version}`);
        const path = new URL(dist.tarball).pathname;
        const origin = new URL(registry).origin;
        if (!path.startsWith(new URL(registry).pathname + '/')) throw new Error('Unexpected tarball path');
        const bytes = Buffer.from(await (await request(origin + path)).arrayBuffer());
        if (createHash('sha1').update(bytes).digest('hex') !== dist.shasum) throw new Error('Tarball checksum mismatch');
        writeFileSync(join(tmp, name + '.tgz'), bytes);
      }
      renameSync(tmp, dir);
    }
    if (builtVersion !== version) {
      execFileSync('docker', ['build', '-q', '--network=none', '-t', 'sandbox-tool-ci:latest', '-f', '-', dir], {
        input: 'FROM sandbox-ci:latest\nCOPY *.tgz /framework-packages/current/\n',
        stdio: ['pipe', 'ignore', 'inherit'],
      });
      builtVersion = version;
    }
    const link = join(root, '.current-' + process.pid);
    rmSync(link, { force: true });
    symlinkSync(version, link);
    renameSync(link, current);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
