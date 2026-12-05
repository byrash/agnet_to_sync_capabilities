import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state/store.js';
import { Trace } from '../src/observability.js';
import { createApp } from '../src/api/server.js';
import { request } from './helpers/http.js';
import { makeFixture } from './helpers/git-fixture.js';

const exampleProfile = new URL('../config/profile.example.json', import.meta.url).pathname;
const exampleManifest = new URL('../config/private-capabilities.example.json', import.meta.url).pathname;
const auth = {
  authorization: 'Bearer obs-token', origin: 'http://127.0.0.1:5179',
  'x-csrf-token': 'obs-token', 'content-type': 'application/json',
};

function setup(capturePrompts = false) {
  const fixture = makeFixture();
  const root = join(fixture.root, 'factory');
  mkdirSync(join(root, 'config'), { recursive: true });
  const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
  Object.assign(profile, {
    oss_path: fixture.origin, private_path: fixture.origin,
    cursor: fixture.baseSha, discovery_ref: 'refs/heads/feature',
    private_capabilities: exampleManifest,
    data_governance: { ...profile.data_governance, capture_prompts: capturePrompts },
  });
  const profilePath = join(root, 'config/profile.json');
  writeFileSync(profilePath, JSON.stringify(profile));
  const storePath = join(fixture.root, 'state.sqlite');
  const { app } = createApp({ root, profilePath, storePath, token: 'obs-token' });
  return { fixture, root, storePath, app };
}

test('spans and agent calls are durably recorded and filterable', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-obs-'));
  try {
    const path = join(root, 'state.sqlite');
    const store = new StateStore(path);
    const trace = new Trace({ store, runId: 'run-x' });
    trace.span('cap-1', 'plan', { version: 1 }, { durationMs: 12 });
    store.recordCall({ runId: 'run-x', capability: 'cap-1', role: 'planner', tokens: 7, durationMs: 3 });

    const reloaded = new StateStore(path);
    assert.equal(reloaded.listEvents({ capability: 'cap-1' }).length, 1);
    assert.equal(reloaded.listEvents({ capability: 'other' }).length, 0);
    assert.equal(reloaded.listCalls({ runId: 'run-x' })[0].tokens, 7);
    assert.equal(reloaded.listEvents()[0].trace_id.length, 32);
    assert.equal(reloaded.verifyAudit(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('API exposes spans, token metrics and agent calls after a run', async () => {
  const ctx = setup(false);
  try {
    await request(ctx.app, '/api/run', {
      method: 'POST', headers: auth, body: JSON.stringify({ offline: true, limit: 1 }),
    });
    const metrics = await (await request(ctx.app, '/api/observability', { headers: auth })).json();
    assert.equal(metrics.capturePrompts, false);
    assert.ok(metrics.events >= 3);
    assert.ok(metrics.calls >= 3);
    assert.equal(metrics.traceId.length, 32);
    const events = await (await request(ctx.app, '/api/events', { headers: auth })).json();
    assert.ok(events.events.some((e) => e.event === 'run-start'));
    assert.ok(events.events.some((e) => e.event === 'agent-call'));
    const calls = await (await request(ctx.app, '/api/calls', { headers: auth })).json();
    assert.equal(calls.calls.every((call) => call.user_payload === null), true);
    const alerts = await (await request(ctx.app, '/api/alerts', { headers: auth })).json();
    assert.equal(Array.isArray(alerts.alerts), true);
    assert.equal(Array.isArray(alerts.locks), true);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('prompt capture records the redacted payload sent to the model', async () => {
  const ctx = setup(true);
  try {
    await request(ctx.app, '/api/run', {
      method: 'POST', headers: auth, body: JSON.stringify({ offline: true, limit: 1 }),
    });
    const calls = await (await request(ctx.app, '/api/calls', { headers: auth })).json();
    const withPayload = calls.calls.filter((call) => call.user_payload !== null);
    assert.ok(withPayload.length >= 3);
    assert.match(withPayload[0].user_payload, /untrusted/);
    assert.match(withPayload[0].system_prompt, /untrusted|Return only/i);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});
