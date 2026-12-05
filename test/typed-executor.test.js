import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { executeTool, ToolRejected } from '../src/tools/typed-executor.js';
import { createToolServer } from '../src/tools/mcp-server.js';
import { git, makeFixture } from './helpers/git-fixture.js';

function setup(protectedPaths = []) {
  const fixture = makeFixture();
  const seed = join(fixture.root, 'seed');
  const work = join(fixture.root, 'work-copy');
  const artifacts = join(fixture.root, 'artifacts', 'out');
  mkdirSync(seed, { recursive: true });
  mkdirSync(artifacts, { recursive: true });
  const baseRef = 'refs/heads/calm-sync-seed/cap/base';
  git(fixture.origin, ['update-ref', baseRef, fixture.baseSha]);
  git(fixture.origin, ['bundle', 'create', join(seed, 'seed.bundle'), baseRef]);
  writeFileSync(join(seed, 'patch.diff'), `${git(fixture.work, ['diff', fixture.baseSha, fixture.landedSha])}\n`);
  return {
    fixture, seed, work, artifacts, baseRef,
    roots: { seed, work, artifacts },
    ctx: { roots: { seed, work, artifacts }, capability: 'cap-test', protectedPaths, timeoutMs: 30_000 },
  };
}

test('typed tools clone, read, search, patch, post evidence and bundle a commit', () => {
  const ctx = setup();
  try {
    executeTool({ tool: 'clone_seed', args: { seed: 'seed.bundle', base_ref: ctx.baseRef } }, ctx.ctx);
    assert.match(executeTool({ tool: 'read_file', args: { path: 'cli/a.ts' } }, ctx.ctx), /a = 1/);
    assert.match(executeTool({ tool: 'search', args: { query: 'export const a', path: '.' } }, ctx.ctx), /cli\/a\.ts/);
    executeTool({ tool: 'apply_patch', args: { patch_ref: 'patch.diff', changedPaths: ['cli/a.ts'] } }, ctx.ctx);
    assert.match(executeTool({ tool: 'read_file', args: { path: 'cli/a.ts' } }, ctx.ctx), /a = 2/);
    const posted = [];
    const evidence = executeTool({ tool: 'post_evidence', args: { diff_ref: 'abc', log_ref: 'log' } },
      { ...ctx.ctx, postEvidence: (cap, record) => posted.push({ cap, record }) });
    assert.match(evidence.out, /cap-test\/evidence\.json/);
    assert.equal(posted[0].cap, 'cap-test');

    git(ctx.work, ['config', 'user.email', 'sync@localhost']);
    git(ctx.work, ['config', 'user.name', 'CALM Sync']);
    git(ctx.work, ['checkout', '-B', 'calm-sync/cap-test']);
    git(ctx.work, ['add', '-A']);
    git(ctx.work, ['commit', '-m', 'feat: port']);
    const bundle = executeTool({ tool: 'bundle_commit', args: { ref: 'refs/heads/calm-sync/cap-test', out: 'cap-test/commit.bundle' } }, ctx.ctx);
    const verify = spawnSync('git', ['bundle', 'verify', bundle.out], { encoding: 'utf8' });
    assert.equal(verify.status, 0);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('bundle_commit commits staged changes with landed author, message and trailers', () => {
  const ctx = setup();
  try {
    executeTool({ tool: 'clone_seed', args: { seed: 'seed.bundle', base_ref: ctx.baseRef } }, ctx.ctx);
    executeTool({ tool: 'apply_patch', args: { patch_ref: 'patch.diff', changedPaths: ['cli/a.ts'] } }, ctx.ctx);
    const bundled = executeTool({
      tool: 'bundle_commit',
      args: {
        ref: 'refs/heads/calm-sync/cap-test',
        out: 'cap-test/commit.bundle',
        message: 'feat: port capability',
        author: 'Ada Lovelace <ada@example.com>',
        authorDate: '2026-12-01T00:00:00+00:00',
        trailers: ['Capability-ID: cap-test', 'OSS-Commit: abc123'],
      },
    }, ctx.ctx);
    assert.equal(bundled.committed.length, 40);
    assert.equal(git(ctx.work, ['log', '-1', '--format=%an <%ae>']), 'Ada Lovelace <ada@example.com>');
    assert.equal(git(ctx.work, ['log', '-1', '--format=%s']), 'feat: port capability');
    assert.match(git(ctx.work, ['log', '-1', '--format=%b']), /Capability-ID: cap-test/);
    assert.equal(spawnSync('git', ['bundle', 'verify', bundled.out], { encoding: 'utf8' }).status, 0);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('typed tools reject path escapes, unknown capabilities and protected paths', () => {
  const ctx = setup(['cli/**']);
  try {
    executeTool({ tool: 'clone_seed', args: { seed: 'seed.bundle', base_ref: ctx.baseRef } }, ctx.ctx);
    assert.throws(() => executeTool({ tool: 'read_file', args: { path: '../../etc/passwd' } }, ctx.ctx), ToolRejected);
    assert.throws(() => executeTool({ tool: 'post_evidence', args: { capability: 'other-cap' } }, ctx.ctx), ToolRejected);
    assert.throws(() => executeTool({ tool: 'apply_patch', args: { patch_ref: 'patch.diff', changedPaths: ['cli/a.ts'] } }, ctx.ctx), /protected paths/);
    assert.throws(() => executeTool({ tool: 'run_verification', args: { commands: ['rm -rf /'] } }, ctx.ctx), /command is not in the allowlist/);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('MCP tool server authenticates its bearer token before executing tools', async () => {
  const ctx = setup();
  const server = createToolServer({ token: 'sandbox-token', roots: ctx.roots, capability: 'cap-test' });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${url}/tools`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'clone_seed', args: { seed: 'seed.bundle', base_ref: ctx.baseRef }, capability: 'cap-test' }),
    })).status, 401);
    const ok = await fetch(`${url}/tools`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sandbox-token' },
      body: JSON.stringify({ tool: 'clone_seed', args: { seed: 'seed.bundle', base_ref: ctx.baseRef }, capability: 'cap-test' }),
    });
    assert.equal(ok.status, 200);
    assert.match((await ok.json()).result.work, /work-copy/);
  } finally {
    server.close();
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});
