import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { redactSecrets } from '../config.js';
import { StateStore } from '../state/store.js';

const hash = (text) => createHash('sha256').update(text).digest('hex');

function upstreamHeadersFrom(env) {
  const headers = { 'content-type': 'application/json' };
  if (env.CALM_SYNC_GATEWAY_AUTH) headers.authorization = env.CALM_SYNC_GATEWAY_AUTH;
  if (env.CALM_SYNC_UPSTREAM_HEADERS_JSON) {
    Object.assign(headers, JSON.parse(env.CALM_SYNC_UPSTREAM_HEADERS_JSON));
  }
  return headers;
}

// Internal OpenAI-compatible gateway. Agents only know this URL and a short-lived
// internal token; upstream Bedrock proxy URL, custom headers and credentials stay
// in this trusted service and never reach an agent or container.
export function createGatewayApp({
  env = process.env,
  storePath = resolve(import.meta.dirname, '../../.state/state.sqlite'),
  internalToken = env.CALM_SYNC_LLM_TOKEN ?? '',
  upstreamUrl = env.CALM_SYNC_GATEWAY_URL ?? '',
  upstreamHeaders = upstreamHeadersFrom(env),
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxRetries = 2,
  timeoutMs = 60_000,
  capturePrompts = env.CALM_SYNC_CAPTURE_PROMPTS === '1',
} = {}) {
  if (!internalToken) throw new Error('internal gateway token is required');
  const store = new StateStore(storePath);
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use((request, response, next) => {
    if (request.path === '/health') return next();
    if (request.get('authorization') !== `Bearer ${internalToken}`) {
      return response.status(401).json({ error: 'invalid internal token' });
    }
    return next();
  });

  app.get('/health', (request, response) => response.json({ ok: true, upstreamConfigured: Boolean(upstreamUrl) }));

  app.get('/metrics', (request, response) => {
    const calls = store.listCalls();
    const tokens = calls.reduce((total, call) => total + (call.tokens ?? 0), 0);
    response.json({ calls: calls.length, tokens, roles: Object.fromEntries(
      [...new Set(calls.map((call) => call.role))].map((role) => [role, calls.filter((call) => call.role === role).length]),
    ) });
  });

  app.post('/v1/chat/completions', async (request, response) => {
    if (!upstreamUrl || upstreamUrl.includes('REPLACE_') || upstreamUrl.includes('${')) {
      return response.status(503).json({ error: 'upstream gateway is not configured' });
    }
    const started = Date.now();
    const body = request.body ?? {};
    const capability = request.get('x-capability') ?? body.metadata?.capability ?? 'unknown';
    const role = request.get('x-role') ?? body.metadata?.role ?? 'unknown';
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const contentOf = (kind) => messages.filter((message) => message.role === kind)
      .map((message) => String(message.content ?? '')).join('\n');
    const requestHash = hash(JSON.stringify(body));
    const call = store.recordCall({
      runId: body.metadata?.runId ?? 'gateway',
      capability, role, model: body.model ?? 'unknown', tokens: 0,
      requestHash, responseHash: null,
      systemPrompt: capturePrompts ? redactSecrets(contentOf('system')) : null,
      userPayload: capturePrompts ? redactSecrets(contentOf('user')) : null,
    });

    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const result = await fetchImpl(upstreamUrl, {
          method: 'POST', headers: upstreamHeaders,
          body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
        });
        if (result.status === 429 || result.status >= 500) {
          lastError = new Error(`upstream returned ${result.status}`);
          await sleep(2 ** attempt * 250);
          continue;
        }
        const text = await result.text();
        const parsed = JSON.parse(text);
        const usage = parsed.usage ?? {};
        const tokens = usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
        store.updateCall(call.seq, { tokens, responseHash: hash(text), durationMs: Date.now() - started });
        return response.status(result.status).type('application/json').send(text);
      } catch (error) {
        lastError = error;
        if (attempt < maxRetries) await sleep(2 ** attempt * 250);
      }
    }
    store.updateCall(call.seq, {
      responseHash: hash(lastError?.message ?? 'unknown'), durationMs: Date.now() - started,
    });
    return response.status(502).json({ error: `upstream gateway failed: ${lastError?.message ?? 'unknown'}` });
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    return response.status(400).json({ error: error.message });
  });
  return app;
}

export function startGateway(options = {}) {
  const app = createGatewayApp(options);
  const port = Number(options.port ?? process.env.PORT ?? 8090);
  const hostname = options.host ?? process.env.HOST ?? '0.0.0.0';
  app.listen(port, hostname, () => console.log(`Internal LLM gateway on http://${hostname}:${port}`));
  return { app, port };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startGateway();
