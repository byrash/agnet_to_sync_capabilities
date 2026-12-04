import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StateStore } from '../src/state/store.js';

test('state store persists atomically and detects audit tampering', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-state-'));
  try {
    const path = join(root, 'state.json');
    const store = new StateStore(path);
    store.setCapability('cap-abc12345', { state: 'PLANNED' }, 'host');
    store.save();

    const reloaded = new StateStore(path);
    assert.equal(reloaded.capability('cap-abc12345').state, 'PLANNED');
    assert.equal(reloaded.verifyAudit(), true);
    reloaded.data.audit[0].action = 'tampered';
    assert.equal(reloaded.verifyAudit(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SQLite backup and schema version guard support tested restore', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-state-'));
  try {
    const path = join(root, 'state.sqlite');
    const store = new StateStore(path);
    store.setCapability('cap-abc12345', { state: 'PLANNED' }, 'host');
    store.save();
    const backup = join(root, 'backup.sqlite');
    store.backup(backup);
    const restored = new StateStore(backup);
    assert.equal(restored.capability('cap-abc12345').state, 'PLANNED');
    assert.equal(restored.verifyAudit(), true);

    const db = new DatabaseSync(path);
    db.prepare("UPDATE meta SET value='99' WHERE key='schema_version'").run();
    db.close();
    assert.throws(() => new StateStore(path), /newer than this factory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('messages are role-scoped, hashed and filtered by channel', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-state-'));
  try {
    const store = new StateStore(join(root, 'state.sqlite'));
    store.postMessage({ runId: 'run-1', capability: 'cap-1', from: 'planner', to: 'builder', kind: 'hint', payload: { ok: true } }, 'planner');
    assert.equal(store.listMessages({ capability: 'cap-1', to: 'builder' }).length, 1);
    assert.equal(store.listMessages({ channel: 'other' }).length, 0);
    assert.throws(() => store.postMessage({
      runId: 'run-1', capability: 'cap-1', from: 'builder', to: 'planner', kind: 'hint', payload: {},
    }, 'planner'), /only post as itself/);
    assert.equal(store.verifyAudit(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('executors can post evidence but never set terminal state', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-state-'));
  try {
    const store = new StateStore(join(root, 'state.json'));
    store.setEvidence('cap-abc12345', { builds: [{ ok: true }] }, 'executor');
    assert.deepEqual(store.capability('cap-abc12345').builds, [{ ok: true }]);
    assert.throws(() => store.setEvidence('cap-abc12345', { state: 'VERIFIED' }, 'executor'), /may not write state/);
    assert.throws(() => store.setCapability('cap-abc12345', { state: 'VERIFIED' }, 'executor'), /may not set capability/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
