import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRegistry } from '@sandbox/manifest';
import { renderSources } from '../src/pages/sources.ts';
import type { GatewayTool, Manifest, Registry } from '../src/data.ts';

const registry: Registry = {
  ...parseRegistry(`version: 1
policy:
  max_ttl_days: 90
  token_ttl_seconds: 900
  max_rows: 1000
  write_confirmation_ttl_seconds: 600
sources:
  crm-readonly:
    title: CRM
    owner: ivan.petrov
    approved_by: admin.user
    approved_at: '2026-12-09'
    kind: connector
    connector: { url: 'http://connector-crm:8080', token_env: CONNECTOR_CRM_TOKEN }
    datasets:
      items:
        description: Позиции
        fields: { id: public }
  unused-readonly:
    title: Свободный источник
    owner: ivan.petrov
    approved_by: admin.user
    approved_at: '2026-12-09'
    kind: connector
    connector: { url: 'http://connector-unused:8080', token_env: CONNECTOR_UNUSED_TOKEN }
    datasets:
      items:
        description: Позиции
        fields: { id: public }
writes: {}
`),
  loaded_at: '2026-12-09T12:00:00Z', reload_error: null,
};
const main = new Map<string, Manifest>([
  ['crm-board', { owner: 'ivan.petrov', ttl_days: 30, sources: ['crm-readonly'], writes: [], started_at: null }],
]);
const gw: GatewayTool[] = [{
  name: 'crm-board', owner: 'ivan.petrov', expires_at: '2027-01-01', revoked_at: null,
  auto_extend_until: null, last_human_at: null, idle_notified_at: null, sources: ['crm-readonly'], writes: [],
  owners: ['ivan.petrov'], owner_note: null,
}];
const common = { registry, gw, main, actor: 'admin.user', errors: [], notice: null, problem: null };

test('администратор видит создание, инструменты источника и может удалять только неиспользуемый', () => {
  const html = renderSources({ ...common, admin: true });
  assert.match(html, /action="\/sources\/create"/);
  assert.match(html, /href="\/tools\/crm-board"/);
  assert.match(html, /main · прод/);
  const crmCard = html.split('crm-readonly</code>')[0]!;
  assert.match(crmCard, /Удалить<\/button>/);
  assert.match(crmCard, /disabled/);
  assert.match(html, /action="\/sources\/delete"/);
});

test('остальным страница источников доступна без административных форм', () => {
  const html = renderSources({ ...common, admin: false });
  assert.doesNotMatch(html, /action="\/sources\/create"/);
  assert.doesNotMatch(html, /action="\/sources\/delete"/);
  assert.match(html, /href="\/tools\/crm-board"/);
});
