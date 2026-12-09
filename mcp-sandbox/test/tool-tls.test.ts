import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readToolTlsConfig, toolTlsHost } from '../../infra/deployer/tool-tls.ts';

test('TLS включается только для HTTPS с настроенным SSH', () => {
  assert.equal(readToolTlsConfig({ SANDBOX_SCHEME: 'http' }).enabled, false);
  assert.equal(readToolTlsConfig({ SANDBOX_SCHEME: 'https' }).enabled, false);
  const config = readToolTlsConfig({ SANDBOX_SCHEME: 'https', SANDBOX_DOMAIN: 'sandbox.example.com',
    SANDBOX_TLS_SSH_TARGET: 'deploy@192.0.2.10', SANDBOX_TLS_SSH_KEY: '/run/key' });
  assert.equal(config.enabled, true);
});

test('сертификат заказывается только для штатных прода и превью', () => {
  assert.equal(toolTlsHost('platform/bpm-board', 'main', 'sandbox.example.com'), 'bpm-board.sandbox.example.com');
  assert.equal(toolTlsHost('platform/bpm-board', 'preview/bpm-board', 'sandbox.example.com'),
    'bpm-board--preview.sandbox.example.com');
  assert.equal(toolTlsHost('platform/bpm-board', 'feature/test', 'sandbox.example.com'), null);
  assert.equal(toolTlsHost('other/bpm-board', 'main', 'sandbox.example.com'), null);
  assert.equal(toolTlsHost('platform/internal-tools', 'main', 'sandbox.example.com'), null);
  assert.equal(toolTlsHost('platform/BPM', 'main', 'sandbox.example.com'), null);
  assert.equal(toolTlsHost('platform/bpm-board', 'main', 'example.com.evil'), 'bpm-board.example.com.evil');
});
