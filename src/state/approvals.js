import { randomUUID } from 'node:crypto';
import { approvalHash } from './machine.js';

export function createApproval({ capability, finalSha, diffHash, baseSha, planVersion, kind = 'create', actor = 'unknown', ttlMs = 86_400_000, now = Date.now() }) {
  const approval = {
    capability, finalSha, diffHash, baseSha, planVersion, kind,
    actor, nonce: randomUUID(), createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };
  approval.hash = approvalHash(approval);
  return approval;
}

export function validateApproval(approval, expected, { now = Date.now() } = {}) {
  if (!approval) return { ok: false, reason: 'missing approval' };
  if (approvalHash(approval) !== approval.hash) return { ok: false, reason: 'approval hash mismatch' };
  if (Date.parse(approval.expiresAt) <= now) return { ok: false, reason: 'approval expired' };
  for (const key of ['capability', 'finalSha', 'diffHash', 'baseSha', 'planVersion']) {
    if (approval[key] !== expected[key]) return { ok: false, reason: `approval does not bind ${key}` };
  }
  if (expected.kind !== undefined && (approval.kind ?? 'create') !== expected.kind) {
    return { ok: false, reason: 'approval kind mismatch' };
  }
  return { ok: true };
}
