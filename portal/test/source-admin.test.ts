import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { parseRegistry } from '@sandbox/manifest';
import { buildSourceCreation, buildSourceDeletion, type SourceKind } from '../src/source-admin.ts';
import { sourceTools, type GatewayTool, type Manifest } from '../src/data.ts';

const POLICY = `version: 1
policy:
  max_ttl_days: 90
  token_ttl_seconds: 900
  max_rows: 1000
  write_confirmation_ttl_seconds: 600
  idle_days: 30
  idle_grace_days: 7
`;
const EMPTY = `${POLICY}sources: {}\nwrites: {}\n`;
const LOCK = JSON.stringify({ name: 'internal-tools', lockfileVersion: 3, requires: true, packages: {} }, null, 2);

function creation(kind: SourceKind, title = 'CRM: клиенты и сделки') {
  return buildSourceCreation({
    input: { name: 'crm', title, owner: 'ivan.petrov', kind }, actor: 'admin.user',
    registryText: EMPTY, registrySha: 'reg-sha', lockText: LOCK, lockSha: 'lock-sha',
    now: new Date('2026-12-09T12:00:00Z'),
  });
}

for (const kind of ['sql', 'api', 'mcp'] as const) {
  test(`создание ${kind}: шаблон, реестр и npm workspace попадают в один PR`, () => {
    const change = creation(kind);
    assert.equal(change.source, 'crm-readonly');
    assert.equal(change.branch, 'source/create-crm');
    const registry = change.files.find((f) => f.path === 'registry/sources.yaml')!;
    assert.equal(registry.operation, 'update');
    assert.equal(registry.sha, 'reg-sha');
    const parsed = parseRegistry(registry.content);
    assert.equal(parsed.sources['crm-readonly']!.title, 'CRM: клиенты и сделки');
    assert.equal(parsed.sources['crm-readonly']!.approved_by, 'admin.user');
    assert.equal(parsed.sources['crm-readonly']!.approved_at, '2026-12-09');
    assert.equal(parsed.sources['crm-readonly']!.connector.token_env, 'CONNECTOR_CRM_TOKEN');
    assert.equal(Object.keys(parsed.writes).length, 0, 'демо-запись не одобряется вместе с источником');

    const draft = change.files.find((f) => f.path === 'connectors/crm/registry.draft.yaml')!;
    const draftData = parse(draft.content) as { sources: Record<string, { title: string }>; writes: Record<string, unknown> };
    assert.equal(draftData.sources['crm-readonly']!.title, 'CRM: клиенты и сделки');
    assert.ok(draftData.writes['crm.item:set_status'], 'демо-запись остаётся в черновике');

    const lock = JSON.parse(change.files.find((f) => f.path === 'package-lock.json')!.content) as {
      packages: Record<string, { resolved?: string; link?: boolean }>;
    };
    assert.ok(lock.packages['connectors/crm']);
    assert.deepEqual(lock.packages['node_modules/@sandbox/connector-crm'], { resolved: 'connectors/crm', link: true });
    assert.ok(change.files.some((f) => f.path === 'connectors/crm/package.json'));
    for (const file of change.files.filter((f) => f.path.startsWith('connectors/'))) {
      assert.ok(!file.content.includes('__NAME__'), `${file.path}: незаменённый placeholder`);
      assert.ok(!file.content.includes('__SOURCE__'), `${file.path}: незаменённый placeholder`);
    }
  });
}

test('создание отклоняет дубликат и невалидные поля', () => {
  const existing = EMPTY.replace('sources: {}', `sources:\n  crm-readonly:\n    title: CRM\n    owner: ivan.petrov\n    approved_by: admin.user\n    approved_at: '2026-12-09'\n    kind: connector\n    connector: { url: 'http://connector-crm:8080', token_env: CONNECTOR_CRM_TOKEN }\n    datasets: {}\n`);
  assert.throws(() => buildSourceCreation({
    input: { name: 'crm', title: 'CRM', owner: 'ivan.petrov', kind: 'api' }, actor: 'admin.user',
    registryText: existing, registrySha: 'reg', lockText: LOCK, lockSha: 'lock',
  }), /уже есть в main/);
  assert.throws(() => creation('external' as SourceKind), /Шаблон/);
  assert.throws(() => buildSourceCreation({
    input: { name: '../crm', title: 'CRM', owner: 'ivan.petrov', kind: 'api' }, actor: 'admin.user',
    registryText: EMPTY, registrySha: 'reg', lockText: LOCK, lockSha: 'lock',
  }), /Имя коннектора/);
});

test('удаление убирает источник и только его права записи', () => {
  const source = `  crm-readonly:\n    title: CRM\n    owner: ivan.petrov\n    approved_by: admin.user\n    approved_at: '2026-12-09'\n    kind: connector\n    connector: { url: 'http://connector-crm:8080', token_env: CONNECTOR_CRM_TOKEN }\n    datasets:\n      items:\n        description: Позиции\n        fields: { id: public }\n  other-readonly:\n    title: Другое\n    owner: ivan.petrov\n    approved_by: admin.user\n    approved_at: '2026-12-09'\n    kind: connector\n    connector: { url: 'http://connector-other:8080', token_env: CONNECTOR_OTHER_TOKEN }\n    datasets:\n      items:\n        description: Позиции\n        fields: { id: public }`;
  const text = `${POLICY}sources:\n${source}\nwrites:\n  crm.item:set_status:\n    title: Сменить статус\n    owner: ivan.petrov\n    approved_by: admin.user\n    approved_at: '2026-12-09'\n    source: crm-readonly\n    params: { item_id: { type: integer } }\n  other.item:create:\n    title: Создать\n    owner: ivan.petrov\n    approved_by: admin.user\n    approved_at: '2026-12-09'\n    source: other-readonly\n    params: {}\n`;
  const change = buildSourceDeletion({ source: 'crm-readonly', actor: 'admin.user', registryText: text, registrySha: 'reg' });
  assert.equal(change.branch, 'source/delete-crm-readonly');
  assert.equal(change.files.length, 1);
  const parsed = parseRegistry(change.files[0]!.content);
  assert.equal(parsed.sources['crm-readonly'], undefined);
  assert.ok(parsed.sources['other-readonly']);
  assert.equal(parsed.writes['crm.item:set_status'], undefined);
  assert.ok(parsed.writes['other.item:create']);
  assert.match(change.body, /Код коннектора и данные системы не удаляются/);
});

function tool(name: string, sources: string[], revoked = false): GatewayTool {
  return {
    name, owner: 'ivan.petrov', expires_at: '2027-01-01', revoked_at: revoked ? '2026-12-01' : null,
    auto_extend_until: null, last_human_at: null, idle_notified_at: null, sources, writes: [], owners: ['ivan.petrov'], owner_note: null,
  };
}

test('использование источника собирается из main, прода и превью без дублей', () => {
  const main = new Map<string, Manifest>([
    ['crm-board', { owner: 'ivan.petrov', ttl_days: 30, sources: ['crm-readonly'], writes: [], started_at: null }],
  ]);
  const usage = sourceTools('crm-readonly', [
    tool('crm-board', ['crm-readonly']), tool('crm-board--preview', ['crm-readonly']),
    tool('crm-import', ['crm-readonly']), tool('old-tool', ['crm-readonly'], true), tool('other', ['other-readonly']),
  ], main);
  assert.deepEqual(usage, [
    { name: 'crm-board', inMain: true, prod: true, previews: ['crm-board--preview'] },
    { name: 'crm-import', inMain: false, prod: true, previews: [] },
  ]);
});
