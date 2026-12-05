import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { assertProfileUnchanged, loadProfile, repoPath } from './config.js';
import { Agents } from './agents/index.js';
import { OfflineRouter } from './llm/offline-router.js';
import { assertRolesUnchanged, loadRoles, roleHashes, roleSnapshot } from './roles/index.js';
import { MessageBus } from './state/messages.js';
import { GitHubAdapter } from './adapters/github.js';
import { reconcileAtStart } from './orchestrator/reconcile.js';
import { Trace } from './observability.js';
import { GitHubDiscovery, evidenceToText } from './discovery/github.js';
import { extractLanded } from './discovery/merge-strategy.js';
import { exportSpans } from './observability/otlp.js';
import { buildDag } from './plan/dag.js';
import { planCapability, reviewDiscovery, reviewPlan } from './plan/planner.js';
import { classify } from './build/classifier.js';
import { buildCapability } from './build/local-builder.js';
import { buildTypedCapability } from './build/typed-builder.js';
import { buildContainerCapability } from './build/container-builder.js';
import { gapCheck, verifyCapability } from './verify/verifier.js';
import { diffTouchesProtected } from './policy/kernel.js';
import { createApproval } from './state/approvals.js';
import { transition } from './state/machine.js';
import { StateStore } from './state/store.js';
import { LockManager } from './state/locks.js';
import { changedFiles, git } from './git/util.js';

