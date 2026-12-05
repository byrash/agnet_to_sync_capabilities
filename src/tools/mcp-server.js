import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { executeTool } from './typed-executor.js';

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export function createToolServer({ token, roots, timeoutMs, protectedPaths = [], postEvidence, capability: expectedCapability }) {
  if (!token) throw new Error('MCP server requires a bearer token');
  return http.createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/health' && request.method === 'GET') return send(response, 200, { ok: true });
    if (request.headers.authorization !== `Bearer ${token}`) return send(response, 401, { error: 'invalid bearer token' });
    if (path !== '/tools' || request.method !== 'POST') return send(response, 404, { error: 'not found' });
    try {
      let text = '';
      for await (const chunk of request) {
        text += chunk;
        if (text.length > 1_000_000) return send(response, 413, { error: 'body too large' });
      }
      const { tool, args = {}, capability } = JSON.parse(text);
      if (!capability || typeof capability !== 'string') return send(response, 400, { error: 'capability is required' });
      if (expectedCapability && capability !== expectedCapability) {
        return send(response, 403, { error: 'capability does not match this sandbox' });
      }
      const call = { tool, args };
      const ctx = { roots, timeoutMs, protectedPaths, capability, postEvidence };
      return send(response, 200, { result: executeTool(call, ctx) });
    } catch (error) {
      return send(response, error.name === 'ToolRejected' ? 403 : 400, { error: error.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.MCP_TOKEN ?? '';
  if (!token) {
    console.error('MCP_TOKEN is required');
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8090);
  const capability = process.env.CAPABILITY ?? 'unknown';
  createToolServer({
    token, capability,
    roots: { seed: '/seed', work: '/work', artifacts: '/artifacts/out' },
    protectedPaths: (process.env.PROTECTED_PATHS ?? '').split(',').filter(Boolean),
  }).listen(port, '0.0.0.0', () => console.log(`Typed tool MCP server on ${port}`));
}
