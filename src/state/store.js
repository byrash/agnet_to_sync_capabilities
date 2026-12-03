import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const EVIDENCE_FIELDS = new Set(['evidence', 'builds', 'logs', 'diffRef']);
const HOST_ROLES = new Set(['host', 'verifier']);

export class StateStore {
  constructor(path) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capabilities (id TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, json TEXT NOT NULL);
    `);
    const version = Number(this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? 0);
    if (version > SCHEMA_VERSION) throw new Error(`state schema ${version} is newer than this factory supports`);
    if (version === 0) this.db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    this.data = this.#load();
  }

  #load() {
    const capabilities = Object.fromEntries(
      this.db.prepare('SELECT id, json FROM capabilities').all().map((row) => [row.id, JSON.parse(row.json)]),
    );
    const approvals = Object.fromEntries(
      this.db.prepare('SELECT id, json FROM approvals').all().map((row) => [row.id, JSON.parse(row.json)]),
    );
    const audit = this.db.prepare('SELECT json FROM audit ORDER BY seq').all().map((row) => JSON.parse(row.json));
    return { version: SCHEMA_VERSION, capabilities, approvals, audit };
  }

  save() {
    const cap = this.db.prepare(`INSERT INTO capabilities (id, state, json) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, json=excluded.json`);
    const approval = this.db.prepare(`INSERT INTO approvals (id, json) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET json=excluded.json`);
    const audit = this.db.prepare('INSERT INTO audit (hash, json) VALUES (?, ?)');
    const persisted = this.db.prepare('SELECT COUNT(*) AS n FROM audit').get().n;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of Object.values(this.data.capabilities)) cap.run(item.id, item.state, JSON.stringify(item));
      for (const [id, item] of Object.entries(this.data.approvals)) approval.run(id, JSON.stringify(item));
      for (const entry of this.data.audit.slice(persisted)) audit.run(entry.hash, JSON.stringify(entry));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // VACUUM INTO produces a consistent, restorable backup without stopping writers.
  backup(destination) {
    const escaped = String(destination).replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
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
