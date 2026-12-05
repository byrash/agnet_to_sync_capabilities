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

test('concurrent instances merge fields, rebase audit and allocate call ids safely', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-state-'));
  try {
    const path = join(root, 'state.sqlite');
    const seed = new StateStore(path);
    seed.setCapability('cap-1', { state: 'DISCOVERED' }, 'host');
    seed.save();

    const a = new StateStore(path);
    const b = new StateStore(path);
    b.setCapability('cap-1', { state: 'PLANNED', evidence: { fromB: true } }, 'host');
    b.recordCall({ runId: 'run-b', capability: 'cap-1', role: 'planner', tokens: 3 });
    a.setCapability('cap-1', { subject: 'from-a' }, 'host');
    a.recordCall({ runId: 'run-a', capability: 'cap-1', role: 'reviewer', tokens: 5 });

    const merged = new StateStore(path);
    assert.equal(merged.capability('cap-1').state, 'PLANNED');
    assert.deepEqual(merged.capability('cap-1').evidence, { fromB: true });
    assert.equal(merged.capability('cap-1').subject, 'from-a');
    assert.equal(merged.verifyAudit(), true);
    assert.deepEqual(merged.listCalls().map((call) => call.seq).sort((x, y) => x - y), [1, 2]);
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
