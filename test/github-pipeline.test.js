import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OfflineRouter } from '../src/llm/offline-router.js';
import { StateStore } from '../src/state/store.js';
import { run } from '../src/orchestrator.js';
import { makeFixture } from './helpers/git-fixture.js';

const exampleProfile = new URL('../config/profile.example.json', import.meta.url).pathname;
const exampleManifest = new URL('../config/private-capabilities.example.json', import.meta.url).pathname;

function fakeFetch(fixture) {
  const pr = {
    number: 3932, title: 'fix(calm-hub-ui): encode path segments', body: 'OSS description',
    merged_at: '2026-12-02T00:00:00Z', merge_commit_sha: fixture.landedSha,
    base: { sha: fixture.baseSha }, head: { sha: fixture.landedSha },
  };
  return async (url) => {
    const body = url.includes('/pulls/3932/commits')
      ? [{ sha: fixture.landedSha, parents: [fixture.baseSha] }]
      : url.includes('/pulls/3932/') ? []
        : url.includes('/pulls/3932') ? [pr]
          : url.includes('/pulls?') ? [pr] : [];
    return {
      status: 200, ok: true,
      headers: { get: () => '"etag"' },
      text: async () => JSON.stringify(body),
    };
  };
}

test('GitHub discovery drives the pipeline from merged-PR evidence', async () => {
  const fixture = makeFixture();
  try {
    const factory = join(fixture.root, 'factory');
    mkdirSync(join(factory, 'config'), { recursive: true });
    const profile = JSON.parse(readFileSync(exampleProfile, 'utf8'));
    Object.assign(profile, {
      oss_path: fixture.origin, private_path: fixture.origin,
      cursor: fixture.baseSha, private_capabilities: exampleManifest,
      discovery: { source: 'github', repo: 'finos/architecture-as-code' },
    });
    const profilePath = join(factory, 'config/profile.json');
    writeFileSync(profilePath, JSON.stringify(profile));
    const storePath = join(fixture.root, 'github-state.sqlite');

    const summary = await run({
      profilePath, storePath, router: new OfflineRouter(), limit: 1,
      fetchImpl: fakeFetch(fixture),
    });
    assert.equal(summary.results.length, 1);
    assert.equal(summary.results[0].state, 'AWAITING_APPROVAL');
    assert.equal(summary.discoveryEvidence.complete, true);
    const cap = new StateStore(storePath).capability(summary.results[0].id);
    assert.equal(cap.mergeStrategy, 'squash');
    assert.equal(cap.prNumber, 3932);
    assert.equal(cap.evidence.evidence.complete, true);
    assert.equal(cap.evidence.extraction.complete, true);
    assert.match(cap.body, /OSS description/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
