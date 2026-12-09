import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMe } from '../src/pages/me.ts';
import { renderTool } from '../src/pages/tool.ts';
import type { GatewayTool, Manifest, ToolMeta } from '../src/data.ts';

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
    access: null, mayManage: false, allowed: false, requests: [], myRequest: null,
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
    access: null, mayManage: false, allowed: false, requests: [], myRequest: null,
    actor: 'other.user', notice: null, problem: null, errors: [],
  });
  assert.match(html, /владелец<\/b>ivan.petrov/);
  assert.match(html, /Доступно превью инструмента/);
});
