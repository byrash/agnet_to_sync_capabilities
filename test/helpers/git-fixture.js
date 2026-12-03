import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  return result.stdout.trim();
}

export function makeFixture({ protectedPath = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-fixture-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, ['init', '--bare', origin]);
  git(root, ['clone', origin, work]);
  git(work, ['config', 'user.email', 'sync@localhost']);
  git(work, ['config', 'user.name', 'CALM Sync']);
  git(work, ['branch', '-M', 'main']);
  mkdirSync(join(work, 'cli'));
  mkdirSync(join(work, 'docs'));
  writeFileSync(join(work, 'cli/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(work, 'docs/b.md'), 'docs\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'chore: base']);
  git(work, ['push', '-u', 'origin', 'main']);
  const baseSha = git(work, ['rev-parse', 'HEAD']);

  git(work, ['checkout', '-B', 'feature']);
  if (protectedPath) {
    mkdirSync(join(work, '.github/workflows'), { recursive: true });
    writeFileSync(join(work, '.github/workflows/build.yml'), 'name: ci\n');
  } else {
    writeFileSync(join(work, 'cli/a.ts'), 'export const a = 2;\n');
  }
  git(work, ['add', '-A']);
  git(work, ['commit', '-m', 'feat: capability']);
  const landedSha = git(work, ['rev-parse', 'HEAD']);
  git(work, ['push', 'origin', 'HEAD:refs/heads/feature']);
  git(work, ['checkout', 'main']);
  return { root, origin, work, baseSha, landedSha };
}
