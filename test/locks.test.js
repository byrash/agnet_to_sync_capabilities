import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockHeld, LockManager } from '../src/state/locks.js';

test('locks are owned, heartbeated, released and taken over after expiry', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-lock-'));
  try {
    const manager = new LockManager({ dir: join(root, 'locks'), heartbeatMs: 1000, ttlMs: 50 });
    const first = manager.acquire('run_lock', { owner: 'run-1' });
    assert.throws(() => manager.acquire('run_lock', { owner: 'run-2' }), LockHeld);
    const refreshed = first.heartbeat();
    assert.equal(refreshed.owner, 'run-1');
    assert.throws(() => manager.heartbeat('run_lock', 'run-2'), /not owner/);
    assert.equal(first.release(), true);
    assert.equal(first.release(), false);

    manager.acquire('run_lock', { owner: 'run-3', ttlMs: 0 });
    assert.equal(manager.acquire('run_lock', { owner: 'run-4' }).owner, 'run-4');
    assert.throws(() => manager.release('run_lock', 'run-3'), /not owner/);
    assert.equal(manager.release('run_lock', 'run-4'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lock names are restricted to safe identifiers', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-lock-'));
  try {
    const manager = new LockManager({ dir: join(root, 'locks') });
    assert.throws(() => manager.acquire('../escape'), /invalid lock name/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
