import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffTouchesProtected } from '../policy/kernel.js';
import { changedFiles, configureIdentity, git, gitRaw, isAncestor, patchId } from '../git/util.js';

function conflictLineCount(repo, files) {
  let total = 0;
  for (const file of files) {
    try {
      total += readFileSync(join(repo, file), 'utf8')
        .split('\n')
        .filter((line) => /^(<<<<<<<|=======|>>>>>>>)/.test(line)).length;
    } catch {
      total += 100;
    }
  }
  return total;
}

function commitFiles(repo, sha) {
  try {
    const parent = git(repo, ['rev-parse', `${sha}^`]);
    return changedFiles(repo, parent, sha);
  } catch {
    return git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').filter(Boolean);
  }
}

export function classify({ repo, baseSha, landedSha, landedShas, capabilityFiles, protectedPaths = [], scratchRoot = tmpdir() }) {
  const landed = landedShas?.length ? landedShas : [landedSha];
  // Files come from the landed commits themselves (or the caller's OSS file
  // list), never from a base..landed diff: with a distinct private base that
  // diff would also include the reverse of private-only changes.
  const files = capabilityFiles?.length
    ? [...capabilityFiles]
    : [...new Set(landed.flatMap((sha) => commitFiles(repo, sha)))];
  const protectedHits = diffTouchesProtected(files, protectedPaths);
  if (protectedHits.length) return { conflictClass: 'PRIVATE_DIVERGENT', protectedHits, files };

  const privateShas = git(repo, ['log', '--format=%H', '-n', '250', baseSha]).split('\n').filter(Boolean);
  const privatePatchIds = new Set();
  for (const sha of privateShas) {
    try { privatePatchIds.add(patchId(repo, sha)); } catch { /* merge/empty commits have no patch-id */ }
  }
  const alreadyPresent = landed.every((sha) => {
    if (isAncestor(repo, sha, baseSha)) return true;
    try { return privatePatchIds.has(patchId(repo, sha)); } catch { return false; }
  });
  if (alreadyPresent) return { conflictClass: 'ALREADY_PRESENT', files };

  const scratch = mkdtempSync(join(scratchRoot, 'calm-sync-classify-'));
  try {
    git(scratch, ['clone', '--no-local', repo, join(scratch, 'work')]);
    const work = join(scratch, 'work');
    configureIdentity(work);
    git(work, ['checkout', '-B', 'calm-sync/classify', baseSha]);
    let applied = true;
    try {
      for (const sha of landed) git(work, ['cherry-pick', sha]);
    } catch {
      applied = false;
    }
    if (applied) return { conflictClass: 'CLEAN_CHERRY_PICK', files };

    const conflictFiles = gitRaw(work, ['status', '--porcelain'])
      .split('\n')
      .filter((line) => /^(UU|AA|DU|UD|AU|UA)/.test(line))
      .map((line) => line.slice(3));
    const lines = conflictLineCount(work, conflictFiles);
    const nonProtected = conflictFiles.filter((file) => !diffTouchesProtected([file], protectedPaths).length);
    const conflictClass = lines <= 10 && nonProtected.length === conflictFiles.length && conflictFiles.length > 0
      ? 'TRIVIAL_CONFLICT'
      : 'MANUAL_PORT';
    return { conflictClass, files, conflictFiles, conflictLines: lines };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
