import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubDiscovery, evidenceToText } from '../src/discovery/github.js';

function response(status, body, headers = {}) {
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const pr = (number) => ({
  number, title: `PR ${number}`, merged_at: '2026-12-01T00:00:00Z',
  merge_commit_sha: `sha${number}`, body: 'body',
});

test('GitHub discovery paginates via Link, filters merged PRs and snapshots evidence', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('page=2')) {
      return response(200, [pr(3), { number: 4, title: 'unmerged' }], { etag: '"page2"' });
    }
    return response(200, [pr(1), pr(2)], {
      etag: '"page1"',
      link: '<https://api.github.com/repos/org/repo/pulls?per_page=100&page=2>; rel="next"',
    });
  };
  const client = new GitHubDiscovery({ repo: 'org/repo', token: 'secret-token', fetchImpl });
  const found = await client.listMergedPRs();
  assert.deepEqual(found.prs.map((item) => item.number), [1, 2, 3]);
  assert.equal(found.evidence.complete, true);
  assert.equal(found.evidence.truncated, false);
  assert.equal(found.evidence.etag, '"page2"');
  assert.equal(found.evidence.hash.length, 64);
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret-token');
  assert.equal(calls[0].init.headers.accept, 'application/vnd.github+json');
  assert.match(calls[0].url, /per_page=100/);
  assert.doesNotMatch(JSON.stringify(found.evidence), /secret-token/);
});

test('conditional request with ETag handles 304 without consuming a page', async () => {
  let requestCount = 0;
  const client = new GitHubDiscovery({
    repo: 'org/repo',
    fetchImpl: async () => {
      requestCount += 1;
      return response(304, null);
    },
  });
  const result = await client.paginate('/repos/org/repo/pulls', { etag: '"cached"' });
  assert.equal(requestCount, 1);
  assert.equal(result.notModified, true);
  assert.equal(result.complete, false);
});

test('secondary rate limit retries with backoff before succeeding', async () => {
  const delays = [];
  let attempt = 0;
  const client = new GitHubDiscovery({
    repo: 'org/repo', sleep: async (ms) => delays.push(ms),
    fetchImpl: async () => {
      attempt += 1;
      return attempt === 1
        ? response(403, { message: 'secondary rate limit' }, { 'x-ratelimit-remaining-reason': 'secondary' })
        : response(200, []);
    },
  });
  const result = await client.paginate('/repos/org/repo/pulls');
  assert.equal(attempt, 2);
  assert.equal(delays.length, 1);
  assert.equal(result.complete, true);
});

test('evidence capture records URL, hash and completeness for each endpoint', async () => {
  const bodies = {
    pull: [{ title: 'Fix path encoding', body: 'Safe description' }],
    commits: [{ sha: 'aaa' }],
    comments: [{ body: 'quoted comment' }],
    reviews: [{ body: 'looks good' }],
    reviewComments: [{ body: 'inline note' }],
  };
  const client = new GitHubDiscovery({
    repo: 'org/repo',
    fetchImpl: async (url) => {
      const name = url.includes('/commits') ? 'commits'
        : url.includes('/reviews') ? 'reviews'
          : url.includes('/comments') ? (url.includes('/pulls/') ? 'reviewComments' : 'comments')
            : 'pull';
      return response(200, bodies[name], { etag: `"${name}"` });
    },
  });
  const evidence = await client.captureEvidence(pr(3932));
  assert.equal(evidence.complete, true);
  assert.equal(Object.keys(evidence.snapshots).length, 5);
  for (const snapshot of Object.values(evidence.snapshots)) {
    assert.match(snapshot.url, /^https:\/\/api\.github\.com\//);
    assert.equal(snapshot.hash.length, 64);
    assert.equal(snapshot.etag !== null, true);
  }
  const text = evidenceToText(evidence);
  assert.match(text, /Fix path encoding/);
  assert.match(text, /quoted comment/);
  assert.match(text, /inline note/);
});
