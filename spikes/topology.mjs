import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Spike 6: Compose topology and loopback-only control endpoints.
const cwd = resolve(new URL('..', import.meta.url).pathname);
const compose = readFileSync(resolve(cwd, 'compose.yaml'), 'utf8');
const config = spawnSync('docker', ['compose', 'config', '--quiet'], { cwd, encoding: 'utf8' });
const check = {
  spike: 6,
  composeValid: config.status === 0,
  stateServiceLoopback: /127\.0\.0\.1:8080:8080/.test(compose),
  policyKernelLoopback: /127\.0\.0\.1:8081:8081/.test(compose),
  uiApiLoopback: /127\.0\.0\.1:5179:5179/.test(compose),
  noDind: !compose.includes('dind-sidecar'),
};
check.pass = Object.entries(check).filter(([key]) => key !== 'spike' && key !== 'pass').every(([, value]) => value === true);
console.log(JSON.stringify({ ...check, note: 'MCP bearer-token isolation is covered by test/mcp-server via test/typed-executor.test.js.' }, null, 2));
process.exitCode = check.pass ? 0 : 1;
