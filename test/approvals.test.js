import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApproval, validateApproval } from '../src/state/approvals.js';

const expected = {
  capability: 'cap-abc12345', finalSha: 'a'.repeat(40), diffHash: 'b'.repeat(64),
  baseSha: 'c'.repeat(40), planVersion: 1,
};

test('approval binds the artifact tuple and expires', () => {
  const approval = createApproval({ ...expected, actor: 'human' });
  assert.equal(validateApproval(approval, expected).ok, true);
  assert.equal(validateApproval(approval, { ...expected, baseSha: 'd'.repeat(40) }).ok, false);
  assert.equal(validateApproval({ ...approval, hash: 'tampered' }, expected).ok, false);
  assert.equal(validateApproval({ ...approval, expiresAt: '2999-01-01T00:00:00.000Z' }, expected).ok, false);
  assert.equal(validateApproval(approval, { ...expected, kind: 'repoint' }).ok, false);
  assert.equal(validateApproval(approval, expected, { now: Date.parse(approval.expiresAt) + 1 }).ok, false);
  assert.equal(validateApproval(null, expected).reason, 'missing approval');
});
