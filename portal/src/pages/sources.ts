/**
 * /sources и /sources/<id> — источники, права записи и инструменты, которые их используют.
 * Администратор создаёт источник по шаблону или удаляет его через ветку и PR; портал не меняет main напрямую.
 */
import { sourceTools, type GatewayTool, type Manifest, type Registry, type SourceToolUsage } from '../data.ts';
import { badge, esc, layout } from '../html.ts';

const SENS: Record<string, string> = { public: 'ok', internal: 'info', confidential: 'warn', personal: 'bad' };
const SENS_RU: Record<string, string> = { public: 'публичное', internal: 'внутреннее', confidential: 'конфиденциальное', personal: 'персональное' };
const sens = (s: string) => badge(SENS[s] ?? 'info', SENS_RU[s] ?? s);

type Common = {
  actor: string | null; errors: Error[]; registry: Registry | null; gw: GatewayTool[]; main: Map<string, Manifest>;
  admin: boolean; notice: string | null; problem: string | null;
};
function writesOf(r: Registry, source: string) {
  return Object.entries(r.writes).filter(([, w]) => w.source === source);
}

function usageLines(users: SourceToolUsage[]): string {
  if (!users.length) return '<span class="sx-muted">не используется</span>';
  return users.map((u) => {
    const states = [u.inMain ? 'main' : '', u.prod ? 'прод' : '', u.previews.length ? `превью: ${u.previews.join(', ')}` : ''].filter(Boolean);
    return `<div><a href="/tools/${esc(u.name)}">${esc(u.name)}</a> <span class="sx-muted">${esc(states.join(' · '))}</span></div>`;
  }).join('');
}

function createForm(actor: string | null): string {
  return `<details class="sx-card pt-tool"><summary><b>Создать источник по шаблону</b></summary>
    <p class="sx-muted">Будут созданы ветка и PR с кодом коннектора, записью в реестре и обновлением package-lock.json. Секреты через браузер не передаются.</p>
    <form method="post" action="/sources/create">
      <div class="pt-actions">
        <input class="pt-search" name="name" placeholder="имя коннектора: crm" pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*" minlength="3" maxlength="40" required>
        <input class="pt-search" name="title" placeholder="название для людей" minlength="3" maxlength="200" required>
        <input class="pt-search" name="owner" placeholder="владелец данных" value="${esc(actor ?? '')}" required>
        <select class="pt-search" name="kind" aria-label="Шаблон коннектора">
          <option value="sql">SQL — база данных</option><option value="api">HTTP API</option><option value="mcp">MCP-сервер</option>
        </select>
        <button class="sx-btn primary">Создать черновик и PR</button>
      </div>
    </form>
    <p class="sx-muted">Перед мержем: настроить наборы и записи, пройти validate_connector, добавить сервис, сеть и токен. Демо-право записи в основной реестр не попадает.</p>
  </details>`;
}

function deleteForm(source: string, users: SourceToolUsage[], writes: number): string {
  if (users.length) return `<button class="sx-btn pt-del" disabled title="Сначала уберите источник из: ${esc(users.map((u) => u.name).join(', '))}">Удалить</button>`;
  const question = `Создать PR на удаление источника ${source} и его прав записи (${writes})? Код коннектора и данные системы останутся.`;
  return `<form method="post" action="/sources/delete" class="pt-inline" onsubmit="return confirm(${esc(JSON.stringify(question))})">
    <input type="hidden" name="source" value="${esc(source)}"><button class="sx-btn pt-del">Удалить через PR</button></form>`;
}

export function renderSources(p: Common): string {
  const r = p.registry;
  const cards = r ? Object.entries(r.sources).map(([id, s]) => {
    const users = sourceTools(id, p.gw, p.main);
    const w = writesOf(r, id);
    const levels = [...new Set(Object.values(s.datasets).flatMap((d) => Object.values(d.fields)))];
    return `<div class="sx-card pt-tool"><div class="pt-head"><h2><a href="/sources/${esc(id)}">${esc(s.title)}</a></h2>${p.admin ? deleteForm(id, users, w.length) : ''}</div>
      <div class="sx-muted"><code>${esc(id)}</code> · владелец ${esc(s.owner)} · одобрил ${esc(s.approved_by)} ${esc(s.approved_at)}</div>
      <div class="pt-meta">${Object.keys(s.datasets).map((d) => badge('info', d, 'набор данных')).join('')}</div>
      <div class="pt-meta">${levels.map(sens).join('')}</div>
      <div class="sx-muted">${w.length ? `права записи: ${w.length}` : 'только чтение'} · инструментов: ${users.length}</div>
      <div class="pt-sec"><b>В каких инструментах используется</b>${usageLines(users)}</div>
    </div>`;
  }).join('') : '';
  return layout({
    title: 'Источники данных', active: 'sources', actor: p.actor, errors: p.errors, notice: p.notice, problem: p.problem,
    lead: 'К каким данным у инструментов есть доступ. Изменения администратора оформляются веткой и PR в реестр.',
    body: `${p.admin ? createForm(p.actor) : ''}${r?.reload_error ? `<div class="sx-error">реестр не перечитан, действует прежний: ${esc(r.reload_error)}</div>` : ''}
<div class="pt-grid">${cards || '<div class="sx-card sx-empty">реестр недоступен или источников пока нет</div>'}</div>`,
  });
}

