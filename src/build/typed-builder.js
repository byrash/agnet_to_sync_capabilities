import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSecret } from '../config.js';
import { changedFiles, configureIdentity, diffHash, git } from '../git/util.js';
import { isArgvSafeBranch } from '../policy/kernel.js';
import { executeTool } from '../tools/typed-executor.js';

function landedMeta(repo, sha, index) {
  const fields = git(repo, ['log', '-1', '--format=%an%x00%ae%x00%aI%x00%B', sha]).split('\0');
  if (fields.length < 4) throw new Error(`cannot read landed commit metadata for ${sha}`);
  const [name, email, date, message] = fields;
  let parent = null;
  try {
    parent = git(repo, ['rev-parse', `${sha}^`]);
  } catch {
    parent = null;
  }
  const patch = parent
    ? git(repo, ['diff', `${parent}..${sha}`])
    : git(repo, ['show', '--format=', '--no-ext-diff', sha]);
  const files = parent
    ? changedFiles(repo, parent, sha)
    : git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').filter(Boolean);
  return {
    sha,
    index,
    patchName: `patch-${index}.diff`,
    patch,
    files,
    author: `${name} <${email}>`,
    authorDate: date,
    message: message.trimEnd(),
  };
}

// Builder path that goes through the validated typed-tool boundary instead of
// direct host git commands. The seed is created in a scratch clone so the OSS
// checkout is never written to. Each landed commit is applied and committed
// separately with its landed author, full message and trailers, mirroring the
// container builder; only the host signs afterwards.
export function buildTypedCapability({ repo, baseSha, landedSha, capability, profile, scratchRoot = tmpdir(), env = process.env }) {
  const branch = `${profile.pr?.branch_prefix ?? 'calm-sync/'}${capability.id}`;
  if (!isArgvSafeBranch(branch)) throw new Error(`invalid capability branch ${branch}`);
  const scratch = mkdtempSync(join(scratchRoot, 'calm-sync-typed-'));
  try {
    const seed = join(scratch, 'seed');
    const work = join(scratch, 'work');
    const artifacts = join(scratch, 'artifacts', 'out');
    const seedRepo = join(scratch, 'seedrepo');
    mkdirSync(seed, { recursive: true });
    mkdirSync(artifacts, { recursive: true });
    git(scratch, ['clone', '--no-local', repo, seedRepo]);

    const baseRef = `refs/heads/calm-sync-seed/${capability.id}/base`;
    const ossRef = `refs/heads/calm-sync-seed/${capability.id}/oss`;
    git(seedRepo, ['update-ref', baseRef, baseSha]);
    git(seedRepo, ['update-ref', ossRef, landedSha]);
    const seedBundle = join(seed, 'seed.bundle');
    git(seedRepo, ['bundle', 'create', seedBundle, baseRef, ossRef]);
    git(seedRepo, ['bundle', 'verify', seedBundle]);

    const landed = capability.landedShas?.length ? capability.landedShas : [landedSha];
    const landedCommits = landed.map((sha, index) => landedMeta(seedRepo, sha, index));
    for (const commit of landedCommits) {
      writeFileSync(join(seed, commit.patchName), `${commit.patch}\n`);
    }

    const roots = { seed, work, artifacts };
    const ctx = {
      roots, capability: capability.id,
      protectedPaths: profile.protected_paths ?? [],
      timeoutMs: profile.limits?.perCapabilityTimeoutMs ?? 60_000,
    };
    executeTool({ tool: 'clone_seed', args: { seed: 'seed.bundle', base_ref: baseRef } }, ctx);

    let bundled = null;
    for (const commit of landedCommits) {
      executeTool({
        tool: 'apply_patch',
        args: { patch_ref: commit.patchName, changedPaths: commit.files },
      }, ctx);
      bundled = executeTool({
        tool: 'bundle_commit',
        args: {
          ref: `refs/heads/${branch}`,
          out: `${capability.id}/commit.bundle`,
          message: commit.message,
          author: commit.author,
          authorDate: commit.authorDate,
          trailers: [
            `Capability-ID: ${capability.id}`,
            `OSS-PR: ${capability.prNumber ?? capability.ossPrNumber ?? 'unknown'}`,
            `OSS-Commit: ${commit.sha}`,
            `Plan-Version: ${capability.planVersion ?? 1}`,
          ],
        },
      }, ctx);
    }
    if (!bundled?.out || !existsSync(bundled.out)) throw new Error('typed builder did not produce commit.bundle');
    const firstFile = landedCommits.flatMap((commit) => commit.files)[0];
    if (firstFile) {
      try { executeTool({ tool: 'read_file', args: { path: firstFile } }, ctx); } catch { /* evidence only */ }
    }
    executeTool({ tool: 'post_evidence', args: { diff_ref: landed.at(-1), log_ref: 'typed-build' } }, ctx);

    configureIdentity(work);
    const signing = profile.commit_signing ?? 'none';
    const keyRef = resolveSecret(profile.signing_key_ref ?? '', env);
    if (signing === 'all' || signing === 'tip') {
      if (!keyRef || keyRef.includes('REPLACE_') || keyRef.startsWith('${')) {
        throw new Error('commit signing requires a configured signing_key_ref');
      }
      if (signing === 'all') git(work, ['rebase', '--exec', `git commit --amend --no-edit -S${keyRef}`, baseSha]);
      else git(work, ['commit', '--amend', '--no-edit', `-S${keyRef}`, '--no-verify']);
    } else if (signing !== 'none') {
      throw new Error(`unknown commit_signing policy ${signing}`);
    }
    // Re-bundle after any host signing so the returned bundle tip is finalSha.
    bundled = executeTool({
      tool: 'bundle_commit',
      args: { ref: `refs/heads/${branch}`, out: `${capability.id}/commit.bundle` },
    }, ctx);

    const finalSha = git(work, ['rev-parse', 'HEAD']);
    return {
      scratch, work, branch, bundle: bundled.out, finalSha,
      diffHash: diffHash(work, baseSha, finalSha), signing,
    };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}
