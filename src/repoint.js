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
  return found;
}

export function planRepoint({ capabilities, parentId, mainSha = 'origin/main' }) {
  const ids = descendantsOf(capabilities, parentId);
  const descendants = ids.map((id) => capabilities.find((cap) => cap.id === id)).filter(Boolean);
  const gates = descendants.map((cap, index) => {
    const published = Boolean(cap.prNumber);
    const direct = index === 0;
    const releasePath = ['BLOCKED', 'PARENT_CLOSED'].includes(cap.state);
    return {
      id: cap.id,
      state: cap.state,
      published,
      direct,
      needsFreshApproval: published && !releasePath,
      newBase: direct ? mainSha : `<rewritten-parent-head:${descendants[index - 1]?.id}>`,
      lease: cap.recordedRemoteSha ?? null,
    };
  });
  const blocked = gates.filter((gate) => gate.published && !gate.lease);
  const steps = [
    { argv: ['git', 'fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'] },
    ...gates.filter((gate) => gate.state !== 'BLOCKED' && gate.state !== 'PARENT_CLOSED').map((gate) => ({
      argv: ['git', 'rebase', '--onto', gate.newBase, gate.oldBaseSha ?? '<old-base>', gate.branch ?? `calm-sync/${gate.id}`],
    })),
  ];
  return {
    parentId,
    descendants: gates,
    canPush: blocked.length === 0,
    blocked: blocked.map((gate) => gate.id),
    steps,
    note: 'No push before every published level has a fresh approval; all pushes use --force-with-lease.',
  };
}
