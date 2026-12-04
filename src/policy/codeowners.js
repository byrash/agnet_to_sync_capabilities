import { globToRegExp } from './kernel.js';

// GitHub CODEOWNERS: last matching pattern wins; both users (@login) and
// teams (@org/team) are accepted. Patterns are gitignore-style from the root.
export function parseCodeowners(text = '') {
  const rules = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    const valid = owners.filter((owner) => /^@[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(owner));
    if (!pattern || !valid.length) continue;
    const normalized = pattern.endsWith('/') ? `${pattern}**` : pattern;
    const matchers = [globToRegExp(normalized)];
    if (!pattern.includes('/')) matchers.push(globToRegExp(`**/${pattern}`));
    rules.push({ pattern, matchers, owners: valid });
  }
  return rules;
}

export function ownersForPaths(rules, changedPaths = []) {
  const owners = new Set();
  for (const path of changedPaths) {
    let winner = null;
    for (const rule of rules) {
      if (rule.matchers.some((matcher) => matcher.test(path))) winner = rule;
    }
    for (const owner of winner?.owners ?? []) owners.add(owner);
  }
  return [...owners].sort();
}
