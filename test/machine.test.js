import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalHash, isGap, isMitigated, isTerminal, retry, transition } from '../src/state/machine.js';

const approval = {
  capability: 'cap-abc12345', finalSha: 'a'.repeat(40), diffHash: 'b'.repeat(64),
  baseSha: 'c'.repeat(40), planVersion: 2, kind: 'create', nonce: 'nonce-1',
};

test('happy path follows the durable state machine', () => {
  let state = 'DISCOVERED';
  for (const next of ['PLANNED', 'PLAN_APPROVED', 'BUILDING', 'BUILT', 'VERIFIED']) {
    state = transition(state, next, {});
    assert.equal(state, next);
  }
  assert.equal(isTerminal(state), false);
  assert.equal(isGap(state), true);
});

test('illegal transitions are rejected', () => {
  assert.throws(() => transition('DISCOVERED', 'VERIFIED', {}), /illegal transition/);
  assert.throws(() => transition('IGNORED', 'PLANNED', {}), /illegal transition/);
});

test('wait states require a reason and approvals bind the artifact tuple', () => {
  assert.throws(() => transition('PLANNED', 'AWAITING_DECISION', {}), /requires a reason/);
  assert.throws(() => transition('VERIFIED', 'AWAITING_APPROVAL', { finalSha: 'x' }), /requires diffHash/);
  assert.throws(() => transition('VERIFIED', 'AWAITING_APPROVAL', {
    finalSha: 'x', diffHash: 'y', baseSha: 'z', planVersion: 1, signed: false, verified: true,
  }), /signed, verified/);

  const ctx = { finalSha: 'x', diffHash: 'y', baseSha: 'z', planVersion: 1, signed: true, verified: true };
  assert.equal(transition('VERIFIED', 'AWAITING_APPROVAL', ctx), 'AWAITING_APPROVAL');
  assert.equal(transition('AWAITING_APPROVAL', 'PR_APPROVED', { approval, approvalHash: approvalHash(approval) }), 'PR_APPROVED');
  assert.throws(() => transition('AWAITING_APPROVAL', 'PR_APPROVED', { approval, approvalHash: 'wrong' }), /approval hash/);
});

test('parent-close and retry paths need explicit guards', () => {
  assert.equal(transition('PR_CREATED', 'PARENT_CLOSED', {}), 'PARENT_CLOSED');
  assert.throws(() => retry('BLOCKED', {}), /human release/);
  assert.equal(retry('BLOCKED', { human: true }), 'PLANNED');
  assert.throws(() => retry('CANCELLED', {}), /explicit human retry/);
  assert.equal(retry('FAILED', {}), 'PLANNED');
});

test('mitigated states do not block the gap verifier', () => {
  assert.equal(isMitigated('ALREADY_PRESENT'), true);
  assert.equal(isMitigated('NO_EFFECTIVE_DIFF'), true);
  assert.equal(isGap('ALREADY_PRESENT'), false);
  assert.equal(isGap('FAILED'), true);
  assert.equal(isTerminal('CANCELLED'), true);
});