function gitOutput(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim()}`);
  return result.stdout.trim();
}

function discover(repo, cursor, ref = 'HEAD') {
  if (cursor && !/^[0-9a-f]{7,40}$/.test(cursor)) throw new Error('cursor must be a git SHA');
  const args = ['rev-list', '--first-parent', '--reverse', ...(cursor ? [`${cursor}..${ref}`] : ['-n', '20', ref])];
  return gitOutput(repo, args).split('\n').filter(Boolean).map((sha) => {
    const body = gitOutput(repo, ['log', '-1', '--format=%B', sha]);
    const refs = [...body.matchAll(/(?:Refs|Depends-On):\s*(cap-[a-f0-9]+)/g)].map((match) => match[1]);
    return {
      id: `cap-${sha.slice(0, 8)}`,
      sha,
      subject: gitOutput(repo, ['log', '-1', '--format=%s', sha]),
      body: body.slice(0, 2000),
      files: changedFiles(repo, `${sha}^`, sha),
      refs,
    };
  });
}

function resolveProjects(capability, projects) {
  const matched = [];
  for (const [name, spec] of Object.entries(projects)) {
    const roots = [spec.workspace, spec.mavenModule].filter(Boolean);
    if (capability.files.some((file) => roots.some((root) => file === root || file.startsWith(`${root}/`)))) {
      matched.push(name);
      for (const dep of spec.deps ?? []) if (!matched.includes(dep)) matched.push(dep);
    }
  }
  return [...matched].sort();
}

function prepareSeedRepo({ factoryRoot, profile, ossRepo }) {
  const privateRepo = repoPath(profile, 'private_path', factoryRoot);
  const baseSha = git(privateRepo, ['rev-parse', 'HEAD']);
  if (resolve(privateRepo) === resolve(ossRepo)) return { repo: ossRepo, baseSha };
  const seedRoot = resolve(factoryRoot, '.state/seed-repos');
  const dir = resolve(seedRoot, profile.id.replace(/[^A-Za-z0-9._-]+/g, '-'));
  mkdirSync(seedRoot, { recursive: true });
  if (!existsSync(join(dir, '.git'))) git(seedRoot, ['clone', '--no-local', privateRepo, dir]);
  git(dir, ['fetch', '--tags', privateRepo, '+refs/heads/*:refs/remotes/private/*']);
  git(dir, ['fetch', '--tags', ossRepo, '+refs/heads/*:refs/remotes/oss/*']);
  git(dir, ['update-ref', `refs/heads/${profile.default_branch ?? 'main'}`, baseSha]);
  git(dir, ['update-ref', 'refs/heads/calm-sync-seed/base', baseSha]);
  const ossHead = git(ossRepo, ['rev-parse', profile.discovery_ref ?? 'HEAD']);
  git(dir, ['update-ref', 'refs/heads/calm-sync-seed/oss', ossHead]);
  return { repo: dir, baseSha };
}

async function processCapability({ capability, ctx }) {
  const { agents, dag, profile, repo, baseSha, store, privateManifest, scratchRoot, env, artifactsRoot, trace } = ctx;
  const existing = store.capability(capability.id);
  const resumable = new Set([
    'DISCOVERED', 'PLANNED', 'PLAN_APPROVED', 'BUILDING', 'BUILT', 'VERIFIED',
    'RETRY_QUEUED', 'EVIDENCE_INCOMPLETE',
  ]);
  if (existing && !resumable.has(existing.state)) return { id: capability.id, skipped: true };
  if (existing?.decision) capability.decision = existing.decision;
  if (existing?.evidenceSummary && !capability.evidenceSummary) {
    capability.evidenceSummary = existing.evidenceSummary;
  }
  trace.span(capability.id, 'capability-start', { sha: capability.sha, resumed: Boolean(existing) });

  const ignorePatterns = (capability.projects ?? []).flatMap((project) => profile.ignore_rules?.[project] ?? []);
  if (ignorePatterns.length && capability.files?.length
    && diffTouchesProtected(capability.files, ignorePatterns).length === capability.files.length) {
    store.setCapability(capability.id, {
      state: 'IGNORED', conflictClass: 'IGNORED_BY_POLICY', ignoredFiles: capability.files,
      baseSha, baseBranch: profile.default_branch,
    }, 'host');
    trace.span(capability.id, 'ignored', { patterns: ignorePatterns });
    return { id: capability.id, state: 'IGNORED' };
  }

  const writeArtifacts = (verification, extra = {}) => {
    const dir = resolve(artifactsRoot, capability.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'evidence.json'), `${JSON.stringify({
      id: capability.id, sha: capability.sha, subject: capability.subject,
      body: capability.body, files: capability.files, refs: capability.refs,
      projects: capability.projects, conflictClass: extra.conflictClass ?? 'UNCLASSIFIED',
      summary: capability.evidenceSummary ?? extra.evidenceSummary ?? null,
    }, null, 2)}\n`);
    writeFileSync(resolve(dir, 'plan.md'), `# ${capability.id}\n\n${capability.subject}\n\n${JSON.stringify(extra.plan ?? {}, null, 2)}\n`);
    writeFileSync(resolve(dir, 'builds.json'), `${JSON.stringify({
      capability: capability.id, mode: profile.build?.mode ?? 'local',
      conflictClass: extra.conflictClass, finalSha: extra.finalSha ?? null,
      verification: verification ?? null, ...extra,
    }, null, 2)}\n`);
    writeFileSync(resolve(dir, 'logs.txt'), (verification?.commands ?? [])
      .map((item) => `$ ${item.command} (exit ${item.exitCode})\n${item.output}`).join('\n\n'));
    return dir;
  };

  if (capability.extractionComplete === false) {
    const attempts = (existing?.discoveryAttempts ?? 0) + 1;
    const message = capability.evidence?.extraction?.reason ?? 'incomplete OSS evidence';
    if (attempts >= 3) {
      store.setCapability(capability.id, {
        state: 'AWAITING_DECISION', reason: 'CONTENTION', returnState: 'PLANNED',
        discoveryAttempts: attempts,
        findings: [{ severity: 'blocker', message }],
        evidence: capability.evidence,
      }, 'host');
      return { id: capability.id, state: 'AWAITING_DECISION', reason: 'CONTENTION' };
    }
    store.setCapability(capability.id, {
      state: 'EVIDENCE_INCOMPLETE', discoveryAttempts: attempts,
      findings: [{ severity: 'blocker', message }],
      evidence: capability.evidence,
    }, 'host');
    return { id: capability.id, state: 'EVIDENCE_INCOMPLETE' };
  }

  if (!capability.evidenceSummary) {
    const summary = await agents.run('evidence-summarizer', {
      id: capability.id,
      subject: capability.subject,
      body: String(capability.body ?? '').slice(0, 12_000),
      files: capability.files ?? [],
      evidence: capability.evidence ? {
        list: capability.evidence.list,
        complete: capability.evidence.evidence?.complete,
        extraction: capability.evidence.evidence?.extraction,
      } : undefined,
    }, { capability: capability.id });
    capability.evidenceSummary = summary.data;
    trace.span(capability.id, 'evidence-summary', { confidence: summary.data.confidence });
  }

  const discovery = await reviewDiscovery({ capability, agents });
  trace.span(capability.id, 'discovery-review', { verdict: discovery.verdict });
  if (discovery.verdict !== 'complete') {
    const attempts = (existing?.discoveryAttempts ?? 0) + 1;
    if (attempts >= 3) {
      store.setCapability(capability.id, {
        state: 'AWAITING_DECISION', reason: 'CONTENTION', returnState: 'PLANNED',
        discoveryAttempts: attempts, findings: discovery.findings,
        evidenceSummary: capability.evidenceSummary,
      }, 'host');
      return { id: capability.id, state: 'AWAITING_DECISION', reason: 'CONTENTION' };
    }
    store.setCapability(capability.id, {
      state: 'EVIDENCE_INCOMPLETE', discoveryAttempts: attempts, findings: discovery.findings,
      evidenceSummary: capability.evidenceSummary,
    }, 'host');
    return { id: capability.id, state: 'EVIDENCE_INCOMPLETE' };
  }
  store.setCapability(capability.id, {
    state: 'PLANNED', baseSha, baseBranch: profile.default_branch,
    evidenceSummary: capability.evidenceSummary,
  }, 'host');
  store.save();

  const initialPlanVersion = existing?.plan?.version ? existing.plan.version + 1 : 1;
  let plan = await planCapability({
    capability, dag, agents, protectedPaths: profile.protected_paths ?? [], version: initialPlanVersion,
  });
  let review = await reviewPlan({ plan, agents });
  for (let cycle = 0; cycle < 2 && review.verdict === 'reject'; cycle += 1) {
    plan = await planCapability({
      capability: { ...capability, hints: review.findings.map((item) => item.message) },
      dag, agents, protectedPaths: profile.protected_paths ?? [], version: plan.version + 1,
    });
    review = await reviewPlan({ plan, agents });
  }
  if (review.verdict === 'reject') {
    store.setCapability(capability.id, {
      state: 'AWAITING_DECISION', reason: 'CONTENTION', returnState: 'PLANNED',
      findings: review.findings, plan,
    }, 'host');
    return { id: capability.id, state: 'AWAITING_DECISION', reason: 'CONTENTION' };
  }
  store.setCapability(capability.id, { state: 'PLAN_APPROVED', plan }, 'host');
  store.save();
  trace.span(capability.id, 'plan', { version: plan.version, review: review.verdict });
  const planned = transition(transition('DISCOVERED', 'PLANNED', {}), 'PLAN_APPROVED', {});
  const classification = classify({
    repo, baseSha, landedSha: capability.sha, landedShas: capability.landedShas,
    capabilityFiles: capability.files,
    protectedPaths: profile.protected_paths ?? [], scratchRoot,
  });

  trace.span(capability.id, 'classification', { conflictClass: classification.conflictClass });
  if (classification.conflictClass === 'ALREADY_PRESENT') {
    store.setCapability(capability.id, {
      state: 'ALREADY_PRESENT', plan, conflictClass: classification.conflictClass, planned,
      evidenceSummary: capability.evidenceSummary, baseSha, baseBranch: profile.default_branch,
    }, 'host');
    return { id: capability.id, state: 'ALREADY_PRESENT' };
  }
  if (['PRIVATE_DIVERGENT', 'MANUAL_PORT'].includes(classification.conflictClass)) {
    const clarification = await agents.run('clarification', {
      plan, conflictClass: classification.conflictClass,
      conflictFiles: classification.conflictFiles ?? [],
      question: 'Can this land without touching a private-only capability?',
    }, { capability: capability.id });
    store.setCapability(capability.id, {
      state: 'AWAITING_DECISION', reason: 'CONTENTION', returnState: 'PLANNED',
      plan, conflictClass: classification.conflictClass, conflictFiles: classification.conflictFiles,
      clarification: clarification.data, evidenceSummary: capability.evidenceSummary,
    }, 'host');
    return { id: capability.id, state: 'AWAITING_DECISION', reason: 'CONTENTION' };
  }

  store.setCapability(capability.id, {
    state: 'BUILDING', plan, conflictClass: classification.conflictClass,
  }, 'host');
  store.save();
  const builder = profile.build?.mode === 'container' ? buildContainerCapability
    : profile.build?.mode === 'typed' ? buildTypedCapability : buildCapability;
  let built;
  try {
    built = await builder({
      repo, baseSha, landedSha: capability.sha,
      capability: { ...capability, planVersion: plan.version },
      profile, scratchRoot, env,
    });
  } catch (error) {
    trace.span(capability.id, 'build-failed', { message: error.message }, { level: 'error' });
    store.setCapability(capability.id, {
      state: 'FAILED', plan, conflictClass: classification.conflictClass,
      findings: [{ severity: 'blocker', message: error.message }],
      evidenceSummary: capability.evidenceSummary,
    }, 'host');
    store.save();
    return { id: capability.id, state: 'FAILED' };
  }
  store.setCapability(capability.id, {
    state: 'BUILT', branch: built.branch, finalSha: built.finalSha,
  }, 'host');
  store.save();
  try {
    const verification = verifyCapability({
      work: built.work, baseSha, finalSha: built.finalSha,
      protectedPaths: profile.protected_paths ?? [],
      privateManifest,
      commands: profile.verification?.hostCommands ?? [],
    });
    trace.span(capability.id, 'verification', { ok: verification.ok, mode: profile.build?.mode ?? 'local' });
    const gaps = gapCheck({ conflictClass: classification.conflictClass, verification });
    trace.span(capability.id, 'gap-check', { ok: gaps.ok, gaps: gaps.gaps });
    if (!verification.ok || !gaps.ok) {
      writeArtifacts(verification, { state: 'FAILED', plan, conflictClass: classification.conflictClass, finalSha: built.finalSha });
      trace.span(capability.id, 'artifacts', { state: 'FAILED' });
      store.setCapability(capability.id, {
        state: 'FAILED', plan, conflictClass: classification.conflictClass,
        findings: gaps.gaps.map((message) => ({ severity: 'blocker', message })),
        evidenceSummary: capability.evidenceSummary,
        verification: { ...verification, commands: verification.commands.map(({ output, ...rest }) => rest) },
      }, 'verifier');
      return { id: capability.id, state: 'FAILED' };
    }
    store.setCapability(capability.id, {
      state: 'VERIFIED',
      verification: { ok: true, hash: verification.hash, files: verification.files },
    }, 'verifier');
    store.save();
    const approval = createApproval({
      capability: capability.id, finalSha: built.finalSha, diffHash: built.diffHash,
      baseSha, planVersion: plan.version, actor: 'pipeline',
    });
    const artifactDir = writeArtifacts(verification, {
      state: 'AWAITING_APPROVAL', plan, conflictClass: classification.conflictClass, finalSha: built.finalSha,
    });
    const bundle = resolve(artifactDir, 'commit.bundle');
    copyFileSync(built.bundle, bundle);
    trace.span(capability.id, 'artifacts', { state: 'AWAITING_APPROVAL' });
    store.setCapability(capability.id, {
      state: 'AWAITING_APPROVAL', plan, conflictClass: classification.conflictClass,
      baseSha, finalSha: built.finalSha, diffHash: built.diffHash,
      branch: built.branch, bundle, approval,
      mergeStrategy: capability.mergeStrategy, ossPrNumber: capability.prNumber ?? null,
      prNumber: capability.prNumber,
      evidence: capability.evidence, evidenceSummary: capability.evidenceSummary,
      landedShas: capability.landedShas,
      body: capability.body, subject: capability.subject,
      verification: { ok: true, hash: verification.hash, files: verification.files },
    }, 'verifier');
    store.data.approvals[capability.id] = approval;
    store.appendAudit({ action: 'approval-created', capability: capability.id, approvalHash: approval.hash }, 'verifier');
    store.save();
    return { id: capability.id, state: 'AWAITING_APPROVAL', sha: built.finalSha };
  } finally {
    const { rmSync } = await import('node:fs');
    rmSync(built.scratch, { recursive: true, force: true });
  }
}

