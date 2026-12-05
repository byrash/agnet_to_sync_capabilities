import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { isAllowed, isTerminal } from './machine.js';
import { StateStore } from './store.js';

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

const MITIGATED = new Set(['ALREADY_PRESENT', 'IGNORED', 'NO_EFFECTIVE_DIFF']);

export function isAllowedAdminTransition(current, next) {
  if (!current || !next || current.state === next) return true;
  if (isAllowed(current.state, next)) return true;
  if (MITIGATED.has(next) && !isTerminal(current.state)) return true;
  if (current.state === 'FAILED' && next === 'PLANNED') return true;
  if (['BUILDING', 'BUILT', 'VERIFIED'].includes(current.state) && next === 'RETRY_QUEUED') return true;
  return false;
}

export function createStateServer({ store, tokens } = {}) {
  const stateStore = store ?? new StateStore(process.env.STATE_FILE ?? '/state/state.sqlite');
  const authTokens = tokens ?? {
    admin: process.env.ADMIN_TOKEN ?? '',
    executor: process.env.EXECUTOR_TOKEN ?? '',
  };
  if (authTokens.admin && authTokens.admin === authTokens.executor) {
    throw new Error('state-service admin and executor tokens must differ');
  }
  return http.createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      const role = Object.entries(authTokens).find(([, value]) =>
        value && request.headers.authorization?.replace(/^Bearer /, '') === value)?.[0];

      if (path === '/health') return send(response, 200, { ok: true });
      if (!role) return send(response, 401, { error: 'missing or invalid token' });
      if (request.method === 'GET' && path === '/capabilities') {
        return send(response, 200, { capabilities: stateStore.data.capabilities });
      }
      if (request.method === 'POST' && path === '/evidence') {
        if (role !== 'executor') return send(response, 403, { error: 'executor token required' });
        const body = await readBody(request);
        const cap = stateStore.setEvidence(body.capability, body.patch, 'executor');
        stateStore.save();
        return send(response, 200, { capability: cap });
      }
      if (request.method === 'POST' && path === '/capability') {
        if (role !== 'admin') return send(response, 403, { error: 'admin token required' });
        const body = await readBody(request);
        const current = stateStore.capability(body.capability);
        const nextState = body.patch?.state;
        if (!isAllowedAdminTransition(current, nextState)) {
          return send(response, 409, { error: `illegal transition ${current.state} -> ${nextState}` });
        }
        if (nextState === 'AWAITING_DECISION' && !body.patch.reason && current?.state !== 'AWAITING_DECISION') {
          return send(response, 400, { error: 'AWAITING_DECISION requires a reason' });
        }
        const cap = stateStore.setCapability(body.capability, body.patch, 'host');
        stateStore.save();
        return send(response, 200, { capability: cap });
      }
      if (request.method === 'GET' && path === '/messages') {
        const url = new URL(request.url, 'http://localhost');
        return send(response, 200, { messages: stateStore.listMessages({
          runId: url.searchParams.get('runId') ?? undefined,
          capability: url.searchParams.get('capability') ?? undefined,
          channel: url.searchParams.get('channel') ?? undefined,
        }) });
      }
      if (request.method === 'POST' && path === '/messages') {
        if (role !== 'executor') return send(response, 403, { error: 'executor token required' });
        const body = await readBody(request);
        return send(response, 200, { message: stateStore.postMessage(body, role) });
      }
      if (request.method === 'GET' && path === '/agents') {
        return send(response, 200, {
          registry: stateStore.data.agentRegistry,
          tokens: Object.keys(stateStore.data.agentTokens),
        });
      }
      return send(response, 404, { error: 'not found' });
    } catch (error) {
      return send(response, error.message === 'body too large' ? 413 : 400, { error: error.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  createStateServer().listen(port, '0.0.0.0', () => {
    console.log(`state-service listening on ${port}`);
  });
}
