# Implementation status, pending work, and required inputs

Companion to `docs/PLAN_v4.1.md` (verbatim copy of the signed-off plan).
Status as of validation commit `6dfb7f2` (86 passing tests). This file is the
detailed register of what is done, what is still pending, what each pending
item requires, and how completion is proven. The plan body remains
authoritative; where implementation differs from the plan text, the difference
is listed explicitly in §7 instead of being hidden.

---

## 1. Verified working today

| Area | Evidence |
|---|---|
| UI + Express API | React/Vite/Tailwind/React Flow screens; loopback bind, per-run token, Origin check, CSRF header, nonce-pinned CSP. Screens: Overview, Config, Capabilities, Graph, Decisions, Approvals, Repoint, Agents, Messages, Observability, Audit. |
| SQLite state | Schema v4, WAL, hash-chained audit, `VACUUM INTO` backup + tested restore. Tables: capabilities, approvals, audit, messages, agent_registry, agent_tokens, prs, checkpoints, mutation_intents, events, agent_calls. Concurrent instances merge changed fields, rebase audit entries in-transaction, and allocate call IDs safely (regression-tested). |
| Multi-agent coordination | Roles are tool-free JSON schemas + prompts (`roles/`, `prompts/`). Evidence summarizer, discovery reviewer, planner hints, plan reviewer (bounded 2 reject cycles) and clarification run through `src/agents/index.js`; every call is posted to the SQLite `messages` channel and recorded in `agent_calls`. |
| Discovery | Git mode and GitHub API mode (`src/discovery/github.js`): Link pagination (`per_page=100`), ETag/`If-None-Match` (304), secondary-limit backoff, raw snapshots with URL/fetch time/ETag/hash/completeness flags for pull, commits, comments, reviews and review comments. Evidence is treated as data only. |
| Landed-commit extraction | Squash → one landed commit; merge commit → non-merge commits only when replay tree equals landed merge tree (`--no-commit` replay in scratch); rebase-merge → complete one-to-one patch-id mapping. Internal merges, tree mismatches, missing objects and ambiguous mappings fail closed. |
| Planning / classification | Capability DAG (hard edges = explicit refs + build order; soft edges = shared files), deterministic conflict ladder (patch-id/`git cherry`, clean cherry-pick, ≤10-line trivial rule, protected-path and private-hunk overlap → contention). Fully ignored capabilities short-circuit to `IGNORED`. |
| Builders | `local` (host scratch clone), `typed` (validated in-process tools), `container` (ephemeral non-root sandbox on an internal network, driven **only** through the policy kernel `POST /execute`; the container clones the seed, applies each landed patch, commits with landed author/message/trailers and bundles; host imports, signs and verifies). Distinct private base is preserved via a combined seed mirror. |
| Verification / artifacts | Host verifier recomputes diff, protected hits and private-hunk overlaps (ambiguous mapping fails closed), runs configured host commands, and a gap check gates approval. Per-capability artifacts: `plan.md`, `evidence.json`, `builds.json` (full command output), `logs.txt`, `commit.bundle`, `pr-body.md`. |
| State machine / approvals | Full state set in `src/state/machine.js`; pipeline persists `PLANNED → PLAN_APPROVED → BUILDING → BUILT → VERIFIED → AWAITING_APPROVAL`. Approvals bind `(capability, final SHA, diff hash, base SHA, plan version)` with nonce/expiry/hash; expiry and hash mismatch are rejected. |
| Resume | Interrupted (`BUILDING/BUILT/VERIFIED → RETRY_QUEUED`) and `EVIDENCE_INCOMPLETE` (max 3 attempts → contention) capabilities are reprocessed on the next run instead of being skipped; human decisions are fed back into the planner. |
| Locks | `run_lock` (acquired by the orchestrator itself), `submit_lock`, `mutation_lock` with owner, atomic acquire, heartbeat refresh, expiry and takeover. |
| Remote PR flow | Gated (`CALM_SYNC_ALLOW_REMOTE_WRITE=1` + scoped `GH_TOKEN`, dry-run default): import signed bundle → assert approved SHA → fetch base with explicit refspec → absent/equal/lease/no-lease push matrix with `--force-with-lease` → durable `mutation_intent` + coordinates before PR creation → create/reuse draft PR → CODEOWNERS reviewer routing (no match/failure → `AWAITING_DECISION(REVIEWERS)`) → optional `gh stack link`. PR creation failure records `PR_CREATE_FAILED` with the pushed head durable. |
| Repoint | `prepare-repoint` rebases, re-signs and re-verifies every published descendant, revokes old approvals, writes mutation intents and stages `AWAITING_APPROVAL`; approved `repoint --apply` pushes with recorded leases and edits PR bases bottom-up. |
| Internal LLM gateway | OpenAI-compatible `POST /v1/chat/completions` on `factory-net`; agents hold only a short internal token. Upstream Bedrock-proxy URL/headers stay in host env vars on this trusted service; calls are retried and logged (redacted) to SQLite. |
| Observability | OTel-shaped spans in SQLite, agent-call records (model/tokens/hashes/timing; prompts only when capture is enabled), UI timeline + alerts, opt-in OTLP/HTTP JSON export to `<endpoint>/v1/traces` at run end (failures become error spans, never fail a run). |
| Docker | `npm run start:docker` builds the UI and starts state-service, policy-kernel, llm-gateway, ui-api; the orchestrator container exits after its run. SQLite/artifacts live in the `state-data` volume, so the next run resumes and reconciles only own PRs (`calm-sync/` branch + label). **No DinD** (no TestContainers in the target tests). |
| Local proof | 86/86 tests pass. Spikes: bundle-seed ✅, MCP boundary ✅, topology ✅. Real container-builder E2E verified (sandbox created via kernel relay, bundle imported, trailers present, container + network cleaned up). |