async function runLocked({ profilePath, storePath, env = process.env, router, limit, fetchImpl }) {
  const { profile, fingerprint } = loadProfile(profilePath, env);
  const roles = loadRoles();
  const roleHash = roleSnapshot(roles);
  const factoryRoot = resolve(dirname(profilePath), '..');
  const ossRepo = repoPath(profile, 'oss_path', factoryRoot);
  const { repo, baseSha } = prepareSeedRepo({ factoryRoot, profile, ossRepo });
  const manifestPath = resolve(factoryRoot, profile.private_capabilities ?? 'config/private-capabilities.example.json');
  const privateManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  const store = new StateStore(storePath);
  if (!store.verifyAudit()) throw new Error('audit hash chain is broken; refusing to run');
  assertProfileUnchanged(profilePath, fingerprint, env);
  assertRolesUnchanged(roles, roleHash);

  const adapter = new GitHubAdapter({ profile, env, dryRun: profile.remote?.reconcile !== true });
  const reconciliation = reconcileAtStart({ store, adapter, apply: profile.remote?.reconcile === true });
  if (reconciliation.repoint.length) {
    store.appendAudit({ action: 'repoint-pending', parents: reconciliation.repoint }, 'host');
  }

  const runId = `run-${Date.now()}`;
  const trace = new Trace({ store, runId });
  trace.span(null, 'run-start', { profile: profile.id, baseSha, reconciliation });
  const bus = new MessageBus({ store, runId });
  const hashes = roleHashes(roles);
  for (const role of Object.values(roles)) {
    store.registerAgent(role.id, {
      configHash: hashes[role.id], modelRef: role.modelRef ?? 'default', tools: role.tools ?? [],
    });
  }
  const agents = new Agents({
    profile, roles, env, router: router ?? new OfflineRouter(), bus,
    trace, store, capturePrompts: profile.data_governance?.capture_prompts === true,
  });

  let capabilities;
  let discoveryEvidence = null;
  if (profile.discovery?.source === 'github') {
    const client = new GitHubDiscovery({
      repo: profile.discovery.repo ?? profile.id,
      token: env.GH_TOKEN ?? '', fetchImpl,
    });
    const found = await client.listMergedPRs({ since: profile.discovery?.since || undefined });
    discoveryEvidence = found.evidence;
    capabilities = [];
    for (const pr of found.prs) {
      const evidence = await client.captureEvidence(pr);
      const extraction = extractLanded({
        repo: ossRepo, mergeSha: pr.merge_commit_sha, baseSha: pr.base?.sha,
        prCommits: evidence.snapshots?.commits?.data ?? [],
      });
      const sha = extraction.landedShas.at(-1) ?? pr.merge_commit_sha;
      let files = [];
      try {
        files = changedFiles(ossRepo, `${sha}^`, sha);
      } catch {
        files = [];
      }
      capabilities.push({
        id: `cap-${sha.slice(0, 8)}`, sha,
        landedShas: extraction.landedShas, mergeStrategy: extraction.strategy,
        subject: evidence.snapshots?.pull?.data?.[0]?.title ?? pr.title ?? '',
        body: evidenceToText(evidence), files, refs: [],
        prNumber: pr.number,
        evidence: { list: found.evidence, evidence, extraction },
        extractionComplete: extraction.complete && evidence.complete,
      });
    }
  } else {
    capabilities = discover(ossRepo, profile.cursor, profile.discovery_ref ?? 'HEAD');
  }
  capabilities = capabilities.map((cap) => ({
    ...cap,
    projects: resolveProjects(cap, profile.projects ?? {}),
  }));
  trace.span(null, 'discovery', { count: capabilities.length, source: profile.discovery?.source ?? 'git' });
  const dag = buildDag(capabilities, { projects: profile.projects ?? {}, buildOrder: Object.keys(profile.projects ?? {}) });

  const ctx = {
    agents, dag, profile, repo, baseSha, store, privateManifest, trace,
    scratchRoot: undefined, env,
    artifactsRoot: resolve(factoryRoot, profile.state?.artifacts ?? '.state/artifacts'),
  };
  const results = [];
  const budget = limit ?? profile.limits?.maxCapabilitiesPerRun ?? 3;
  for (const id of dag.order) {
    if (results.length >= budget) break;
    const capability = capabilities.find((item) => item.id === id);
    if (dag.cycles.includes(id)) {
      store.setCapability(id, { state: 'AWAITING_DECISION', reason: 'CONTENTION', findings: [{ severity: 'blocker', message: 'dependency cycle' }] }, 'host');
      results.push({ id, state: 'AWAITING_DECISION', reason: 'CONTENTION' });
      continue;
    }
    results.push(await processCapability({ capability, ctx }));
  }

  let otlp = { sent: false, reason: 'no OTLP endpoint configured' };
  if (profile.observability?.otlpEndpoint) {
    try {
      otlp = await exportSpans({
        endpoint: profile.observability.otlpEndpoint,
        events: store.listEvents({ runId }),
        fetchImpl,
      });
      trace.span(null, 'otlp-export', { sent: otlp.sent, spans: otlp.spans });
    } catch (error) {
      trace.span(null, 'otlp-export-error', { error: error.message }, { level: 'error' });
      otlp = { sent: false, reason: error.message };
    }
  }

  store.appendAudit({
    action: 'run-snapshot', profileFingerprint: fingerprint, roleSnapshot: roleHash,
    capabilities: capabilities.length, processed: results.length, otlp,
  });
  store.save();

  return {
    profileId: profile.id,
    profileFingerprint: fingerprint,
    roleSnapshot: roleHash,
    baseSha,
    reconciliation,
    discoveryEvidence,
    otlp,
    dag: { edges: dag.edges.length, cycles: dag.cycles },
    agentCalls: agents.calls.length,
    results,
    stop: 'AWAITING_APPROVAL: submit and repoint are phase-5 commands',
  };
}

export async function run({ profilePath, storePath, env = process.env, router, limit, fetchImpl, acquireLock = true }) {
  if (!acquireLock) return runLocked({ profilePath, storePath, env, router, limit, fetchImpl });
  const factoryRoot = resolve(dirname(profilePath), '..');
  const locks = new LockManager({ dir: resolve(factoryRoot, '.state/locks') });
  const lock = locks.acquire('run_lock', { owner: `run-${randomUUID()}` });
  try {
    return await runLocked({ profilePath, storePath, env, router, limit, fetchImpl });
  } finally {
    lock.release();
  }
}
