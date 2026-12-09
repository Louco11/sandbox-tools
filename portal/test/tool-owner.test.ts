import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMe } from '../src/pages/me.ts';
import { renderTool } from '../src/pages/tool.ts';
import type { GatewayTool, Manifest, Registry, ToolAccess, ToolMeta } from '../src/data.ts';

const manifest = (owner: string, draft?: boolean): Manifest => ({
  owner, draft, ttl_days: 30, sources: [], writes: [], started_at: null,
});
const instance = (name: string, owner: string): GatewayTool => ({
  name, owner, expires_at: '2027-01-01T00:00:00Z', revoked_at: null, auto_extend_until: null,
  last_human_at: null, idle_notified_at: null, sources: [], writes: [], owners: [owner], owner_note: null,
});
const meta: ToolMeta = {
  name: 'bpm-board', instance: 'bpm-board', title: 'BPM', description: 'Редактор бизнес-процессов',
  owner: 'ivan.petrov', ui: ['web'], sources: [], writes: [], actions: [],
};

test('кабинет показывает инструменты владельца до появления инстанса и по группе-владельцу', () => {
  const html = renderMe({
    actor: 'ivan.petrov', groups: ['sandbox-developers'], keys: [], graceHours: 24, tools: [],
    manifests: new Map([
      ['main-board', manifest('ivan.petrov')],
      ['preview-board', manifest('ivan.petrov', true)],
      ['team-board', manifest('sandbox-developers')],
      ['other-board', manifest('other.user')],
    ]),
    fresh: null, notice: null, problem: null,
  });
  for (const name of ['main-board', 'preview-board', 'team-board']) assert.match(html, new RegExp(`/tools/${name}`));
  assert.doesNotMatch(html, /\/tools\/other-board/);
});

test('страница инструмента берёт владельца из манифеста и сохраняет описание', () => {
  const html = renderTool({
    name: 'bpm-board', t: undefined, m: manifest('ivan.petrov'), meta, registry: null,
    previews: [], branches: [], activity: new Error('нет активности'), last: new Error('нет событий'), deploy: null,
    access: null, accessGroups: [], mayManage: false, allowed: false, requests: [], myRequest: null,
    actor: 'other.user', notice: null, problem: null, errors: [],
  });
  assert.match(html, /владелец<\/b>ivan.petrov/);
  assert.match(html, /Редактор бизнес-процессов/);
  assert.doesNotMatch(html, /описание появится/);
});

test('для превью без прода владельцем не становится прочерк', () => {
  const html = renderTool({
    name: 'bpm-board', t: undefined, m: undefined, meta: null, registry: null,
    previews: [instance('bpm-board--preview', 'ivan.petrov')], branches: [],
    activity: new Error('нет активности'), last: new Error('нет событий'), deploy: null,
    access: null, accessGroups: [], mayManage: false, allowed: false, requests: [], myRequest: null,
    actor: 'other.user', notice: null, problem: null, errors: [],
  });
  assert.match(html, /владелец<\/b>ivan.petrov/);
  assert.match(html, /Доступно превью инструмента/);
});

const ownerAccess: ToolAccess = {
  tool: 'bpm-board', groups: [], people: [], agents: true, updated_at: null, updated_by: null,
};

function ownerPage(accessGroups: { name: string; title: string }[], registry: Registry | null = null, sources: string[] = []) {
  return renderTool({
    name: 'bpm-board', t: { ...instance('bpm-board', 'ivan.petrov'), sources }, m: manifest('ivan.petrov'), meta, registry,
    previews: [], branches: [], activity: new Error('нет активности'), last: new Error('нет событий'), deploy: null,
    access: ownerAccess, accessGroups, mayManage: true, allowed: true, requests: [], myRequest: null,
    actor: 'ivan.petrov', notice: null, problem: null, errors: [],
  });
}

test('владелец выбирает существующую группу и может открыть тул всей песочнице', () => {
  const html = ownerPage([{ name: 'support-team', title: 'Поддержка' }]);
  assert.match(html, /<select[^>]*name="add"/);
  assert.match(html, /<option value="support-team">Поддержка · support-team<\/option>/);
  assert.match(html, /Без групп и исключений тул доступен только владельцу/);
  assert.match(html, /Открыть всей песочнице/);
  assert.match(html, /name="add" value="sandbox-everyone"/);
});

test('ограничения источника скрывают неподходящие группы и общий доступ', () => {
  const registry: Registry = {
    loaded_at: '2026-12-09T12:00:00Z', reload_error: null,
    sources: {
      'tasks-readonly': {
        title: 'Задачи', owner: 'ivan.petrov', approved_by: 'admin.user', approved_at: '2026-12-09',
        allowed_groups: ['support-team'], datasets: {},
      },
    },
    writes: {},
  };
  const html = ownerPage([
    { name: 'support-team', title: 'Поддержка' },
    { name: 'sales-team', title: 'Продажи' },
  ], registry, ['tasks-readonly']);
  assert.match(html, /value="support-team"/);
  assert.doesNotMatch(html, /value="sales-team"/);
  assert.doesNotMatch(html, /Открыть всей песочнице/);
});

test('тул подключается как удалённый MCP без локального репозитория и моста', () => {
  const html = ownerPage([]);
  assert.match(html, /claude mcp add --transport http sandbox-bpm-board/);
  assert.match(html, /Authorization: Bearer &#60;личный ключ MCP&#62;/);
  assert.match(html, /Тул уже запущен в песочнице/);
  assert.doesNotMatch(html, /mcp-bridge|путь к репозиторию|bin\/sandbox-mcp|command.*node/);
});

test('кабинет выдаёт настройки прямого MCP-подключения с новым ключом', () => {
  const html = renderMe({
    actor: 'ivan.petrov', groups: ['sandbox-developers'], keys: [], graceHours: 24, tools: [], manifests: new Map(),
    fresh: { key: 'sbx_test_key', name: 'Тест', replaced: null }, notice: null, problem: null,
  });
  assert.match(html, /bearer_token_env_var/);
  assert.match(html, /claude mcp add --transport http sandbox/);
  assert.match(html, /Authorization: Bearer sbx_test_key/);
  assert.match(html, /Remote MCP \/ Streamable HTTP/);
  assert.doesNotMatch(html, /mcp-bridge|путь к репозиторию|command.*node/);
});
