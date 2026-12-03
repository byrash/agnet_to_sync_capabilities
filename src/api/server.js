import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { activeProfilePath, loadProfile } from '../config.js';
import { loadRoles, roleSnapshot } from '../roles/index.js';
import { StateStore } from '../state/store.js';
import { OfflineRouter } from '../llm/offline-router.js';
import { run } from '../orchestrator.js';
import {
  approveCapability, decideCapability, FACTORY_ROOT, repointCapability, retryCapability, submitApprovedCapability,
} from '../host/actions.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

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
  if (profile.signing_key_ref !== undefined && !secretReference(profile.signing_key_ref)) {
    throw new Error('signing_key_ref must be a ${ENV_VAR} reference, never a literal key');
  }
}

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.json': 'application/json',
};

function registerUI(app, token, uiDir) {
  const indexPath = resolve(uiDir, 'index.html');
  if (!existsSync(indexPath)) return;
  const safeAsset = (c, path) => {
    const target = resolve(uiDir, path.replace(/^\/+/, ''));
    const rel = relative(uiDir, target);
    if (rel.startsWith('..') || rel.startsWith(sep) || !existsSync(target)) return null;
    return c.body(readFileSync(target), 200, { 'content-type': CONTENT_TYPES[extname(target)] ?? 'application/octet-stream' });
  };
  app.get('/assets/*', (c) => safeAsset(c, c.req.path) ?? c.notFound());
  app.get('/*', (c) => {
    if (c.req.path.startsWith('/api/')) return c.notFound();
    const nonce = randomBytes(16).toString('base64');
    c.set('cspNonce', nonce);
    const html = readFileSync(indexPath, 'utf8').replace('</head>',
      `<script nonce="${nonce}">window.__CALM_SYNC_TOKEN__=${JSON.stringify(token)};</script></head>`);
    return c.body(html, 200, { 'content-type': CONTENT_TYPES['.html'] });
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
  const app = new Hono();
  let running = false;

  app.use('*', async (c, next) => {
    await next();
    const nonce = c.get('cspNonce');
    c.res.headers.set('Content-Security-Policy', nonce
      ? CSP.replace("script-src 'self'", `script-src 'self' 'nonce-${nonce}'`) : CSP);
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('X-Frame-Options', 'DENY');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
  });

  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/health') return next();
    const origin = c.req.header('origin');
    if (origin && !ORIGIN.test(origin)) return c.json({ error: 'origin not allowed' }, 403);
    if (c.req.header('authorization') !== `Bearer ${token}`) return c.json({ error: 'unauthorized' }, 401);
    if (!SAFE_METHODS.has(c.req.method) && c.req.header('x-csrf-token') !== token) {
      return c.json({ error: 'csrf token mismatch' }, 403);
    }
    await next();
  });

  app.onError((error, c) => c.json({ error: error.message }, 400));

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/config', (c) => {
    const { profile, fingerprint } = loadProfile(resolvedProfile, env);
    const roles = loadRoles();
    return c.json({
      profilePath: resolvedProfile, profile, fingerprint,
      roles: Object.keys(roles), roleSnapshot: roleSnapshot(roles),
    });
  });

  app.put('/api/config', async (c) => {
    if (running) return c.json({ error: 'run in progress; config is locked' }, 409);
    const body = await c.req.json().catch(() => ({}));
    validateProfileCandidate(body.profile);
    mkdirSync(dirname(resolvedProfile), { recursive: true });
    const temp = `${resolvedProfile}.tmp`;
    writeFileSync(temp, `${JSON.stringify(body.profile, null, 2)}\n`, { mode: 0o600 });
    try {
      const { fingerprint } = loadProfile(temp, env);
      renameSync(temp, resolvedProfile);
      return c.json({ ok: true, fingerprint });
    } catch (error) {
      rmSync(temp, { force: true });
      return c.json({ error: error.message }, 400);
    }
  });

  app.get('/api/roles', (c) => {
    const roles = loadRoles();
    return c.json({
      roleSnapshot: roleSnapshot(roles),
      roles: Object.values(roles).map(({ id, modelRef, tools, schema, promptFile, prompt }) => ({
        id, modelRef, tools, schema, promptFile, prompt,
      })),
    });
  });

  app.get('/api/status', (c) => {
    const store = new StateStore(resolvedStore);
    const counts = {};
    for (const cap of Object.values(store.data.capabilities)) counts[cap.state] = (counts[cap.state] ?? 0) + 1;
    return c.json({ running, capabilities: counts, approvals: Object.keys(store.data.approvals).length, auditValid: store.verifyAudit() });
  });

  app.get('/api/capabilities', (c) => {
    const store = new StateStore(resolvedStore);
    return c.json({ capabilities: Object.values(store.data.capabilities) });
  });

  app.get('/api/capabilities/:id', (c) => {
    const cap = new StateStore(resolvedStore).capability(c.req.param('id'));
    return cap ? c.json(cap) : c.json({ error: 'unknown capability' }, 404);
  });

  app.post('/api/run', async (c) => {
    if (running) return c.json({ error: 'run already in progress' }, 409);
    const body = await c.req.json().catch(() => ({}));
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? body.limit : undefined;
    const providerToken = c.req.header('x-provider-token') ?? body.providerToken;
    const envForRun = {
      ...env,
      ...(typeof providerToken === 'string' && providerToken ? { CALM_SYNC_LLM_TOKEN: providerToken } : {}),
    };
    running = true;
    try {
      const result = await run({
        profilePath: resolvedProfile, storePath: resolvedStore, env: envForRun,
        router: body.offline === false ? undefined : new OfflineRouter(), limit,
      });
      return c.json(result);
    } finally {
      running = false;
    }
  });

  const action = (handler) => (c) => {
    try {
      return c.json(handler(c));
    } catch (error) {
      return c.json({ error: error.message }, 400);
    }
  };

  app.post('/api/approve/:id', action((c) => approveCapability({
    storePath: resolvedStore, capability: c.req.param('id'), actor: c.req.header('x-actor') ?? 'human',
  })));

  app.post('/api/submit-approved/:id', action((c) => submitApprovedCapability({
    storePath: resolvedStore, profilePath: resolvedProfile, capability: c.req.param('id'),
    apply: c.req.query('apply') === '1', env,
  })));

  app.post('/api/decide/:id', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      return c.json(decideCapability({
        storePath: resolvedStore, capability: c.req.param('id'),
        decision: body.decision, actor: c.req.header('x-actor') ?? 'human',
      }));
    } catch (error) {
      return c.json({ error: error.message }, 400);
    }
  });

  app.post('/api/repoint/:id', action((c) => repointCapability({
    storePath: resolvedStore, capability: c.req.param('id'), apply: c.req.query('apply') === '1',
  })));

  app.post('/api/retry/:id', action((c) => retryCapability({
    storePath: resolvedStore, capability: c.req.param('id'), actor: c.req.header('x-actor') ?? 'human',
  })));

  app.get('/api/audit', (c) => {
    const store = new StateStore(resolvedStore);
    const limit = Number(c.req.query('limit')) || 200;
    return c.json({ audit: store.data.audit.slice(-limit) });
  });

  app.get('/api/artifacts/:id/:file', (c) => {
    const id = c.req.param('id');
    const file = c.req.param('file');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) {
      return c.json({ error: 'invalid artifact path' }, 400);
    }
    const artifactsRoot = resolve(root, '.state/artifacts');
    const target = resolve(artifactsRoot, id, file);
    const rel = relative(artifactsRoot, target);
    if (rel.startsWith('..') || rel.includes('..')) return c.json({ error: 'path escape' }, 403);
    if (!existsSync(target)) return c.json({ error: 'artifact not found' }, 404);
    const text = readFileSync(target);
    if (file.endsWith('.json')) return c.json(JSON.parse(text.toString('utf8')));
    if (file.endsWith('.bundle')) return c.body(text, 200, { 'content-type': 'application/octet-stream' });
    return c.body(text.toString('utf8'), 200, { 'content-type': 'text/plain; charset=utf-8' });
  });

  registerUI(app, token, uiDir);
  return { app, token };
}

export function startServer(options = {}) {
  const { app, token } = createApp(options);
  const root = options.root ?? FACTORY_ROOT;
  const port = Number(options.port ?? process.env.PORT ?? 5179);
  const stateDir = resolve(root, '.state');
  mkdirSync(stateDir, { recursive: true });
  const tokenPath = resolve(stateDir, 'ui-token');
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  const workingProfile = resolve(stateDir, 'profile.json');
  if (!existsSync(workingProfile)) copyFileSync(resolve(root, 'config/profile.example.json'), workingProfile);
  serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
    console.log(`CALM Sync UI API on http://127.0.0.1:${port} (token in ${tokenPath})`);
  });
  return { app, token, port };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startServer();
