import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertRolesUnchanged, loadRoles, roleSnapshot } from '../src/roles/index.js';

test('shipped roles are harness-neutral and tool-free', () => {
  const roles = loadRoles();
  assert.deepEqual(Object.keys(roles).sort(), [
    'clarification', 'discovery-reviewer', 'evidence-summarizer', 'plan-reviewer', 'planner-hints',
  ]);
  for (const role of Object.values(roles)) {
    assert.deepEqual(role.tools, []);
    assert.ok(role.prompt.length > 0);
    assert.ok(role.schema);
  }
});

test('role snapshot rejects mid-run prompt edits and tool-bearing roles', () => {
  const root = mkdtempSync(join(tmpdir(), 'calm-sync-roles-'));
  const promptsDir = join(root, 'prompts');
  const rolesDir = join(root, 'roles');
  try {
    mkdirSync(promptsDir);
    mkdirSync(rolesDir);
    writeFileSync(join(promptsDir, 'test.md'), 'original prompt');
    writeFileSync(join(rolesDir, 'test.json'), JSON.stringify({
      id: 'test', modelRef: 'default', tools: [], promptFile: 'test.md', schema: { type: 'object' },
    }));

    const roles = loadRoles({ rolesDir, promptsDir });
    const snapshot = roleSnapshot(roles);
    writeFileSync(join(promptsDir, 'test.md'), 'edited prompt');
    assert.throws(() => assertRolesUnchanged(loadRoles({ rolesDir, promptsDir }), snapshot), /changed during the run/);

    writeFileSync(join(rolesDir, 'test.json'), JSON.stringify({
      id: 'test', modelRef: 'default', tools: ['shell'], promptFile: 'test.md', schema: { type: 'object' },
    }));
    assert.throws(() => loadRoles({ rolesDir, promptsDir }), /empty tools list/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
