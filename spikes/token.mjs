import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Spike 5: verify credential sources without making a network call.
const cwd = resolve(new URL('..', import.meta.url).pathname);
const profile = JSON.parse(readFileSync(resolve(cwd, 'config/profile.example.json'), 'utf8'));
let remoteOk = false;
try {
  const url = new URL(profile.private_remote);
  remoteOk = url.protocol === 'https:' && !url.username && !url.password;
} catch { remoteOk = false; }
const check = {
  spike: 5,
  privateRemoteHttps: remoteOk,
  githubTokenEnv: Boolean(process.env.GH_TOKEN),
  remoteWriteFlag: process.env.CALM_SYNC_ALLOW_REMOTE_WRITE === '1',
  gatewayTokenEnv: Boolean(process.env.CALM_SYNC_LLM_TOKEN),
  upstreamUrlEnv: Boolean(process.env.CALM_SYNC_GATEWAY_URL),
};
check.pass = Object.values(check).filter((_, i) => i > 0).every(Boolean);
console.log(JSON.stringify({
  ...check,
  note: 'Set the env vars above from the host secret store; never embed credentials in the profile or remote URL. Real fetch/push must be re-run against the private repo.',
}, null, 2));
process.exitCode = check.pass ? 0 : 1;
