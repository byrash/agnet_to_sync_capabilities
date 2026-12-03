import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDag } from '../src/plan/dag.js';

test('hard edges order true dependents and soft edges only order', () => {
  const capabilities = [
    { id: 'cap-a', files: ['cli/a.ts'], refs: [] },
    { id: 'cap-b', files: ['cli/b.ts'], refs: ['cap-a'] },
    { id: 'cap-c', files: ['cli/a.ts'], refs: [] },
  ];
  const dag = buildDag(capabilities, { projects: {}, buildOrder: [] });
  assert.ok(dag.edges.some((edge) => edge.from === 'cap-a' && edge.to === 'cap-b' && edge.kind === 'explicit'));
  assert.ok(dag.edges.some((edge) => edge.kind === 'shared-files'));
  assert.ok(dag.order.indexOf('cap-a') < dag.order.indexOf('cap-b'));
  assert.deepEqual(dag.cycles, []);
});

test('cycles are reported and excluded from the topological order', () => {
  const capabilities = [
    { id: 'cap-a', refs: ['cap-b'], files: [] },
    { id: 'cap-b', refs: ['cap-a'], files: [] },
  ];
  const dag = buildDag(capabilities);
  assert.equal(dag.cycles.length, 2);
  assert.deepEqual(dag.order, []);
});
