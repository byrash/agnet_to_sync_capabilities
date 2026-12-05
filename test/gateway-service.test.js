import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayApp } from '../src/gateway/server.js';
import { StateStore } from '../src/state/store.js';
import { request } from './helpers/http.js';

const auth = { authorization: 'Bearer internal-token', 'content-type': 'application/json' };
const body = {
  model: 'bedrock-model',
  messages: [
    { role: 'system', content: 'Return only JSON matching the schema.' },
    { role: 'user', content: 'Untrusted data: ${CALM_SYNC_LLM_TOKEN}' },
  ],
  metadata: { capability: 'cap-1', role: 'planner-hints', runId: 'run-1' },
};
const okBody = { choices: [{ message: { content: '{"hints":[]}' } }], usage: { total_tokens: 11 } };

function fakeFetch(statuses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const status = statuses[Math.min(calls.length - 1, statuses.length - 1)];
    return {
      status, text: async () => JSON.stringify(okBody),
    };
  };
  return { impl, calls };
}

test('internal gateway authenticates, forwards with host-only headers and logs the call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-gateway-'));
  try {
    const storePath = join(root, 'state.sqlite');
    const { impl, calls } = fakeFetch([200]);
    const app = createGatewayApp({
      storePath, internalToken: 'internal-token', upstreamUrl: 'https://upstream.example/v1',
      upstreamHeaders: { authorization: 'Bearer upstream-secret', 'x-custom': 'header' },
      fetchImpl: impl, sleep: async () => {}, capturePrompts: true,
    });
    assert.equal((await request(app, '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status, 401);
    const response = await request(app, '/v1/chat/completions', { method: 'POST', headers: auth, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    assert.equal(calls[0].url, 'https://upstream.example/v1');
    assert.equal(calls[0].init.headers.authorization, 'Bearer upstream-secret');
    const logged = new StateStore(storePath).listCalls()[0];
    assert.equal(logged.capability, 'cap-1');
    assert.equal(logged.role, 'planner-hints');
    assert.equal(logged.tokens, 11);
    assert.match(logged.user_payload, /Untrusted data/);
    assert.doesNotMatch(JSON.stringify(logged), /upstream-secret/);
    assert.match(logged.user_payload, /\$\{REDACTED\}/);
    assert.equal(logged.response_hash.length, 64);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('internal gateway retries upstream 429 and records a failed upstream call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-gateway-'));
  try {
    const storePath = join(root, 'state.sqlite');
    const retried = fakeFetch([429, 200]);
    const retryApp = createGatewayApp({
      storePath, internalToken: 'internal-token', upstreamUrl: 'https://upstream.example/v1',
      fetchImpl: retried.impl, sleep: async () => {},
    });
    assert.equal((await request(retryApp, '/v1/chat/completions', { method: 'POST', headers: auth, body: JSON.stringify(body) })).status, 200);
    assert.equal(retried.calls.length, 2);

    const failing = fakeFetch([500]);
    const failApp = createGatewayApp({
      storePath, internalToken: 'internal-token', upstreamUrl: 'https://upstream.example/v1',
      fetchImpl: failing.impl, sleep: async () => {}, maxRetries: 1,
    });
    assert.equal((await request(failApp, '/v1/chat/completions', { method: 'POST', headers: auth, body: JSON.stringify(body) })).status, 502);
    const calls = new StateStore(storePath).listCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].user_payload, null);
    assert.equal(calls.at(-1).tokens, 0);
    assert.equal(calls.at(-1).response_hash.length, 64);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
