const MAX_BODY = 64 * 1024 * 1024;

function attribute(key, value) {
  return { key, value: { stringValue: String(value ?? '') } };
}

// OTLP/HTTP JSON protobuf payload (POST /v1/traces). Ids are hex strings,
// timestamps decimal strings in nanoseconds.
export function toOtlpTraces(events, { serviceName = 'calm-sync-factory' } = {}) {
  const spans = events.map((event) => {
    const start = Date.parse(event.at ?? new Date().toISOString()) * 1_000_000;
    const span = {
      traceId: event.trace_id,
      spanId: event.span_id,
      name: event.event,
      kind: 1,
      startTimeUnixNano: String(start),
      endTimeUnixNano: String(start + Number(event.duration_ms ?? 0) * 1_000_000),
      attributes: [
        attribute('capability', event.capability),
        attribute('level', event.level),
        attribute('runId', event.run_id),
        attribute('payload', JSON.stringify(event.payload ?? {})),
      ],
      status: { code: event.level === 'error' ? 2 : 1 },
    };
    if (event.parent_span_id) span.parentSpanId = event.parent_span_id;
    return span;
  });
  return {
    resourceSpans: [{
      resource: { attributes: [attribute('service.name', serviceName)] },
      scopeSpans: [{ scope: { name: 'calm-sync-factory', version: '0.1.0' }, spans }],
    }],
  };
}

export async function exportSpans({
  endpoint, events = [], fetchImpl = globalThis.fetch, headers = {}, serviceName,
}) {
  if (!endpoint) return { sent: false, reason: 'no OTLP endpoint configured' };
  if (!events.length) return { sent: false, reason: 'no spans' };
  const url = `${endpoint.replace(/\/$/, '')}/v1/traces`;
  const body = JSON.stringify(toOtlpTraces(events, { serviceName }));
  if (Buffer.byteLength(body) > MAX_BODY) throw new Error('OTLP payload exceeds 64 MiB; spans not exported');
  const response = await fetchImpl(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
  });
  if (!response.ok) throw new Error(`OTLP export failed: ${response.status}`);
  return { sent: true, spans: events.length, url };
}
