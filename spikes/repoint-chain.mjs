import { spawnSync } from 'node:child_process';

// Spike 3 (local fixture): prepare/rewrite/approve/push chain repoint.
const cwd = new URL('..', import.meta.url).pathname;
const tests = ['test/repoint-rewrite.test.js', 'test/reconcile.test.js'];
let status = 0;
for (const test of tests) {
  const result = spawnSync(process.execPath, ['--test', test], { cwd, stdio: 'inherit' });
  if (result.status !== 0) status = result.status;
}
console.log(JSON.stringify({
  spike: 3, scope: 'chain prepare/rebase/sign/approve/push and next-run PR reconciliation',
  pass: status === 0,
  note: 'Re-run with real parent/child PRs and signing key before production.',
}, null, 2));
process.exitCode = status;
