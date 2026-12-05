function sanitize(text) {
  return String(text ?? '').replace(/[\r\n\t\u0000-\u001f]/g, ' ').slice(0, 200);
}

export async function planCapability({ capability, dag, agents, protectedPaths, version = 1 }) {
  const hints = await agents.run('planner-hints', {
    id: capability.id,
    subject: sanitize(capability.subject),
    files: capability.files ?? [],
    projects: capability.projects ?? [],
    hints: capability.hints ?? [],
    decision: capability.decision ?? null,
    evidenceSummary: capability.evidenceSummary ?? null,
  }, { capability: capability.id });
  const parents = dag.hard.filter((edge) => edge.to === capability.id).map((edge) => edge.from);
  return {
    version,
    id: capability.id,
    sourceSha: capability.sha,
    targetProjects: capability.projects ?? [],
    transitiveProjects: capability.transitiveProjects ?? [],
    parentCapabilities: parents,
    stackMember: parents.length > 0,
    conflictClass: capability.conflictClass ?? 'UNCLASSIFIED',
    protectedPaths,
    steps: [
      'Apply the landed OSS commit onto the recorded private base with typed tools.',
      'Keep every landed author, message and reference.',
      'Stop on a private-only helper or protected path.',
    ],
    verification: ['host diff check', 'protected-path check', 'private-hunk check'],
    humanDecisionRequired: hints.data.manualPortSuggested === true,
    hints: hints.data.hints,
  };
}

export async function reviewPlan({ plan, agents }) {
  const result = await agents.run('plan-reviewer', { plan }, { capability: plan.id });
  return {
    verdict: result.data.verdict,
    findings: result.data.findings,
    requestHash: result.requestHash,
    responseHash: result.responseHash,
  };
}

export async function reviewDiscovery({ capability, agents }) {
  const result = await agents.run('discovery-reviewer', {
    id: capability.id,
    sha: capability.sha,
    subject: sanitize(capability.subject),
    files: capability.files ?? [],
    evidenceSummary: capability.evidenceSummary ?? null,
    extractionComplete: capability.extractionComplete ?? null,
  }, { capability: capability.id });
  return { verdict: result.data.verdict, findings: result.data.findings };
}
