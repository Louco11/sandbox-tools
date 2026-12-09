export interface RevisionProgress {
  state: string;
  sha: string;
  ci?: string;
  status?: string;
  preview?: string;
  diagnostics?: string;
  log_available?: boolean;
  step?: string;
  reason?: string;
  log?: string;
  revision_state?: string;
}

export const FIRST_ISSUE_MARKER = '<!-- sandbox:first-version -->';

export interface FirstIssueDetails {
  number: number;
  body: string;
  state: string;
  pull_request?: unknown;
}

export async function findFirstIssue(read: (path: string) => Promise<FirstIssueDetails[] | null>) {
  for (let page = 1; ; page++) {
    const issues = await read(`/issues?state=all&type=issues&limit=50&page=${page}`);
    if (!Array.isArray(issues)) throw new Error('Gitea не вернула список задач');
    if (!issues.length) return undefined;
    const issue = issues.find((item) => !item.pull_request && item.body?.startsWith(FIRST_ISSUE_MARKER));
    if (issue) return issue;
  }
}

const pullMarker = (issue: number) => `<!-- sandbox:first-issue:${issue} -->`;

export function withFirstIssueReference(body: string, issue: number): string {
  return body.includes(pullMarker(issue)) ? body : `${body.trimEnd()}\n\nRefs #${issue}\n${pullMarker(issue)}`;
}

export interface IssuePull {
  body: string;
  merged: boolean;
  base: { ref: string; repo?: { full_name: string } };
  head?: { ref: string; sha?: string; repo?: { full_name: string } };
}

export function mergedFirstIssuePull(pull: IssuePull, repo: string, issue: number): boolean {
  return pull.merged === true && pull.base.ref === 'main' && pull.base.repo?.full_name === repo
    && !!pull.body?.includes(pullMarker(issue));
}

/** После мержа в main удаляем только исходную ветку того же репозитория, никогда main или ветку fork. */
export function mergedPullBranch(pull: IssuePull, repo: string, currentSha?: string): string | null {
  if (pull.merged !== true || pull.base.ref !== 'main' || pull.base.repo?.full_name !== repo) return null;
  const branch = pull.head?.ref;
  if (!branch || branch === 'main' || pull.head?.repo?.full_name !== repo) return null;
  if (currentSha !== undefined && pull.head?.sha !== currentSha) return null;
  return branch;
}

const START = '<!-- sandbox:revision-status:start -->';
const END = '<!-- sandbox:revision-status:end -->';

const labels: Record<string, string> = {
  waiting_ci: 'Ожидает CI',
  ci_failed: 'CI не пройден',
  waiting_deploy: 'Ожидает выкатку превью',
  deploy_failed: 'Выкатка превью не удалась',
  ready: 'Превью готово',
  expired: 'Срок действия превью истёк',
};

export function withRevisionProgress(body: string, commitUrl: string, progress: RevisionProgress): string {
  const lines = [START, '## Реализация', `- Ревизия: [\`${progress.sha}\`](${commitUrl})`,
    `- Статус: ${labels[progress.state] ?? progress.state}${progress.status ? ` (${progress.status})` : ''}`];
  if (progress.ci) lines.push(`- [Прогон CI](${progress.ci})`);
  if (progress.preview) lines.push(`- [Превью](${progress.preview})`);
  if (progress.diagnostics) lines.push(`- [Диагностика](${progress.diagnostics})`);
  const inline = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[<>\[\]@*_`]/g, c => '&#' + c.charCodeAt(0) + ';');
  if (progress.step) lines.push('- Этап: ' + inline(progress.step));
  if (progress.reason) {
    lines.push('- Причина: ' + inline(progress.reason));
    lines.push('- Через Sandbox Build MCP: `get_revision_status` с этим SHA и именем инструмента.');
  }
  if (progress.log_available === false) lines.push('- Лог пока недоступен.');
  lines.push(END);
  const start = body.indexOf(`\n${START}\n`);
  const end = body.indexOf(`\n${END}`, start + 1);
  const section = lines.join('\n');
  return start !== -1 && end !== -1
    ? `${body.slice(0, start + 1)}${section}${body.slice(end + END.length + 1)}`
    : `${body.trimEnd()}\n\n${section}`;
}
