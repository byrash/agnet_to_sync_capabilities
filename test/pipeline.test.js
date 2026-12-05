import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OfflineRouter } from '../src/llm/offline-router.js';
import { StateStore } from '../src/state/store.js';
import { run } from '../src/orchestrator.js';
import { git, makeFixture } from './helpers/git-fixture.js';

const exampleProfile = new URL('../config/profile.example.json', import.meta.url).pathname;
const exampleManifest = new URL('../config/private-capabilities.example.json', import.meta.url).pathname;

test('multi-agent pipeline reaches a signed, verified approval gate', async () => {
  const fixture = makeFixture();
  try {
    const factory = join(fixture.root, 'factory');
    mkdirSync(join(factory, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin,
      private_path: fixture.origin,
      cursor: fixture.baseSha,
      discovery_ref: 'refs/heads/feature',
      private_capabilities: exampleManifest,
    });
    const profilePath = join(factory, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    const storePath = join(fixture.root, 'state.json');

    const summary = await run({ profilePath, storePath, router: new OfflineRouter(), limit: 1 });
    assert.equal(summary.results.length, 1);
    assert.equal(summary.results[0].state, 'AWAITING_APPROVAL');
    assert.ok(summary.agentCalls >= 3);

    const store = new StateStore(storePath);
    const cap = store.capability(summary.results[0].id);
    assert.equal(cap.state, 'AWAITING_APPROVAL');
    assert.equal(cap.plan.version, 1);
    assert.equal(cap.conflictClass, 'CLEAN_CHERRY_PICK');
    assert.equal(cap.verification.ok, true);
    assert.equal(existsSync(cap.bundle), true);
    assert.equal(store.data.approvals[cap.id].hash.length, 64);
    assert.equal(store.verifyAudit(), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('typed-tool builder path reaches the same approval gate', async () => {
  const fixture = makeFixture();
  try {
    const factory = join(fixture.root, 'factory');
    mkdirSync(join(factory, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin, private_path: fixture.origin,
      cursor: fixture.baseSha, discovery_ref: 'refs/heads/feature',
      private_capabilities: exampleManifest, build: { mode: 'typed' },
    });
    const profilePath = join(factory, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    const storePath = join(fixture.root, 'typed-state.sqlite');

    const summary = await run({ profilePath, storePath, router: new OfflineRouter(), limit: 1 });
    assert.equal(summary.results[0].state, 'AWAITING_APPROVAL');
    const cap = new StateStore(storePath).capability(summary.results[0].id);
    assert.equal(cap.verification.ok, true);
    assert.equal(existsSync(cap.bundle), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('distinct private base is preserved while the OSS capability lands on it', async () => {
  const fixture = makeFixture();
  try {
    const privateLocal = join(fixture.root, 'private-local');
    git(fixture.root, ['clone', fixture.origin, privateLocal]);
    git(privateLocal, ['config', 'user.email', 'sync@localhost']);
    git(privateLocal, ['config', 'user.name', 'CALM Sync']);
    writeFileSync(join(privateLocal, 'private-only.txt'), 'private base\n');
    git(privateLocal, ['add', '-A']);
    git(privateLocal, ['commit', '-m', 'feat: private-only base commit']);

    const factory = join(fixture.root, 'factory');
    mkdirSync(join(factory, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin, private_path: privateLocal,
      cursor: fixture.baseSha, discovery_ref: 'refs/heads/feature',
      private_capabilities: exampleManifest,
    });
    const profilePath = join(factory, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    const storePath = join(fixture.root, 'distinct-state.sqlite');

    const summary = await run({ profilePath, storePath, router: new OfflineRouter(), limit: 1 });
    assert.equal(summary.results[0].state, 'AWAITING_APPROVAL');
    const cap = new StateStore(storePath).capability(summary.results[0].id);
    const check = join(fixture.root, 'check');
    git(fixture.root, ['clone', cap.bundle, check]);
    git(check, ['fetch', cap.bundle, `refs/heads/${cap.branch}:refs/heads/${cap.branch}`]);
    git(check, ['checkout', cap.branch]);
    assert.equal(readFileSync(join(check, 'private-only.txt'), 'utf8'), 'private base\n');
    assert.match(readFileSync(join(check, 'cli/a.ts'), 'utf8'), /a = 2/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('interrupted capabilities resume instead of being skipped forever', async () => {
  const fixture = makeFixture();
  try {
    const factory = join(fixture.root, 'factory');
    mkdirSync(join(factory, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin, private_path: fixture.origin,
      cursor: fixture.baseSha, discovery_ref: 'refs/heads/feature',
      private_capabilities: exampleManifest,
    });
    const profilePath = join(factory, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    const storePath = join(fixture.root, 'resume-state.sqlite');
    const id = `cap-${fixture.landedSha.slice(0, 8)}`;
    const seed = new StateStore(storePath);
    seed.setCapability(id, {
      state: 'RETRY_QUEUED',
      decision: { text: 'keep the private helper', actor: 'human' },
    }, 'host');
    seed.save();

    const summary = await run({ profilePath, storePath, router: new OfflineRouter(), limit: 1 });
    assert.equal(summary.results[0].skipped, undefined);
    assert.equal(summary.results[0].state, 'AWAITING_APPROVAL');
    assert.equal(new StateStore(storePath).capability(id).decision.text, 'keep the private helper');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('builder failure is recorded as FAILED without aborting the run', async () => {
  const fixture = makeFixture();
  try {
    const factory = join(fixture.root, 'factory');
    mkdirSync(join(factory, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin, private_path: fixture.origin,
      cursor: fixture.baseSha, discovery_ref: 'refs/heads/feature',
      private_capabilities: exampleManifest, commit_signing: 'all',
    });
    const profilePath = join(factory, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    const storePath = join(fixture.root, 'builder-failure.sqlite');
    const summary = await run({
      profilePath, storePath, router: new OfflineRouter(), limit: 1,
      env: { ...process.env, CALM_SYNC_SIGNING_KEY_REF: '' },
    });
    assert.equal(summary.results[0].state, 'FAILED');
    const cap = new StateStore(storePath).capability(summary.results[0].id);
    assert.match(cap.findings[0].message, /signing_key_ref/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
