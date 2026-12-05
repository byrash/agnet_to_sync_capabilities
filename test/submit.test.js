import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/state/store.js';
import { createApproval } from '../src/state/approvals.js';
import { applyRepoint, applySubmission } from '../src/host/submit.js';
import { decideCapability } from '../src/host/actions.js';
import { git, makeFixture } from './helpers/git-fixture.js';

const exampleProfile = new URL('../config/profile.example.json', import.meta.url).pathname;

function setup() {
  const fixture = makeFixture();
  const root = join(fixture.root, 'factory');
  mkdirSync(join(root, 'config'), { recursive: true });
  const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
  Object.assign(profile, {
    oss_path: fixture.origin, private_path: fixture.origin,
    cursor: fixture.baseSha, private_capabilities: 'config/private-capabilities.example.json',
    pr: { ...profile.pr, codeownersPath: '.github/CODEOWNERS', stackLink: false },
  });
  mkdirSync(join(root, '.github'), { recursive: true });
  writeFileSync(join(root, '.github/CODEOWNERS'), 'cli/ @alice @org/calm-team\n* @bob\n');
  const profilePath = join(root, 'config/profile.json');
  writeFileSync(profilePath, JSON.stringify(profile));
  const bundle = join(fixture.root, 'commit.bundle');
  const branch = 'calm-sync/cap-abc12345';
  git(fixture.work, ['checkout', '-B', branch, fixture.landedSha]);
  git(fixture.work, ['bundle', 'create', bundle, `refs/heads/${branch}`]);
  git(fixture.work, ['checkout', 'main']);
  return { fixture, root, profilePath, bundle, branch };
}

function setupCapability(ctx, store, { state = 'PR_APPROVED', lease = null, parent = null, prNumber = null } = {}) {
  const cap = {
    id: 'cap-abc12345', state, subject: 'feat: test capability',
    finalSha: ctx.fixture.landedSha, diffHash: 'abc123', baseSha: ctx.fixture.baseSha,
    plan: { version: 1, parentCapabilities: parent ? [parent] : [] },
    branch: ctx.branch, bundle: ctx.bundle, conflictClass: 'CLEAN_CHERRY_PICK',
    verification: { ok: true }, recordedRemoteSha: lease, prNumber,
  };
  const approval = createApproval({
    capability: cap.id, finalSha: cap.finalSha, diffHash: cap.diffHash,
    baseSha: cap.baseSha, planVersion: 1, actor: 'pipeline',
  });
  store.setCapability(cap.id, cap, 'verifier');
  store.data.approvals[cap.id] = approval;
  store.save();
  return cap;
}

function fakeExec(openPRs = [], { failCreate = false } = {}) {
  const edits = [];
  return {
    edits,
    exec(binary, args, options) {
      if (binary === 'gh') {
        if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(openPRs), stderr: '' };
        if (args[1] === 'create') return failCreate
          ? { status: 1, stdout: '', stderr: 'boom' }
          : { status: 0, stdout: 'https://github.com/org/private/pull/42\n', stderr: '' };
        if (args[1] === 'edit') {
          edits.push(args);
          return { status: 0, stdout: '', stderr: '' };
        }
      }
      return spawnSync(binary, args, options);
    },
  };
}

const env = { ...process.env, GH_TOKEN: 'scoped-token', CALM_SYNC_ALLOW_REMOTE_WRITE: '1' };

