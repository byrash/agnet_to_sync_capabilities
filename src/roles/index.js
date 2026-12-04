import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const defaultRoles = fileURLToPath(new URL('../../roles/', import.meta.url));
const defaultPrompts = fileURLToPath(new URL('../../prompts/', import.meta.url));

export function loadRoles({ rolesDir = defaultRoles, promptsDir = defaultPrompts } = {}) {
  const roles = {};
  for (const file of readdirSync(rolesDir).filter((name) => name.endsWith('.json')).sort()) {
    const role = JSON.parse(readFileSync(join(rolesDir, file), 'utf8'));
    if (!role.id) throw new Error(`role file ${file} has no id`);
    if (!Array.isArray(role.tools) || role.tools.length > 0) {
      throw new Error(`role ${role.id} must declare an empty tools list`);
    }
    if (!role.schema) throw new Error(`role ${role.id} has no output schema`);
    if (!role.promptFile || basename(role.promptFile) !== role.promptFile) {
      throw new Error(`role ${role.id} has an invalid promptFile`);
    }
    roles[role.id] = { ...role, prompt: readFileSync(join(promptsDir, role.promptFile), 'utf8') };
  }
  return roles;
}

export function roleSnapshot(roles) {
  const material = Object.values(roles)
    .map((role) => JSON.stringify({ id: role.id, modelRef: role.modelRef, schema: role.schema, prompt: role.prompt }))
    .sort();
  return createHash('sha256').update(material.join('\n')).digest('hex');
}

export function roleHashes(roles) {
  return Object.fromEntries(Object.values(roles).map((role) => [role.id, createHash('sha256').update(
    JSON.stringify({ schema: role.schema, prompt: role.prompt, modelRef: role.modelRef, tools: role.tools }),
  ).digest('hex')]));
}

export function assertRolesUnchanged(roles, snapshot) {
  if (roleSnapshot(roles) !== snapshot) throw new Error('agent prompts or config changed during the run');
}
