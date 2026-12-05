import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractLanded } from '../src/discovery/merge-strategy.js';
import { git, makeFixture } from './helpers/git-fixture.js';

function parents(repo, sha) {
  return git(repo, ['rev-list', '--parents', '-n', '1', sha]).trim().split(/\s+/).slice(1);
}

test('squash merge yields the single landed commit on main', () => {
  const fixture = makeFixture();
  try {
    git(fixture.work, ['merge', '--squash', 'feature']);
    git(fixture.work, ['commit', '-m', 'fix: encoded paths (#3932)']);
    const mergeSha = git(fixture.work, ['rev-parse', 'HEAD']);
    const result = extractLanded({
      repo: fixture.work, mergeSha, baseSha: fixture.baseSha,
      prCommits: [{ sha: fixture.landedSha }],
    });
    assert.equal(result.strategy, 'squash');
    assert.equal(result.complete, true);
    assert.deepEqual(result.landedShas, [mergeSha]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('multi-commit PR squashed to one landed commit is not misread as rebase-merge', () => {
  const fixture = makeFixture();
  try {
    git(fixture.work, ['checkout', 'feature']);
    git(fixture.work, ['config', 'user.email', 'sync@localhost']);
    git(fixture.work, ['config', 'user.name', 'CALM Sync']);
    writeFileSync(join(fixture.work, 'docs/second.md'), 'second commit\n');
    git(fixture.work, ['add', '-A']);
    git(fixture.work, ['commit', '-m', 'feat: second PR commit']);
    const prCommits = git(fixture.work, ['rev-list', '--reverse', `${fixture.baseSha}..feature`])
      .split('\n').filter(Boolean).map((sha) => ({ sha }));
    assert.equal(prCommits.length, 2);
    git(fixture.work, ['checkout', 'main']);
    git(fixture.work, ['merge', '--squash', 'feature']);
    git(fixture.work, ['commit', '-m', 'fix: combined capability (#42)']);
    const mergeSha = git(fixture.work, ['rev-parse', 'HEAD']);
    const result = extractLanded({
      repo: fixture.work, mergeSha, baseSha: fixture.baseSha, prCommits,
    });
    assert.equal(result.strategy, 'squash');
    assert.equal(result.complete, true);
    assert.deepEqual(result.landedShas, [mergeSha]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('merge commit preserves only non-merge commits when replay tree matches', () => {
  const fixture = makeFixture();
  try {
    git(fixture.work, ['checkout', 'feature']);
    git(fixture.work, ['config', 'user.email', 'sync@localhost']);
    git(fixture.work, ['config', 'user.name', 'CALM Sync']);
    git(fixture.work, ['checkout', '-b', 'side', 'feature']);
    writeFileSync(join(fixture.work, 'docs/side.md'), 'side branch\n');
    git(fixture.work, ['add', '-A']);
    git(fixture.work, ['commit', '-m', 'feat: side work']);
    git(fixture.work, ['checkout', 'feature']);
    git(fixture.work, ['merge', '--no-ff', 'side', '-m', 'chore: internal merge']);
    const internalMerge = git(fixture.work, ['rev-parse', 'HEAD']);
    const featureCommits = git(fixture.work, ['rev-list', '--reverse', `${fixture.baseSha}..HEAD`])
      .split('\n').filter(Boolean)
      .map((sha) => ({ sha, parents: parents(fixture.work, sha) }));
    git(fixture.work, ['checkout', 'main']);
    git(fixture.work, ['merge', '--no-ff', 'feature', '-m', 'Merge PR #12']);
    const mergeSha = git(fixture.work, ['rev-parse', 'HEAD']);

    const result = extractLanded({ repo: fixture.work, mergeSha, prCommits: featureCommits });
    assert.equal(result.strategy, 'merge-commit');
    assert.equal(result.complete, true);
    assert.equal(result.landedShas.includes(internalMerge), false);
    assert.equal(result.landedShas.length, 2);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rebase-merge maps PR commits to landed SHAs by patch-id', () => {
  const fixture = makeFixture();
  try {
    git(fixture.work, ['checkout', 'feature']);
    git(fixture.work, ['config', 'user.email', 'sync@localhost']);
    git(fixture.work, ['config', 'user.name', 'CALM Sync']);
    writeFileSync(join(fixture.work, 'docs/second.md'), 'second commit\n');
    git(fixture.work, ['add', '-A']);
    git(fixture.work, ['commit', '-m', 'feat: second PR commit']);
    const prCommits = git(fixture.work, ['rev-list', '--reverse', `${fixture.baseSha}..feature`])
      .split('\n').filter(Boolean).map((sha) => ({ sha }));
    git(fixture.work, ['checkout', 'main']);
    for (const commit of prCommits) git(fixture.work, ['cherry-pick', commit.sha]);
    const mergeSha = git(fixture.work, ['rev-parse', 'HEAD']);

    const result = extractLanded({ repo: fixture.work, mergeSha, baseSha: fixture.baseSha, prCommits });
    assert.equal(result.strategy, 'rebase-merge');
    assert.equal(result.complete, true);
    assert.equal(result.landedShas.length, prCommits.length);
    assert.equal(result.landedShas.every((sha) => git(fixture.work, ['cat-file', '-e', `${sha}^{commit}`]) === ''), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('missing PR commit fails closed instead of guessing a landed SHA', () => {
  const fixture = makeFixture();
  try {
    const prCommits = git(fixture.work, ['rev-list', '--reverse', `${fixture.baseSha}..feature`])
      .split('\n').filter(Boolean).map((sha) => ({ sha }));
    git(fixture.work, ['checkout', 'main']);
    for (const commit of prCommits) git(fixture.work, ['cherry-pick', commit.sha]);
    git(fixture.work, ['commit', '--allow-empty', '-m', 'feat: another landed commit']);
    const mergeSha = git(fixture.work, ['rev-parse', 'HEAD']);
    const result = extractLanded({
      repo: fixture.work, mergeSha, baseSha: fixture.baseSha,
      prCommits: [...prCommits, { sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }],
    });
    assert.equal(result.complete, false);
    assert.match(result.reason, /not available locally|mapping/);
    assert.deepEqual(result.landedShas, []);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
