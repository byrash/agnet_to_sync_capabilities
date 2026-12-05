import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state/store.js';
import { approveCapability } from '../src/host/actions.js';
import { createApproval } from '../src/state/approvals.js';
import { prepareRepoint } from '../src/host/repoint.js';
import { applyRepoint } from '../src/host/submit.js';
import { git, makeFixture } from './helpers/git-fixture.js';

const exampleProfile = new URL('../config/profile.example.json', import.meta.url).pathname;
const env = { ...process.env, GH_TOKEN: 'scoped-token', CALM_SYNC_ALLOW_REMOTE_WRITE: '1' };

function fakeExec() {
  const edits = [];
  return {
    edits,
    exec(binary, args, options) {
      if (binary === 'gh') {
        if (args[1] === 'list') return { status: 0, stdout: '[]', stderr: '' };
        if (args[1] === 'edit') {
          edits.push(args);
          return { status: 0, stdout: '', stderr: '' };
        }
      }
      return spawnSync(binary, args, options);
    },
  };
}

test('prepare rewrites a descendant, requires fresh approval, then pushes with a lease', () => {
  const fixture = makeFixture();
  try {
    const root = join(fixture.root, 'factory');
    mkdirSync(join(root, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin, private_path: fixture.origin,
      cursor: fixture.baseSha, private_capabilities: 'config/private-capabilities.example.json',
    });
    const profilePath = join(root, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, '.github/CODEOWNERS'), '* @alice\n');

    const branch = 'calm-sync/cap-abc12345';
    const bundle = join(fixture.root, 'commit.bundle');
    git(fixture.work, ['checkout', '-B', branch, fixture.landedSha]);
    git(fixture.work, ['bundle', 'create', bundle, `refs/heads/${branch}`]);
    git(fixture.origin, ['update-ref', `refs/heads/${branch}`, fixture.landedSha]);

    git(fixture.work, ['checkout', 'main']);
    writeFileSync(join(fixture.work, 'docs/new-base.md'), 'new base\n');
    git(fixture.work, ['add', '-A']);
    git(fixture.work, ['commit', '-m', 'chore: advance main']);
    git(fixture.work, ['push', 'origin', 'main']);
    const newMain = git(fixture.origin, ['rev-parse', 'main']);

    const storePath = join(fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    const approval = createApproval({
      capability: 'cap-abc12345', finalSha: fixture.landedSha, diffHash: 'old-hash',
      baseSha: fixture.baseSha, planVersion: 1, actor: 'pipeline',
    });
    store.setCapability('cap-abc12345', {
      state: 'PR_CREATED', branch, bundle, finalSha: fixture.landedSha,
      diffHash: 'old-hash', baseSha: fixture.baseSha, recordedRemoteSha: fixture.landedSha,
      prNumber: 42, plan: { version: 1, parentCapabilities: ['cap-parent'] },
    }, 'host');
    store.data.approvals['cap-abc12345'] = approval;
    store.setCapability('cap-parent', { state: 'PR_CREATED', plan: { parentCapabilities: [] } }, 'host');
    store.upsertPR('cap-abc12345', {
      number: 42, state: 'open', branch, headSha: fixture.landedSha, recordedRemoteSha: fixture.landedSha,
    });
    store.save();

    const prepared = prepareRepoint({
      storePath, profilePath, parentId: 'cap-parent', mainSha: newMain,
      objectsRepo: fixture.work, root,
    });
    assert.equal(prepared.prepared.length, 1);
    const staged = new StateStore(storePath).capability('cap-abc12345');
    assert.equal(staged.state, 'AWAITING_APPROVAL');
    assert.equal(staged.baseSha, newMain);
    assert.notEqual(staged.finalSha, fixture.landedSha);
    assert.equal(staged.approvalKind, 'repoint');

    approveCapability({ storePath, capability: 'cap-abc12345', actor: 'alice' });
    const fake = fakeExec();
    const applied = applyRepoint({
      storePath, profilePath, parentId: 'cap-parent', env, root,
      exec: fake.exec, remoteOverride: fixture.origin,
    });
    assert.equal(applied.pushes.length, 1);
    assert.equal(applied.edited.length, 1);
    assert.equal(git(fixture.origin, ['rev-parse', `refs/heads/${branch}`]), staged.finalSha);
    assert.equal(new StateStore(storePath).capability('cap-abc12345').state, 'PR_CREATED');
    assert.equal(new StateStore(storePath).verifyAudit(), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
