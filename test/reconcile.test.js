import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state/store.js';
import { reconcileAtStart } from '../src/orchestrator/reconcile.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-reconcile-'));
  const store = new StateStore(join(root, 'state.sqlite'));
  store.setCapability('cap-parent', {
    state: 'PR_CREATED', plan: { parentCapabilities: [] },
  }, 'host');
  store.setCapability('cap-child', {
    state: 'PR_CREATED', plan: { parentCapabilities: ['cap-parent'] },
  }, 'host');
  store.setCapability('cap-old', {
    state: 'QUARANTINED', eligibleAt: '2020-01-01T00:00:00Z',
  }, 'host');
  store.setCapability('cap-interrupted', { state: 'BUILDING' }, 'host');
  store.save();
  return { root, store };
}

const adapter = (states) => ({
  listOwnPRs(state) {
    return (states[state] ?? []).map((pr) => ({
      number: pr.number, url: `https://github.example/pr/${pr.number}`,
      headRefName: `calm-sync/${pr.cap}`, headRefOid: 'abc1234', baseRefName: 'main',
    }));
  },
});

test('run-start reconciliation reads only own PRs and resumes local work', () => {
  const { root, store } = setup();
  try {
    const summary = reconcileAtStart({
      store, now: Date.now(),
      adapter: adapter({
        open: [{ cap: 'cap-parent', number: 1 }],
        closed: [{ cap: 'cap-parent', number: 1 }],
        merged: [{ cap: 'cap-old', number: 2 }],
      }),
      apply: true,
    });
    assert.deepEqual(summary.open, ['cap-parent']);
    assert.equal(store.capability('cap-child').state, 'PARENT_CLOSED');
    assert.equal(store.capability('cap-old').state, 'PLANNED');
    assert.equal(store.capability('cap-interrupted').state, 'RETRY_QUEUED');
    assert.equal(store.data.prs['cap-parent'].state, 'closed');
    assert.equal(store.data.prs['cap-old'].state, 'merged');
    assert.equal(store.verifyAudit(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dry-run reconciliation never queries or mutates remote PR rows', () => {
  const { root, store } = setup();
  try {
    let queried = false;
    const summary = reconcileAtStart({
      store, apply: false,
      adapter: { listOwnPRs() { queried = true; return []; } },
    });
    assert.equal(queried, false);
    assert.equal(summary.open.length, 0);
    assert.equal(Object.keys(store.data.prs).length, 0);
    assert.equal(store.capability('cap-parent').state, 'PR_CREATED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