test('first publication pushes with a lease and creates a draft PR', () => {
  const ctx = setup();
  try {
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store);
    const fake = fakeExec();
    const result = applySubmission({
      storePath, profilePath: ctx.profilePath, capability: 'cap-abc12345',
      env, root: ctx.root, exec: fake.exec, remoteOverride: ctx.fixture.origin,
    });
    assert.equal(result.pushed, true);
    assert.equal(result.pr.number, 42);
    const cap = new StateStore(storePath).capability('cap-abc12345');
    assert.equal(cap.state, 'PR_CREATED');
    assert.equal(cap.recordedRemoteSha, ctx.fixture.landedSha);
    assert.equal(git(ctx.fixture.origin, ['rev-parse', `refs/heads/${ctx.branch}`]), ctx.fixture.landedSha);
    assert.equal(new StateStore(storePath).data.prs['cap-abc12345'].state, 'open');
    assert.equal(new StateStore(storePath).verifyAudit(), true);
    assert.match(readFileSync(join(ctx.root, '.state/artifacts/cap-abc12345/pr-body.md'), 'utf8'), /cap-abc12345/);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('resume with an equal remote head skips the push and reuses the open PR', () => {
  const ctx = setup();
  try {
    git(ctx.fixture.origin, ['update-ref', `refs/heads/${ctx.branch}`, ctx.fixture.landedSha]);
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store, { lease: ctx.fixture.landedSha });
    const existing = [{
      number: 7, url: 'https://github.com/org/private/pull/7',
      headRefName: ctx.branch, headRefOid: ctx.fixture.landedSha, baseRefName: 'main',
    }];
    const result = applySubmission({
      storePath, profilePath: ctx.profilePath, capability: 'cap-abc12345',
      env, root: ctx.root, exec: fakeExec(existing).exec, remoteOverride: ctx.fixture.origin,
    });
    assert.equal(result.pushed, false);
    assert.equal(result.pr.number, 7);
    assert.equal(new StateStore(storePath).capability('cap-abc12345').prNumber, 7);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('no CODEOWNERS match enters AWAITING_DECISION(REVIEWERS)', () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.root, '.github/CODEOWNERS'), 'docs/ @bob\n');
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store);
    const result = applySubmission({
      storePath, profilePath: ctx.profilePath, capability: 'cap-abc12345',
      env, root: ctx.root, exec: fakeExec().exec, remoteOverride: ctx.fixture.origin,
    });
    assert.equal(result.state, 'AWAITING_DECISION');
    const cap = new StateStore(storePath).capability('cap-abc12345');
    assert.equal(cap.reason, 'REVIEWERS');
    assert.equal(cap.returnState, 'PR_CREATED');
    assert.equal(new StateStore(storePath).verifyAudit(), true);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('deciding REVIEWERS re-derives CODEOWNERS and requests reviewers before PR_CREATED', () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.root, '.github/CODEOWNERS'), 'docs/ @bob\n');
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store);
    const submitted = applySubmission({
      storePath, profilePath: ctx.profilePath, capability: 'cap-abc12345',
      env, root: ctx.root, exec: fakeExec().exec, remoteOverride: ctx.fixture.origin,
    });
    assert.equal(submitted.state, 'AWAITING_DECISION');
    writeFileSync(join(ctx.root, '.github/CODEOWNERS'), 'cli/ @alice @org/calm-team\n');
    const fake = fakeExec();
    const decided = decideCapability({
      storePath, capability: 'cap-abc12345', decision: 'route to cli owners',
      actor: 'alice', profilePath: ctx.profilePath, env, root: ctx.root, exec: fake.exec,
    });
    assert.equal(decided.state, 'PR_CREATED');
    assert.deepEqual(decided.reviewers, ['@alice', '@org/calm-team']);
    assert.ok(fake.edits.some((args) => args.includes('--add-reviewer')));
    assert.equal(new StateStore(storePath).capability('cap-abc12345').state, 'PR_CREATED');
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('a stale or missing lease stops before any push', () => {
  const ctx = setup();
  try {
    git(ctx.fixture.origin, ['update-ref', `refs/heads/${ctx.branch}`, ctx.fixture.baseSha]);
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store);
    assert.throws(() => applySubmission({
      storePath, profilePath: ctx.profilePath, capability: 'cap-abc12345',
      env, root: ctx.root, exec: fakeExec().exec, remoteOverride: ctx.fixture.origin,
    }), /lease is missing or stale/);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('PR creation failure records PR_CREATE_FAILED with the pushed head durable', () => {
  const ctx = setup();
  try {
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store);
    assert.throws(() => applySubmission({
      storePath, profilePath: ctx.profilePath, capability: 'cap-abc12345',
      env, root: ctx.root, exec: fakeExec([], { failCreate: true }).exec, remoteOverride: ctx.fixture.origin,
    }), /gh pr create/);
    const cap = new StateStore(storePath).capability('cap-abc12345');
    assert.equal(cap.state, 'PR_CREATE_FAILED');
    assert.equal(cap.recordedRemoteSha, ctx.fixture.landedSha);
    assert.equal(git(ctx.fixture.origin, ['rev-parse', `refs/heads/${ctx.branch}`]), ctx.fixture.landedSha);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});

test('repoint edits bases bottom-up only after every published level is approved', () => {
  const ctx = setup();
  try {
    git(ctx.fixture.origin, ['update-ref', `refs/heads/${ctx.branch}`, ctx.fixture.landedSha]);
    const storePath = join(ctx.fixture.root, 'state.sqlite');
    const store = new StateStore(storePath);
    setupCapability(ctx, store, { parent: 'cap-parent', prNumber: 42 });
    store.setCapability('cap-parent', { state: 'PR_CREATED', plan: { parentCapabilities: [] } }, 'host');
    store.upsertPR('cap-abc12345', { number: 42, state: 'open', branch: ctx.branch, headSha: ctx.fixture.landedSha });
    const fake = fakeExec();
    const result = applyRepoint({
      storePath, profilePath: ctx.profilePath, parentId: 'cap-parent',
      env, root: ctx.root, exec: fake.exec, remoteOverride: ctx.fixture.origin,
    });
    assert.equal(result.edited.length, 1);
    assert.deepEqual(fake.edits[0].slice(0, 4), ['pr', 'edit', '42', '--base']);
    assert.equal(fake.edits[0][4], 'main');
    const cap = new StateStore(storePath).capability('cap-abc12345');
    assert.equal(cap.baseBranch, 'main');
    assert.equal(new StateStore(storePath).verifyAudit(), true);
  } finally {
    rmSync(ctx.fixture.root, { recursive: true, force: true });
  }
});
