import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertProfileUnchanged, fingerprint, isUnresolved, loadProfile, redactSecrets, resolveSecret, selfSync } from '../src/config.js';

const example = new URL('../config/profile.example.json', import.meta.url).pathname;

test('profile loads and resolves secrets from the environment', () => {
  const { profile } = loadProfile(example);
  assert.equal(profile.id, 'finos-architecture-as-code');
  assert.equal(resolveSecret('${CALM_TEST_TOKEN}', { CALM_TEST_TOKEN: 'abc' }), 'abc');
  assert.equal(isUnresolved('${CALM_MISSING}'), true);
  assert.equal(isUnresolved('plain'), false);
});

test('dev assumption: private repo is the OSS repo, and no credentials are in the profile', () => {
  const { profile } = loadProfile(example);
  const base = join(import.meta.dirname, '..');
  assert.equal(selfSync(profile, base), true);
  assert.match(profile.private_remote, /^https:\/\//);
  assert.doesNotMatch(JSON.stringify(profile), /ghp_|password|token: /i);
});

test('fingerprint redacts secret references and detects mid-run edits', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-config-'));
  try {
    const path = join(root, 'profile.json');
    copyFileSync(example, path);
    const first = loadProfile(path, { CALM_SYNC_GATEWAY_AUTH: 'secret-value' });
    assert.equal(redactSecrets({ key: '${CALM_SYNC_GATEWAY_AUTH}' }).key, '${REDACTED}');
    assert.equal(fingerprint(first.profile), fingerprint(JSON.parse(JSON.stringify(first.profile))));
    assert.equal(assertProfileUnchanged(path, first.fingerprint).fingerprint, first.fingerprint);
    writeFileSync(path, JSON.stringify({ ...first.profile, cursor: 'abc1234' }));
    assert.throws(() => assertProfileUnchanged(path, first.fingerprint), /changed during the run/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('profile rejects non-HTTPS private remotes', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-config-'));
  try {
    const path = join(root, 'profile.json');
    const { profile } = loadProfile(example);
    writeFileSync(path, JSON.stringify({ ...profile, private_remote: '/Users/me/private-repo' }));
    assert.throws(() => loadProfile(path), /HTTPS URL/);
    writeFileSync(path, JSON.stringify({ ...profile, private_remote: 'https://token:secret@github.com/org/private.git' }));
    assert.throws(() => loadProfile(path), /HTTPS URL/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
