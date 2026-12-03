import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateToolCall } from '../policy/kernel.js';

export const TOOL_SCHEMAS = {
  clone_seed: { seed: 'string', base_ref: 'string', work: 'string' },
  read_file: { path: 'string' },
  search: { query: 'string', path: 'string' },
  apply_patch: { patch_ref: 'string', changedPaths: 'array' },
  run_verification: { commands: 'array' },
  post_evidence: { capability: 'string', diff_ref: 'string', log_ref: 'string' },
  bundle_commit: { ref: 'string', out: 'string' },
};

export class ToolRejected extends Error {
  constructor(reasons) {
    super(`tool call rejected: ${reasons.join('; ')}`);
    this.name = 'ToolRejected';
    this.reasons = reasons;
  }
}

export function executeTool(call, ctx = {}) {
  const verdict = validateToolCall(call, ctx);
  if (!verdict.ok) throw new ToolRejected(verdict.reasons);

  switch (call.tool) {
    case 'read_file': {
      const target = resolve(ctx.roots?.work ?? '/work', call.args.path);
      if (statSync(target).size > (ctx.maxFileBytes ?? 1_000_000)) throw new Error('file exceeds size limit');
      return readFileSync(target, 'utf8');
    }
    default:
      throw new Error(`tool ${call.tool} is allowed but its handler is a phase-4 seam`);
  }
}
