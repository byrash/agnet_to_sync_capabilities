import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownersForPaths, parseCodeowners } from '../src/policy/codeowners.js';
import { GitHubAdapter } from '../src/adapters/github.js';

const profile = { pr: { branch_prefix: 'calm-sync/', label: 'calm-sync' } };

test('CODEOWNERS uses the last matching pattern and keeps users and teams', () => {
  const rules = parseCodeowners(`# comment
cli/ @alice @org/calm-team
*.ts @bob
cli/a.ts @carol
invalid @not a user
`);
  assert.deepEqual(ownersForPaths(rules, ['cli/a.ts']), ['@carol']);
  assert.deepEqual(ownersForPaths(rules, ['cli/b.ts']), ['@bob']);
  assert.deepEqual(ownersForPaths(rules, ['docs/readme.md']), []);
  assert.deepEqual(ownersForPaths(rules, ['root.ts']), ['@bob']);
});

test('reviewer and stack commands are argv arrays with safe values', () => {
  const adapter = new GitHubAdapter({ profile, dryRun: true });
  assert.deepEqual(adapter.addReviewers(42, ['@alice', '@org/calm-team']), [
    'gh', 'pr', 'edit', '42', '--add-reviewer', 'alice', '--add-reviewer', 'org/calm-team',
  ]);
  assert.throws(() => adapter.addReviewers(42, ['alice; rm -rf /']), /invalid reviewer/);
  assert.deepEqual(adapter.linkStack([1, 2, 1]), ['gh', 'stack', 'link', '1', '2']);
  assert.throws(() => adapter.linkStack([1]), /at least two/);
});
