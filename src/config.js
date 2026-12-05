import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ENV_REF = /\$\{([A-Z0-9_]+)\}/g;
const ENV_REF_TEST = /\$\{([A-Z0-9_]+)\}/;

export function resolveSecret(value, env = process.env) {
  if (typeof value !== 'string') return value;
  return value.replace(ENV_REF, (match, name) => env[name] ?? match);
}

export function isUnresolved(value) {
  return typeof value === 'string' && ENV_REF_TEST.test(value);
}

export function redactSecrets(value) {
  if (typeof value === 'string') return value.replace(ENV_REF, '${REDACTED}');
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, redactSecrets(child)]),
    );
  }
  return value;
}

export function fingerprint(profile) {
  return createHash('sha256').update(JSON.stringify(redactSecrets(profile))).digest('hex');
}

export function loadProfile(path, env = process.env) {
  const source = resolve(path);
  let profile;
  try {
    profile = JSON.parse(readFileSync(source, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read profile ${source}: ${error.message}`);
  }
  for (const key of ['id', 'oss_path', 'private_path', 'private_remote', 'default_branch', 'llm', 'projects']) {
    if (profile[key] === undefined || profile[key] === null) {
      throw new Error(`profile is missing required key: ${key}`);
    }
  }
  let remoteUrl;
  try {
    remoteUrl = new URL(profile.private_remote);
  } catch {
    throw new Error('private_remote must be an HTTPS URL; never embed credentials or a local path');
  }
  if (remoteUrl.protocol !== 'https:' || remoteUrl.username || remoteUrl.password || remoteUrl.search || remoteUrl.hash) {
    throw new Error('private_remote must be an HTTPS URL; never embed credentials or a local path');
  }
  if (!profile.llm.gateway) throw new Error('profile.llm.gateway is required');
  if (!Object.keys(profile.projects).length) throw new Error('profile.projects must not be empty');
  return { profile, source, fingerprint: fingerprint(profile) };
}

export function assertProfileUnchanged(path, expectedFingerprint, env = process.env) {
  const current = loadProfile(path, env);
  if (current.fingerprint !== expectedFingerprint) {
    throw new Error('profile changed during the run; refusing to continue');
  }
  return current;
}

export function repoPath(profile, key, baseDir = process.cwd()) {
  return resolve(baseDir, profile[key]);
}

export function selfSync(profile, baseDir = process.cwd()) {
  return repoPath(profile, 'oss_path', baseDir) === repoPath(profile, 'private_path', baseDir);
}

// The UI edits a working copy under .state; the checked-in example stays untouched.
export function activeProfilePath(root = process.cwd()) {
  const working = resolve(root, '.state/profile.json');
  return existsSync(working) ? working : resolve(root, 'config/profile.example.json');
}