---

## 2. Pending work — detail, requirements, acceptance

Priority: **P0** blocks real use, **P1** required by the plan before unattended
operation, **P2** hardening/completeness.

### P0-1. Supply real deployment inputs and replace dev defaults

**Pending:** The factory has only been proven against local fixtures
(`oss_path == private_path == ../architecture-as-code`, `commit_signing: none`,
placeholder `private_remote`, offline agents, fake `gh`). Compose still carries
dev-only token fallbacks (`dev-only-change-me`, `dev-internal-token`) and the
LLM gateway reports `upstreamConfigured: false` when the upstream env vars are
unset.

**Required inputs** (see the checklist in §5 for exactly where each goes):

- Real `oss_path`, `private_path`, HTTPS `private_remote` (no embedded credentials), `last_shared_oss_sha`, cursor/backfill start.
- Scoped GitHub token: `contents: write`, `pull requests: write`, `metadata: read` on the private repo only, plus `issues: write` only if the `calm-sync` label cannot be pre-created. Never the developer’s interactive `gh` login.
- `commit_signing` (`all`/`tip`/`none`) taken from private branch protection, plus `signing_key_ref` resolving to a real host signing key.
- Bedrock access behind the internal gateway: `CALM_SYNC_GATEWAY_URL` (your proxy, or a mature OSS gateway such as LiteLLM placed there), `CALM_SYNC_GATEWAY_AUTH` and/or `CALM_SYNC_UPSTREAM_HEADERS_JSON` for custom headers, gateway model ID, and the internal `CALM_SYNC_LLM_TOKEN`.
- `CALM_SYNC_KERNEL_TOKEN` matching the policy kernel in every environment that runs container mode.
- Optional but planned: `observability.otlpEndpoint`, external audit-anchor destination, encrypted volume/key management.

**Acceptance:** `npm run spike:token` shows all credentials present; spikes 2/3/5/6/8 (§6 below) pass against the real remote; one real OSS PR travels end-to-end to a draft private PR with correct label, reviewers and stack bases; no dev-default token remains in any running service environment.

### P1-1. Wire the 72-hour version rule into the pipeline (plan §8)

**Today:** `src/version/quarantine.js` implements the evaluator (publish-time
age check, `QUARANTINED` with `candidate_version`/`eligible_at`, unknown time →
`AWAITING_DECISION(VERSION_TIME)`) and is unit-tested, but **nothing calls it**:
no versions are collected, resolved or gated before a build.

**Required:**

- Collect the complete direct + transitive exact-version set for npm and Maven *before* any install/build/test executes: resolve/regenerate the npm lockfile in a fresh no-secret scratch tree with lifecycle scripts disabled (e.g. `npm install --package-lock-only --ignore-scripts`); resolve Maven dependency/plugin versions without running the lifecycle.
- Resolve publish times (npm registry `time`, Maven Central, GitHub Releases, PyPI); age ≥ 72h → proceed, < 72h → `QUARANTINED` (no builder install/build/test/PR), unknown → `AWAITING_DECISION(VERSION_TIME)`.
- Pin the `calm-schema-<major.minor>` alias; run `node scripts/validate-lockfile-platforms.js`; follow the repo regeneration rule (delete `node_modules` + lockfile first, never regenerate over existing `node_modules`).
- Re-check the final diff so a regenerated lockfile cannot introduce a <72h version. Reject snapshot/range dependencies unless explicitly approved; require checksums.

