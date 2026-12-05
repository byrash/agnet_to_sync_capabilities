import { resolve } from 'node:path';
import { activeProfilePath, loadProfile, selfSync } from './config.js';
import { loadRoles, roleSnapshot } from './roles/index.js';
import { GatewayClient } from './llm/gateway-client.js';
import { OfflineRouter } from './llm/offline-router.js';
import { run } from './orchestrator.js';
import { LockManager } from './state/locks.js';
import {
  approveCapability, decideCapability, prepareRepointCapability, repointCapability, retryCapability, submitApprovedCapability,
} from './host/actions.js';

const root = resolve(import.meta.dirname, '..');
const [command, target, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const value = (name, fallback) => {
  const index = rest.indexOf(name);
  return index === -1 ? fallback : rest[index + 1];
};
const profilePath = () => value('--profile', activeProfilePath(root));
const storePath = () => value('--store', resolve(root, '.state/state.sqlite'));
const locks = new LockManager({ dir: resolve(root, '.state/locks') });

function withLocks(names, fn) {
  const acquired = [];
  try {
    for (const name of names) acquired.push(locks.acquire(name));
    return fn();
  } finally {
    for (const handle of acquired.reverse()) handle.release();
  }
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exitCode = 1;
}

function validateConfig() {
  const { profile, source, fingerprint } = loadProfile(profilePath());
  const roles = loadRoles();
  let llmConfigured = true;
  try {
    new GatewayClient({ profile, role: roles['evidence-summarizer'] }).assertConfigured();
  } catch {
    llmConfigured = false;
  }
  console.log(JSON.stringify({
    ok: true, source, profileId: profile.id, fingerprint,
    roles: Object.keys(roles), roleSnapshot: roleSnapshot(roles),
    llmConfigured, devSelfSync: selfSync(profile, root),
  }, null, 2));
}

async function main() {
  switch (command) {
    case 'validate-config': return validateConfig();
    case 'status': {
      const { StateStore } = await import('./state/store.js');
      const store = new StateStore(storePath());
      const counts = {};
      for (const cap of Object.values(store.data.capabilities)) counts[cap.state] = (counts[cap.state] ?? 0) + 1;
      console.log(JSON.stringify({ capabilities: counts, approvals: Object.keys(store.data.approvals).length, auditValid: store.verifyAudit() }, null, 2));
      return;
    }
    case 'run': {
      const limitValue = value('--limit', '');
      const limit = limitValue ? Number(limitValue) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer');
      const summary = await run({
        profilePath: profilePath(), storePath: storePath(),
        router: flag('--offline') ? new OfflineRouter() : undefined,
        limit,
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    case 'approve':
      console.log(JSON.stringify(approveCapability({
        storePath: storePath(), capability: target, actor: value('--actor', 'human'),
      }), null, 2));
      return;
    case 'submit-approved':
      console.log(JSON.stringify(withLocks(['submit_lock', 'mutation_lock'], () => submitApprovedCapability({
        storePath: storePath(), profilePath: profilePath(), capability: target, apply: flag('--apply'), root,
      })), null, 2));
      return;
    case 'prepare-repoint':
      console.log(JSON.stringify(withLocks(['run_lock', 'mutation_lock'], () => prepareRepointCapability({
        storePath: storePath(), profilePath: profilePath(), capability: target,
        mainSha: value('--main-sha', undefined), root,
      })), null, 2));
      return;
    case 'repoint':
      console.log(JSON.stringify(withLocks(
        flag('--apply') ? ['submit_lock', 'mutation_lock'] : ['mutation_lock'],
        () => repointCapability({
          storePath: storePath(), profilePath: profilePath(), capability: target,
          apply: flag('--apply'), root,
        }),
      ), null, 2));
      return;
    case 'decide':
      console.log(JSON.stringify(decideCapability({
        storePath: storePath(), capability: target, decision: value('--text', ''),
        actor: value('--actor', 'human'), profilePath: profilePath(), root,
      }), null, 2));
      return;
    case 'retry-capability':
      console.log(JSON.stringify(retryCapability({
        storePath: storePath(), capability: target, actor: value('--actor', 'human'),
      }), null, 2));
      return;
    default:
      throw new Error('use validate-config | status | run | approve | submit-approved | prepare-repoint | repoint | decide | retry-capability');
  }
}

main().catch((error) => fail(error.message));
