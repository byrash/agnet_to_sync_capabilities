import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/api/server.js';
import { request } from './helpers/http.js';
import { StateStore } from '../src/state/store.js';
import { makeFixture } from './helpers/git-fixture.js';

const exampleProfile = new URL('../config/profile.example.json', import.meta.url).pathname;
const exampleManifest = new URL('../config/private-capabilities.example.json', import.meta.url).pathname;
const TOKEN = 'test-token';
const auth = {
  authorization: `Bearer ${TOKEN}`,
  origin: 'http://127.0.0.1:5179',
  'x-csrf-token': TOKEN,
  'content-type': 'application/json',
};

function setup() {
  const fixture = makeFixture();
  const root = join(fixture.root, 'factory');
  mkdirSync(join(root, 'config'), { recursive: true });
  const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
  Object.assign(profile, {
    oss_path: fixture.origin,
    private_path: fixture.origin,
    cursor: fixture.baseSha,
    discovery_ref: 'refs/heads/feature',
    private_capabilities: exampleManifest,
  });
  const profilePath = join(root, 'config/profile.json');
  writeFileSync(profilePath, JSON.stringify(profile));
  const storePath = join(fixture.root, 'state.json');
  const env = {
    ...process.env,
    CALM_SYNC_GATEWAY_URL: 'https://proxy.example/v1/chat/completions',
    CALM_SYNC_GATEWAY_AUTH: 'Bearer supplied-token',
  };
  const { app } = createApp({ root, profilePath, storePath, env, token: TOKEN });
  return { fixture, root, profilePath, storePath, app };
}

