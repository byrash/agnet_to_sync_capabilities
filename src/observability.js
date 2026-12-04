import { randomBytes } from 'node:crypto';

// Local trace spans keyed by run and capability (plan §13). Fields are
// OTel-shaped (traceId/spanId/parentSpanId) so an OTLP exporter can be added
// without changing callers.
export class Trace {
  constructor({ store, runId }) {
    this.store = store;
    this.runId = runId;
    this.traceId = randomBytes(16).toString('hex');
  }

  span(capability, event, payload = {}, { level = 'info', durationMs = null, parentSpanId = null } = {}) {
    const spanId = randomBytes(8).toString('hex');
    this.store.emit({
      runId: this.runId, capability: capability ?? 'run', traceId: this.traceId, spanId, parentSpanId,
      level, event, payload, durationMs,
    });
    return spanId;
  }
}
