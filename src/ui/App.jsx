import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ReactFlow, Background, Controls } from '@xyflow/react';
import { api } from './api.js';

const TABS = ['Overview', 'Config', 'Capabilities', 'Graph', 'Decisions', 'Approvals', 'Repoint', 'Agents', 'Messages', 'Observability', 'Audit'];
const WAIT_STATES = new Set(['AWAITING_DECISION', 'BLOCKED', 'PARENT_CLOSED', 'AWAITING_APPROVAL']);

function Badge({ state }) {
  const tone = ['ALREADY_PRESENT', 'PR_CREATED', 'VERIFIED'].includes(state) ? 'badge-good'
    : WAIT_STATES.has(state) ? 'badge-warn'
      : ['FAILED', 'QUARANTINED', 'PR_CREATE_FAILED'].includes(state) ? 'badge-bad' : '';
  return <span className={`badge ${tone}`}>{state}</span>;
}

function Panel({ title, children, action }) {
  return <div className="card"><div className="flex items-center justify-between mb-3">
    <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-300">{title}</h2>{action}
  </div>{children}</div>;
}

function Json({ value }) {
  return <pre>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}

export default function App() {
  const [tab, setTab] = useState('Overview');
  const [config, setConfig] = useState(null);
  const [status, setStatus] = useState(null);
  const [capabilities, setCapabilities] = useState([]);
  const [roles, setRoles] = useState([]);
  const [audit, setAudit] = useState([]);
  const [messages, setMessages] = useState([]);
  const [agents, setAgents] = useState({ registry: {}, tokens: [] });
  const [metrics, setMetrics] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [events, setEvents] = useState([]);
  const [calls, setCalls] = useState([]);
  const [buildLogs, setBuildLogs] = useState('');
  const [buildReport, setBuildReport] = useState(null);
  const [form, setForm] = useState(null);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(true);
  const [limit, setLimit] = useState(3);
  const [providerToken, setProviderToken] = useState('');
  const [actor, setActor] = useState('human');
  const [decisionText, setDecisionText] = useState('');
  const [repointParent, setRepointParent] = useState('');
  const [repointMainSha, setRepointMainSha] = useState('');
  const [repointPlan, setRepointPlan] = useState(null);
  const [runSummary, setRunSummary] = useState(null);
  const [submitPlans, setSubmitPlans] = useState({});

  const refresh = useCallback(async () => {
    const [c, s, caps, r, a, m, g, obs, ev, cl, al] = await Promise.all([
      api.config(), api.status(), api.capabilities(), api.roles(), api.audit(), api.messages(), api.agents(),
      api.observability(), api.events(), api.calls(), api.alerts(),
    ]);
    setConfig(c); setStatus(s); setCapabilities(caps.capabilities); setRoles(r.roles); setAudit(a.audit);
    setMessages(m.messages); setAgents(g); setMetrics(obs); setEvents(ev.events); setCalls(cl.calls);
    setAlerts(al.alerts);
  }, []);

  useEffect(() => { refresh().catch((e) => setError(e.message)); }, [refresh]);
  useEffect(() => {
    if (tab !== 'Observability') return undefined;
    const timer = setInterval(() => refresh().catch(() => {}), 3000);
    return () => clearInterval(timer);
  }, [tab, refresh]);
  useEffect(() => {
    if (!config?.profile) return;
    const p = config.profile;
    setForm({
      oss_path: p.oss_path, private_path: p.private_path, private_remote: p.private_remote,
      default_branch: p.default_branch, cursor: p.cursor ?? '', discovery_ref: p.discovery_ref ?? 'HEAD',
      discoverySource: p.discovery?.source ?? 'git', discoveryRepo: p.discovery?.repo ?? '',
      discoverySince: p.discovery?.since ?? '',
      commit_signing: p.commit_signing ?? 'none', signing_key_ref: p.signing_key_ref ?? '',
      gateway: p.llm?.gateway ?? '', model: p.llm?.model ?? '',
      authorization: p.llm?.headers?.authorization ?? '',
      capturePrompts: p.data_governance?.capture_prompts === true,
      raw: JSON.stringify(p, null, 2),
    });
  }, [config]);

  const act = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); await refresh(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  const downloadArtifact = async (id, file) => {
    const blob = await api.artifactBlob(id, file);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const loadBuildLogs = () => act(async () => {
    if (!selected) throw new Error('Select a capability in the Capabilities tab first');
    setBuildLogs(await api.artifactText(selected, 'logs.txt'));
    setBuildReport(JSON.parse(await api.artifactText(selected, 'builds.json')));
  });

  const saveConfig = () => act(async () => {
    const base = JSON.parse(form.raw);
    Object.assign(base, {
      oss_path: form.oss_path, private_path: form.private_path, private_remote: form.private_remote,
      default_branch: form.default_branch, cursor: form.cursor, discovery_ref: form.discovery_ref,
      commit_signing: form.commit_signing, signing_key_ref: form.signing_key_ref,
      llm: { ...base.llm, gateway: form.gateway, model: form.model, headers: { ...base.llm?.headers, authorization: form.authorization } },
      data_governance: { ...base.data_governance, capture_prompts: form.capturePrompts },
      discovery: {
        ...base.discovery, source: form.discoverySource, repo: form.discoveryRepo,
        since: form.discoverySince,
      },
    });
    await api.saveConfig(base);
  });

  const byState = (states) => capabilities.filter((c) => states.includes(c.state));

  const graph = useMemo(() => {
    const nodes = capabilities.map((c, i) => ({
      id: c.id,
      data: { label: `${c.id}\n${c.state}` },
      position: { x: (i % 4) * 240, y: Math.floor(i / 4) * 140 },
      style: { background: '#1e293b', color: '#e2e8f0', borderRadius: 8, fontSize: 11, padding: 8 },
    }));
    const edges = [];
    for (const c of capabilities) for (const parent of c.plan?.parentCapabilities ?? []) {
      if (capabilities.some((p) => p.id === parent)) edges.push({ id: `${parent}-${c.id}`, source: parent, target: c.id });
    }
    return { nodes, edges };
  }, [capabilities]);

  return <div className="p-6 max-w-6xl mx-auto">
    <header className="flex items-center justify-between mb-6">
      <div><h1 className="text-xl font-bold">CALM Sync Factory</h1>
        <p className="muted text-xs mono">OSS → private capability sync · multi-agent orchestration</p></div>
      <div className="flex gap-2">
        {TABS.map((t) => <button key={t} className={`tab ${tab === t ? 'tab-active' : ''}`} onClick={() => setTab(t)}>{t}</button>)}
      </div>
    </header>
    {error && <div className="error mb-4">{error}</div>}

    {tab === 'Overview' && <div className="grid md:grid-cols-2">
      <Panel title="Run pipeline" action={<span className="muted text-xs mono">profile {config?.fingerprint?.slice(0, 12)}</span>}>
        <div className="grid gap-2">
          <label className="text-xs">Capabilities this run <input className="input" type="number" min="1" value={limit} onChange={(e) => setLimit(Number(e.target.value))} /></label>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={offline} onChange={(e) => setOffline(e.target.checked)} /> Offline fixture agents</label>
          <label className="text-xs">Provider token (optional, host-only) <input className="input" type="password" value={providerToken} onChange={(e) => setProviderToken(e.target.value)} placeholder="supplied via X-Provider-Token" /></label>
          <button className="btn" disabled={busy || status?.running} onClick={() => act(async () => {
            setRunSummary(await api.run(offline, limit, providerToken));
          })}>Run</button>
        </div>
      </Panel>
      <Panel title="Current state">
        <div className="flex flex-wrap gap-2 mb-3">{(status?.running ? <Badge state="RUNNING" /> : <Badge state="IDLE" />)}
          <span className="badge">audit {status?.auditValid ? 'valid' : 'BROKEN'}</span>
          <span className="badge">{status?.approvals ?? 0} approvals</span></div>
        <div className="grid grid-cols-2 gap-1 text-xs">
          {Object.entries(status?.capabilities ?? {}).map(([state, count]) => <div key={state} className="flex justify-between"><Badge state={state} /><span>{count}</span></div>)}
        </div>
      </Panel>
      {runSummary && <div className="md:col-span-2"><Panel title="Last run"><Json value={runSummary} /></Panel></div>}
      <div className="md:col-span-2"><Panel title="Run history">
        <table className="w-full text-xs"><tbody>{audit.filter((e) => e.action === 'run-snapshot').slice(-10).reverse().map((e, i) =>
          <tr key={i} className="border-b border-slate-800"><td className="py-1 mono">{e.at}</td><td>{e.capabilities} discovered</td><td>{e.processed} processed</td><td className="mono">{e.profileFingerprint?.slice(0, 12)}</td></tr>)}</tbody></table>
      </Panel></div>
    </div>}

    {tab === 'Config' && form && <Panel title="Repository, LLM provider and policy">
      <div className="grid md:grid-cols-2 gap-3">
        {[['oss_path', 'OSS repository path'], ['private_path', 'Private repository path'], ['private_remote', 'Private HTTPS remote'],
          ['default_branch', 'Default branch'], ['cursor', 'Cursor (last OSS SHA)'], ['discovery_ref', 'Discovery ref'],
          ['discoverySource', 'Discovery source (git|github)'], ['discoveryRepo', 'GitHub repo (owner/name)'],
          ['discoverySince', 'Backfill since (ISO date, optional)'],
          ['commit_signing', 'Commit signing (none|tip|all)'], ['signing_key_ref', 'Signing key ref (${ENV_VAR})'],
          ['gateway', 'Bedrock proxy URL'], ['model', 'Gateway model ID'], ['authorization', 'Authorization header (${ENV_VAR})']]
          .map(([key, label]) => <label key={key} className="text-xs">{label}<input className="input" value={form[key] ?? ''} onChange={(e) => setForm({ ...form, [key]: e.target.value })} /></label>)}
      </div>
      <label className="flex items-center gap-2 mt-3 text-xs"><input type="checkbox" checked={form.capturePrompts} onChange={(e) => setForm({ ...form, capturePrompts: e.target.checked })} />
        Capture prompts sent to the model (redacted, stored in SQLite — may contain private code)</label>
      <label className="block mt-3 text-xs">Full profile (advanced fields — secrets must stay as ${'{ENV_VAR}'} references)
        <textarea className="textarea mt-1" value={form.raw} onChange={(e) => setForm({ ...form, raw: e.target.value })} /></label>
      <div className="flex gap-2 mt-3"><button className="btn" disabled={busy} onClick={saveConfig}>Save configuration</button>
        <span className="muted text-xs self-center">Fingerprint: {config?.fingerprint}</span></div>
      <p className="muted text-xs mt-2">Role/prompt snapshot: {config?.roleSnapshot}</p>
    </Panel>}

    {tab === 'Capabilities' && <div className="grid md:grid-cols-3 gap-4">
      <Panel title={`Capabilities (${capabilities.length})`}>
        <div className="grid gap-2">{capabilities.map((c) => <button key={c.id} className="card text-left" onClick={() => setSelected(c.id)}>
          <div className="flex justify-between"><span className="mono">{c.id}</span><Badge state={c.state} /></div>
          <div className="muted text-xs mt-1">{c.subject}</div>
          <div className="text-xs mt-1">{c.conflictClass} · {c.plan?.version ? `plan v${c.plan.version}` : 'no plan'}</div>
        </button>)}</div>
      </Panel>
      <div className="md:col-span-2"><Panel title={selected ?? 'Select a capability'}>
        {(() => { const c = capabilities.find((x) => x.id === selected); return c ? <>
          <div className="flex flex-wrap gap-2 mb-3"><Badge state={c.state} /><span className="badge">{c.conflictClass}</span>
            <span className="badge">{c.projects?.join(', ') || 'no project'}</span></div>
          <div className="flex gap-3 text-xs mb-3">
            {['evidence.json', 'builds.json', ...(c.bundle ? ['commit.bundle'] : []), ...(c.plan ? ['plan.md'] : [])]
              .map((file) => <button key={file} className="btn btn-secondary" disabled={busy}
                onClick={() => act(() => downloadArtifact(c.id, file))}>{file}</button>)}
          </div>
          <Json value={{ state: c.state, reason: c.reason, plan: c.plan, verification: c.verification, approval: c.approval, decision: c.decision, clarification: c.clarification }} />
        </> : <p className="muted text-sm">No capability selected.</p>; })()}
      </Panel></div>
    </div>}

    {tab === 'Graph' && <Panel title="Capability DAG and stack edges">
      <div style={{ height: 520 }}><ReactFlow nodes={graph.nodes} edges={graph.edges} fitView>
        <Background /><Controls />
      </ReactFlow></div>
      <p className="muted text-xs mt-2">Hard edges come from Refs:/Depends-On: trailers and plan parentCapabilities.</p>
    </Panel>}

    {tab === 'Decisions' && <div className="grid gap-3">{byState(['AWAITING_DECISION', 'BLOCKED', 'PARENT_CLOSED', 'FAILED', 'QUARANTINED']).map((c) =>
      <Panel key={c.id} title={`${c.id} · ${c.subject ?? ''}`} action={<Badge state={c.state} />}>
        <div className="text-xs mb-2">{c.reason ? `Reason: ${c.reason}` : `Conflict: ${c.conflictClass}`} · return to {c.returnState ?? '—'}</div>
        {c.findings?.length > 0 && <Json value={c.findings} />}
        {c.clarification && <Json value={c.clarification} />}
        <div className="flex gap-2 mt-2">
          {c.state === 'AWAITING_DECISION' && <><input className="input" placeholder="Human decision (constrains the re-plan)" value={decisionText} onChange={(e) => setDecisionText(e.target.value)} />
            <button className="btn" disabled={busy} onClick={() => act(async () => { await api.decide(c.id, decisionText); setDecisionText(''); })}>Decide &amp; re-plan</button></>}
          {['BLOCKED', 'PARENT_CLOSED', 'FAILED', 'QUARANTINED'].includes(c.state) && <button className="btn btn-secondary" disabled={busy} onClick={() => act(() => api.retry(c.id))}>Retry / release</button>}
        </div>
      </Panel>)}</div>}

    {tab === 'Approvals' && <div className="grid gap-3">{byState(['AWAITING_APPROVAL', 'PR_APPROVED']).map((c) =>
      <Panel key={c.id} title={c.id} action={<Badge state={c.state} />}>
        <div className="mono text-xs mb-2">final SHA {c.finalSha} · diff {c.diffHash?.slice(0, 16)} · base {c.baseSha?.slice(0, 12)} · plan v{c.plan?.version}</div>
        <div className="flex gap-2">
          {c.state === 'AWAITING_APPROVAL' && <><label className="text-xs">Approver <input className="input" value={actor} onChange={(e) => setActor(e.target.value)} /></label>
            <button className="btn" disabled={busy} onClick={() => act(() => api.approve(c.id, actor))}>Approve</button></>}
          {c.state === 'PR_APPROVED' && <><button className="btn btn-secondary" disabled={busy} onClick={() => act(async () => {
            const plan = await api.submit(c.id);
            setSubmitPlans((p) => ({ ...p, [c.id]: plan }));
          })}>Preview submit plan</button><button className="btn btn-danger" disabled={busy} onClick={() => act(async () => {
            const result = await api.submit(c.id, true);
            setSubmitPlans((p) => ({ ...p, [c.id]: result }));
          })}>Apply push + PR</button><button className="btn btn-danger" disabled={busy} onClick={() => act(() => api.retry(c.id))}>Revoke / retry</button></>}
        </div>
        {submitPlans[c.id] && <Json value={submitPlans[c.id]} />}
      </Panel>)}</div>}

    {tab === 'Repoint' && <Panel title="Chain repoint plan">
      <div className="flex gap-2"><select className="input" value={repointParent} onChange={(e) => setRepointParent(e.target.value)}>
        <option value="">Select merged parent capability</option>
        {capabilities.map((c) => <option key={c.id} value={c.id}>{c.id}</option>)}
      </select><input className="input" placeholder="New main SHA (optional)" value={repointMainSha} onChange={(e) => setRepointMainSha(e.target.value)} />
        <button className="btn btn-secondary" disabled={!repointParent || busy} onClick={() => act(async () => setRepointPlan(await api.prepareRepoint(repointParent, repointMainSha)))}>Prepare rewrite</button>
        <button className="btn" disabled={!repointParent || busy} onClick={() => act(async () => setRepointPlan(await api.repoint(repointParent)))}>Plan repoint</button>
        <button className="btn btn-danger" disabled={!repointParent || busy} onClick={() => act(async () => setRepointPlan(await api.repoint(repointParent, true)))}>Apply base edits</button></div>
      {repointPlan && <Json value={repointPlan} />}
    </Panel>}

    {tab === 'Agents' && <Panel title="Agent registry (tool-free, harness-neutral)">
      <div className="grid gap-2">{roles.map((r) => <details key={r.id} className="card">
        <summary className="cursor-pointer text-sm">{r.id} <span className="muted mono">modelRef={r.modelRef ?? 'default'} tools={JSON.stringify(r.tools)}</span></summary>
        <div className="mt-2"><h3 className="text-xs font-semibold">Prompt</h3><Json value={r.prompt} /><h3 className="text-xs font-semibold">Schema</h3><Json value={r.schema} /></div>
      </details>)}</div>
    </Panel>}

    {tab === 'Messages' && <div className="grid md:grid-cols-2 gap-4">
      <Panel title="Agent coordination channel (SQLite)">
        <table className="w-full text-xs"><thead><tr className="text-left muted"><th className="py-1">Time</th><th>Capability</th><th>From → To</th><th>Kind</th></tr></thead>
          <tbody>{messages.slice().reverse().map((m, i) => <tr key={i} className="border-t border-slate-800">
            <td className="py-1 mono">{m.at?.slice(11, 23)}</td><td className="mono">{m.capability}</td>
            <td>{m.from} → {m.to}</td><td>{m.kind}</td>
          </tr>)}</tbody></table>
        {messages.length === 0 && <p className="muted text-sm mt-2">No messages yet — run the pipeline to see agents coordinate.</p>}
      </Panel>
      <Panel title="Agent registry">
        <Json value={agents} />
      </Panel>
      <div className="md:col-span-2"><Panel title="Message payloads and hashes"><Json value={messages} /></Panel></div>
    </div>}

    {tab === 'Observability' && <div className="grid gap-4">
      <Panel title="Live trace and token metrics" action={<button className="btn btn-secondary" disabled={busy} onClick={() => act(refresh)}>Refresh</button>}>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="badge">trace {metrics?.traceId?.slice(0, 12) ?? '—'}</span>
          <span className="badge">{metrics?.events ?? 0} spans</span>
          <span className="badge">{metrics?.calls ?? 0} agent calls</span>
          <span className="badge">{metrics?.tokens ?? 0} tokens</span>
          <span className="badge">budget {metrics?.budget ?? 'unset'}</span>
          <span className="badge">audit {metrics?.auditValid ? 'valid' : 'BROKEN'}</span>
          <span className="badge">prompt capture {metrics?.capturePrompts ? 'ON' : 'off'}</span>
        </div>
        <div className="mt-2 mono text-xs">Calls by role: {JSON.stringify(metrics?.byRole ?? {})}</div>
        {!metrics?.capturePrompts && <p className="muted text-xs mt-2">Payload capture is off: only hashes, model, tokens and timing are stored. Enable it in Config to inspect what was sent to the model.</p>}
      </Panel>
      <Panel title="Health alerts and lock state">
        {alerts.length === 0 && <p className="muted text-xs">No alerts.</p>}
        <div className="grid gap-1">{alerts.map((alert, i) => <div key={i} className="text-xs">
          <span className={`badge ${alert.severity === 'critical' ? 'badge-bad' : 'badge-warn'}`}>{alert.severity}</span>{' '}
          {alert.message}</div>)}</div>
      </Panel>
      <Panel title="Trace timeline">
        <table className="w-full text-xs"><thead><tr className="text-left muted"><th className="py-1">Time</th><th>Capability</th><th>Event</th><th>Level</th><th>ms</th></tr></thead>
          <tbody>{events.slice().reverse().slice(0, 200).map((e) => <tr key={e.span_id} className="border-t border-slate-800">
            <td className="py-1 mono">{e.at?.slice(11, 23)}</td><td className="mono">{e.capability ?? 'run'}</td>
            <td>{e.event} <span className="muted mono">{JSON.stringify(e.payload).slice(0, 120)}</span></td>
            <td><span className={`badge ${e.level === 'error' ? 'badge-bad' : ''}`}>{e.level}</span></td><td>{e.duration_ms ?? '—'}</td>
          </tr>)}</tbody></table>
      </Panel>
      <Panel title="Agent calls — model, tokens and payloads">
        <div className="grid gap-2">{calls.slice().reverse().map((call, i) => <details key={i} className="card text-xs">
          <summary className="cursor-pointer"><span className="mono">{call.capability}</span> · {call.role} · {call.model} · {call.tokens} tokens · {call.duration_ms}ms · {call.at?.slice(11, 23)}</summary>
          <div className="mt-2"><h4 className="font-semibold">Request hash</h4><Json value={call.request_hash} />
            <h4 className="font-semibold">System prompt (captured)</h4><Json value={call.system_prompt ?? 'not captured'} />
            <h4 className="font-semibold">User payload sent to model (captured)</h4><Json value={call.user_payload ?? 'not captured'} />
          </div>
        </details>)}</div>
      </Panel>
      <Panel title="Build and verification logs" action={<button className="btn btn-secondary" disabled={busy || !selected} onClick={loadBuildLogs}>Load {selected ?? 'capability'}</button>}>
        <p className="muted text-xs mb-2">Command output (truncated to 4000 chars per command) is written to builds.json and logs.txt; select a capability in the Capabilities tab first.</p>
        {buildReport && <Json value={buildReport} />}
        <pre>{buildLogs || 'No build logs loaded.'}</pre>
      </Panel>
    </div>}

    {tab === 'Audit' && <Panel title="Append-only audit hash chain and decision log">
      <Json value={audit} />
    </Panel>}
  </div>;
}
