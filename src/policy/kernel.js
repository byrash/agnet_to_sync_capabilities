import { isAbsolute, relative, resolve, sep } from 'node:path';

export const TOOL_ALLOWLIST = [
  'clone_seed', 'read_file', 'search', 'apply_patch',
  'run_verification', 'post_evidence', 'bundle_commit',
];

export const COMMAND_ALLOWLIST = [
  'npm run build', 'npm test', 'npm run lint', '../mvnw -P integration verify',
];

export const BRANCH_PATTERN = /^calm-sync\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isArgvSafeBranch(branch) {
  return typeof branch === 'string' && BRANCH_PATTERN.test(branch) && !branch.includes('..');
}

export function isSafeRef(ref) {
  return typeof ref === 'string' && /^refs\/heads\/calm-sync\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref) && !ref.includes('..');
}

export function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function diffTouchesProtected(changedPaths, protectedPatterns = []) {
  const matchers = protectedPatterns.map(globToRegExp);
  return changedPaths.filter((path) => matchers.some((matcher) => matcher.test(path)));
}

function confined(value, roots) {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  if (value.split(/[\\/]/).includes('..')) return false;
  const candidates = isAbsolute(value)
    ? [resolve(value)]
    : Object.values(roots).map((root) => resolve(root, value));
  return candidates.some((target) => Object.values(roots).some((root) => {
    const rel = relative(resolve(root), target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  }));
}

export function validateToolCall(call, ctx = {}) {
  const reasons = [];
  const args = call?.args ?? {};
  const roots = ctx.roots ?? { work: '/work', seed: '/seed', artifacts: '/artifacts/out' };
  const protectedPaths = ctx.protectedPaths ?? [];

  if (!TOOL_ALLOWLIST.includes(call?.tool)) reasons.push('tool is not in the allowlist');
  if (call?.tool === 'read_file' && !confined(args.path, { work: roots.work })) reasons.push('path escapes /work');
  if (call?.tool === 'search' && !confined(args.path ?? '.', { work: roots.work })) reasons.push('search path escapes /work');
  if (call?.tool === 'apply_patch' && !confined(args.patchRef ?? args.patch_ref, { work: roots.work, seed: roots.seed })) {
    reasons.push('patch escapes /work and /seed');
  }
  if (call?.tool === 'post_evidence' && args.out && !confined(args.out, { artifacts: roots.artifacts })) {
    reasons.push('evidence path escapes /artifacts/out');
  }
  if (call?.tool === 'clone_seed') {
    if (!confined(args.seed, { seed: roots.seed })) reasons.push('seed escapes /seed');
    if (args.work !== undefined && !confined(args.work, { work: roots.work })) reasons.push('work escapes /work');
  }
  if (call?.tool === 'bundle_commit') {
    if (!confined(args.out, { artifacts: roots.artifacts })) reasons.push('artifact path escapes /artifacts/out');
    if (!isSafeRef(args.ref)) reasons.push('bundle ref is not a calm-sync ref');
  }
  if (call?.tool === 'post_evidence' && args.capability !== ctx.capability) {
    reasons.push('evidence may only be posted for the owning capability');
  }
  if (call?.tool === 'run_verification') {
    for (const command of args.commands ?? []) {
      if (!COMMAND_ALLOWLIST.some((allowed) => command === allowed || command.startsWith(`${allowed} `))) {
        reasons.push(`command is not in the allowlist: ${command}`);
      }
    }
  }
  if (call?.tool === 'apply_patch' && args.changedPaths) {
    const hits = diffTouchesProtected(args.changedPaths, protectedPaths);
    if (hits.length) reasons.push(`patch touches protected paths: ${hits.join(', ')}`);
  }
  return { ok: reasons.length === 0, reasons };
}
