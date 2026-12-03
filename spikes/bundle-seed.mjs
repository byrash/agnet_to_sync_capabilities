import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (cwd, args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  return result.stdout.trim();
};

const root = mkdtempSync(join(tmpdir(), 'calm-sync-bundle-'));
try {
  git(root, ['init', '--bare', 'origin.git']);
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, ['clone', origin, work]);
  git(work, ['config', 'user.email', 'sync@localhost']);
  git(work, ['config', 'user.name', 'CALM Sync']);
  git(work, ['branch', '-M', 'main']);
  writeFileSync(join(work, 'README.md'), 'base\n');
  git(work, ['add', 'README.md']);
  git(work, ['commit', '-m', 'chore: base']);
  git(work, ['push', '-u', 'origin', 'main']);
  const baseSha = git(work, ['rev-parse', 'HEAD']);

  writeFileSync(join(work, 'feature.txt'), 'feature\n');
  git(work, ['add', 'feature.txt']);
  git(work, ['commit', '-m', 'feat: capability']);
  const ossSha = git(work, ['rev-parse', 'HEAD']);
  git(work, ['push', 'origin', 'HEAD:refs/heads/calm-sync/test']);

  const scratch = join(root, 'scratch');
  git(root, ['clone', origin, scratch]);
  git(scratch, ['update-ref', 'refs/heads/calm-sync-seed/cap/base', baseSha]);
  git(scratch, ['update-ref', 'refs/heads/calm-sync-seed/cap/oss', ossSha]);

  const bundle = join(root, 'seed.bundle');
  const start = Date.now();
  git(scratch, ['bundle', 'create', bundle, 'refs/heads/calm-sync-seed/cap/base', 'refs/heads/calm-sync-seed/cap/oss']);
  const verify = git(scratch, ['bundle', 'verify', bundle]);
  const fresh = join(root, 'fresh');
  git(root, ['clone', bundle, fresh]);
  if (git(fresh, ['rev-parse', baseSha]) !== baseSha) throw new Error('base SHA did not resolve in fresh clone');
  if (git(fresh, ['rev-parse', ossSha]) !== ossSha) throw new Error('OSS SHA did not resolve in fresh clone');

  writeFileSync(join(work, 'extra.txt'), 'not bundled\n');
  git(work, ['add', 'extra.txt']);
  git(work, ['commit', '-m', 'chore: extra']);
  const extraSha = git(work, ['rev-parse', 'HEAD']);
  let extraResolves = true;
  try { git(fresh, ['cat-file', '-e', extraSha]); } catch { extraResolves = false; }
  if (extraResolves) throw new Error('a bare SHA outside the named refs resolved from the bundle');

  console.log(JSON.stringify({
    ok: true,
    bundleBytes: statSync(bundle).size,
    creationMs: Date.now() - start,
    namedRefs: ['refs/heads/calm-sync-seed/cap/base', 'refs/heads/calm-sync-seed/cap/oss'],
    freshCloneResolved: [baseSha, ossSha],
    unbundledShaAbsent: !extraResolves,
    verify: verify.split('\n').filter(Boolean).slice(-1)[0],
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
