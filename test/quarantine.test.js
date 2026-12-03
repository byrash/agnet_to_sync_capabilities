import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVersions, evaluateVersion } from '../src/version/quarantine.js';

const now = Date.parse('2026-12-03T00:00:00Z');

test('72-hour rule uses publish time, not discovery time', () => {
  assert.deepEqual(
    evaluateVersion({ name: 'pkg', version: '1.0.0', publishedAt: '2026-12-02T12:00:00Z', now }),
    { status: 'QUARANTINED', name: 'pkg', version: '1.0.0', publishedAt: '2026-12-02T12:00:00Z', candidateVersion: 'pkg@1.0.0', eligibleAt: '2026-12-05T12:00:00.000Z' },
  );
  assert.equal(evaluateVersion({ name: 'pkg', version: '1.0.0', publishedAt: '2026-11-30T00:00:00Z', now }).status, 'OK');
  assert.deepEqual(
    evaluateVersion({ name: 'pkg', version: '1.0.0', publishedAt: null, now }),
    { status: 'AWAITING_DECISION', reason: 'VERSION_TIME', name: 'pkg', version: '1.0.0' },
  );
});

test('checkVersions collects quarantined and undecided versions', async () => {
  const resolvePublished = async ({ name }) => name === 'young' ? '2026-12-02T23:59:00Z' : null;
  const result = await checkVersions({
    versions: [{ name: 'young', version: '2' }, { name: 'unknown', version: '3' }],
    resolvePublished, now,
  });
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.undecided.length, 1);
});
