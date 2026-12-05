import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 4;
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
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, capability TEXT NOT NULL,
        channel TEXT NOT NULL, from_role TEXT NOT NULL, to_role TEXT NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL, hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_registry (role TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_tokens (role TEXT PRIMARY KEY, token_hash TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS prs (capability TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoints (capability TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mutation_intents (id TEXT PRIMARY KEY, state TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, capability TEXT NOT NULL,
        trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_span_id TEXT,
        level TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL,
        duration_ms INTEGER, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_calls (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, capability TEXT NOT NULL,
        role TEXT NOT NULL, model TEXT, tokens INTEGER NOT NULL, request_hash TEXT,
        response_hash TEXT, system_prompt TEXT, user_payload TEXT,
        duration_ms INTEGER, at TEXT NOT NULL
      );
    `);
    const version = Number(this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? 0);
    if (version > SCHEMA_VERSION) throw new Error(`state schema ${version} is newer than this factory supports`);
    if (version < SCHEMA_VERSION) {
      this.db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(SCHEMA_VERSION));
    }
    this.data = this.#load();
    this._baseline = this.#snapshot(this.data);
  }

  #snapshot(data) {
    const map = (values) => new Map(Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]));
    return {
      capabilities: map(data.capabilities),
      approvals: map(data.approvals),
      agentRegistry: map(data.agentRegistry),
      agentTokens: new Map(Object.entries(data.agentTokens)),
      prs: map(data.prs),
      checkpoints: map(data.checkpoints),
      mutationIntents: map(data.mutationIntents),
      auditLength: data.audit.length,
      messagesLength: data.messages.length,
      eventsLength: data.events.length,
      calls: new Map(data.agentCalls.map((call) => [call.seq, JSON.stringify(call)])),
    };
  }

  #load() {
    const capabilities = Object.fromEntries(
      this.db.prepare('SELECT id, json FROM capabilities').all().map((row) => [row.id, JSON.parse(row.json)]),
    );
    const approvals = Object.fromEntries(
      this.db.prepare('SELECT id, json FROM approvals').all().map((row) => [row.id, JSON.parse(row.json)]),
    );
    const audit = this.db.prepare('SELECT json FROM audit ORDER BY seq').all().map((row) => JSON.parse(row.json));
    const messages = this.db.prepare('SELECT * FROM messages ORDER BY seq').all().map((row) => ({
      runId: row.run_id, capability: row.capability, channel: row.channel,
      from: row.from_role, to: row.to_role, kind: row.kind,
      payload: JSON.parse(row.payload), at: row.at, hash: row.hash,
    }));
    const agentRegistry = Object.fromEntries(
      this.db.prepare('SELECT role, json FROM agent_registry').all().map((row) => [row.role, JSON.parse(row.json)]),
    );
    const agentTokens = Object.fromEntries(
      this.db.prepare('SELECT role, token_hash FROM agent_tokens').all().map((row) => [row.role, row.token_hash]),
    );
    const table = (name) => Object.fromEntries(
      this.db.prepare(`SELECT ${name === 'mutation_intents' ? 'id' : 'capability'}, json FROM ${name}`).all()
        .map((row) => [row[name === 'mutation_intents' ? 'id' : 'capability'], JSON.parse(row.json)]),
    );
    return {
      version: SCHEMA_VERSION, capabilities, approvals, audit, messages, agentRegistry, agentTokens,
      prs: table('prs'), checkpoints: table('checkpoints'), mutationIntents: table('mutation_intents'),
      events: this.db.prepare('SELECT * FROM events ORDER BY seq').all(),
      agentCalls: this.db.prepare('SELECT * FROM agent_calls ORDER BY seq').all(),
    };
  }

  save() {
    const upsert = (table, key, withState) => this.db.prepare(withState
      ? `INSERT INTO ${table} (${key}, state, json) VALUES (?, ?, ?)
        ON CONFLICT(${key}) DO UPDATE SET state=excluded.state, json=excluded.json`
      : `INSERT INTO ${table} (${key}, json) VALUES (?, ?)
        ON CONFLICT(${key}) DO UPDATE SET json=excluded.json`);
    const deleteStmt = (table, key) => this.db.prepare(`DELETE FROM ${table} WHERE ${key} = ?`);
    const audit = this.db.prepare('INSERT INTO audit (hash, json) VALUES (?, ?)');
    const message = this.db.prepare(`INSERT INTO messages
      (run_id, capability, channel, from_role, to_role, kind, payload, at, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const token = this.db.prepare('INSERT INTO agent_tokens (role, token_hash, at) VALUES (?, ?, ?) ON CONFLICT(role) DO UPDATE SET token_hash=excluded.token_hash, at=excluded.at');
    const event = this.db.prepare(`INSERT INTO events
      (run_id, capability, trace_id, span_id, parent_span_id, level, event, payload, duration_ms, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const callUpdate = this.db.prepare(`INSERT INTO agent_calls
      (seq, run_id, capability, role, model, tokens, request_hash, response_hash, system_prompt, user_payload, duration_ms, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(seq) DO UPDATE SET tokens=excluded.tokens, response_hash=excluded.response_hash,
        system_prompt=excluded.system_prompt, user_payload=excluded.user_payload, duration_ms=excluded.duration_ms`);
    const callInsert = this.db.prepare(`INSERT INTO agent_calls
      (run_id, capability, role, model, tokens, request_hash, response_hash, system_prompt, user_payload, duration_ms, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const stores = [
      { name: 'capabilities', table: 'capabilities', key: 'id', withState: true, stateOf: (item) => item.state },
      { name: 'approvals', table: 'approvals', key: 'id', withState: false },
      { name: 'agentRegistry', table: 'agent_registry', key: 'role', withState: false },
      { name: 'prs', table: 'prs', key: 'capability', withState: true, stateOf: (item) => item.state ?? 'open' },
      { name: 'checkpoints', table: 'checkpoints', key: 'capability', withState: true, stateOf: (item) => item.state ?? 'unknown' },
      { name: 'mutationIntents', table: 'mutation_intents', key: 'id', withState: true, stateOf: (item) => item.state ?? 'pending' },
    ];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Merge only fields this instance changed since it loaded. A long-lived
      // gateway/state-service therefore cannot roll back newer rows written by
      // the orchestrator (or vice versa) with a stale in-memory snapshot.
      for (const store of stores) {
        const rows = new Map(
          this.db.prepare(`SELECT ${store.key} AS k, json FROM ${store.table}`).all()
            .map((row) => [row.k, JSON.parse(row.json)]),
        );
        const baseline = this._baseline[store.name];
        const upsertStmt = upsert(store.table, store.key, store.withState);
        const deleteRow = deleteStmt(store.table, store.key);
        const memory = this.data[store.name];
        for (const key of new Set([...baseline.keys(), ...Object.keys(memory)])) {
          const baseSerialized = baseline.get(key);
          const base = baseSerialized === undefined ? undefined : JSON.parse(baseSerialized);
          const mem = memory[key];
          if (JSON.stringify(mem) === baseSerialized) continue;
          if (mem === undefined) {
            deleteRow.run(key);
            continue;
          }
          let merged = mem;
          const current = rows.get(key);
          if (current && JSON.stringify(current) !== baseSerialized) {
            merged = { ...current };
            for (const field of new Set([...Object.keys(base ?? {}), ...Object.keys(mem)])) {
              if (!(field in mem)) {
                if (base && field in base) delete merged[field];
              } else if (JSON.stringify(mem[field]) !== JSON.stringify(base?.[field])) {
                merged[field] = mem[field];
              }
            }
            memory[key] = merged;
          }
          if (store.withState) upsertStmt.run(key, store.stateOf(merged), JSON.stringify(merged));
          else upsertStmt.run(key, JSON.stringify(merged));
        }
      }

      const tokenRows = new Map(
        this.db.prepare('SELECT role, token_hash FROM agent_tokens').all().map((row) => [row.role, row.token_hash]),
      );
      const deleteToken = deleteStmt('agent_tokens', 'role');
      for (const key of new Set([...this._baseline.agentTokens.keys(), ...Object.keys(this.data.agentTokens)])) {
        const mem = this.data.agentTokens[key];
        if (mem === this._baseline.agentTokens.get(key)) continue;
        if (mem === undefined) deleteToken.run(key);
        else token.run(key, mem, new Date().toISOString());
      }

      // Rebase pending audit entries onto the current chain tail inside the
      // write transaction so concurrent writers cannot fork the hash chain.
      let lastHash = this.db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get()?.hash
        ?? '0'.repeat(64);
      for (const entry of this.data.audit.slice(this._baseline.auditLength)) {
        entry.previous = lastHash;
        const { hash: _ignored, ...rest } = entry;
        entry.hash = hash(JSON.stringify(rest));
        audit.run(entry.hash, JSON.stringify(entry));
        lastHash = entry.hash;
      }
      for (const item of this.data.messages.slice(this._baseline.messagesLength)) {
        message.run(item.runId, item.capability, item.channel, item.from, item.to, item.kind,
          JSON.stringify(item.payload), item.at, item.hash);
      }
      for (const item of this.data.events.slice(this._baseline.eventsLength)) {
        event.run(item.run_id, item.capability, item.trace_id, item.span_id, item.parent_span_id,
          item.level, item.event, JSON.stringify(item.payload ?? {}), item.duration_ms ?? null, item.at);
      }
      for (const item of this.data.agentCalls) {
        const baseSerialized = this._baseline.calls.get(item.seq);
        if (JSON.stringify(item) === baseSerialized) continue;
        if (baseSerialized !== undefined) {
          callUpdate.run(item.seq, item.run_id, item.capability, item.role, item.model, item.tokens,
            item.request_hash, item.response_hash, item.system_prompt, item.user_payload, item.duration_ms ?? null, item.at);
        } else {
          callInsert.run(item.run_id, item.capability, item.role, item.model, item.tokens,
            item.request_hash, item.response_hash, item.system_prompt, item.user_payload, item.duration_ms ?? null, item.at);
          item.seq = this.db.prepare('SELECT last_insert_rowid() AS id').get().id;
        }
      }
      this.db.exec('COMMIT');
      this._baseline = this.#snapshot(this.data);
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

  emit({ runId, capability, traceId, spanId, parentSpanId = null, level = 'info', event, payload = {}, durationMs = null }) {
    const record = {
      run_id: runId, capability, trace_id: traceId, span_id: spanId,
      parent_span_id: parentSpanId, level, event, payload,
      duration_ms: durationMs, at: new Date().toISOString(),
    };
    this.data.events.push(record);
    this.save();
    return record;
  }

  listEvents({ runId, capability, limit = 500 } = {}) {
    return this.data.events.filter((item) =>
      (!runId || item.run_id === runId) && (!capability || item.capability === capability)).slice(-limit);
  }

  recordCall({ runId, capability, role, model, tokens, requestHash, responseHash, systemPrompt = null, userPayload = null, durationMs = null }) {
    const record = {
      seq: (this.data.agentCalls.at(-1)?.seq ?? 0) + 1,
      run_id: runId, capability, role, model, tokens: tokens ?? 0,
      request_hash: requestHash, response_hash: responseHash,
      system_prompt: systemPrompt, user_payload: userPayload,
      duration_ms: durationMs, at: new Date().toISOString(),
    };
    this.data.agentCalls.push(record);
    this.save();
    return record;
  }

  listCalls({ runId, capability, limit = 500 } = {}) {
    return this.data.agentCalls.filter((item) =>
      (!runId || item.run_id === runId) && (!capability || item.capability === capability)).slice(-limit);
  }

  updateCall(seq, patch) {
    const index = this.data.agentCalls.findIndex((item) => item.seq === seq);
    if (index === -1) return null;
    const columns = {
      responseHash: 'response_hash', requestHash: 'request_hash', durationMs: 'duration_ms',
      systemPrompt: 'system_prompt', userPayload: 'user_payload',
    };
    for (const [key, value] of Object.entries(patch)) {
      this.data.agentCalls[index][columns[key] ?? key] = value;
    }
    this.save();
    return this.data.agentCalls[index];
  }

  upsertPR(capability, record) {
    const current = this.data.prs[capability] ?? {};
    const next = { ...current, ...record, capability };
    this.data.prs[capability] = next;
    this.appendAudit({ action: 'pr-upsert', capability, state: next.state, number: next.number });
    this.save();
    return next;
  }

  setCheckpoint(capability, state, payload = {}) {
    this.data.checkpoints[capability] = { capability, state, ...payload, at: new Date().toISOString() };
    this.save();
    return this.data.checkpoints[capability];
  }

  setIntent(id, record) {
    this.data.mutationIntents[id] = { id, ...record, at: new Date().toISOString() };
    this.save();
    return this.data.mutationIntents[id];
  }

  postMessage({ runId, capability, channel = 'pipeline', from, to, kind, payload }, role) {
    if (!role || typeof role !== 'string') throw new Error('messages require a posting role');
    if (!capability || typeof capability !== 'string') throw new Error('messages require a capability');
    if (from !== role) throw new Error('an agent may only post as itself');
    const record = {
      runId, capability, channel, from, to, kind,
      payload, at: new Date().toISOString(),
    };
    record.hash = hash(JSON.stringify(record));
    this.data.messages.push(record);
    this.appendAudit({ action: 'message', capability, channel, from, to, messageHash: record.hash }, role);
    this.save();
    return record;
  }

  listMessages({ runId, capability, channel, to } = {}) {
    return this.data.messages.filter((message) =>
      (!runId || message.runId === runId)
      && (!capability || message.capability === capability)
      && (!channel || message.channel === channel)
      && (!to || message.to === to));
  }

  registerAgent(role, { configHash, modelRef, tools = [] }) {
    if (!role || !configHash) throw new Error('agent registration requires a role and config hash');
    this.data.agentRegistry[role] = { role, configHash, modelRef, tools, at: new Date().toISOString() };
    this.appendAudit({ action: 'agent-registered', role, configHash });
    this.save();
    return this.data.agentRegistry[role];
  }

  issueAgentToken(role, token) {
    if (!role || !token) throw new Error('agent token requires a role and token');
    this.data.agentTokens[role] = hash(token);
    this.appendAudit({ action: 'agent-token-issued', role });
    this.save();
    return this.data.agentTokens[role];
  }

  revokeApproval(id) {
    delete this.data.approvals[id];
    this.appendAudit({ action: 'approval-revoked', capability: id });
  }
}
