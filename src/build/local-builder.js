import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSecret } from '../config.js';
import { configureIdentity, diffHash, git } from '../git/util.js';
import { isArgvSafeBranch } from '../policy/kernel.js';

export function buildCapability({ repo, baseSha, landedSha, capability, profile, scratchRoot = tmpdir(), env = process.env }) {
  const branch = `${profile.pr?.branch_prefix ?? 'calm-sync/'}${capability.id}`;
  if (!isArgvSafeBranch(branch)) throw new Error(`invalid capability branch ${branch}`);
  const scratch = mkdtempSync(join(scratchRoot, 'calm-sync-build-'));
  try {
    const work = join(scratch, 'work');
    git(scratch, ['clone', '--no-local', repo, work]);
    configureIdentity(work);
    git(work, ['checkout', '-B', branch, baseSha]);
    const landed = capability.landedShas?.length ? capability.landedShas : [landedSha];
    for (const sha of landed) git(work, ['cherry-pick', sha]);

    const trailers = [
      ['Capability-ID', capability.id],
      ['OSS-PR', capability.prNumber ?? 'unknown'],
      ['OSS-Commit', landed.join(',')],
      ['Plan-Version', capability.planVersion ?? 1],
    ];
    git(work, ['commit', '--amend', '--no-edit', ...trailers.flatMap(([key, value]) => ['--trailer', `${key}=${value}`])]);

    const signing = profile.commit_signing ?? 'none';
    const keyRef = resolveSecret(profile.signing_key_ref ?? '', env);
    if (signing === 'all' || signing === 'tip') {
      if (!keyRef || keyRef.includes('REPLACE_') || keyRef.startsWith('${')) {
        throw new Error('commit signing requires a configured signing_key_ref');
      }
      if (signing === 'all') {
        git(work, ['rebase', '--exec', `git commit --amend --no-edit -S${keyRef}`, baseSha]);
      } else {
        git(work, ['commit', '--amend', '--no-edit', `-S${keyRef}`, '--no-verify']);
      }
    } else if (signing !== 'none') {
      throw new Error(`unknown commit_signing policy ${signing}`);
    }

    const finalSha = git(work, ['rev-parse', 'HEAD']);
    const bundle = join(scratch, 'commit.bundle');
    git(work, ['update-ref', `refs/heads/calm-sync-seed/${capability.id}/base`, baseSha]);
    git(work, ['update-ref', `refs/heads/calm-sync-seed/${capability.id}/out`, finalSha]);
    git(work, ['bundle', 'create', bundle,
      `refs/heads/calm-sync-seed/${capability.id}/base`,
      `refs/heads/calm-sync-seed/${capability.id}/out`,
      branch]);
    git(work, ['bundle', 'verify', bundle]);

    return {
      scratch,
      work,
      branch,
      bundle,
      finalSha,
      diffHash: diffHash(work, baseSha, finalSha),
      signing,
    };
  } catch (error) {
    // Caller owns cleanup through the returned scratch path on success; clean on failure here.
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}
