import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { buildContainerCapability } from '../src/build/container-builder.js';
import { BuilderClient } from '../src/builder/client.js';
import { makeFixture } from './helpers/git-fixture.js';

function fakeClient(calls, fixture) {
  return class FakeClient {
    constructor(options) {
      this.options = options;
    }

    async start() {
      calls.push({ method: 'start', options: this.options });
      return this;
    }

    async call(tool, args) {
      calls.push({ method: tool, args });
      if (tool === 'bundle_commit') {
        const branch = args.ref.replace(/^refs\/heads\//, '');
        const result = spawnSync('git', ['-C', fixture.work, 'update-ref', `refs/heads/${branch}`, fixture.landedSha], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        const out = join(this.options.artifactsPath, args.out);
        mkdirSync(dirname(out), { recursive: true });
        const bundle = spawnSync('git', ['-C', fixture.work, 'bundle', 'create', out, `refs/heads/${branch}`], { encoding: 'utf8' });
        assert.equal(bundle.status, 0, bundle.stderr);
        return { out, committed: fixture.landedSha };
      }
      return {};
    }

    stop() {
      calls.push({ method: 'stop' });
    }
  };
}

test('container builder drives validated tools, signs nothing by default and stops the sandbox', async () => {
  const fixture = makeFixture();
  try {
    const calls = [];
    const built = await buildContainerCapability({
      repo: fixture.origin, baseSha: fixture.baseSha, landedSha: fixture.landedSha,
      capability: { id: 'cap-abc12345', files: [], planVersion: 1 },
      profile: {
        pr: { branch_prefix: 'calm-sync/' }, commit_signing: 'none',
        builder: { image: 'calm-sync-builder:0.1.0' }, protected_paths: [],
      },
      clientFactory: (options) => new (fakeClient(calls, fixture))(options),
    });
    try {
      assert.equal(built.mode, 'container');
      assert.equal(built.branch, 'calm-sync/cap-abc12345');
      assert.equal(existsSync(built.bundle), true);
      const tools = calls.filter((item) => item.method !== 'start' && item.method !== 'stop').map((item) => item.method);
      assert.deepEqual(tools, ['clone_seed', 'apply_patch', 'bundle_commit', 'read_file', 'post_evidence']);
      assert.equal(calls.at(-1).method, 'stop');
    } finally {
      rmSync(built.scratch, { recursive: true, force: true });
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('BuilderClient reaches the sandbox only through the policy kernel on an internal network', async () => {
  const dockerCalls = [];
  const fetchCalls = [];
  const exec = (binary, args) => {
    assert.equal(binary, 'docker');
    dockerCalls.push(args);
    if (args[0] === 'network' && args[1] === 'inspect') return { status: 0, stdout: 'true\n', stderr: '' };
    if (args[0] === 'ps') return { status: 0, stdout: 'kernel123\n', stderr: '' };
    return { status: 0, stdout: 'ok\n', stderr: '' };
  };
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url.endsWith('/sandbox-health')) return { ok: true, json: async () => ({ ok: true }) };
    return { ok: true, json: async () => ({ result: { ok: true } }) };
  };
  const client = new BuilderClient({
    image: 'calm-sync-builder:0.1.0', token: 'sandbox-token', capability: 'cap-abc12345',
    seedPath: '/tmp/seed', artifactsPath: '/tmp/out', exec, fetchImpl,
    kernelUrl: 'http://127.0.0.1:8081/', kernelToken: 'ctl-token', kernelContainer: 'kernel123',
  });
  await client.start();
  const runArgs = dockerCalls.find((args) => args[0] === 'run');
  assert.ok(runArgs.includes('--user'));
  assert.ok(runArgs.includes('1000:1000'));
  assert.equal(runArgs.includes('-p'), false);
  assert.equal(runArgs.some((arg) => String(arg).includes('/var/run/docker.sock')), false);
  assert.ok(dockerCalls.some((args) => args[0] === 'network' && args[1] === 'connect'));
  assert.deepEqual(await client.call('read_file', { path: 'cli/a.ts' }), { ok: true });
  const executeCall = fetchCalls.find((item) => item.url.endsWith('/execute'));
  assert.equal(executeCall.init.headers.authorization, 'Bearer ctl-token');
  assert.equal(JSON.parse(executeCall.init.body).token, 'sandbox-token');
  client.stop();
  assert.ok(dockerCalls.some((args) => args[0] === 'network' && args[1] === 'disconnect'));
  assert.throws(() => new BuilderClient({
    image: 'calm-sync-builder:0.1.0', token: 'sandbox-token', capability: 'cap-abc12345',
    seedPath: '/tmp/seed', artifactsPath: '/tmp/out', exec, fetchImpl,
    kernelUrl: 'http://127.0.0.1:8081', kernelToken: '${CALM_SYNC_KERNEL_TOKEN}',
  }), /not configured/);
});
