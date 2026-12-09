import { stripVTControlCharacters } from 'node:util';

export interface ActionTask {
  id: number;
  name: string;
  workflow_id: string;
  run_number: number;
  head_sha: string;
  head_branch: string;
  status: string;
  url: string;
}

export async function findPipeline(read: (page: number) => Promise<ActionTask[]>, branch: string, sha?: string) {
  let previous: number | undefined;
  for (let page = 1; ; page++) {
    const tasks = await read(page);
    if (!tasks.length || tasks[0]?.id === previous) return undefined;
    const match = tasks.find(t => t.head_branch === branch && (!sha || t.head_sha === sha)
      && t.name === 'pipeline' && t.workflow_id === 'tools.yml');
    if (match) return match;
    previous = tasks[0]?.id;
  }
}

export function runUrl(task: ActionTask, origin: string, repo: string) {
  const path = '/' + repo + '/actions/runs/' + task.run_number;
  const url = new URL(task.url || path, origin);
  return new URL(url.pathname === path ? url.pathname : path, origin).href;
}

export interface Diagnostic {
  step?: string;
  reason: string;
  log_available: boolean;
  log?: string;
  diagnostics?: string;
  job_id?: number;
  run_number?: number;
  task_id?: number;
}

export function unavailable(status?: number): Diagnostic {
  const reason = status === 401 || status === 403 ? 'Нет прав на чтение журнала Gitea.'
    : status === 410 ? 'Журнал удалён.'
    : status === 404 ? 'Gitea вернула HTTP 404. Журнал или метаданные джобы недоступны.'
    : status === 202 || status === 204 ? 'Журнал ещё не готов.'
    : status ? 'API диагностики вернул HTTP ' + status + '.' : 'Сервис диагностики недоступен.';
  return { reason, log_available: false };
}

export function redact(line: string) {
  return line
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[скрыто]@')
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, '$1?[скрыто]')
    .replace(/\b(?:Basic|Bearer)\s+[^\s'"]+/gi, '[скрыто]')
    .replace(/((?:[\w.-]*(?:token|password|secret|api[_-]?key)|authorization|_auth)["']?\s*[:=]\s*).*/gi, '$1[скрыто]')
    .replace(/\b(?:sbx_|npm_|gh[pousr]_|github_pat_|gitea_|glpat-)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b[\da-f]{40,}\b/gi, '[скрыто]')
    .slice(0, 360);
}

export function diagnoseLog(raw: string, step?: string): Diagnostic {
  const lines = stripVTControlCharacters(raw)
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/g, '[скрыто]')
    .split(/\r?\n/).map(line => line.replace(/^\S+Z\s+/, '').trim())
    .filter(line => !/^(?:[:+]|.*\[command\]|.*(?:HostConfig|container.Config) (?:from|==>))/.test(line));
  if (!raw.trim()) return { step, reason: 'Журнал пуст или ещё не готов.', log_available: false };
  const evidence = [...new Set(lines.filter(line => /(?:^npm (?:ERR!|error) |error TS\d+|^fatal:|^Error:|^error:|failed to |command not found|permission denied|AssertionError|SyntaxError|TypeError|ERR_MODULE_NOT_FOUND|ERROR:|✗|не допустил|не поднялся|не удалось|ENOENT|EACCES)/i.test(line))
    .filter(line => !/complete log|npm (?:ERR!|error) (?:A complete|Log files)|^\s*at /.test(line))
    .map(redact))].slice(0, 12);
  const stage = step ?? lines.find(line => line.includes('Failure - '))?.split('Failure - ').pop()?.replace(/^Main /, '');
  const failedStep = stage ? redact(stage) : undefined;
  if (!evidence.length) {
    return { step: failedStep, reason: 'В журнале нет строк с причиной сбоя.', log_available: false };
  }
  const reason = evidence.some(l => /\bE401\b/.test(l))
    ? 'npm E401 — реестр отклонил запрос зависимостей.'
    : evidence.find(l => /TS\d+|ENOENT:|EACCES:|^fatal:|ERROR:|^Error:|✗/i.test(l)) ?? evidence[0]!;
  return { step: failedStep, reason, log: evidence.join('\n'), log_available: true };
}
