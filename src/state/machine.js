import { createHash } from 'node:crypto';

export const STATES = new Set([
  'DISCOVERED', 'EVIDENCE_INCOMPLETE', 'PLANNED', 'PLAN_APPROVED', 'BUILDING', 'BUILT',
  'VERIFIED', 'AWAITING_APPROVAL', 'PR_APPROVED', 'PR_CREATE_FAILED', 'PR_CREATED',
  'AWAITING_DECISION', 'BLOCKED', 'PARENT_CLOSED', 'FAILED', 'RETRY_QUEUED',
  'QUARANTINED', 'IGNORED', 'ALREADY_PRESENT', 'NO_EFFECTIVE_DIFF', 'CANCELLED',
]);

const TRANSITIONS = {
  DISCOVERED: ['PLANNED', 'EVIDENCE_INCOMPLETE', 'AWAITING_DECISION', 'FAILED'],
  EVIDENCE_INCOMPLETE: ['PLANNED', 'AWAITING_DECISION', 'FAILED', 'RETRY_QUEUED'],
  PLANNED: ['PLAN_APPROVED', 'AWAITING_DECISION', 'QUARANTINED'],
  PLAN_APPROVED: ['BUILDING', 'AWAITING_DECISION', 'BLOCKED'],
  BUILDING: ['BUILT', 'BLOCKED', 'FAILED', 'AWAITING_DECISION'],
  BUILT: ['VERIFIED', 'BLOCKED', 'FAILED', 'AWAITING_DECISION'],
  VERIFIED: ['AWAITING_APPROVAL', 'AWAITING_DECISION', 'BLOCKED'],
  AWAITING_APPROVAL: ['PR_APPROVED', 'AWAITING_DECISION', 'VERIFIED'],
  PR_APPROVED: ['PR_CREATED', 'AWAITING_DECISION', 'PR_CREATE_FAILED'],
  PR_CREATE_FAILED: ['PR_APPROVED', 'AWAITING_DECISION'],
  PR_CREATED: ['AWAITING_APPROVAL', 'AWAITING_DECISION', 'BLOCKED', 'FAILED'],
  AWAITING_DECISION: ['PLANNED', 'VERIFIED', 'AWAITING_APPROVAL', 'PR_CREATED', 'CANCELLED'],
  BLOCKED: ['PLANNED', 'CANCELLED'],
  PARENT_CLOSED: ['PLANNED', 'CANCELLED'],
  FAILED: ['RETRY_QUEUED', 'AWAITING_DECISION', 'CANCELLED'],
  RETRY_QUEUED: ['PLANNED'],
  QUARANTINED: ['PLANNED', 'AWAITING_DECISION', 'CANCELLED'],
  IGNORED: [],
  ALREADY_PRESENT: [],
  NO_EFFECTIVE_DIFF: [],
  CANCELLED: [],
};

const GLOBAL_TARGETS = ['AWAITING_DECISION', 'PARENT_CLOSED'];
const MITIGATED = new Set(['IGNORED', 'ALREADY_PRESENT', 'QUARANTINED', 'NO_EFFECTIVE_DIFF']);

export function isTerminal(state) {
  return TRANSITIONS[state]?.length === 0;
}

export function isMitigated(state) {
  return MITIGATED.has(state);
}

export function isGap(state) {
  return !isMitigated(state);
}

export function approvalHash(approval) {
  const tuple = {
    capability: approval.capability,
    finalSha: approval.finalSha,
    diffHash: approval.diffHash,
    baseSha: approval.baseSha,
    planVersion: approval.planVersion,
    kind: approval.kind ?? 'create',
    nonce: approval.nonce,
    actor: approval.actor ?? null,
    createdAt: approval.createdAt ?? null,
    expiresAt: approval.expiresAt ?? null,
  };
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

export function isAllowed(from, to) {
  if (!STATES.has(from) || !STATES.has(to)) return false;
  if ((TRANSITIONS[from] ?? []).includes(to)) return true;
  return isTerminal(from) === false && GLOBAL_TARGETS.includes(to);
}

export function transition(from, to, ctx = {}) {
  if (!isAllowed(from, to)) throw new Error(`illegal transition ${from} -> ${to}`);

  if (to === 'AWAITING_DECISION' && !ctx.reason) {
    throw new Error('AWAITING_DECISION requires a reason');
  }
  if (to === 'AWAITING_APPROVAL') {
    for (const key of ['finalSha', 'diffHash', 'baseSha', 'planVersion']) {
      if (!ctx[key]) throw new Error(`AWAITING_APPROVAL requires ${key}`);
    }
    if (ctx.signed !== true || ctx.verified !== true) {
      throw new Error('AWAITING_APPROVAL requires a signed, verified final SHA');
    }
  }
  if (to === 'PR_APPROVED') {
    if (!ctx.approval || approvalHash(ctx.approval) !== ctx.approvalHash) {
      throw new Error('PR_APPROVED requires a matching approval hash');
    }
  }
  if (to === 'PR_CREATED') {
    if (!ctx.headSha || !ctx.recordedRemoteSha) {
      throw new Error('PR_CREATED requires the pushed head and recorded lease');
    }
  }
  if (to === 'CANCELLED' && !ctx.reason) {
    throw new Error('CANCELLED requires a reason');
  }
  return to;
}

export function retry(from, ctx = {}) {
  if (!['FAILED', 'CANCELLED', 'PARENT_CLOSED', 'BLOCKED'].includes(from)) {
    throw new Error(`retry is not valid from ${from}`);
  }
  if (from === 'CANCELLED' && !ctx.human) throw new Error('CANCELLED needs an explicit human retry');
  if (from === 'BLOCKED' && !ctx.human) throw new Error('BLOCKED needs an explicit human release');
  const queued = from === 'FAILED' ? transition(from, 'RETRY_QUEUED', ctx) : from;
  return transition(queued, 'PLANNED', ctx);
}
