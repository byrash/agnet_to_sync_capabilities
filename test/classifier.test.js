import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { classify } from '../src/build/classifier.js';
import { makeFixture } from './helpers/git-fixture.js';

test('conflict ladder distinguishes present, clean and protected changes', () => {
  const clean = makeFixture();
  try {
    const result = classify({ repo: clean.origin, baseSha: clean.baseSha, landedSha: clean.landedSha });
    assert.equal(result.conflictClass, 'CLEAN_CHERRY_PICK');
    const present = classify({ repo: clean.origin, baseSha: clean.landedSha, landedSha: clean.landedSha });
    assert.equal(present.conflictClass, 'ALREADY_PRESENT');
  } finally {
    rmSync(clean.root, { recursive: true, force: true });
  }

  const protectedFixture = makeFixture({ protectedPath: true });
  try {
    const result = classify({
      repo: protectedFixture.origin, baseSha: protectedFixture.baseSha,
      landedSha: protectedFixture.landedSha, protectedPaths: ['.github/workflows/**'],
    });
    assert.equal(result.conflictClass, 'PRIVATE_DIVERGENT');
  } finally {
    rmSync(protectedFixture.root, { recursive: true, force: true });
  }
});