**Acceptance:** a fixture capability introducing a young transitive npm version is quarantined before any install/postinstall/test marker runs; a shifted private-only hunk still fails closed; tests cover young/unknown/ok paths.

### P1-2. Populate and enforce the full verification contract (plan §11)

**Today:** the example profile’s `verification.hostCommands` is only
`git diff --check`. The host verifier does run whatever commands the profile
configures on the final commit, and container mode can run
`verification.builderCommands`, but the required per-project proof is not
populated or selected by touched project.

**Required profile wiring (per touched project):**

- npm workspaces: `npm run build`, `npm test --workspace <name> -- --coverage`, `npm run lint`; `shared/` → all workspace tests; `calm-hub-ui` → `npm run build:calm-hub-ui` + workspace tests.
- `calm-hub` Java: `../mvnw -P integration verify` from `calm-hub` (root wrapper), in the Java verifier image, on the signed final commit with no repo writes.
- Schema/deps: alias pin, `node scripts/calm-schema-compat.mjs test <tool>`, `node scripts/validate-lockfile-platforms.js`, plus the §8 pre-execution age check and final-diff recheck.
- Commits: Conventional Commits (commitlint), landed-commit policy, signature verification per `commit_signing`.
- Security/license: secret scan (`gitleaks`/`trufflehog`), dependency review, lockfile integrity; repo license workflows (`license-checker-rseidelsohn`, `license-maven-plugin`); preserve `LICENSE`/`LICENSE.spdx`/`NOTICE`; never edit human-owned `security-insights.yml` (flag only).

**Acceptance:** fixture capabilities touching npm, `shared/`, Java and UI paths each run their required commands on the signed final SHA, record exit codes/output in `builds.json`/`logs.txt`, and cannot reach `AWAITING_APPROVAL` on a red command.

### P1-3. Private-capability manifest refresh and generated-path handling (plan §3, §7)

**Today:** the verifier intersects the final diff with a *supplied* manifest
and fails closed on ambiguous mappings, but the orchestrator does not derive
or refresh the manifest at run start, and generated paths (`dist/`, lockfiles,
schema copies) are cherry-picked like any other file.

**Required:**

- Seed the manifest once from `git log`/patch-id against OSS (private-only commits, files, base-side hunk ranges, rationale, owner), review it, then refresh it every run: remap ranges onto the current private base with blame/patch mapping; ambiguous moves/renames → whole-file protection + contention.
- Treat `generated_paths` as rebuild-don’t-cherry-pick (lockfiles regenerated per §8/§11, schema aliases pinned) unless explicitly approved.

**Acceptance:** tests where a private-only hunk shifts line numbers (still protected) and where a file is renamed (fails closed to whole-file protection + contention); a lockfile-only change is regenerated and platform-validated rather than cherry-picked.

### P1-4. Sandbox egress proxy, caches, and image pinning (plan §2, §9, §13)

**Today:** the sandbox network is `--internal` (no egress at all — secure, but
registry-dependent verification cannot download), there are no npm/Maven cache
volumes, the builder image is referenced by tag (`calm-sync-builder:0.1.0`),
and wall-clock/disk limits are only partially enforced.

**Required:**

- Allowlisted logging proxy reachable from sandboxes only: npm registry, Maven Central, configured mirrors, Docker registry if ever needed; GET/HEAD only (block uploads), block all other egress and link-local/metadata endpoints; log redirects. Host registry proxy holds any credentials; containers hold none.
- Host-written RO cache seeds keyed by profile/trust domain + image digest (`npm-cache/<profile>/<digest>`, `maven-cache/<profile>/<digest>`), with a per-capability writable copy (`cache-<cap>`) deleted after verification; never shared writable, never across trust domains, no credentials inside.
- Pin the builder (and verifier) images by digest in the profile; verify digest/cosign at start and record in audit. Add explicit seccomp profile if policy requires it beyond Docker defaults. Enforce per-capability wall-clock timeout and artifact/`/work` disk quotas in the client/orchestrator cleanup path.