export function renderSource(p: Common & { id: string }): string {
  const s = p.registry?.sources[p.id];
  if (!p.registry || !s) {
    return layout({
      title: p.id, active: 'sources', actor: p.actor, errors: p.errors, notice: p.notice, problem: p.problem,
      body: '<div class="sx-card sx-empty">такого источника в реестре нет</div>',
    });
  }
  // Кому видны чувствительные поля и чьи строки — решение хранителя данных; показываем рядом с полями.
  const fieldGroups = s.field_groups ?? {};
  const whoSees = (lvl: string) => {
    const groups = fieldGroups[lvl];
    return groups?.length ? ` <span class="sx-muted">— только ${esc(groups.join(', '))}</span>` : '';
  };
  const datasets = Object.entries(s.datasets).map(([name, d]) => {
    const rf = d.row_filter;
    return `<div class="sx-card pt-tool"><div class="pt-head"><h2>${esc(name)}</h2><span class="sx-muted">${esc(d.description)}</span></div>
    <table class="pt-table"><tr><th>поле</th><th>чувствительность</th></tr>${Object.entries(d.fields).map(([f, lvl]) => `<tr><td><code>${esc(f)}</code></td><td>${sens(lvl)}${whoSees(lvl)}</td></tr>`).join('')}</table>
    ${rf ? `<div class="pt-sec"><b>Кто какие строки видит</b>
      <div>по полю <code>${esc(rf.field)}</code>: ${Object.entries(rf.by_group).map(([g, v]) => `${badge('info', g)} <span class="sx-muted">${esc(v.join(', '))}</span>`).join(' · ')}</div>
      ${rf.unrestricted_groups.length ? `<div class="sx-muted">без ограничения: ${esc(rf.unrestricted_groups.join(', '))}</div>` : ''}</div>` : ''}</div>`;
  }).join('');
  const writes = writesOf(p.registry, p.id).map(([id, w]) => `<div class="sx-card pt-tool"><div class="pt-head"><h2>${esc(w.title)}</h2>${w.confirm ? badge('warn', 'важное — с подтверждением') : badge('ok', 'сразу из интерфейса')}</div>
    <div class="sx-muted"><code>${esc(id)}</code> · одобрил ${esc(w.approved_by)} ${esc(w.approved_at)}</div>
    <table class="pt-table"><tr><th>параметр</th><th>тип</th><th></th></tr>${Object.entries(w.params).map(([k, v]) => `<tr><td><code>${esc(k)}</code>${v.required ? '' : ' <span class="sx-muted">необяз.</span>'}</td><td>${esc(v.values ? v.values.join(' | ') : v.type)}</td><td class="sx-muted">${esc(v.description ?? '')}</td></tr>`).join('')}</table></div>`).join('');
  const users = sourceTools(p.id, p.gw, p.main);
  return layout({
    title: s.title, active: 'sources', actor: p.actor, errors: p.errors, notice: p.notice, problem: p.problem,
    lead: `${p.id} · владелец ${s.owner} · одобрил ${s.approved_by} ${s.approved_at}`
      + `${s.allowed_groups?.length ? ` · открыт группам: ${s.allowed_groups.join(', ')}` : ''}`,
    body: `${p.admin ? `<div class="pt-actions">${deleteForm(p.id, users, writesOf(p.registry, p.id).length)}</div>` : ''}
<h2>Наборы данных</h2><div class="pt-grid">${datasets}</div>
<h2>Права записи</h2><div class="pt-grid">${writes || '<div class="sx-card sx-empty">только чтение</div>'}</div>
<h2>Инструменты, которые используют источник</h2><div class="sx-card pt-tool">${usageLines(users)}</div>`,
  });
}
