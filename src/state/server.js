import http from 'node:http';
import { StateStore } from './store.js';

const port = Number(process.env.PORT ?? 8080);
const tokens = { admin: process.env.ADMIN_TOKEN ?? '', executor: process.env.EXECUTOR_TOKEN ?? '' };
const store = new StateStore(process.env.STATE_FILE ?? '/state/state.sqlite');

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let text = '';
    request.on('data', (chunk) => {
      text += chunk;
      if (text.length > 1_000_000) reject(new Error('body too large'));
    });
    request.on('end', () => resolve(text ? JSON.parse(text) : {}));
    request.on('error', reject);
  });
}

http.createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const role = Object.entries(tokens).find(([, value]) => value && value === request.headers.authorization?.replace(/^Bearer /, ''))?.[0];

  if (path === '/health') return send(response, 200, { ok: true });
  if (!role) return send(response, 401, { error: 'missing or invalid token' });
  if (request.method === 'GET' && path === '/capabilities') {
    return send(response, 200, { capabilities: store.data.capabilities });
  }
  if (request.method === 'POST' && path === '/evidence') {
    if (role !== 'executor') return send(response, 403, { error: 'executor token required' });
    const body = await readBody(request);
    const cap = store.setEvidence(body.capability, body.patch, 'executor');
    store.save();
    return send(response, 200, { capability: cap });
  }
  if (request.method === 'POST' && path === '/capability') {
    if (role !== 'admin') return send(response, 403, { error: 'admin token required' });
    const body = await readBody(request);
    const cap = store.setCapability(body.capability, body.patch, 'host');
    store.save();
    return send(response, 200, { capability: cap });
  }
  if (request.method === 'GET' && path === '/messages') {
    const url = new URL(request.url, 'http://localhost');
    return send(response, 200, { messages: store.listMessages({
      runId: url.searchParams.get('runId') ?? undefined,
      capability: url.searchParams.get('capability') ?? undefined,
      channel: url.searchParams.get('channel') ?? undefined,
    }) });
  }
  if (request.method === 'POST' && path === '/messages') {
    if (role !== 'executor') return send(response, 403, { error: 'executor token required' });
    const body = await readBody(request);
    return send(response, 200, { message: store.postMessage(body, role) });
  }
  if (request.method === 'GET' && path === '/agents') {
    return send(response, 200, { registry: store.data.agentRegistry, tokens: Object.keys(store.data.agentTokens) });
  }
  return send(response, 404, { error: 'not found' });
}).listen(port, '0.0.0.0', () => console.log(`state-service listening on ${port}`));