**Acceptance:** a container-mode capability can run its fast verification using only allowlisted registries while arbitrary egress and `169.254.169.254` are blocked; cache copies are isolated per capability and gone after the run.

### P1-5. Complete the state layer (plan §4, §10)

**Today:** behaviour is covered by capability/PR/checkpoint/intent JSON packets
plus separate messages/events/calls tables, but several plan tables
(`runs`, `capability_edges`, `capability_evidence`, `plans`, `plan_reviews`,
`decisions`, `builds`, `sandboxes`, `quarantine`) exist only as fields inside
those packets. Internal `setCapability` writes are followed-sequence by
convention (host actions use `transition()`; the state-service admin API now
guards transitions), but the store itself does not reject every illegal
internal write. Approvals live only in SQLite (no append-only approval files),
expiry is checked on use rather than transitioned, and there is no
rebuild-from-git/GitHub procedure.

**Required:**

- Either normalize the missing tables or formally document the packet mapping in this file and keep it stable.
- Enforce `transition()` inside `StateStore.setCapability` for state changes (with the documented mitigated/retry exceptions), and update internal callers/tests accordingly.
- Write approvals as append-only hashed files under `/state/approvals/`, chain them into `audit`, and rebuild the `approvals` table from those files; define and test a full SQLite rebuild from git + GitHub labels + artifacts.
- Export a periodic external audit anchor (append-only host/remote destination + local `/state/audit/` copy) and verify it at run start.
- On approval expiry/artifact change, transition back to `VERIFIED` (re-verify) or `PLANNED` (re-plan) instead of only rejecting at submit time.

**Acceptance:** illegal internal transitions throw; deleting the SQLite file and running the documented rebuild recovers capabilities/PRs/approvals from git/GitHub/artifacts; a tampered audit chain is detected at run start (already true locally, must also detect anchor mismatch).

### P2-1. Pipeline completion details (plan §6)

**Today:** run start snapshots config/roles, reconciles own PRs, releases due
quarantines and resumes interrupted work, but does not refresh the OSS working
checkout to `main` or fetch the HTTPS private remote (the seed mirror fetches
the local private/OSS paths). Revert PRs, oldest-first backfill, automatic
manual ports and builder fix cycles are not implemented.

**Required:**

- Refresh the OSS checkout to `main` (or record why the configured ref is authoritative) and fetch the private remote into the seed mirror with explicit refspecs via a host credential helper (never credentials in URLs); record the fresh base SHA.
- Revert handling: revert merged before its private PR exists → `CANCELLED(oss_reverted)`; after → a new linked revert capability (§27 row 1).
- Backfill mode: oldest-first with a cap (plan default 50/run, profile-configurable), distinct from the normal cursor path.
- Manual port: after a human contention decision, produce the plan’s single conventional manual-port commit with provenance footer (today `MANUAL_PORT` always waits for a human and then re-plans; the re-plan version should also increment from the decided plan instead of resetting to 1).
- Builder fix cycles: bounded (2) fix attempts driven by clarification/evidence, then `FAILED` with evidence or `AWAITING_DECISION(CONTENTION)` if the plan is ambiguous — never an implicit loop. Today a builder exception is recorded as `FAILED` after one attempt.
- Pass the structured evidence summary into discovery review/planning inputs (today the summarizer runs and is stored, but reviewers still receive mainly subject/files).

**Acceptance:** fixtures for revert-before/after, backfill cap/ordering, manual-port-after-decision (version increments, decision text reaches the planner), and builder-fix exhaustion.

### P2-2. Repoint/PR hardening and real-wire drills (plan §6.2–6.3, §9.3, §26)

**Today:** prepare/rewrite/approve/push and base-edit repoints are implemented
and fixture-tested (local bare repo + fake `gh`). `gh stack link` is
implemented as an optional argv plan but not contract-tested against real
`gh-stack` output. Reviewer completion after `AWAITING_DECISION(REVIEWERS)`
returns the capability to `PR_CREATED` without re-attempting reviewer
requests.

**Required:**

