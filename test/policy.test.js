import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DockerAdapter } from '../src/adapters/docker.js';
import { diffTouchesProtected, isArgvSafeBranch, validateToolCall } from '../src/policy/kernel.js';

const ctx = {
  capability: 'cap-abc12345',
  roots: { work: '/work', seed: '/seed', artifacts: '/artifacts/out' },
  protectedPaths: ['**/security-insights.yml', '.github/workflows/**', 'brand/**'],
};

test('tool calls are confined to the declared roots', () => {
  assert.equal(validateToolCall({ tool: 'read_file', args: { path: 'src/a.ts' } }, ctx).ok, true);
  assert.equal(validateToolCall({ tool: 'read_file', args: { path: '../private/a.ts' } }, ctx).ok, false);
  assert.equal(validateToolCall({ tool: 'clone_seed', args: { seed: '/seed/cap.bundle', work: '/work' } }, ctx).ok, true);
  assert.equal(validateToolCall({ tool: 'bundle_commit', args: {
    ref: 'refs/heads/calm-sync/cap-abc12345', out: '/artifacts/out/cap/commit.bundle',
  } }, ctx).ok, true);
});

test('unknown tools, commands and cross-capability evidence are rejected', () => {
  assert.equal(validateToolCall({ tool: 'shell', args: {} }, ctx).ok, false);
  assert.equal(validateToolCall({ tool: 'run_verification', args: { commands: ['rm -rf /'] } }, ctx).ok, false);
  assert.equal(validateToolCall({ tool: 'run_verification', args: { commands: ['npm test --workspace cli'] } }, ctx).ok, true);
  assert.equal(validateToolCall({ tool: 'post_evidence', args: { capability: 'cap-other' } }, ctx).ok, false);
});

test('protected paths are detected with gitignore-style patterns', () => {
  assert.deepEqual(diffTouchesProtected(['.github/workflows/build.yml', 'cli/a.ts'], ctx.protectedPaths), ['.github/workflows/build.yml']);
  assert.deepEqual(diffTouchesProtected(['docs/security-insights.yml'], ctx.protectedPaths), ['docs/security-insights.yml']);
  assert.deepEqual(diffTouchesProtected(['security-insights.yml'], ctx.protectedPaths), ['security-insights.yml']);
  assert.deepEqual(diffTouchesProtected(['brand'], ctx.protectedPaths), ['brand']);
  const verdict = validateToolCall({ tool: 'apply_patch', args: { changedPaths: ['brand/logo.svg'] } }, ctx);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(' '), /protected/);
});

test('branch names are argv-safe', () => {
  assert.equal(isArgvSafeBranch('calm-sync/cap-abc12345'), true);
  assert.equal(isArgvSafeBranch('calm-sync/../evil'), false);
  assert.equal(isArgvSafeBranch('main'), false);
  assert.equal(isArgvSafeBranch('calm-sync/x; rm -rf /'), false);
});

test('docker adapter never mounts the host socket', () => {
  const adapter = new DockerAdapter({ profile: {}, dryRun: true });
  assert.throws(
    () => adapter.docker(['run', '-v', '/var/run/docker.sock:/var/run/docker.sock']),
    /host Docker socket/,
  );
  const builder = adapter.builder({ capability: 'cap-abc12345', seedPath: '/tmp/seed.bundle', artifactsPath: '/tmp/out' });
  assert.equal(builder.argv.includes('--cap-drop'), true);
  assert.equal(builder.argv.includes('--read-only'), true);
});
