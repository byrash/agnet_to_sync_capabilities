import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { validateToolCall } from './kernel.js';

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error('body too large');
  }
  return text ? JSON.parse(text) : {};
}

function validSandbox(container, port) {
  return /^exec-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(container ?? '')
    && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function createPolicyServer({ token = process.env.CONTROL_TOKEN ?? '', fetchImpl = globalThis.fetch } = {}) {
  return http.createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (path === '/health') return send(response, 200, { ok: true });
      if (!token || request.headers.authorization !== `Bearer ${token}`) {
        return send(response, 401, { error: 'missing or invalid token' });
      }
      if (request.method !== 'POST') return send(response, 404, { error: 'not found' });

      if (path === '/validate') {
        const { call, ctx } = await readJson(request);
        return send(response, 200, validateToolCall(call, ctx));
      }

      if (path === '/sandbox-health') {
        const { container, port } = await readJson(request);
        if (!validSandbox(container, port)) return send(response, 400, { error: 'invalid sandbox endpoint' });
        try {
          const result = await fetchImpl(`http://${container}:${port}/health`, {
            signal: AbortSignal.timeout(5000),
          });
          return send(response, result.ok ? 200 : 502, { ok: Boolean(result.ok), status: result.status });
        } catch (error) {
          return send(response, 502, { ok: false, error: error.message });
        }
      }

      if (path === '/execute') {
        const body = await readJson(request);
        const {
          container, port, token: sandboxToken, capability, tool,
          args = {}, protectedPaths = [], timeoutMs = 60_000,
        } = body;
        if (!validSandbox(container, port)) return send(response, 400, { error: 'invalid sandbox endpoint' });
        if (typeof sandboxToken !== 'string' || !sandboxToken) return send(response, 400, { error: 'sandbox token is required' });
        if (typeof capability !== 'string' || !capability) return send(response, 400, { error: 'capability is required' });
        const verdict = validateToolCall({ tool, args: { ...args, capability } }, {
          capability,
          protectedPaths,
          roots: { work: '/work', seed: '/seed', artifacts: '/artifacts/out' },
        });
        if (!verdict.ok) return send(response, 403, { error: verdict.reasons.join('; '), reasons: verdict.reasons });
        try {
          const timeout = Math.min(Math.max(Number(timeoutMs) || 60_000, 1000), 1_800_000);
          const result = await fetchImpl(`http://${container}:${port}/tools`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${sandboxToken}` },
            body: JSON.stringify({ tool, args, capability }),
            signal: AbortSignal.timeout(timeout),
          });
          const text = await result.text();
          let parsed = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { error: text.slice(0, 500) };
          }
          if (!result.ok) return send(response, result.status, { error: parsed.error ?? `sandbox returned ${result.status}` });
          return send(response, 200, { result: parsed.result });
        } catch (error) {
          return send(response, 502, { error: error.message });
        }
      }

      return send(response, 404, { error: 'not found' });
    } catch (error) {
      return send(response, error.message === 'body too large' ? 413 : 400, { error: error.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8081);
  createPolicyServer().listen(port, '0.0.0.0', () => {
    console.log(`policy-kernel control API listening on ${port}`);
  });
}