- Fetch bases for prepare/submit via the HTTPS private remote credential-helper path with explicit refspecs (today tests pass a local `objectsRepo`/bare remote).
- Multi-level fixtures mixing published and unpublished descendants, `BLOCKED`/`PARENT_CLOSED` descendants staying on their release paths, and crash drills (after parent force-push before DB update; after push before PR creation) resuming from `mutation_intents`.
- If `pr.stackLink` is enabled: pin the `gh-stack` version, wrap it in the adapter, and contract-test its `--json` shape; remember pushes are non-atomic and explicit bases remain authoritative.
- After a human resolves `REVIEWERS`, re-derive CODEOWNERS routing and request reviewers before returning to `PR_CREATED`.

**Acceptance:** spikes 2 and 3 pass against the real remote (see §6); a second consecutive repoint uses updated coordinates.

### P2-3. Production hardening (plan §13)

**Today:** alerts (stuck locks, ageing quarantine, long approval waits, gap
states, broken audit) and the runbook exist. Dashboards beyond the UI,
scheduled backups/retention enforcement, factory CI/SBOM, SLO reporting,
external audit anchoring and volume encryption are not implemented.

**Required:**

- Scheduled `VACUUM INTO` backups with tested restore cadence; retention enforcement (delete `/work` + writable caches after verification — already ephemeral — and start the 7-day artifact retention clock only at terminal/closed state; never delete bundles/approvals for open waits/PRs); disk quotas.
- Filesystem/volume encryption with keys in the host OS (not SQLCipher, not in the repo/containers).
- Factory CI (build/lint/test the factory itself, pinned deps, SBOM, documented upgrade path) and alert routing/history if the UI panel is not enough.
- SLO metrics from existing events/calls: run success rate, time per capability, human-intervention rate, false `ALREADY_PRESENT` rate.

**Acceptance:** a restore drill from a scheduled backup; a stuck-lock and a quarantine-ageing alert fire in the UI; CI runs the full suite on push.

### P2-4. Literal plan deviations to accept or change (plan §3, §5, §15)

These are conscious implementation choices vs. plan wording; record a decision
for each rather than leaving them implicit:

- Profiles/roles are JSON files, not `profiles/<repo>.yaml` / `agents/<role>.yaml` (UI edits JSON; hashing/redaction semantics are the same).
- The executor is a deterministic orchestrator calling role functions sequentially, not LangGraph.js (agent definitions remain harness-neutral; checkpoints are the SQLite state + LangGraph-style resume points above).
- Several §4 tables are represented inside capability/PR packets instead of normalized tables (see P1-5).
- The Compose orchestrator container has no Docker socket by design, so `build.mode: "container"` must run from the host CLI/orchestrator process while Compose provides kernel/state/gateway/UI. The plan’s host-process topology supports this; the all-in-Compose one-shot run uses `local`/`typed` modes.

---

## 3. Spike register (plan §26)

Run before enabling remote writes against real infrastructure. Local fixture
coverage is noted; “real” means re-run with real credentials/repos.

| # | Spike | Local status | Still required |
|---|---|---|---|
| 1 | Bundle seed → verify → fresh clone resolves every SHA → container commit → host import/sign/verify/push | ✅ `npm run spike:bundle` + container E2E | Record bundle size/time on the real repos; decide shared RO bare-cache if >500 MB |
| 2 | Push/PR matrix + CODEOWNERS + labels + credential-helper path | ✅ fixture tests (`test/submit.test.js`), `npm run spike:remote` | Real remote: absent/equal/lease/no-lease, `PR_CREATE_FAILED` resume, reviewer routing outcomes |
| 3 | Chain repoint (all merge strategies, published + unpublished, crash resume) | ✅ fixture tests (`test/repoint-rewrite.test.js`, `test/reconcile.test.js`), `npm run spike:repoint` | Real multi-level PR chain + signing key + second-repoint coordinate proof |
| 4 | Rootless DinD TestContainers | N/A by decision | No TestContainers in target tests; DinD intentionally removed. Revisit only if integration tests gain a Docker dependency |
| 5 | Scoped token via HTTPS credential helper | ⚠️ `npm run spike:token` checks presence/format only | Real fetch/push works; OSS write and admin fail; `/private` never a push target |
| 6 | Loopback-only admin/kernel, per-sandbox networks, token injection, egress allowlist, MCP auth | ✅ `npm run spike:topology` + MCP tests + kernel-relay E2E | Re-verify with the registry proxy from P1-4 in place |
| 7 | Merge-strategy extraction (squash/merge/internal merge/rebase) | ✅ `test/merge-strategy.test.js` | Real PR fixtures incl. replay-tree mismatch → manual port/contention |
| 8 | Young transitive version quarantined pre-execution; shifted private hunk fails closed; cache isolation | ⚠️ unit tests for the evaluator/verifier only | P1-1 + P1-3 + P1-4 implementation, then real-registry/real-hunk fixtures |

