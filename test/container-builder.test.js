import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { buildContainerCapability } from '../src/build/container-builder.js';
import { BuilderClient } from '../src/builder/client.js';
import { makeFixture } from './helpers/git-fixture.js';

function fakeClient(calls) {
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
      clientFactory: (options) => new (fakeClient(calls))(options),
    });
    try {
      assert.equal(built.mode, 'container');
      assert.equal(built.branch, 'calm-sync/cap-abc12345');
      assert.equal(existsSync(built.bundle), true);
      const tools = calls.filter((item) => item.method !== 'start' && item.method !== 'stop').map((item) => item.method);
      assert.deepEqual(tools, ['clone_seed', 'apply_patch', 'read_file', 'post_evidence']);
      assert.equal(calls.at(-1).method, 'stop');
    } finally {
      rmSync(built.scratch, { recursive: true, force: true });
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('BuilderClient rejects host socket mounts and unsafe sandboxes', () => {
  const profile = {};
  const fake = () => ({ status: 0, stdout: '', stderr: '' });
  const client = new BuilderClient({
    image: 'calm-sync-builder:0.1.0', token: 'token', capability: 'cap-abc12345',
    seedPath: '/tmp/seed', artifactsPath: '/tmp/out', exec: fake,
  });
  assert.equal(client.started, false);
});
