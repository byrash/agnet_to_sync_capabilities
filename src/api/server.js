import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { activeProfilePath, loadProfile } from '../config.js';
import { loadRoles, roleSnapshot } from '../roles/index.js';
import { StateStore } from '../state/store.js';
import { LockHeld, LockManager } from '../state/locks.js';
import { evaluateAlerts } from '../observability/alerts.js';
import { OfflineRouter } from '../llm/offline-router.js';
import { run } from '../orchestrator.js';
import {
  approveCapability, decideCapability, FACTORY_ROOT, prepareRepointCapability, repointCapability,
  retryCapability, submitApprovedCapability,
} from '../host/actions.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.json': 'application/json',
};

export function generateToken() {
  return randomBytes(24).toString('hex');
}

function secretReference(value) {
  return typeof value === 'string' && (/^\$\{[A-Z0-9_]+\}$/.test(value) || value.includes('REPLACE_'));
}

function validateProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('profile must be an object');
  for (const [name, value] of Object.entries(profile.llm?.headers ?? {})) {
    if (!secretReference(value)) throw new Error(`llm.headers.${name} must be a \${ENV_VAR} reference, never a literal secret`);
  }
  if (profile.signing_key_ref !== undefined && profile.signing_key_ref !== '' && !secretReference(profile.signing_key_ref)) {
    throw new Error('signing_key_ref must be a ${ENV_VAR} reference, never a literal key');
  }
  if (profile.builder?.kernelTokenRef !== undefined && profile.builder.kernelTokenRef !== ''
    && !secretReference(profile.builder.kernelTokenRef)) {
    throw new Error('builder.kernelTokenRef must be a ${ENV_VAR} reference, never a literal token');
  }
}

