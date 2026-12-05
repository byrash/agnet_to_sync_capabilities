import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateToolCall } from '../policy/kernel.js';

export const TOOL_SCHEMAS = {
  clone_seed: { seed: 'string', base_ref: 'string', work: 'string' },
  read_file: { path: 'string' },
  search: { query: 'string', path: 'string' },
  apply_patch: { patch_ref: 'string', changedPaths: 'array' },
  run_verification: { commands: 'array' },
  post_evidence: { capability: 'string', diff_ref: 'string', log_ref: 'string' },
  bundle_commit: {
    ref: 'string', out: 'string', message: 'string?', author: 'string?',
    authorDate: 'string?', trailers: 'array?',
  },
};

export class ToolRejected extends Error {
  constructor(reasons) {
    super(`tool call rejected: ${reasons.join('; ')}`);
    this.name = 'ToolRejected';
    this.reasons = reasons;
  }
}

function run(argv, { cwd, input, timeoutMs = 60_000, env } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd, input, encoding: 'utf8', shell: false, timeout: timeoutMs,
    env: env ?? { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd ?? '/tmp', CI: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${argv.join(' ')} failed: ${(result.stderr ?? '').trim().slice(0, 2000)}`);
  return result.stdout;
}

export function executeTool(call, ctx = {}) {
  const args = { ...call.args };
  if (ctx.capability && args.capability === undefined) args.capability = ctx.capability;
  const verdict = validateToolCall({ ...call, args }, ctx);
  if (!verdict.ok) throw new ToolRejected(verdict.reasons);
  const roots = ctx.roots ?? { work: '/work', seed: '/seed', artifacts: '/artifacts/out' };
  const work = resolve(roots.work);
  const timeoutMs = ctx.timeoutMs ?? 60_000;

  switch (call.tool) {
    case 'clone_seed': {
      mkdirSync(work, { recursive: true });
      const seed = resolve(roots.seed, args.seed);
      run(['git', 'clone', '--no-local', seed, work], { cwd: resolve(roots.seed), timeoutMs });
      if (args.base_ref) {
        if (!/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(args.base_ref)) throw new Error('invalid base ref');
        const short = args.base_ref.replace(/^refs\/heads\//, '');
        const candidates = [args.base_ref, `refs/remotes/origin/${short}`];
        const found = candidates.find((ref) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], {
          cwd: work, encoding: 'utf8',
        }).status === 0);
        if (!found) throw new Error(`base ref not found in seed: ${args.base_ref}`);
        run(['git', 'checkout', '-B', 'calm-sync-work', found], { cwd: work, timeoutMs });
      }
      return { work, baseRef: args.base_ref ?? null };
    }
    case 'read_file': {
      const target = resolve(work, args.path);
      if (statSync(target).size > (ctx.maxFileBytes ?? 1_000_000)) throw new Error('file exceeds size limit');
      return readFileSync(target, 'utf8');
    }
    case 'search': {
      const target = resolve(work, args.path ?? '.');
      const rgArgs = ['-n', '--max-count', '200'];
      if (args.glob) rgArgs.push('-g', String(args.glob));
      rgArgs.push(String(args.query), target);
      const result = spawnSync('rg', rgArgs, { encoding: 'utf8', shell: false, timeout: timeoutMs, cwd: work });
      if (result.error) throw result.error;
      if (result.status > 1) throw new Error(`search failed: ${result.stderr?.trim()}`);
      return result.stdout;
    }
    case 'apply_patch': {
      const patch = resolve(roots.seed, args.patchRef ?? args.patch_ref);
      const input = readFileSync(patch, 'utf8');
      const extra = args.threeWay ? ['--3way'] : [];
      run(['git', 'apply', ...extra, '-'], { cwd: work, input, timeoutMs });
      return { applied: true, changedPaths: args.changedPaths ?? [] };
    }
    case 'run_verification': {
      return {
        results: (args.commands ?? []).map((command) => {
          const started = Date.now();
          const output = run(String(command).split(/\s+/), { cwd: work, timeoutMs });
          return { command, ok: true, ms: Date.now() - started, output: output.slice(0, 20_000) };
        }),
      };
    }
    case 'post_evidence': {
      const out = resolve(roots.artifacts, args.out ?? `${args.capability}/evidence.json`);
      mkdirSync(dirname(out), { recursive: true });
      const record = {
        capability: args.capability, diffRef: args.diff_ref, logRef: args.log_ref,
        at: new Date().toISOString(),
      };
      writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
      if (typeof ctx.postEvidence === 'function') ctx.postEvidence(args.capability, record);
      return { out, record };
    }
    case 'bundle_commit': {
      const out = resolve(roots.artifacts, args.out);
      mkdirSync(dirname(out), { recursive: true });
      const branch = String(args.ref).replace(/^refs\/heads\//, '');
      run(['git', 'checkout', '-B', branch], { cwd: work, timeoutMs });
      run(['git', 'config', 'user.name', 'CALM Sync'], { cwd: work, timeoutMs });
      run(['git', 'config', 'user.email', 'sync@localhost'], { cwd: work, timeoutMs });
      run(['git', 'add', '-A'], { cwd: work, timeoutMs });
      const staged = run(['git', 'status', '--porcelain'], { cwd: work, timeoutMs }).trim();
      let committed = null;
      if (staged) {
        if (!args.message || /[\0]/.test(args.message)) throw new Error('bundle_commit with changes requires a commit message');
        const commitArgs = ['git', 'commit', '-m', args.message];
        if (args.author) {
          if (/[\0\r\n]/.test(args.author)) throw new Error('invalid commit author');
          commitArgs.push('--author', args.author);
        }
        if (args.authorDate) {
          if (/[\0\r\n]/.test(args.authorDate)) throw new Error('invalid commit author date');
          commitArgs.push('--date', args.authorDate);
        }
        for (const trailer of args.trailers ?? []) {
          if (typeof trailer !== 'string' || /[\0\r\n]/.test(trailer) || !/^[A-Za-z-]+: .+/.test(trailer)) {
            throw new Error(`invalid commit trailer ${trailer}`);
          }
          commitArgs.push('--trailer', trailer);
        }
        run(commitArgs, { cwd: work, timeoutMs });
        committed = run(['git', 'rev-parse', 'HEAD'], { cwd: work, timeoutMs }).trim();
      }
      run(['git', 'bundle', 'create', out, args.ref], { cwd: work, timeoutMs });
      run(['git', 'bundle', 'verify', out], { cwd: work, timeoutMs });
      return { out, committed };
    }
    default:
      throw new Error(`tool ${call.tool} has no executor handler`);
  }
}
