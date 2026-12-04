import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OfflineRouter } from '../src/llm/offline-router.js';
import { StateStore } from '../src/state/store.js';
import { run } from '../src/orchestrator.js';
import { makeFixture } from './helpers/git-fixture.js';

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
