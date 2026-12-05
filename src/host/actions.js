import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProfile } from '../config.js';
import { git } from '../git/util.js';
import { ownersForPaths, parseCodeowners } from '../policy/codeowners.js';
import { GitHubAdapter } from '../adapters/github.js';
import { validateApproval } from '../state/approvals.js';
import { retry, transition } from '../state/machine.js';
import { StateStore } from '../state/store.js';
import { planRepoint } from '../repoint.js';
import { applyRepoint, applySubmission } from './submit.js';
import { prepareRepoint } from './repoint.js';

export const FACTORY_ROOT = resolve(import.meta.dirname, '../..');

function loadCapability(storePath, id) {
  const store = new StateStore(storePath);
  const cap = store.capability(id);
  if (!cap) throw new Error(`unknown capability ${id}`);
  return { store, cap };
}

function approvalTuple(cap) {
  return {
    capability: cap.id, finalSha: cap.finalSha, diffHash: cap.diffHash,
    baseSha: cap.baseSha, planVersion: cap.plan?.version,
    kind: cap.approvalKind ?? 'create',
  };
}

export function approveCapability({ storePath, capability, actor = 'human' }) {
  const { store, cap } = loadCapability(storePath, capability);
  const approval = store.data.approvals[cap.id];
  const verdict = validateApproval(approval, approvalTuple(cap));
  if (!verdict.ok) throw new Error(`approval rejected: ${verdict.reason}`);
  const state = transition(cap.state, 'PR_APPROVED', { approval, approvalHash: approval.hash });
  store.setCapability(cap.id, { state }, 'host');
  store.appendAudit({ action: 'approval-granted', capability: cap.id, actor, approvalHash: approval.hash });
  store.save();
  return { capability: cap.id, state, hash: approval.hash };
}

export function submitApprovedCapability({ storePath, profilePath, capability, apply = false, env = process.env, root = FACTORY_ROOT }) {
  const { store, cap } = loadCapability(storePath, capability);
  if (cap.state !== 'PR_APPROVED') throw new Error(`capability ${capability} must be PR_APPROVED before submit`);
  const { profile } = loadProfile(profilePath, env);
  const verdict = validateApproval(store.data.approvals[cap.id], approvalTuple(cap));
  if (!verdict.ok) throw new Error(`approval rejected: ${verdict.reason}`);
  const adapter = new GitHubAdapter({ profile, env, dryRun: !apply });
  const push = adapter.pushPlan({ branch: cap.branch, headSha: cap.finalSha, recordedRemoteSha: cap.recordedRemoteSha });
  const pr = adapter.createDraftPR({
    branch: cap.branch,
    base: cap.plan?.parentCapabilities?.length ? `calm-sync/${cap.plan.parentCapabilities[0]}` : profile.default_branch,
    title: cap.subject ?? cap.id,
    bodyFile: resolve(root, '.state/artifacts', cap.id, 'pr-body.md'),
  });
  const chain = planRepoint({ capabilities: Object.values(store.data.capabilities), parentId: cap.id, prs: store.data.prs });
  if (!chain.canPush) throw new Error(`descendants lack a recorded lease: ${chain.blocked.join(', ')}`);
  if (apply) {
    return applySubmission({
      storePath, profilePath, capability: cap.id, env, root,
    });
  }
  return { capability: cap.id, push, pr, chain, applied: false };
}

export function prepareRepointCapability({ storePath, profilePath, capability, env = process.env, root = FACTORY_ROOT, mainSha, objectsRepo }) {
  return prepareRepoint({
    storePath, profilePath, parentId: capability, env, root, mainSha, objectsRepo,
  });
}

export function repointCapability({ storePath, profilePath, capability, apply = false, env = process.env, root = FACTORY_ROOT }) {
  if (apply) {
    return applyRepoint({ storePath, profilePath, parentId: capability, env, root });
  }
  const store = new StateStore(storePath);
  const plan = planRepoint({ capabilities: Object.values(store.data.capabilities), parentId: capability, prs: store.data.prs });
  return { ...plan, applied: false };
}

