import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, patchId } from '../git/util.js';

function result(strategy, extra = {}) {
  return { strategy, complete: false, landedShas: [], ...extra };
}

// Plan §6.1 / §27 row 3: preserve the commits that actually landed on main.
// Internal merges are never cherry-picked; a tree mismatch or an ambiguous
// patch-id mapping fails closed to a manual port or contention.
export function extractLanded({ repo, mergeSha, baseSha, prCommits = [], scratchRoot = tmpdir() }) {
  if (!mergeSha) return result('unknown', { reason: 'missing merge_commit_sha' });
  let parents;
  try {
    parents = git(repo, ['rev-list', '--parents', '-n', '1', mergeSha]).trim().split(/\s+/).slice(1);
  } catch (error) {
    return result('unknown', { reason: `merge commit not available locally: ${error.message}` });
  }
  const commits = (prCommits ?? []).filter((commit) => commit?.sha);

  if (parents.length >= 2) {
    const nonMerge = commits.filter((commit) => (commit.parents?.length ?? 1) < 2).map((commit) => commit.sha);
    if (!nonMerge.length) return result('merge-commit', { reason: 'no non-merge PR commits to replay' });
    const scratch = mkdtempSync(join(scratchRoot, 'calm-sync-replay-'));
    try {
      const work = join(scratch, 'work');
      git(scratch, ['clone', '--no-local', repo, work]);
      git(work, ['checkout', '-B', 'replay', parents[0]]);
      for (const sha of nonMerge) git(work, ['cherry-pick', '--no-commit', sha]);
      const replayTree = git(work, ['write-tree']);
      const landedTree = git(repo, ['rev-parse', `${mergeSha}^{tree}`]);
      if (replayTree !== landedTree) {
        return result('merge-commit', { reason: 'replay tree differs from landed merge tree; use one manual port' });
      }
      return result('merge-commit', { complete: true, landedShas: nonMerge });
    } catch (error) {
      return result('merge-commit', { reason: `replay failed: ${error.message}` });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  if (commits.length > 1) {
    let landedRange;
    try {
      const upstream = baseSha ?? parents[0];
      landedRange = git(repo, ['rev-list', '--first-parent', `${upstream}..${mergeSha}`])
        .split('\n').filter(Boolean);
    } catch (error) {
      return result('rebase-merge', { reason: `cannot read landed range: ${error.message}` });
    }
    const patches = new Map();
    for (const sha of landedRange) {
      const id = patchId(repo, sha);
      if (!id || /^0+$/.test(id)) continue;
      if (!patches.has(id)) patches.set(id, []);
      patches.get(id).push(sha);
    }
    const mapped = [];
    for (const commit of commits) {
      let id;
      try {
        id = patchId(repo, commit.sha);
      } catch (error) {
        return result('rebase-merge', { reason: `PR commit ${commit.sha} is not available locally: ${error.message}` });
      }
      const candidates = patches.get(id) ?? [];
      if (candidates.length !== 1) {
        return result('rebase-merge', {
          reason: `patch-id mapping for ${commit.sha} has ${candidates.length} matches; never guess a landed SHA`,
        });
      }
      mapped.push(candidates[0]);
    }
    if (new Set(mapped).size !== mapped.length) {
      return result('rebase-merge', { reason: 'duplicate landed commit in patch-id mapping' });
    }
    return result('rebase-merge', { complete: true, landedShas: mapped });
  }

  return result('squash', { complete: true, landedShas: [mergeSha] });
}
