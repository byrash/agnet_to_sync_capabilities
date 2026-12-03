import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export function git(repo, args, options = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', shell: false, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  return result.stdout.trim();
}

export function gitRaw(repo, args, options = {}) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', shell: false, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  return result.stdout;
}

export function patchId(repo, sha) {
  const diff = gitRaw(repo, ['show', '--format=', '--no-ext-diff', sha]);
  const result = spawnSync('git', ['patch-id', '--stable'], { input: diff, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('git patch-id failed');
  return result.stdout.split(/\s+/)[0];
}

export function changedFiles(repo, baseSha, headSha) {
  return git(repo, ['diff', '--name-only', `${baseSha}..${headSha}`]).split('\n').filter(Boolean);
}

export function diffHash(repo, baseSha, headSha) {
  return createHash('sha256').update(gitRaw(repo, ['diff', `${baseSha}..${headSha}`])).digest('hex');
}

export function isAncestor(repo, ancestor, descendant) {
  const result = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', ancestor, descendant]);
  return result.status === 0;
}

export function configureIdentity(repo) {
  git(repo, ['config', 'user.email', 'sync@localhost']);
  git(repo, ['config', 'user.name', 'CALM Sync']);
  git(repo, ['config', 'commit.gpgSign', 'false']);
}
