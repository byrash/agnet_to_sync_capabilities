import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSpans, toOtlpTraces } from '../src/observability/otlp.js';
import { evaluateAlerts } from '../src/observability/alerts.js';
import { LockManager } from '../src/state/locks.js';
import { StateStore } from '../src/state/store.js';

const event = {
  at: '2026-12-05T00:00:00.000Z', run_id: 'run-1', capability: 'cap-1',
  trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_span_id: null,
  level: 'info', event: 'plan', payload: { version: 1 }, duration_ms: 12,
};

test('OTLP JSON export maps spans, ids and timestamps', async () => {
  const payload = toOtlpTraces([event]);
  const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(payload.resourceSpans[0].resource.attributes[0].value.stringValue, 'calm-sync-factory');
  assert.equal(span.traceId, event.trace_id);
  assert.equal(span.spanId, event.span_id);
  assert.equal(span.name, 'plan');
  assert.equal(span.startTimeUnixNano, String(Date.parse(event.at) * 1_000_000));
  assert.equal(span.endTimeUnixNano, String(Date.parse(event.at) * 1_000_000 + 12_000_000));

  const calls = [];
  const result = await exportSpans({
    endpoint: 'https://collector.example/', events: [event],
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true };
    },
  });
  assert.equal(result.sent, true);
  assert.equal(calls[0].url, 'https://collector.example/v1/traces');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), payload);
  assert.equal((await exportSpans({ events: [event] })).sent, false);
});

test('alerts flag stuck locks, long approval waits, quarantined work and gaps', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-alerts-'));
  try {
    const store = new StateStore(join(root, 'state.sqlite'));
    const old = new Date(Date.now() - 10 * 3_600_000).toISOString();
    store.setCapability('cap-wait', {
      state: 'AWAITING_APPROVAL', approval: { createdAt: old },
    }, 'host');
    store.setCapability('cap-quarantine', { state: 'QUARANTINED', eligibleAt: old }, 'host');
    store.setCapability('cap-failed', { state: 'FAILED' }, 'host');
    const locks = new LockManager({ dir: join(root, 'locks') });
    locks.acquire('run_lock', { owner: 'dead-run' });
    const alerts = evaluateAlerts(store, { locks: locks.list(), thresholds: { lockMs: -1 } });
    const kinds = alerts.map((alert) => alert.kind);
    assert.ok(kinds.includes('approval-wait'));
    assert.ok(kinds.includes('quarantine-ageing'));
    assert.ok(kinds.includes('gap'));
    assert.ok(kinds.includes('stuck-lock'));
    assert.equal(store.verifyAudit(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
