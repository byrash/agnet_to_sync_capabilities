import { spawnSync } from 'node:child_process';
import { isArgvSafeBranch } from '../policy/kernel.js';

function sanitizeTitle(title) {
  return String(title).replace(/[\r\n\t\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export class GitHubAdapter {
  constructor({ profile, env = process.env, dryRun = true, exec = spawnSync }) {
    this.prefix = profile.pr?.branch_prefix ?? 'calm-sync/';
    this.label = profile.pr?.label ?? 'calm-sync';
    this.token = env.GH_TOKEN ?? '';
    this.dryRun = dryRun;
    this.allowWrite = env.CALM_SYNC_ALLOW_REMOTE_WRITE === '1';
    this.exec = exec;
    this.repoSlug = '';
    try {
      const url = new URL(profile.private_remote ?? '');
      const path = url.pathname.replace(/^\//, '').replace(/\.git$/, '');
      if (url.hostname === 'github.com' && /^[^/\s]+\/[^/\s]+$/.test(path)) this.repoSlug = path;
    } catch { /* non-GitHub remotes rely on cwd inference */ }
  }

  assertWriteAllowed() {
    if (this.dryRun) throw new Error('refusing remote write in dry-run mode');
    if (!this.allowWrite) throw new Error('set CALM_SYNC_ALLOW_REMOTE_WRITE=1 to permit remote writes');
    if (!this.token) throw new Error('GH_TOKEN is required for remote writes');
  }

  gh(args, { cwd } = {}) {
    const result = this.exec('gh', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: this.token, GH_CONFIG_DIR: '' },
      shell: false,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`gh ${args.join(' ')} failed: ${result.stderr?.trim()}`);
    return result.stdout;
  }

  // Execute an argv plan produced by pushPlan/createDraftPR. No shell strings.
  run(argv, { cwd } = {}) {
    if (!Array.isArray(argv) || !argv.length) throw new Error('invalid argv plan');
    const [binary, ...args] = argv;
    if (!['git', 'gh'].includes(binary)) throw new Error(`binary ${binary} is not allowed`);
    const result = this.exec(binary, args, {
      cwd, encoding: 'utf8', shell: false,
      env: { ...process.env, GH_TOKEN: this.token, GH_CONFIG_DIR: '', GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${binary} ${args.join(' ')} failed: ${result.stderr?.trim()}`);
    return result.stdout ?? '';
  }

  listOwnPRs(state = 'open', { cwd } = {}) {
    const args = ['pr', 'list', '--state', state, '--label', this.label];
    // Without an explicit repo gh infers the repository from cwd, which for
    // host processes is the factory repo — never the private target. Prefer
    // the caller's scratch worktree (origin already set to private_remote);
    // otherwise pin the slug derived from private_remote.
    if (!cwd && this.repoSlug) args.push('--repo', this.repoSlug);
    args.push('--json', 'number,url,headRefName,headRefOid,baseRefName');
    const output = this.gh(args, { cwd });
    return JSON.parse(output).filter((pr) => String(pr.headRefName).startsWith(this.prefix));
  }

  listOwnOpenPRs(options) {
    return this.listOwnPRs('open', options);
  }

  pushPlan({ branch, headSha, recordedRemoteSha }) {
    if (!isArgvSafeBranch(branch)) throw new Error('invalid branch name');
    const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
    const args = recordedRemoteSha
      ? ['push', `--force-with-lease=refs/heads/${branch}:${recordedRemoteSha}`, 'origin', refspec]
      : ['push', '-u', 'origin', refspec];
    return { argv: ['git', ...args], headSha };
  }

  addReviewers(number, reviewers) {
    if (!/^\d+$/.test(String(number))) throw new Error('invalid PR number');
    const unique = [...new Set(reviewers)];
    if (!unique.length) throw new Error('no reviewers to request');
    for (const reviewer of unique) {
      if (!/^@?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(reviewer)) {
        throw new Error(`invalid reviewer ${reviewer}`);
      }
    }
    const argv = ['gh', 'pr', 'edit', String(number)];
    for (const reviewer of unique) argv.push('--add-reviewer', reviewer.replace(/^@/, ''));
    return argv;
  }

  linkStack(numbers) {
    const list = [...new Set(numbers.map(Number))];
    if (list.length < 2 || list.some((number) => !Number.isInteger(number) || number < 1)) {
      throw new Error('a stack needs at least two valid PR numbers');
    }
    return ['gh', 'stack', 'link', ...list.map(String)];
  }

  createDraftPR({ branch, base, title, bodyFile }) {
    if (!isArgvSafeBranch(branch)) throw new Error('invalid branch name');
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base) || base.includes('..') || base.endsWith('/') || base.endsWith('.')) {
      throw new Error('invalid base branch');
    }
    return {
      argv: ['gh', 'pr', 'create', '--draft', '--base', base, '--head', branch,
        '--title', sanitizeTitle(title), '--body-file', bodyFile, '--label', this.label],
    };
  }
}
