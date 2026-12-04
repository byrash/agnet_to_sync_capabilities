import { transition } from '../state/machine.js';

function descendantsOf(capabilities, parentId) {
  const found = [];
  const queue = [parentId];
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const cap of capabilities) {
      if ((cap.plan?.parentCapabilities ?? []).includes(id) && !seen.has(cap.id)) queue.push(cap.id);
    }
    if (id !== parentId) found.push(id);
  }
  return found.map((id) => capabilities.find((cap) => cap.id === id)).filter(Boolean);
}

// Next-run check (plan §6.1): only PRs created by this factory are considered.
// Open PRs remain parents, merged parents need a repoint on a later invocation,
// closed-unmerged parents block descendants until an explicit retry.
export function reconcileAtStart({ store, adapter, apply = false, now = Date.now }) {
  const summary = { open: [], merged: [], closed: [], repoint: [], quarantineReleased: [], resumed: [], parentClosed: [] };
  const capabilities = Object.values(store.data.capabilities);
  const byBranch = new Map(capabilities.map((cap) => [`calm-sync/${cap.id}`, cap]));

  if (apply) {
    for (const state of ['open', 'merged', 'closed']) {
      for (const pr of adapter.listOwnPRs(state)) {
        const cap = byBranch.get(pr.headRefName)
          ?? capabilities.find((item) => store.data.prs[item.id]?.number === pr.number);
        if (!cap) continue;
        store.upsertPR(cap.id, {
          ...(store.data.prs[cap.id] ?? {}),
          number: pr.number, url: pr.url, headSha: pr.headRefOid,
          baseBranch: pr.baseRefName, state, checkedAt: new Date().toISOString(),
        });
        summary[state].push(cap.id);
        if (state === 'merged') summary.repoint.push(cap.id);
        if (state === 'closed') {
          for (const child of descendantsOf(capabilities, cap.id)) {
            if (!['PR_CREATED', 'AWAITING_APPROVAL', 'PR_APPROVED'].includes(child.state)) continue;
            store.setCapability(child.id, { state: 'PARENT_CLOSED' }, 'host');
            summary.parentClosed.push(child.id);
          }
        }
      }
    }
  }

  for (const cap of capabilities) {
    if (cap.state === 'QUARANTINED' && cap.eligibleAt && Date.parse(cap.eligibleAt) <= now) {
      store.setCapability(cap.id, { state: transition('QUARANTINED', 'PLANNED', {}) }, 'host');
      summary.quarantineReleased.push(cap.id);
    }
    if (['BUILDING', 'BUILT', 'VERIFIED'].includes(cap.state)) {
      store.setCapability(cap.id, { state: 'RETRY_QUEUED' }, 'host');
      summary.resumed.push(cap.id);
    }
  }

  store.appendAudit({ action: 'reconcile', checked: apply, ...Object.fromEntries(
    Object.entries(summary).map(([key, value]) => [key, value.length]),
  ) }, 'host');
  store.save();
  return summary;
}
