import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicyServer } from '../src/policy/server.js';

test('policy kernel validates and executes sandbox tools with the sandbox token', async () => {
  const forwarded = [];
  const fetchImpl = async (url, init) => {
    forwarded.push({ url, init });
    if (url.endsWith('/health')) return { ok: true, status: 200, text: async () => '{"ok":true}' };
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ result: { ok: true } }),
    };
  };
  const server = createPolicyServer({ token: 'ctl-token', fetchImpl });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: 'Bearer ctl-token', 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(`${base}/validate`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ call: { tool: 'shell', args: {} }, ctx: { capability: 'cap-1' } }),
    })).status === 200, true);
    assert.equal((await fetch(`${base}/execute`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).status, 401);

    const rejected = await fetch(`${base}/execute`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        container: 'exec-cap-1', port: 8090, token: 'sandbox-token', capability: 'cap-1',
        tool: 'run_verification', args: { commands: ['rm -rf /'] },
      }),
    });
    assert.equal(rejected.status, 403);

    const executed = await fetch(`${base}/execute`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        container: 'exec-cap-1', port: 8090, token: 'sandbox-token', capability: 'cap-1',
        tool: 'read_file', args: { path: 'cli/a.ts' }, protectedPaths: [],
      }),
    });
    assert.equal(executed.status, 200);
    assert.deepEqual(await executed.json(), { result: { ok: true } });
    assert.equal(forwarded[0].url, 'http://exec-cap-1:8090/tools');
    assert.equal(forwarded[0].init.headers.authorization, 'Bearer sandbox-token');
    assert.deepEqual(JSON.parse(forwarded[0].init.body), {
      tool: 'read_file', args: { path: 'cli/a.ts' }, capability: 'cap-1',
    });

    const health = await fetch(`${base}/sandbox-health`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ container: 'exec-cap-1', port: 8090 }),
    });
    assert.equal(health.status, 200);
    assert.equal(forwarded.at(-1).url, 'http://exec-cap-1:8090/health');
  } finally {
    server.close();
  }
});
