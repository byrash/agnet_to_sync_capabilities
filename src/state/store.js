import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const EVIDENCE_FIELDS = new Set(['evidence', 'builds', 'logs', 'diffRef']);
const HOST_ROLES = new Set(['host', 'verifier']);

export class StateStore {
  constructor(path) {
    this.path = path;
    try {
      this.data = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.data = { version: 1, capabilities: {}, approvals: {}, audit: [] };
    }
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.path);
  }

  appendAudit(entry, actor = 'host') {
    const previous = this.data.audit.at(-1)?.hash ?? '0'.repeat(64);
    const body = { at: new Date().toISOString(), actor, ...entry, previous };
    delete body.hash;
    const record = { ...body, hash: hash(JSON.stringify(body)) };
    this.data.audit.push(record);
    return record;
  }

  verifyAudit() {
    let previous = '0'.repeat(64);
    for (const record of this.data.audit) {
      const { hash: stored, ...rest } = record;
      if (rest.previous !== previous) return false;
      if (hash(JSON.stringify(rest)) !== stored) return false;
      previous = stored;
    }
    return true;
  }

  capability(id) {
    return this.data.capabilities[id] ?? null;
  }

  setEvidence(id, patch, role) {
    if (role !== 'executor') throw new Error('only the executor may post evidence');
    const cap = this.data.capabilities[id] ?? { id, state: 'DISCOVERED' };
    for (const [key, value] of Object.entries(patch)) {
      if (!EVIDENCE_FIELDS.has(key)) throw new Error(`executor may not write ${key}`);
      cap[key] = value;
    }
    this.data.capabilities[id] = cap;
    this.appendAudit({ action: 'evidence', capability: id }, role);
    return cap;
  }

  setCapability(id, patch, role = 'host') {
    if (!HOST_ROLES.has(role)) throw new Error(`role ${role} may not set capability state`);
    const cap = this.data.capabilities[id] ?? { id, state: 'DISCOVERED' };
    Object.assign(cap, patch);
    this.data.capabilities[id] = cap;
    this.appendAudit({ action: 'capability', capability: id, patch }, role);
    return cap;
  }

  revokeApproval(id) {
    delete this.data.approvals[id];
    this.appendAudit({ action: 'approval-revoked', capability: id });
  }
}
