const TOKEN = window.__CALM_SYNC_TOKEN__ ?? sessionStorage.getItem('calm-sync-token') ?? '';

export function setToken(token) {
  sessionStorage.setItem('calm-sync-token', token);
  window.__CALM_SYNC_TOKEN__ = token;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      'x-csrf-token': TOKEN,
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `request failed: ${response.status}`);
  return body;
}

export const api = {
  health: () => request('/api/health'),
  config: () => request('/api/config'),
  saveConfig: (profile) => request('/api/config', { method: 'PUT', body: JSON.stringify({ profile }) }),
  roles: () => request('/api/roles'),
  status: () => request('/api/status'),
  capabilities: () => request('/api/capabilities'),
  capability: (id) => request(`/api/capabilities/${encodeURIComponent(id)}`),
  run: (offline, limit, providerToken) => request('/api/run', {
    method: 'POST',
    body: JSON.stringify({ offline, limit }),
    ...(providerToken ? { headers: { 'x-provider-token': providerToken } } : {}),
  }),
  approve: (id, actor) => request(`/api/approve/${encodeURIComponent(id)}`, {
    method: 'POST', headers: { 'x-actor': actor ?? 'human' }, body: '{}',
  }),
  submit: (id, apply = false) => request(`/api/submit-approved/${encodeURIComponent(id)}${apply ? '?apply=1' : ''}`, { method: 'POST', body: '{}' }),
  repoint: (id, apply = false) => request(`/api/repoint/${encodeURIComponent(id)}${apply ? '?apply=1' : ''}`, { method: 'POST', body: '{}' }),
  prepareRepoint: (id, mainSha) => request(`/api/prepare-repoint/${encodeURIComponent(id)}`, {
    method: 'POST', body: JSON.stringify({ mainSha: mainSha || undefined }),
  }),
  decide: (id, decision) => request(`/api/decide/${encodeURIComponent(id)}`, {
    method: 'POST', body: JSON.stringify({ decision }),
  }),
  retry: (id) => request(`/api/retry/${encodeURIComponent(id)}`, { method: 'POST', body: '{}' }),
  audit: () => request('/api/audit'),
  messages: (capability) => request(`/api/messages${capability ? `?capability=${encodeURIComponent(capability)}` : ''}`),
  agents: () => request('/api/agents'),
  events: (capability) => request(`/api/events${capability ? `?capability=${encodeURIComponent(capability)}` : ''}`),
  calls: (capability) => request(`/api/calls${capability ? `?capability=${encodeURIComponent(capability)}` : ''}`),
  observability: () => request('/api/observability'),
  alerts: () => request('/api/alerts'),
  artifactUrl: (id, file) => `/api/artifacts/${encodeURIComponent(id)}/${encodeURIComponent(file)}`,
  artifactText: async (id, file) => {
    const response = await fetch(api.artifactUrl(id, file), { headers: { authorization: `Bearer ${TOKEN}` } });
    if (!response.ok) throw new Error(`artifact ${file} unavailable`);
    return response.text();
  },
  artifactBlob: async (id, file) => {
    const response = await fetch(api.artifactUrl(id, file), { headers: { authorization: `Bearer ${TOKEN}` } });
    if (!response.ok) throw new Error(`artifact ${file} unavailable`);
    return response.blob();
  },
};
