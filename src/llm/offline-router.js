const RESPONSES = {
  'evidence-summarizer': { summary: 'Offline evidence summary.', intent: 'Derived from the landed diff.', files: [], confidence: 'low' },
  'discovery-reviewer': { verdict: 'complete', findings: [] },
  'planner-hints': { hints: [], manualPortSuggested: false },
  'plan-reviewer': { verdict: 'approve', findings: [] },
  clarification: { answer: 'Needs a human decision.', assumptions: [], needsHuman: true },
};

export class OfflineRouter {
  async extract({ role }) {
    const data = structuredClone(RESPONSES[role.id] ?? {});
    if (!Object.keys(data).length) throw new Error(`no offline response for role ${role.id}`);
    return {
      data,
      usage: { total_tokens: 0 },
      model: 'offline-fixture',
      requestHash: `offline:${role.id}`,
      responseHash: `offline:${role.id}`,
      offline: true,
    };
  }
}
