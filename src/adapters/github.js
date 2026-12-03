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
  }

  assertWriteAllowed() {
    if (this.dryRun) throw new Error('refusing remote write in dry-run mode');
    if (!this.allowWrite) throw new Error('set CALM_SYNC_ALLOW_REMOTE_WRITE=1 to permit remote writes');
    if (!this.token) throw new Error('GH_TOKEN is required for remote writes');
  }

  gh(args) {
    const result = this.exec('gh', args, {
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: this.token, GH_CONFIG_DIR: '' },
      shell: false,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`gh ${args.join(' ')} failed: ${result.stderr?.trim()}`);
    return result.stdout;
  }

  listOwnOpenPRs() {
    const output = this.gh([
      'pr', 'list', '--state', 'open', '--label', this.label,
      '--json', 'number,url,headRefName,headRefOid,baseRefName',
    ]);
    return JSON.parse(output).filter((pr) => String(pr.headRefName).startsWith(this.prefix));
  }

  pushPlan({ branch, headSha, recordedRemoteSha }) {
    if (!isArgvSafeBranch(branch)) throw new Error('invalid branch name');
    const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
    const args = recordedRemoteSha
      ? ['push', `--force-with-lease=refs/heads/${branch}:${recordedRemoteSha}`, 'origin', refspec]
      : ['push', '-u', 'origin', refspec];
    return { argv: ['git', ...args], headSha };
  }

  createDraftPR({ branch, base, title, bodyFile }) {
    if (!isArgvSafeBranch(branch)) throw new Error('invalid branch name');
    if (!/^[A-Za-z0-9._-]+$/.test(base)) throw new Error('invalid base branch');
    return {
      argv: ['gh', 'pr', 'create', '--draft', '--base', base, '--head', branch,
        '--title', sanitizeTitle(title), '--body-file', bodyFile, '--label', this.label],
    };
  }
}
