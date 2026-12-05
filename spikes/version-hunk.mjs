import { spawnSync } from 'node:child_process';

// Spike 8: 72h quarantine before dependency execution and failed-closed hunk remap.
const cwd = new URL('..', import.meta.url).pathname;
const tests = ['test/quarantine.test.js', 'test/verifier.test.js'];
let status = 0;
for (const test of tests) {
  const result = spawnSync(process.execPath, ['--test', test], { cwd, stdio: 'inherit' });
  if (result.status !== 0) status = result.status;
}
console.log(JSON.stringify({
  spike: 8, scope: '72h rule, young transitive versions, ambiguous private-hunk protection',
  pass: status === 0,
  note: 'Re-run with a real young registry version and a shifted private-only hunk before production.',
}, null, 2));
process.exitCode = status;
