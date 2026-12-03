import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BudgetExceeded, GatewayClient, GatewayError } from '../src/llm/gateway-client.js';

const env = { GW_URL: 'https://gateway.example/v1/chat/completions', GW_AUTH: 'Bearer secret-value' };
const profile = {
  llm: {
    protocol: 'openai-chat', gateway: '${GW_URL}', headers: { authorization: '${GW_AUTH}' },
    model: 'gateway-model', maxRetries: 2, timeoutMs: 1000, maxOutputTokens: 4096, temperature: 0,
  },
  limits: { runBudgetTokens: 10_000 },
  data_governance: { capture_prompts: false },
};
const role = { id: 'evidence-summarizer', modelRef: 'default', prompt: 'system instructions' };
const schema = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false };
const data = { summary: 'a summary' };
const okBody = { choices: [{ message: { content: JSON.stringify(data) } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } };

function fakeFetch(status, body, headers = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, payload: JSON.parse(init.body) });
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      text: async () => JSON.stringify(body),
    };
  };
  return { impl, calls };
}

test('gateway client sends host-only headers, structured output, no tools, and validates JSON', async () => {
  const { impl, calls } = fakeFetch(200, okBody);
  const client = new GatewayClient({ profile, role, env, fetchImpl: impl });
  const result = await client.extract({ system: role.prompt, user: 'quoted data', schema });
  assert.deepEqual(result.data, data);
  assert.equal(result.model, 'gateway-model');
  assert.equal(calls[0].url, env.GW_URL);
  assert.equal(calls[0].init.headers.authorization, env.GW_AUTH);
  assert.equal(calls[0].payload.model, 'gateway-model');
  assert.equal(calls[0].payload.response_format.type, 'json_object');
  assert.equal('tools' in calls[0].payload, false);
  assert.doesNotMatch(JSON.stringify(result), /secret-value/);
  assert.equal('system' in result, false);
});

test('gateway client retries 429 with Retry-After and honours model overrides', async () => {
  let attempt = 0;
  const delays = [];
  const impl = async () => {
    attempt += 1;
    const status = attempt === 1 ? 429 : 200;
    return {
      status, ok: status === 200,
      headers: { get: () => '1' },
      text: async () => JSON.stringify(okBody),
    };
  };
  const client = new GatewayClient({
    profile, role: { ...role, modelRef: 'gateway-model-fast' }, env, fetchImpl: impl,
    sleep: async (ms) => delays.push(ms),
  });
  const result = await client.extract({ system: 's', user: 'u', schema });
  assert.equal(result.model, 'gateway-model-fast');
  assert.deepEqual(delays, [1000]);
});

test('gateway client rejects malformed structured output', async () => {
  const bad = { choices: [{ message: { content: JSON.stringify({ other: 1 }) } }] };
  const { impl } = fakeFetch(200, bad);
  const client = new GatewayClient({ profile, role, env, fetchImpl: impl, sleep: async () => {} });
  await assert.rejects(() => client.extract({ system: 's', user: 'u', schema }), GatewayError);
});

test('gateway client enforces the run token budget before a request', async () => {
  const { impl, calls } = fakeFetch(200, okBody);
  const tiny = { ...profile, limits: { runBudgetTokens: 1 } };
  const client = new GatewayClient({ profile: tiny, role, env, fetchImpl: impl });
  await assert.rejects(() => client.extract({ system: 's'.repeat(100), user: 'u', schema }), BudgetExceeded);
  assert.equal(calls.length, 0);
});

test('gateway client refuses placeholder configuration', async () => {
  const client = new GatewayClient({ profile, role, env: {}, fetchImpl: fakeFetch(200, okBody).impl });
  assert.throws(() => client.assertConfigured(), /not configured/);
});
