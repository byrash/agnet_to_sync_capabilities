import { resolve } from 'node:path';
import { loadProfile, selfSync } from './config.js';
import { GitHubAdapter } from './adapters/github.js';
import { loadRoles, roleSnapshot } from './roles/index.js';
import { StateStore } from './state/store.js';
import { validateApproval } from './state/approvals.js';
import { retry, transition } from './state/machine.js';
import { OfflineRouter } from './llm/offline-router.js';
import { GatewayClient } from './llm/gateway-client.js';
import { planRepoint } from './repoint.js';
import { run } from './orchestrator.js';

const root = resolve(import.meta.dirname, '..');
const [command, target, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const value = (name, fallback) => {
  const index = rest.indexOf(name);
  return index === -1 ? fallback : rest[index + 1];
};
const profilePath = () => value('--profile', resolve(root, 'config/profile.example.json'));
const storePath = () => value('--store', resolve(root, '.state/state.json'));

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
    llmConfigured, dindEnabled: profile.dind?.enabled === true,
    devSelfSync: selfSync(profile, root),
  }, null, 2));
}

function status() {
  const store = new StateStore(storePath());
  const counts = {};
  for (const cap of Object.values(store.data.capabilities)) counts[cap.state] = (counts[cap.state] ?? 0) + 1;
  console.log(JSON.stringify({ capabilities: counts, approvals: Object.keys(store.data.approvals).length, auditValid: store.verifyAudit() }, null, 2));
}

function approve() {
  const store = new StateStore(storePath());
  const cap = store.capability(target);
  if (!cap) throw new Error(`unknown capability ${target}`);
  const expected = {
    capability: cap.id, finalSha: cap.finalSha, diffHash: cap.diffHash,
    baseSha: cap.baseSha, planVersion: cap.plan?.version,
  };
  const verdict = validateApproval(store.data.approvals[cap.id], expected);
  if (!verdict.ok) throw new Error(`approval rejected: ${verdict.reason}`);
  const approval = store.data.approvals[cap.id];
  store.setCapability(cap.id, { state: transition(cap.state, 'PR_APPROVED', { approval, approvalHash: approval.hash }) }, 'host');
  store.appendAudit({ action: 'approval-granted', capability: cap.id, actor: value('--actor', 'human'), approvalHash: approval.hash });
  store.save();
  console.log(JSON.stringify({ capability: cap.id, state: 'PR_APPROVED', hash: approval.hash }, null, 2));
}

function submitApproved() {
  const store = new StateStore(storePath());
  const cap = store.capability(target);
  if (!cap) throw new Error(`unknown capability ${target}`);
  if (cap.state !== 'PR_APPROVED') throw new Error(`capability ${target} must be PR_APPROVED before submit`);
  const approval = store.data.approvals[cap.id];
  const verdict = validateApproval(approval, {
    capability: cap.id, finalSha: cap.finalSha, diffHash: cap.diffHash,
    baseSha: cap.baseSha, planVersion: cap.plan?.version,
  });
  if (!verdict.ok) throw new Error(`approval rejected: ${verdict.reason}`);
  const { profile } = loadProfile(profilePath());
  const adapter = new GitHubAdapter({ profile, dryRun: !flag('--apply') });
  const push = adapter.pushPlan({ branch: cap.branch, headSha: cap.finalSha, recordedRemoteSha: cap.recordedRemoteSha });
  const pr = adapter.createDraftPR({
    branch: cap.branch, base: cap.plan?.parentCapabilities?.length ? `calm-sync/${cap.plan.parentCapabilities[0]}` : profile.default_branch,
    title: cap.subject ?? cap.id, bodyFile: resolve(root, '.state/artifacts', cap.id, 'pr-body.md'),
  });
  const chain = planRepoint({ capabilities: Object.values(store.data.capabilities), parentId: cap.id });
  if (!chain.canPush) throw new Error(`descendants lack a recorded lease: ${chain.blocked.join(', ')}`);
  if (flag('--apply')) throw new Error('remote submission is a phase-5 seam; no push was performed');
  console.log(JSON.stringify({ capability: cap.id, push, pr, chain, applied: false }, null, 2));
}

function repoint() {
  const store = new StateStore(storePath());
  const plan = planRepoint({ capabilities: Object.values(store.data.capabilities), parentId: target });
  if (flag('--apply')) throw new Error('remote repoint is a phase-5 seam; no push was performed');
  console.log(JSON.stringify({ ...plan, applied: false }, null, 2));
}

function retryCapability() {
  const store = new StateStore(storePath());
  const cap = store.capability(target);
  if (!cap) throw new Error(`unknown capability ${target}`);
  const next = retry(cap.state, { human: true });
  store.setCapability(cap.id, { state: next }, 'host');
  store.appendAudit({ action: 'retry', capability: cap.id, from: cap.state, to: next, actor: value('--actor', 'human') });
  store.save();
  console.log(JSON.stringify({ capability: cap.id, state: next }, null, 2));
}

async function main() {
  switch (command) {
    case 'validate-config': return validateConfig();
    case 'status': return status();
    case 'run': {
      const limitValue = value('--limit', '');
      const limit = limitValue ? Number(limitValue) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer');
      const summary = await run({
        profilePath: profilePath(), storePath: storePath(),
        router: flag('--offline') ? new OfflineRouter() : undefined,
        limit,
      });
      return console.log(JSON.stringify(summary, null, 2));
    }
    case 'approve': return approve();
    case 'submit-approved': return submitApproved();
    case 'repoint': return repoint();
    case 'retry-capability': return retryCapability();
    default:
      throw new Error('use validate-config | status | run | approve | submit-approved | repoint | retry-capability');
  }
}

main().catch((error) => fail(error.message));
