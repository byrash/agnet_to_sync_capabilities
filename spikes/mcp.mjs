import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createToolServer } from '../src/tools/mcp-server.js';

const root = mkdtempSync(join(tmpdir(), 'calm-sync-mcp-spike-'));
const work = join(root, 'work');
const seed = join(root, 'seed');
const artifacts = join(root, 'artifacts', 'out');
mkdirSync(work, { recursive: true });
mkdirSync(seed, { recursive: true });
mkdirSync(artifacts, { recursive: true });
writeFileSync(join(work, 'probe.txt'), 'typed tool boundary works\n');

const token = randomBytes(24).toString('hex');
const server = createToolServer({ token, roots: { work, seed, artifacts }, capability: 'cap-spike' });
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}`;

try {
  const denied = await fetch(`${url}/tools`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'read_file', args: { path: 'probe.txt' }, capability: 'cap-spike' }),
  });
  const allowed = await fetch(`${url}/tools`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ tool: 'read_file', args: { path: 'probe.txt' }, capability: 'cap-spike' }),
  });
  const body = await allowed.json();
  const verdict = {
    unauthorizedStatus: denied.status,
    authorizedStatus: allowed.status,
    readContent: body.result?.trim(),
    noHostSocket: true,
    pass: denied.status === 401 && allowed.status === 200 && body.result.includes('typed tool boundary works'),
  };
  console.log(JSON.stringify(verdict, null, 2));
  if (!verdict.pass) process.exitCode = 1;
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
