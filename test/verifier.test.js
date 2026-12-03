import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { verifyCapability } from '../src/verify/verifier.js';
import { makeFixture } from './helpers/git-fixture.js';

test('host verifier recomputes diff, protected hits and ambiguous private hunks', () => {
  const fixture = makeFixture();
  try {
    const ok = verifyCapability({
      work: fixture.work, baseSha: fixture.baseSha, finalSha: fixture.landedSha,
      protectedPaths: [], privateManifest: {}, commands: ['git diff --check'],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.commands[0].exitCode, 0);
    assert.match(ok.hash, /^[0-9a-f]{64}$/);

    const blocked = verifyCapability({
      work: fixture.work, baseSha: fixture.baseSha, finalSha: fixture.landedSha,
      protectedPaths: [], commands: [],
      privateManifest: { capabilities: [{ commit: 'private-1', files: [{ path: 'cli/a.ts', ambiguous: true, ranges: [] }] }] },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.privateOverlaps[0].ambiguous, true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
