const AGE_MS = 72 * 60 * 60 * 1000;

export function evaluateVersion({ name, version, publishedAt, now = Date.now() }) {
  if (!publishedAt) return { status: 'AWAITING_DECISION', reason: 'VERSION_TIME', name, version };
  const published = Date.parse(publishedAt);
  if (!Number.isFinite(published)) return { status: 'AWAITING_DECISION', reason: 'VERSION_TIME', name, version };
  if (now - published < AGE_MS) {
    return {
      status: 'QUARANTINED', name, version, publishedAt,
      candidateVersion: `${name}@${version}`,
      eligibleAt: new Date(published + AGE_MS).toISOString(),
    };
  }
  return { status: 'OK', name, version };
}

export async function checkVersions({ versions = [], resolvePublished, now = Date.now() }) {
  const results = [];
  for (const item of versions) {
    const publishedAt = await resolvePublished(item);
    results.push(evaluateVersion({ ...item, publishedAt, now }));
  }
  return {
    results,
    quarantined: results.filter((item) => item.status === 'QUARANTINED'),
    undecided: results.filter((item) => item.status === 'AWAITING_DECISION'),
  };
}

export async function npmPublishedAt({ name, version }, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
  if (!response.ok) return null;
  const body = await response.json();
  return body.time?.[version] ?? null;
}
