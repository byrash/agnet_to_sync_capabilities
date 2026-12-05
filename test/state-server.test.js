import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStateServer } from '../src/state/server.js';
import { StateStore } from '../src/state/store.js';

test('state-service rejects illegal admin transitions and executor state writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-state-server-'));
  const store = new StateStore(join(root, 'state.sqlite'));
  store.setCapability('cap-1', { state: 'DISCOVERED' }, 'host');
  store.save();
  const server = createStateServer({ store, tokens: { admin: 'admin-token', executor: 'exec-token' } });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const illegal = await fetch(`${base}/capability`, {
      method: 'POST',
      headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'cap-1', patch: { state: 'VERIFIED' } }),
    });
    assert.equal(illegal.status, 409);

    const legal = await fetch(`${base}/capability`, {
      method: 'POST',
      headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'cap-1', patch: { state: 'PLANNED' } }),
    });
    assert.equal(legal.status, 200);
    assert.equal((await legal.json()).capability.state, 'PLANNED');

    const executorWrite = await fetch(`${base}/evidence`, {
      method: 'POST',
      headers: { authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({ capability: 'cap-1', patch: { state: 'VERIFIED' } }),
    });
    assert.equal(executorWrite.status, 400);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