function registerUI(app, token, uiDir) {
  const indexPath = resolve(uiDir, 'index.html');
  if (!existsSync(indexPath)) return;
  app.use('/assets', express.static(resolve(uiDir, 'assets'), {
    dotfiles: 'deny',
    setHeaders(response, file) {
      response.set('content-type', CONTENT_TYPES[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream');
    },
  }));
  app.use('/assets', (request, response) => response.status(404).json({ error: 'asset not found' }));
  app.get(/.*/, (request, response) => {
    if (request.path.startsWith('/api/')) return response.status(404).json({ error: 'not found' });
    const nonce = randomBytes(16).toString('base64');
    response.set('content-security-policy', CSP.replace("script-src 'self'", `script-src 'self' 'nonce-${nonce}'`));
    const html = readFileSync(indexPath, 'utf8').replace('</head>',
      `<script nonce="${nonce}">window.__CALM_SYNC_TOKEN__=${JSON.stringify(token)};</script></head>`);
    return response.status(200).type('html').send(html);
  });
}

export function createApp({
  storePath,
  profilePath,
  env = process.env,
  root = FACTORY_ROOT,
  token = generateToken(),
  uiDir = resolve(root, 'dist/ui'),
} = {}) {
  const resolvedStore = storePath ?? resolve(root, '.state/state.sqlite');
  const resolvedProfile = profilePath ?? activeProfilePath(root);
  const app = express();
  const locks = new LockManager({ dir: resolve(root, '.state/locks') });
  let running = false;

  app.use((request, response, next) => {
    response.set('content-security-policy', CSP);
    response.set('x-content-type-options', 'nosniff');
    response.set('x-frame-options', 'DENY');
    response.set('referrer-policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', (request, response, next) => {
    if (request.path === '/health') return next();
    const origin = request.get('origin');
    if (origin && !ORIGIN.test(origin)) return response.status(403).json({ error: 'origin not allowed' });
    if (request.get('authorization') !== `Bearer ${token}`) return response.status(401).json({ error: 'unauthorized' });
    if (!SAFE_METHODS.has(request.method) && request.get('x-csrf-token') !== token) {
      return response.status(403).json({ error: 'csrf token mismatch' });
    }
    return next();
  });

  app.get('/api/health', (request, response) => response.json({ ok: true }));

  app.get('/api/config', (request, response) => {
    const { profile, fingerprint } = loadProfile(resolvedProfile, env);
    const roles = loadRoles();
    response.json({
      profilePath: resolvedProfile, profile, fingerprint,
      roles: Object.keys(roles), roleSnapshot: roleSnapshot(roles),
    });
  });

  app.put('/api/config', (request, response) => {
    if (running) return response.status(409).json({ error: 'run in progress; config is locked' });
    validateProfileCandidate(request.body?.profile);
    mkdirSync(dirname(resolvedProfile), { recursive: true });
    const temp = `${resolvedProfile}.tmp`;
    writeFileSync(temp, `${JSON.stringify(request.body.profile, null, 2)}\n`, { mode: 0o600 });
    try {
      const { fingerprint } = loadProfile(temp, env);
      renameSync(temp, resolvedProfile);
      return response.json({ ok: true, fingerprint });
    } catch (error) {
      rmSync(temp, { force: true });
      return response.status(400).json({ error: error.message });
    }
  });

  app.get('/api/roles', (request, response) => {
    const roles = loadRoles();
    response.json({
      roleSnapshot: roleSnapshot(roles),
      roles: Object.values(roles).map(({ id, modelRef, tools, schema, promptFile, prompt }) => ({
        id, modelRef, tools, schema, promptFile, prompt,
      })),
    });
  });

  app.get('/api/messages', (request, response) => {
    const store = new StateStore(resolvedStore);
    response.json({ messages: store.listMessages({
      capability: request.query.capability || undefined,
      channel: request.query.channel || undefined,
    }) });
  });

  app.get('/api/agents', (request, response) => {
    const store = new StateStore(resolvedStore);
    response.json({ registry: store.data.agentRegistry, tokens: Object.keys(store.data.agentTokens) });
  });

  app.get('/api/events', (request, response) => {
    const store = new StateStore(resolvedStore);
    response.json({
      traceId: store.listEvents({ limit: 1 }).at(-1)?.trace_id ?? null,
      events: store.listEvents({
        capability: request.query.capability || undefined,
        limit: Number(request.query.limit) || 500,
      }),
    });
  });

  app.get('/api/calls', (request, response) => {
    const store = new StateStore(resolvedStore);
    response.json({ calls: store.listCalls({
      capability: request.query.capability || undefined,
      limit: Number(request.query.limit) || 500,
    }) });
  });

  app.get('/api/observability', (request, response) => {
    const store = new StateStore(resolvedStore);
    const calls = store.listCalls();
    const byRole = {};
    let tokens = 0;
    for (const call of calls) {
      byRole[call.role] = (byRole[call.role] ?? 0) + 1;
      tokens += call.tokens ?? 0;
    }
    const { profile } = loadProfile(resolvedProfile, env);
    response.json({
      running, auditValid: store.verifyAudit(), traceId: store.listEvents({ limit: 1 }).at(-1)?.trace_id ?? null,
      events: store.data.events.length, calls: calls.length, byRole, tokens,
      budget: profile.limits?.runBudgetTokens ?? null,
      capturePrompts: profile.data_governance?.capture_prompts === true,
    });
  });

  app.get('/api/alerts', (request, response) => {
    const store = new StateStore(resolvedStore);
    const activeLocks = locks.list();
    response.json({ alerts: evaluateAlerts(store, { locks: activeLocks }), locks: activeLocks });
  });

  app.get('/api/status', (request, response) => {
    const store = new StateStore(resolvedStore);
    const counts = {};
    for (const cap of Object.values(store.data.capabilities)) counts[cap.state] = (counts[cap.state] ?? 0) + 1;
    response.json({ running, capabilities: counts, approvals: Object.keys(store.data.approvals).length, auditValid: store.verifyAudit() });
  });

  app.get('/api/capabilities', (request, response) => {
    const store = new StateStore(resolvedStore);
    response.json({ capabilities: Object.values(store.data.capabilities) });
  });

  app.get('/api/capabilities/:id', (request, response) => {
    const cap = new StateStore(resolvedStore).capability(request.params.id);
    return cap ? response.json(cap) : response.status(404).json({ error: 'unknown capability' });
  });

  app.post('/api/run', async (request, response) => {
    if (running) return response.status(409).json({ error: 'run already in progress' });
    const body = request.body ?? {};
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? body.limit : undefined;
    const providerToken = request.get('x-provider-token') ?? body.providerToken;
    const envForRun = {
      ...env,
      ...(typeof providerToken === 'string' && providerToken ? { CALM_SYNC_LLM_TOKEN: providerToken } : {}),
    };
    let lock;
    try {
      lock = locks.acquire('run_lock', { owner: `run-${Date.now()}-${Math.random().toString(16).slice(2)}` });
    } catch (error) {
      if (error instanceof LockHeld) return response.status(409).json({ error: error.message });
      throw error;
    }
    running = true;
    try {
      const result = await run({
        profilePath: resolvedProfile, storePath: resolvedStore, env: envForRun,
        router: body.offline === false ? undefined : new OfflineRouter(), limit, acquireLock: false,
      });
      return response.json(result);
    } finally {
      running = false;
      lock.release();
    }
  });

  const action = (handler) => (request, response) => {
    try {
      return response.json(handler(request));
    } catch (error) {
      return response.status(error instanceof LockHeld ? 409 : 400).json({ error: error.message });
    }
  };

  const guarded = (lockNames, handler) => action((request) => {
    const acquired = [];
    try {
      for (const name of lockNames(request)) acquired.push(locks.acquire(name));
      return handler(request);
    } finally {
      for (const handle of acquired.reverse()) handle.release();
    }
  });

  app.post('/api/approve/:id', action((request) => approveCapability({
    storePath: resolvedStore, capability: request.params.id, actor: request.get('x-actor') ?? 'human',
  })));

  app.post('/api/submit-approved/:id', guarded(() => ['submit_lock', 'mutation_lock'], (request) => submitApprovedCapability({
    storePath: resolvedStore, profilePath: resolvedProfile, capability: request.params.id,
    apply: request.query.apply === '1', env,
  })));

  app.post('/api/decide/:id', action((request) => decideCapability({
    storePath: resolvedStore, capability: request.params.id,
    decision: request.body?.decision, actor: request.get('x-actor') ?? 'human',
    profilePath: resolvedProfile, env, root,
  })));

  app.post('/api/prepare-repoint/:id', guarded(() => ['run_lock', 'mutation_lock'], (request) => prepareRepointCapability({
    storePath: resolvedStore, profilePath: resolvedProfile, capability: request.params.id,
    env, root, mainSha: request.body?.mainSha,
  })));

  app.post('/api/repoint/:id', guarded(
    (request) => (request.query.apply === '1' ? ['submit_lock', 'mutation_lock'] : ['mutation_lock']),
    (request) => repointCapability({
      storePath: resolvedStore, profilePath: resolvedProfile, capability: request.params.id,
      apply: request.query.apply === '1', env, root,
    }),
  ));

  app.post('/api/retry/:id', action((request) => retryCapability({
    storePath: resolvedStore, capability: request.params.id, actor: request.get('x-actor') ?? 'human',
  })));

  app.get('/api/audit', (request, response) => {
    const store = new StateStore(resolvedStore);
    const limit = Number(request.query.limit) || 200;
    response.json({ audit: store.data.audit.slice(-limit) });
  });

  app.get('/api/artifacts/:id/:file', (request, response) => {
    const { id, file } = request.params;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) {
      return response.status(400).json({ error: 'invalid artifact path' });
    }
    const artifactsRoot = resolve(root, '.state/artifacts');
    const target = resolve(artifactsRoot, id, file);
    const rel = relative(artifactsRoot, target);
    if (rel.startsWith('..') || rel.includes('..')) return response.status(403).json({ error: 'path escape' });
    if (!existsSync(target)) return response.status(404).json({ error: 'artifact not found' });
    const text = readFileSync(target);
    if (file.endsWith('.json')) return response.json(JSON.parse(text.toString('utf8')));
    if (file.endsWith('.bundle')) return response.status(200).type('application/octet-stream').send(text);
    return response.status(200).type('text/plain; charset=utf-8').send(text.toString('utf8'));
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    return response.status(400).json({ error: error.message });
  });

  registerUI(app, token, uiDir);
  return { app, token };
}

export function startServer(options = {}) {
  const { app, token } = createApp(options);
  const root = options.root ?? FACTORY_ROOT;
  const port = Number(options.port ?? process.env.PORT ?? 5179);
  const hostname = options.host ?? process.env.HOST ?? '127.0.0.1';
  const stateDir = resolve(root, '.state');
  mkdirSync(stateDir, { recursive: true });
  const tokenPath = resolve(stateDir, 'ui-token');
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  const workingProfile = resolve(stateDir, 'profile.json');
  if (!existsSync(workingProfile)) copyFileSync(resolve(root, 'config/profile.example.json'), workingProfile);
  app.listen(port, hostname, () => {
    console.log(`CALM Sync UI API on http://${hostname}:${port} (token in ${tokenPath})`);
  });
  return { app, token, port };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startServer();
