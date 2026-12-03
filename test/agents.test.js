import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agents } from '../src/agents/index.js';
import { OfflineRouter } from '../src/llm/offline-router.js';
import { loadRoles } from '../src/roles/index.js';

test('agents run roles through the injected router and record auditable hashes', async () => {
  const agents = new Agents({ profile: {}, roles: loadRoles(), router: new OfflineRouter() });
  const result = await agents.run('discovery-reviewer', { id: 'cap-1' });
  assert.equal(result.data.verdict, 'complete');
  assert.equal(agents.calls[0].role, 'discovery-reviewer');
  assert.match(agents.calls[0].requestHash, /^offline:/);
  await assert.rejects(() => agents.run('shell', {}), /unknown agent role/);
});

test('agents reject router output that fails the role schema', async () => {
  const router = { extract: async () => ({ data: { verdict: 'maybe', findings: [] } }) };
  const agents = new Agents({ profile: {}, roles: loadRoles(), router });
  await assert.rejects(() => agents.run('discovery-reviewer', {}), /invalid output/);
});
