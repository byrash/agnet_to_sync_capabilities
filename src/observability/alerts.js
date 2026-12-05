const HOUR = 3_600_000;

export function evaluateAlerts(store, { locks = [], now = Date.now(), thresholds = {} } = {}) {
  const alerts = [];
  const add = (severity, kind, message, detail = {}) => alerts.push({ severity, kind, message, ...detail });
  const waitMs = thresholds.waitMs ?? 4 * HOUR;
  const quarantineMs = thresholds.quarantineMs ?? 2 * HOUR;
  const lockMs = thresholds.lockMs ?? 15 * 60_000;

  if (!store.verifyAudit()) add('critical', 'audit', 'audit hash chain is broken');

  for (const lock of locks) {
    if (Number(lock.heartbeatAt ?? lock.acquiredAt ?? 0) + lockMs < now) {
      add('critical', 'stuck-lock', `lock ${lock.name} has not heartbeated`, { owner: lock.owner });
    }
  }

  for (const cap of Object.values(store.data.capabilities)) {
    const stamp = Date.parse(cap.approval?.createdAt ?? cap.submittedAt ?? cap.eligibleAt ?? 0);
    if (cap.state === 'AWAITING_APPROVAL' && stamp && stamp + waitMs < now) {
      add('warning', 'approval-wait', `${cap.id} has been awaiting approval too long`);
    }
    if (cap.state === 'QUARANTINED') {
      if (!cap.eligibleAt) add('warning', 'quarantine', `${cap.id} has no eligible_at`);
      else if (Date.parse(cap.eligibleAt) + quarantineMs < now) {
        add('warning', 'quarantine-ageing', `${cap.id} has been quarantined past its eligibility`);
      }
    }
    if (['FAILED', 'PR_CREATE_FAILED', 'BLOCKED', 'PARENT_CLOSED'].includes(cap.state)) {
      add('warning', 'gap', `${cap.id} is blocked in ${cap.state}`);
    }
  }
  return alerts;
}