---

## 4. Requirement coverage map (plan §16, briefly)

Covered locally: OSS→private only, one capability per merged PR, discovery
review + planner/reviewer per capability, project/ignore/protected-path
handling, landed-commit preservation, isolated clones with full toolchain,
SQLite coordination + message channel, gateway-only LLM access, MCP typed
tools, pinned/optional `gh stack link`, next-run own-PR checks, all-level
repoint approvals, rich loopback UI, quarantine evaluator, locks, traces/calls/alerts.

Covered only as gated seams until P0 inputs arrive: real push/PR creation,
real signing, real gateway calls (upstream unconfigured in this environment).

Not yet implemented: P1-1 (72h wiring), P1-2 (full verification profile),
P1-3 (manifest refresh + generated paths), P1-4 (egress proxy/caches/digest
pinning), P1-5 (normalized/transition-enforced store + rebuild + anchoring),
P2-1 items, P2-3 items.

---

## 5. Required-inputs checklist

Set profile values in the UI Config screen (stored in `.state/profile.json`,
hashed at run start). Set **secrets only** as host environment variables or a
host secret store — never literal values in the profile, and never inside
containers. Literal secrets in config fields are rejected; only `${ENV_VAR}`
references are accepted.

| Input | Where | Secret? | Blocks |
|---|---|---|---|
| `oss_path`, `private_path` | UI Config / profile | No | Real runs |
| `private_remote` (HTTPS, no credentials embedded) | UI Config / profile | No | Submit/repoint fetch+push |
| `discovery.source`, `discovery.repo`, `discovery.since`, `cursor` | UI Config / profile | No | GitHub discovery/backfill |
| `commit_signing`, `signing_key_ref` (`${ENV_VAR}` → secret store) | UI Config / profile | Ref only | Signed approvals/PRs |
| `builder.image` (pin by digest once built), `builder.kernelUrl`, `builder.kernelTokenRef` | UI Config / profile | Ref only | Container mode |
| `observability.otlpEndpoint` | UI Config / profile | No | Span export |
| `GH_TOKEN` (scoped, private repo only) | Host env / secret store | **Yes** | Reconcile + remote writes |
| `CALM_SYNC_ALLOW_REMOTE_WRITE=1` | Host env | No | Any remote mutation |
| `CALM_SYNC_LLM_TOKEN` (internal gateway token) | Host env | **Yes** | Gateway/agent calls (§P0) |
| `CALM_SYNC_GATEWAY_URL`, `CALM_SYNC_GATEWAY_AUTH`, `CALM_SYNC_UPSTREAM_HEADERS_JSON` | Host env (gateway container only) | **Yes** (auth/headers) | Real Bedrock calls |
| `CALM_SYNC_KERNEL_TOKEN` (must match kernel `CONTROL_TOKEN`) | Host env | **Yes** | Container mode via kernel relay |
| `CALM_SYNC_STATE_ADMIN_TOKEN`, `CALM_SYNC_EXECUTOR_TOKEN` | Host env | **Yes** | State-service (replace dev defaults) |
| Node ≥ 26, Docker, `gh` (host only), builder image build | Machine setup | No | Local/container runs |

Compose dev fallbacks (`dev-only-change-me`, `dev-internal-token`) exist only
so `npm run start:docker` works offline; override every one of them via a
host `.env`/secret store before any shared or production use.

---

## 6. Definition of done for “complete”

1. All P0 inputs supplied; no dev-default credentials in running services.
2. Spikes 1, 2, 3, 5, 6, 7, 8 pass against real repos/registries/credentials (4 remains N/A unless TestContainers appear).
3. One real OSS PR completes: discovery → evidence → plan → build (container mode) → host verification → human approval → lease-checked push → draft PR with label + reviewers (+ stack link if enabled).
4. A real parent merge triggers next-run reconciliation and an approved multi-level repoint; a second repoint proves coordinates are fresh.
5. A young-version fixture is quarantined before any dependency code executes; a shifted private hunk fails closed.
6. Restore drill: scheduled backup → fresh volume → `/api/status` audit valid → work resumes from SQLite.
7. Full suite green in factory CI; runbook (§13 topics) exercised for at least stuck run, orphan container, unknown lease, and token rotation.
