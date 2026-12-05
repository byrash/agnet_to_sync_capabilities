import { spawnSync } from 'node:child_process';
import { diffTouchesProtected } from '../policy/kernel.js';
import { changedFiles, diffHash, gitRaw } from '../git/util.js';

export function privateHunkOverlaps(repo, baseSha, finalSha, manifest = {}) {
  const entries = manifest.capabilities ?? [];
  if (!entries.length) return [];

  const ranges = [];
  let file = null;
  for (const line of gitRaw(repo, ['diff', '-U0', `${baseSha}..${finalSha}`]).split('\n')) {
    if (line.startsWith('+++ b/')) file = line.slice(6);
    const hunk = line.match(/^@@ .* \+(\d+)(?:,(\d+))? @@/);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const length = hunk[2] === undefined ? 1 : Number(hunk[2]);
      ranges.push({ file, start, end: start + length - 1 });
    }
  }

  const overlaps = [];
  for (const entry of entries) {
    for (const owned of entry.files ?? []) {
      const touched = ranges.filter((range) => range.file === owned.path);
      if (!touched.length) continue;
      if (owned.ambiguous) {
        overlaps.push({ file: owned.path, ambiguous: true, commit: entry.commit });
        continue;
      }
      for (const range of touched) {
        for (const [start, end] of owned.ranges ?? []) {
          if (range.start <= end && range.end >= start) {
            overlaps.push({ file: owned.path, range: [start, end], commit: entry.commit });
          }
        }
      }
    }
  }
  return overlaps;
}

export function gapCheck({ conflictClass, verification } = {}) {
  const gaps = [];
  if (['PRIVATE_DIVERGENT', 'MANUAL_PORT'].includes(conflictClass)) gaps.push(`unresolved conflict class ${conflictClass}`);
  if (!verification?.ok) gaps.push('host verification failed');
  if (verification?.protectedHits?.length) gaps.push(`protected paths touched: ${verification.protectedHits.join(', ')}`);
  if (verification?.privateOverlaps?.length) gaps.push('private-only hunk overlap');
  return { ok: gaps.length === 0, gaps };
}

export function verifyCapability({ work, baseSha, finalSha, protectedPaths = [], privateManifest = {}, commands = [] }) {
  const files = changedFiles(work, baseSha, finalSha);
  const protectedHits = diffTouchesProtected(files, protectedPaths);
  const privateOverlaps = privateHunkOverlaps(work, baseSha, finalSha, privateManifest);
  const results = commands.map((command) => {
    const [binary, ...args] = command.split(/\s+/);
    const result = spawnSync(binary, args, { cwd: work, encoding: 'utf8', shell: false });
    return { command, exitCode: result.status ?? 1, output: (result.stdout + result.stderr).slice(0, 4000) };
  });
  return {
    ok: protectedHits.length === 0 && privateOverlaps.length === 0 && results.every((item) => item.exitCode === 0),
    finalSha,
    hash: diffHash(work, baseSha, finalSha),
    files,
    protectedHits,
    privateOverlaps,
    commands: results,
  };
}
