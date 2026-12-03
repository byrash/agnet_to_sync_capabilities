import http from 'node:http';
import { validateToolCall } from '../kernel.js';

const port = Number(process.env.PORT ?? 8081);
const token = process.env.CONTROL_TOKEN ?? '';

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

http.createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/health') return send(response, 200, { ok: true });
  if (request.headers.authorization !== `Bearer ${token}` || !token) {
    return send(response, 401, { error: 'missing or invalid token' });
  }
  if (request.method !== 'POST' || path !== '/validate') return send(response, 404, { error: 'not found' });

  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 1_000_000) return send(response, 413, { error: 'body too large' });
  }
  try {
    const { call, ctx } = JSON.parse(text);
    return send(response, 200, validateToolCall(call, ctx));
  } catch (error) {
    return send(response, 400, { error: error.message });
  }
}).listen(port, '0.0.0.0', () => console.log(`policy-kernel control API listening on ${port}`));
