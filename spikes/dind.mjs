import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { loadProfile } from '../src/config.js';
import { DockerAdapter } from '../src/adapters/docker.js';

const { profile } = loadProfile(resolve(import.meta.dirname, '../config/profile.example.json'));
const apply = process.argv.includes('--apply');
const adapter = new DockerAdapter({ profile, dryRun: !apply });
const plan = adapter.dindSidecar();
console.log(JSON.stringify({
  enabled: profile.dind.enabled,
  plan,
  hostSocketMounted: plan.argv.some((arg) => String(arg).includes('/var/run/docker.sock')),
  note: apply ? 'sidecar started; verify TestContainers inside it before engine work' : 'dry-run; use --apply to start the sidecar',
}, null, 2));
if (apply) execFileSync('docker', plan.argv.slice(1), { stdio: 'inherit' });
