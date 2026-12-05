import { spawnSync } from 'node:child_process';

// Spike 2 (local fixture): push matrix and PR creation with a fake gh.
const result = spawnSync(process.execPath, ['--test', 'test/submit.test.js'], {
  cwd: new URL('..', import.meta.url).pathname, stdio: 'inherit',
});
console.log(JSON.stringify({
  spike: 2, scope: 'push matrix: absent / equal / lease / stale lease; PR create and reuse',
  pass: result.status === 0,
  note: 'Re-run against the real HTTPS private_remote with a scoped token before enabling writes.',
}, null, 2));
process.exitCode = result.status ?? 1;
