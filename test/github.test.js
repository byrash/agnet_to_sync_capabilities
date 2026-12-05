import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubAdapter } from '../src/adapters/github.js';

const profile = { pr: { branch_prefix: 'calm-sync/', label: 'calm-sync' }, default_branch: 'main' };

test('dry-run builds argv plans without credentials and never accepts unsafe branches', () => {
  const adapter = new GitHubAdapter({ profile, env: {}, dryRun: true });
  const push = adapter.pushPlan({ branch: 'calm-sync/cap-abc12345', headSha: 'a'.repeat(40) });
  assert.deepEqual(push.argv.slice(0, 2), ['git', 'push']);
  assert.match(push.argv[2], /^-u|--force-with-lease/);
  const rewrite = adapter.pushPlan({ branch: 'calm-sync/cap-abc12345', headSha: 'b'.repeat(40), recordedRemoteSha: 'a'.repeat(40) });
  assert.match(rewrite.argv.join(' '), /--force-with-lease=refs\/heads\/calm-sync\/cap-abc12345:a{40}/);
  const pr = adapter.createDraftPR({ branch: 'calm-sync/cap-abc12345', base: 'main', title: 'feat: x', bodyFile: '/tmp/body.md' });
  const stacked = adapter.createDraftPR({ branch: 'calm-sync/cap-def67890', base: 'calm-sync/cap-abc12345', title: 'feat: y', bodyFile: '/tmp/body.md' });
  assert.ok(stacked.argv.includes('calm-sync/cap-abc12345'));
  assert.equal(pr.argv[1], 'pr');
  assert.equal(pr.argv.includes('--draft'), true);
  assert.equal(pr.argv.includes('--label'), true);
  assert.throws(() => adapter.createDraftPR({ branch: 'main; rm -rf /', base: 'main', title: 'x', bodyFile: 'b' }), /invalid branch/);
});

test('apply requires an explicit write flag and a scoped token', () => {
  const adapter = new GitHubAdapter({ profile, env: {}, dryRun: false });
  assert.throws(() => adapter.assertWriteAllowed(), /CALM_SYNC_ALLOW_REMOTE_WRITE/);
  const allowed = new GitHubAdapter({ profile, env: { GH_TOKEN: 'token', CALM_SYNC_ALLOW_REMOTE_WRITE: '1' }, dryRun: false });
  assert.doesNotThrow(() => allowed.assertWriteAllowed());
});