test('API enforces the loopback token, Origin check and CSRF', async () => {
  const ctx = setup();
  try {
    assert.deepEqual(await (await request(ctx.app,'/api/health')).json(), { ok: true });
    assert.equal((await request(ctx.app,'/api/config')).status, 401);
    assert.equal((await request(ctx.app,'/api/config', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
    assert.equal((await request(ctx.app,'/api/config', { headers: { ...auth, origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request(ctx.app,'/api/retry/cap-test', {
      method: 'POST', headers: { ...auth, 'x-csrf-token': 'wrong' }, body: '{}',
    })).status, 403);
    const config = await request(ctx.app,'/api/config', { headers: auth });
    assert.equal(config.status, 200);
    assert.match(config.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal((await config.json()).profile.id, 'finos-architecture-as-code');
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('UI is served with a nonce-pinned token and confined static assets', async () => {
  const fixture = makeFixture();
  try {
    const root = join(fixture.root, 'factory');
    const uiDir = join(root, 'ui', 'assets');
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(join(root, 'ui', 'index.html'), '<html><head></head><body><script src="/assets/app.js"></script></body></html>');
    writeFileSync(join(uiDir, 'app.js'), 'console.log("ui");');
    const { app } = createApp({
      root, uiDir: join(root, 'ui'),
      storePath: join(fixture.root, 'state.json'),
      profilePath: join(root, 'config/profile.json'),
      token: TOKEN,
    });
    const page = await request(app,'/');
    const html = await page.text();
    const nonce = html.match(/nonce="([^"]+)"/)?.[1];
    assert.ok(nonce);
    assert.match(html, new RegExp(`window\\.__CALM_SYNC_TOKEN__="${TOKEN}"`));
    assert.ok(page.headers.get('content-security-policy').includes(`nonce-${nonce}`));
    const asset = await request(app,'/assets/app.js');
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), 'console.log("ui");');
    assert.equal((await request(app,'/assets/missing.js')).status, 404);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('agents coordinate through the SQLite message channel and registry', async () => {
  const ctx = setup();
  try {
    const runResult = await request(ctx.app,'/api/run', {
      method: 'POST', headers: auth, body: JSON.stringify({ offline: true, limit: 1 }),
    });
    assert.equal(runResult.status, 200);
    const id = (await runResult.json()).results[0].id;
    const messages = await (await request(ctx.app,`/api/messages?capability=${encodeURIComponent(id)}`, { headers: auth })).json();
    const roles = messages.messages.map((m) => m.from);
    assert.ok(roles.includes('discovery-reviewer'));
    assert.ok(roles.includes('planner-hints'));
    assert.ok(roles.includes('plan-reviewer'));
    assert.equal(messages.messages.every((m) => m.capability === id && m.hash.length === 64), true);

    const registry = await (await request(ctx.app,'/api/agents', { headers: auth })).json();
    assert.equal(typeof registry.registry['plan-reviewer'].configHash, 'string');
    assert.deepEqual(registry.registry['plan-reviewer'].tools, []);
    assert.equal((await new StateStore(ctx.storePath)).verifyAudit(), true);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('config editor accepts env references and rejects literal secrets', async () => {
  const ctx = setup();
  try {
    const current = (await (await request(ctx.app,'/api/config', { headers: auth })).json()).profile;
    const bad = await request(ctx.app,'/api/config', {
      method: 'PUT', headers: auth,
      body: JSON.stringify({ profile: { ...current, llm: { ...current.llm, headers: { authorization: 'Bearer real-token' } } } }),
    });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /ENV_VAR/);
    const good = await request(ctx.app,'/api/config', {
      method: 'PUT', headers: auth, body: JSON.stringify({ profile: current }),
    });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).fingerprint.length, 64);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('API runs the pipeline and drives the durable approval and submit gates', async () => {
  const ctx = setup();
  try {
    const runResult = await request(ctx.app,'/api/run', {
      method: 'POST', headers: auth, body: JSON.stringify({ offline: true, limit: 1 }),
    });
    assert.equal(runResult.status, 200);
    const summary = await runResult.json();
    assert.equal(summary.results[0].state, 'AWAITING_APPROVAL');
    const id = summary.results[0].id;

    const capabilities = await (await request(ctx.app,'/api/capabilities', { headers: auth })).json();
    assert.equal(capabilities.capabilities.length, 1);
    assert.equal((await request(ctx.app,`/api/capabilities/${id}`, { headers: auth })).status, 200);
    assert.equal((await request(ctx.app,'/api/capabilities/missing', { headers: auth })).status, 404);

    for (const file of ['plan.md', 'evidence.json', 'builds.json', 'logs.txt', 'commit.bundle']) {
      assert.equal((await request(ctx.app, `/api/artifacts/${id}/${file}`, { headers: auth })).status, 200, file);
    }
    const builds = await (await request(ctx.app, `/api/artifacts/${id}/builds.json`, { headers: auth })).json();
    assert.equal(builds.capability, id);
    assert.equal(Array.isArray(builds.verification.commands), true);

    const approved = await request(ctx.app,`/api/approve/${id}`, {
      method: 'POST', headers: { ...auth, 'x-actor': 'alice' }, body: '{}',
    });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).state, 'PR_APPROVED');

    const submitted = await request(ctx.app,`/api/submit-approved/${id}`, { method: 'POST', headers: auth, body: '{}' });
    assert.equal(submitted.status, 200);
    const plan = await submitted.json();
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.push.argv.slice(0, 2), ['git', 'push']);
    assert.deepEqual(plan.pr.argv.slice(0, 3), ['gh', 'pr', 'create']);
    assert.equal(plan.chain.canPush, true);

    assert.equal((await request(ctx.app,`/api/repoint/${id}`, { method: 'POST', headers: auth, body: '{}' })).status, 200);
    assert.equal((await request(ctx.app,`/api/retry/${id}`, { method: 'POST', headers: auth, body: '{}' })).status, 400);
    assert.equal((await (await request(ctx.app,'/api/audit', { headers: auth })).json()).audit.length > 0, true);
    assert.equal((await new StateStore(ctx.storePath)).verifyAudit(), true);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});
