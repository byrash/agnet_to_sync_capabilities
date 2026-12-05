import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export class LockHeld extends Error {
  constructor(name, owner) {
    super(`lock ${name} is held by ${owner}`);
    this.name = 'LockHeld';
  }
}

export class LockManager {
  constructor({ dir, heartbeatMs = 15_000, ttlMs = 60_000 } = {}) {
    this.dir = resolve(dir ?? '.state/locks');
    this.heartbeatMs = heartbeatMs;
    this.ttlMs = ttlMs;
  }

  #path(name) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`invalid lock name ${name}`);
    return resolve(this.dir, `${name}.json`);
  }

  #read(name) {
    try {
      return JSON.parse(readFileSync(this.#path(name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  acquire(name, { owner = randomUUID(), ttlMs = this.ttlMs } = {}) {
    const path = this.#path(name);
    mkdirSync(dirname(path), { recursive: true });
    const record = { owner, acquiredAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + ttlMs };
    const current = this.#read(name);
    if (current) {
      if (current.expiresAt > Date.now() && current.owner !== owner) {
        throw new LockHeld(name, current.owner);
      }
      // Expired locks and re-acquisitions by the same owner are replaced.
      unlinkSync(path);
    }
    writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
    return {
      owner,
      heartbeat: () => this.heartbeat(name, owner),
      release: () => this.release(name, owner),
    };
  }

  list() {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((file) => file.endsWith('.json')).map((file) => ({
      name: file.slice(0, -5), ...this.#read(file.slice(0, -5)),
    }));
  }

  heartbeat(name, owner) {
    const current = this.#read(name);
    if (!current || current.owner !== owner) throw new Error(`cannot heartbeat ${name}: not owner`);
    const updated = { ...current, heartbeatAt: Date.now(), expiresAt: Date.now() + this.ttlMs };
    writeFileSync(this.#path(name), `${JSON.stringify(updated)}\n`, { mode: 0o600 });
    return updated;
  }

  release(name, owner) {
    const current = this.#read(name);
    if (!current) return false;
    if (current.owner !== owner) throw new Error(`cannot release ${name}: not owner`);
    unlinkSync(this.#path(name));
    return true;
  }
}