export function decideCapability({ storePath, capability, decision, actor = 'human', profilePath, env = process.env, root = FACTORY_ROOT, exec }) {
  const { store, cap } = loadCapability(storePath, capability);
  if (cap.state !== 'AWAITING_DECISION') throw new Error(`capability ${capability} is not awaiting a decision`);
  const returnState = cap.returnState ?? 'PLANNED';
  let reviewers = cap.reviewers ?? [];
  let reviewerError = null;
  if (cap.reason === 'REVIEWERS' && returnState === 'PR_CREATED') {
    // A human resolving REVIEWERS must actually re-derive CODEOWNERS routing
    // and request reviewers; only then may the capability return to PR_CREATED.
    try {
      if (!profilePath) throw new Error('profilePath is required to re-request reviewers');
      const { profile } = loadProfile(profilePath, env);
      const adapter = new GitHubAdapter({ profile, env, dryRun: false, exec });
      adapter.assertWriteAllowed();
      const prNumber = cap.privatePrNumber ?? cap.prNumber;
      if (!prNumber) throw new Error('no private PR number recorded for reviewer request');
      if (!cap.bundle || !cap.branch || !cap.baseSha || !cap.finalSha) {
        throw new Error('bundle/base/final SHA missing for reviewer routing');
      }
      const scratch = mkdtempSync(join(tmpdir(), 'calm-sync-decide-'));
      try {
        const work = join(scratch, 'work');
        git(scratch, ['init', work]);
        git(work, ['fetch', cap.bundle, `refs/heads/${cap.branch}:refs/heads/${cap.branch}`]);
        const changedPaths = git(work, ['diff', '--name-only', `${cap.baseSha}..${cap.finalSha}`])
          .split('\n').filter(Boolean);
        const codeownersPath = profile.pr?.codeownersPath ?? '.github/CODEOWNERS';
        let text = '';
        try { text = git(work, ['show', `${cap.baseSha}:${codeownersPath}`]); } catch { text = ''; }
        if (!text) {
          const fallback = resolve(root, codeownersPath);
          if (existsSync(fallback)) text = readFileSync(fallback, 'utf8');
        }
        const owners = ownersForPaths(parseCodeowners(text), changedPaths);
        if (!owners.length) throw new Error('no CODEOWNERS owners match the changed paths');
        adapter.run(adapter.addReviewers(prNumber, owners), { cwd: work });
        reviewers = owners;
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    } catch (error) {
      reviewerError = error.message;
    }
  }
  const state = reviewerError ? 'AWAITING_DECISION' : transition(cap.state, returnState, {
    reason: cap.reason,
    headSha: cap.headSha ?? cap.finalSha,
    recordedRemoteSha: cap.recordedRemoteSha,
  });
  const record = {
    text: String(decision ?? ''), actor, at: new Date().toISOString(),
    returnState: reviewerError ? 'AWAITING_DECISION' : returnState,
    ...(cap.reason === 'REVIEWERS' ? { reviewersRequested: !reviewerError, reviewers } : {}),
  };
  store.setCapability(cap.id, {
    state, decision: record,
    ...(reviewers.length ? { reviewers } : {}),
    ...(reviewerError ? { findings: [{ severity: 'blocker', message: reviewerError }] } : {}),
  }, 'host');
  store.appendAudit({
    action: 'decision', capability: cap.id, actor, decision: record.text,
    returnState: record.returnState, reviewers, reviewerError,
  }, actor);
  store.save();
  return { capability: cap.id, state, decision: record, reviewers, reviewerError };
}

export function retryCapability({ storePath, capability, actor = 'human' }) {
  const { store, cap } = loadCapability(storePath, capability);
  const state = retry(cap.state, { human: true });
  store.setCapability(cap.id, { state }, 'host');
  store.appendAudit({ action: 'retry', capability: cap.id, from: cap.state, to: state, actor });
  store.save();
  return { capability: cap.id, state };
}
