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

  if (parents.length === 1) {
    // A one-parent landed tip is ambiguous from the commit count alone: a
    // squash lands exactly one commit, while a rebase-merge lands one commit
    // per PR commit. Decide from the first-parent range instead of assuming
    // that multiple PR commits imply rebase-merge (a multi-commit PR can be
    // squashed). The upstream is the first PR commit's parent when available;
    // the caller-supplied base SHA is only a fallback because a post-merge
    // base SHA would make the range empty.
    const nonMerge = commits.filter((commit) => (commit.parents?.length ?? 1) < 2);
    let landedRange = null;
    let rangeError = null;
    const candidates = [];
    if (nonMerge.length) {
      try {
        const firstParents = git(repo, ['rev-list', '--parents', '-n', '1', nonMerge[0].sha]).trim().split(/\s+/).slice(1);
        if (firstParents.length === 1) candidates.push(firstParents[0]);
      } catch (error) {
        rangeError = error;
      }
    }
    if (baseSha && baseSha !== mergeSha && !candidates.includes(baseSha)) candidates.push(baseSha);
    candidates.push(parents[0]);
    for (const upstream of candidates) {
      try {
        const range = git(repo, ['rev-list', '--first-parent', '--reverse', `${upstream}..${mergeSha}`])
          .split('\n').filter(Boolean);
        if (range.length) { landedRange = range; break; }
      } catch (error) {
        rangeError = error;
      }
    }
    if (!landedRange) {
      return result('unknown', { reason: `cannot read landed range: ${rangeError?.message ?? 'empty range'}` });
    }
    if (landedRange.length === 1) {
      return result('squash', { complete: true, landedShas: [mergeSha] });
    }
    const patches = new Map();
    for (const sha of landedRange) {
      const id = patchId(repo, sha);
      if (!id || /^0+$/.test(id)) continue;
      if (!patches.has(id)) patches.set(id, []);
      patches.get(id).push(sha);
    }
    const mapped = [];
    for (const commit of nonMerge) {
      let id;
      try {
        id = patchId(repo, commit.sha);
      } catch (error) {
        return result('rebase-merge', { reason: `PR commit ${commit.sha} is not available locally: ${error.message}` });
      }
      const matches = patches.get(id) ?? [];
      if (matches.length !== 1) {
        return result('rebase-merge', {
          reason: `patch-id mapping for ${commit.sha} has ${matches.length} matches; never guess a landed SHA`,
        });
      }
      mapped.push(matches[0]);
    }
    if (new Set(mapped).size !== mapped.length) {
      return result('rebase-merge', { reason: 'duplicate landed commit in patch-id mapping' });
    }
    return result('rebase-merge', { complete: true, landedShas: mapped });
  }

  return result('squash', { complete: true, landedShas: [mergeSha] });
}
