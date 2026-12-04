import { createHash } from 'node:crypto';

const hash = (text) => createHash('sha256').update(text).digest('hex');
const NEXT_LINK = /<([^>]+)>;\s*rel="next"/;

function snapshot(request, data, text) {
  return {
    url: request.url, fetchedAt: request.fetchedAt, etag: request.etag ?? null,
    hash: hash(text ?? JSON.stringify(data ?? null)),
    complete: true, truncated: false, partialFetch: false,
    data,
  };
}

// All OSS text is data. Snapshots carry URLs, hashes, ETags and completeness
// flags; nothing here is ever passed to a shell or a tool as a command.
export class GitHubDiscovery {
  constructor({
    repo, token = '', fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    baseUrl = 'https://api.github.com', maxPages = 20, maxRetries = 2,
  }) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error('repo must be owner/name');
    this.repo = repo;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.baseUrl = baseUrl;
    this.maxPages = maxPages;
    this.maxRetries = maxRetries;
  }

  async request(path, { etag, signal } = {}) {
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2026-03-10',
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      ...(etag ? { 'if-none-match': etag } : {}),
    };
    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, { headers, signal });
        if (response.status === 304) {
          return { status: 304, url, fetchedAt: new Date().toISOString(), etag, data: null, text: null };
        }
        const rateLimited = response.status === 429
          || (response.status === 403 && /secondary/.test(String(response.headers?.get?.('x-ratelimit-remaining-reason') ?? '')));
        if (rateLimited) {
          lastError = new Error(`GitHub rate limit: ${response.status}`);
          const retryAfter = Number(response.headers?.get?.('retry-after'));
          await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2 ** attempt * 500);
          continue;
        }
        if (!response.ok) throw new Error(`GitHub ${response.status} for ${url}`);
        const text = await response.text();
        return {
          status: response.status, url, fetchedAt: new Date().toISOString(),
          etag: response.headers?.get?.('etag') ?? null,
          data: text ? JSON.parse(text) : null, text,
          link: response.headers?.get?.('link') ?? null,
        };
      } catch (error) {
        if (error.name === 'AbortError' || error.message.startsWith('GitHub ')) throw error;
        lastError = error;
        if (attempt < this.maxRetries) await this.sleep(2 ** attempt * 250);
      }
    }
    throw new Error(`GitHub request failed after ${this.maxRetries + 1} attempts: ${lastError?.message ?? 'unknown'}`);
  }

  async paginate(path, { etag } = {}) {
    const pages = [];
    let next = path;
    let truncated = false;
    while (next && pages.length < this.maxPages) {
      const response = await this.request(next, { etag: pages.length === 0 ? etag : undefined });
      if (response.status === 304) {
        return { pages, complete: pages.length > 0, truncated: false, partialFetch: false, notModified: true };
      }
      pages.push(response);
      const link = response.link?.match(NEXT_LINK);
      next = link?.[1] ?? null;
    }
    truncated = Boolean(next);
    return { pages, complete: !truncated, truncated, partialFetch: false, notModified: false };
  }

  async listMergedPRs({ since } = {}) {
    const path = `/repos/${this.repo}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100`;
    const result = await this.paginate(path);
    const items = result.pages.flatMap((page) => Array.isArray(page.data) ? page.data : []);
    const merged = items.filter((pr) => pr.merged_at && (!since || Date.parse(pr.merged_at) > Date.parse(since)));
    return { prs: merged, evidence: this.aggregate(path, result, items) };
  }

  aggregate(url, result, data) {
    return {
      url: result.pages.at(-1)?.url ?? url, at: new Date().toISOString(),
      complete: result.complete, truncated: result.truncated, partialFetch: result.partialFetch,
      hash: hash(result.pages.map((page) => page.text ?? '').join('')),
      etag: result.pages.at(-1)?.etag ?? null,
      count: Array.isArray(data) ? data.length : 1,
    };
  }

  async captureEvidence(pr, { etag } = {}) {
    const endpoints = {
      pull: `/repos/${this.repo}/pulls/${pr.number}`,
      commits: `/repos/${this.repo}/pulls/${pr.number}/commits?per_page=100`,
      comments: `/repos/${this.repo}/issues/${pr.number}/comments?per_page=100`,
      reviews: `/repos/${this.repo}/pulls/${pr.number}/reviews?per_page=100`,
      reviewComments: `/repos/${this.repo}/pulls/${pr.number}/comments?per_page=100`,
    };
    const snapshots = {};
    for (const [name, path] of Object.entries(endpoints)) {
      const result = await this.paginate(path, { etag: name === 'pull' ? etag : undefined });
      snapshots[name] = {
        ...this.aggregate(path, result, result.pages.flatMap((page) => page.data ?? [])),
        data: result.pages.flatMap((page) => Array.isArray(page.data) ? page.data : (page.data ? [page.data] : [])),
      };
    }
    const complete = Object.values(snapshots).every((item) => item.complete);
    return {
      snapshots, complete,
      truncated: Object.values(snapshots).some((item) => item.truncated),
      partialFetch: Object.values(snapshots).some((item) => item.partialFetch),
    };
  }
}

export function evidenceToText(evidence) {
  const pull = evidence.snapshots?.pull?.data?.[0] ?? {};
  return [pull.title ?? '', pull.body ?? '',
    ...(evidence.snapshots?.comments?.data ?? []).map((item) => item.body ?? ''),
    ...(evidence.snapshots?.reviews?.data ?? []).map((item) => item.body ?? ''),
    ...(evidence.snapshots?.reviewComments?.data ?? []).map((item) => item.body ?? ''),
  ].join('\n\n').slice(0, 20_000);
}
