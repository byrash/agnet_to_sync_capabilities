import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { loadProfile, resolveSecret } from '../config.js';
import { git } from '../git/util.js';
import { planRepoint } from '../repoint.js';
import { createApproval } from '../state/approvals.js';
import { StateStore } from '../state/store.js';

const ROOT = resolve(import.meta.dirname, '../..');
const diffHash = (work, base, head) => createHash('sha256').update(
  git(work, ['diff', `${base}..${head}`]),
).digest('hex');

function verifyCommands(work, commands, timeoutMs) {
  return (commands ?? []).map((command) => {
    const [binary, ...args] = String(command).split(/\s+/);
    const result = spawnSync(binary, args, { cwd: work, encoding: 'utf8', shell: false, timeout: timeoutMs });
    if (result.error || result.status !== 0) {
      throw new Error(`repoint verification failed: ${command} — ${(result.stderr ?? result.stdout ?? '').trim().slice(0, 500)}`);
    }
    return { command, ok: true };
  });
}

// Plan §6.3 prepare phase: rebase/sign/verify every published descendant and
// revoke its old approval. No remote mutation happens here.
export function prepareRepoint({
  storePath, profilePath, parentId, env = process.env, root = ROOT,
  scratchRoot = tmpdir(), mainSha, objectsRepo,
}) {
  const store = new StateStore(storePath);
  const { profile } = loadProfile(profilePath, env);
  const capabilities = Object.values(store.data.capabilities);
  const plan = planRepoint({ capabilities, parentId });
  const gates = plan.descendants;
  const baseName = profile.default_branch ?? 'main';
  const upstream = mainSha ?? profile.repoint?.mainSha ?? store.data.prs[parentId]?.baseSha;
  if (!upstream) throw new Error('mainSha is required for a repoint prepare');
  if (profile.private_remote && !objectsRepo && !/^https:\/\//.test(profile.private_remote)) {
    throw new Error('private_remote must be an HTTPS URL');
  }

  const prepared = [];
  let parentHead = upstream;
  const artifactsRoot = resolve(root, '.state/artifacts');
  for (const [index, gate] of gates.entries()) {
    const cap = capabilities.find((item) => item.id === gate.id);
    const newBase = gate.direct ? upstream : parentHead;
    if (!gate.published || !cap?.bundle) {
      store.setCapability(gate.id, { baseBranch: gate.direct ? baseName : `calm-sync/${gates[index - 1]?.id}`, newBaseSha: newBase }, 'host');
      continue;
    }
    const scratch = mkdtempSync(join(scratchRoot, 'calm-sync-repoint-prep-'));
    try {
      const work = join(scratch, 'work');
      git(scratch, ['init', work]);
      git(work, ['remote', 'add', 'origin', cap.bundle]);
      git(work, ['fetch', 'origin', `refs/heads/${cap.branch}:refs/heads/${cap.branch}`]);
      git(work, ['symbolic-ref', 'HEAD', `refs/heads/${cap.branch}`]);
      git(work, ['reset', '--hard', cap.branch]);
      const oldHead = git(work, ['rev-parse', cap.branch]);
      if (oldHead !== cap.finalSha) throw new Error(`bundle head ${oldHead} differs from approved ${cap.finalSha}`);
      git(work, ['fetch', objectsRepo ?? profile.private_remote, `${newBase}:refs/heads/repoint-base`]);
      git(work, ['rebase', '--onto', newBase, cap.oldBaseSha ?? cap.baseSha, cap.branch]);

      const signing = profile.commit_signing ?? 'none';
      if (signing !== 'none') {
        const keyRef = resolveSecret(profile.signing_key_ref ?? '', env);
        if (!keyRef || keyRef.includes('REPLACE_') || keyRef.startsWith('${')) {
          throw new Error('commit signing requires a configured signing_key_ref');
        }
        git(work, ['rebase', '--exec', `git commit --amend --no-edit -S${keyRef}`, newBase]);
        const range = git(work, ['rev-list', `${newBase}..${cap.branch}`]).split('\n').filter(Boolean);
        for (const sha of range) git(work, ['verify-commit', sha]);
      }

      const commands = verifyCommands(work, profile.verification?.hostCommands, profile.limits?.perCapabilityTimeoutMs);
      const newHead = git(work, ['rev-parse', cap.branch]);
      const newDiffHash = diffHash(work, newBase, newHead);
      const dir = resolve(artifactsRoot, cap.id);
      mkdirSync(dir, { recursive: true });
      const bundle = resolve(dir, 'repoint.bundle');
      git(work, ['update-ref', `refs/heads/calm-sync-seed/${cap.id}/base`, newBase]);
      git(work, ['update-ref', `refs/heads/calm-sync-seed/${cap.id}/out`, newHead]);
      git(work, ['bundle', 'create', bundle,
        `refs/heads/calm-sync-seed/${cap.id}/base`,
        `refs/heads/calm-sync-seed/${cap.id}/out`,
        cap.branch]);
      git(work, ['bundle', 'verify', bundle]);

      const approval = createApproval({
        capability: cap.id, finalSha: newHead, diffHash: newDiffHash,
        baseSha: newBase, planVersion: cap.plan?.version, kind: 'repoint', actor: 'pipeline',
      });
      store.revokeApproval(cap.id);
      store.data.approvals[cap.id] = approval;
      store.setCapability(cap.id, {
        state: 'AWAITING_APPROVAL', finalSha: newHead, diffHash: newDiffHash,
        baseSha: newBase, oldBaseSha: cap.baseSha, branch: cap.branch, bundle,
        approval, approvalKind: 'repoint',
        verification: { ok: true, commands },
      }, 'verifier');
      store.setIntent(`repoint:${cap.id}`, {
        capability: cap.id, expectedOld: oldHead, expectedNew: newHead,
        oldBase: cap.baseSha, newBase, lease: cap.recordedRemoteSha ?? null, chainId: parentId,
      });
      store.appendAudit({ action: 'repoint-prepared', capability: cap.id, oldHead, newHead, newBase }, 'host');
      store.save();
      prepared.push({ id: cap.id, oldHead, newHead, base: newBase });
      parentHead = newHead;
    } catch (error) {
      throw new Error(`repoint prepare failed for ${gate.id}: ${error.message}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  store.save();
  return { parentId, prepared, awaitingApproval: prepared.map((item) => item.id) };
}
