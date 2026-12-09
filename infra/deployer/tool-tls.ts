/** TLS на внешнем nginx: деплоер вызывает узкую удалённую команду после готовности тула. */
import { spawn } from 'node:child_process';

export type ToolTlsConfig = { enabled: false } | {
  enabled: true; domain: string; target: string; key: string; script: string;
};

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

export function readToolTlsConfig(env: NodeJS.ProcessEnv): ToolTlsConfig {
  const target = env.SANDBOX_TLS_SSH_TARGET?.trim() ?? '';
  const key = env.SANDBOX_TLS_SSH_KEY?.trim() ?? '';
  const domain = (env.SANDBOX_DOMAIN ?? 'tools.localhost').toLowerCase();
  if (env.SANDBOX_SCHEME !== 'https' || !target || !key) return { enabled: false };
  if (!DOMAIN.test(domain)) throw new Error('SANDBOX_DOMAIN: недопустимый домен для TLS');
  return { enabled: true, domain, target, key, script: env.SANDBOX_TLS_REMOTE_SCRIPT ?? '/usr/local/sbin/sandbox-tool-tls' };
}

/** Только штатные прод и preview/<тул>; произвольная ветка не может заказать сертификат на чужое имя. */
export function toolTlsHost(repo: string, branch: string, domain: string): string | null {
  if (repo === 'platform/internal-tools') return null;
  const tool = repo.match(/^platform\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/)?.[1];
  if (!tool || !DOMAIN.test(domain)) return null;
  const instance = branch === 'main' ? tool : branch === `preview/${tool}` ? `${tool}--preview` : null;
  if (!instance) return null;
  const host = `${instance}.${domain}`;
  return host.length <= 253 && host.split('.').every((label) => LABEL.test(label)) ? host : null;
}

export async function requestToolTls(config: Extract<ToolTlsConfig, { enabled: true }>, host: string): Promise<{ ok: boolean; output: string }> {
  const expected = `.${config.domain}`;
  const instance = host.endsWith(expected) ? host.slice(0, -expected.length) : '';
  const preview = instance.endsWith('--preview');
  const tool = preview ? instance.slice(0, -'--preview'.length) : instance;
  const expectedHost = toolTlsHost(`platform/${tool}`, preview ? `preview/${tool}` : 'main', config.domain);
  if (expectedHost !== host) return { ok: false, output: 'Имя не принадлежит штатному инструменту этого домена.' };
  const args = [
    '-i', config.key, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10', config.target, `sudo -n ${config.script} ${host}`,
  ];
  return new Promise((resolve) => {
    const child = spawn('ssh', args, { env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' }, timeout: 120_000 });
    let output = '';
    const append = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (error) => resolve({ ok: false, output: error.message }));
    child.on('close', (code, signal) => resolve({ ok: code === 0, output: output.trim() || `ssh: code=${code} signal=${signal}` }));
  });
}
