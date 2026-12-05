# Implementation status, pending work, and required inputs

Companion to `docs/PLAN_v4.1.md` (verbatim copy of the signed-off plan;
verified byte-identical, SHA-256
`9433c9399a76d102f871d3553d3a392e4151b410c946438662bdc0cf55ffb90f`).
Status after the 2026-12-05 code audit pass (89 passing tests). This file is
the detailed register of what is done, what is still pending, what each
pending item requires, and how completion is proven. The plan body remains
authoritative; implementation deviations are listed in §2 (P2-4).

## Executive answer: is everything else blocked on supplied inputs?

**No.** Only final real deployment and real-wire validation are blocked on
your inputs (real private remote, scoped `GH_TOKEN`, signing key/policy,
Bedrock upstream URL/headers/model, kernel/internal tokens, optional OTLP
endpoint — checklist in §5). Substantial code-only work remains and can be
done immediately with fixtures: the P1 items in §2 (72-hour rule wiring,
verification-contract selection, manifest refresh/generated paths, sandbox
egress/caches/image pinning, state-layer completion, remote/run-start
completeness) and the P2 hardening items. The audit also found defects that
the previous version of this register overstated as working; those are fixed
in the audit pass (§1.1) and the remaining ones are listed as pending instead
of being hidden.

---

## 1. Verified working today

Claims below are scoped to what the code and tests actually prove. Anything
fixture-only says so.

| Area | Evidence |
|---|---|
| UI + Express API | React/Vite/Tailwind/React Flow screens; per-run token, Origin check, CSRF header, nonce-pinned script CSP (style `unsafe-inline` for React Flow). Screens: Overview, Config, Capabilities, Graph, Decisions, Approvals, Repoint, Agents, Messages, Observability, Audit. Artifact downloads go through authenticated blob fetches. The checked-in example profile is never edited; UI edits `.state/profile.json`. |
| SQLite state | Schema v4, WAL, hash-chained audit, `VACUUM INTO` backup with a tested restore. Tables: capabilities, approvals, audit, messages, agent_registry, agent_tokens, prs, checkpoints, mutation_intents, events, agent_calls (+ meta). Concurrent instances merge changed fields, rebase audit entries in-transaction, and allocate call IDs safely (regression-tested). |
| Multi-agent coordination | Roles are tool-free JSON schemas + prompts (`roles/`, `prompts/`). Evidence summarizer, discovery reviewer, planner hints, plan reviewer (bounded 2 reject cycles) and clarification run through `src/agents/index.js`. The evidence summary is now passed into the discovery-review and planner-hints inputs. Each call posts a `role-output` message (field names + model only, not the full payload) to the SQLite channel and records an `agent_calls` row when it has a capability. The internal gateway service writes its own call row, so real-gateway runs currently double-count calls/tokens (pending, P1-6). |
| Discovery | Git mode and GitHub API mode (`src/discovery/github.js`): Link pagination (`per_page=100`), ETag/`If-None-Match` and secondary-limit backoff in the client, snapshots with URL/fetch time/ETag/hash/completeness for pull, commits, comments, reviews and review comments. Caveats: the orchestrator never persists/reuses ETags between runs, GitHub mode has no cursor or oldest-first backfill cap (it filters by `discovery.since` over updated-desc pages, base hardcoded to `main`), and raw evidence lives in the capability packet, not in artifact files (the `evidence.json` artifact carries summary-level fields). Evidence is treated as data only. |
| Landed-commit extraction | Decided from the landed first-parent range, not PR commit count: a one-commit range is squash (including multi-commit PRs that were squashed — regression-tested); merge commit → non-merge commits only when replay tree equals landed merge tree (`--no-commit` replay in scratch); larger ranges → complete one-to-one patch-id mapping against the range above the first PR commit's parent. Internal merges, tree mismatches, missing objects and ambiguous mappings fail closed. Caveat: PR commits from a fork must already be present in the local OSS clone; the factory does not fetch missing PR heads. |
| Planning / classification | Capability DAG (hard edges = explicit refs + build order; soft edges = shared files), deterministic conflict ladder over **all landed commits** (patch-id/`git cherry` presence, clean cherry-pick of every landed commit, protected-path and private-hunk overlap → contention). Files are derived from the landed commits, so a distinct private base does not pollute the diff. Caveats: patch-id presence scans only the last 250 base commits; trivial-conflict detection counts conflict-marker lines (not changed lines) and never tries `git apply --3way`; protected-path hits are reported before `ALREADY_PRESENT`, contrary to the plan ladder order. Fully ignored capabilities short-circuit to `IGNORED`. |
| Builders | `local` (host scratch clone, cherry-picks each landed commit, trailers on the tip), `typed` (validated in-process tools; applies and commits **each** landed commit with landed author/date/full message and per-commit trailers, re-bundles after host signing — regression-tested), `container` (ephemeral non-root sandbox on an internal network, driven **only** through the policy kernel `POST /execute`; the container clones the seed, applies each landed patch, commits with landed author/full message/trailers and bundles; host imports, signs and verifies). Distinct private base is preserved via a combined seed mirror for all three modes. Caveat: `verification.builderCommands` results inside the container are not gated on; the host verifier re-runs `verification.hostCommands` afterwards. `src/build/` is now tracked in git (see §1.1). |
| Verification / artifacts | Host verifier recomputes diff, protected hits and private-hunk overlaps (ambiguous mapping fails closed), runs configured `verification.hostCommands` as argv (no shell), and a gap check gates approval. Command output is **truncated to 4000 characters per command** in `builds.json`/`logs.txt`. Per-capability artifacts on success: `plan.md`, `evidence.json`, `builds.json`, `logs.txt`, `commit.bundle`; `pr-body.md` is written at submit time. |
| State machine / approvals | Full state set in `src/state/machine.js`; the pipeline persists `PLANNED → PLAN_APPROVED → BUILDING → BUILT → VERIFIED → AWAITING_APPROVAL` in sequence, but `StateStore.setCapability` does not itself enforce `transition()` (host actions and the state-service admin API do). Approvals bind `(capability, final SHA, diff hash, base SHA, plan version, kind, nonce, actor, createdAt, expiresAt)`; the hash covers expiry/actor/kind and validation checks kind when supplied. Expiry/artifact change is rejected at approve/submit time but does not yet transition back to `VERIFIED`/`PLANNED` (P1-5). |
| Resume | Interrupted (`BUILDING/BUILT/VERIFIED → RETRY_QUEUED`, set directly by reconciliation) and `EVIDENCE_INCOMPLETE` (max 3 attempts → contention) capabilities are reprocessed on the next run; human decisions are fed to the planner hints and the re-plan version continues from the decided plan's version. Closed-unmerged parents set descendants to `PARENT_CLOSED` only for `PR_CREATED`/`AWAITING_APPROVAL`/`PR_APPROVED` descendants (a subset of the plan's any-pre-merge rule). |
| Locks | `run_lock`, `submit_lock`, `mutation_lock` with owner, atomic acquire, heartbeat refresh, expiry and takeover. API and CLI now take the same lock sets: submit = submit+mutation, prepare-repoint = run+mutation, repoint apply = submit+mutation. `run_lock` is not keyed by profile id yet (P1-5). |
| Remote PR flow | Gated (`CALM_SYNC_ALLOW_REMOTE_WRITE=1` + scoped `GH_TOKEN`, dry-run default): import signed bundle → assert approved SHA → fetch base with explicit refspec and ancestor assert → absent/equal/lease/no-lease push matrix with `--force-with-lease` → durable `mutation_intent` + coordinates before PR creation → create/reuse draft PR (reused PRs get their base corrected; a missing PR URL records `PR_CREATE_FAILED`) → CODEOWNERS reviewer routing (no match/failure → `AWAITING_DECISION(REVIEWERS)`; deciding it now re-derives owners and re-requests reviewers — regression-tested) → optional `gh stack link` (numbers taken from `prs` rows; failures swallowed). PR listing is pinned to the private repo (slug from `private_remote`, or the scratch worktree's origin), and stack bases (`calm-sync/<cap>`) are accepted. All of this is fixture-tested with a fake `gh`; no real `gh`/remote run has happened. |
| Repoint | Publication is read from `prs` rows / private PR fields (the OSS PR number in `cap.prNumber` no longer counts as published). `prepare-repoint` skips `BLOCKED`/`PARENT_CLOSED` descendants (persist base only), asserts the old base is an ancestor, rebases built descendants (published or not) bottom-up, re-signs, verifies with the host verifier (protected/private-hunk/host commands), revokes old approvals, records the prior wait state, writes mutation intents and stages `AWAITING_APPROVAL`. Approved `repoint --apply` pushes with recorded leases, edits PR bases bottom-up, re-derives reviewers, and returns each capability to its recorded wait state. Remaining gaps: descendant bases are fetched by SHA (multi-level over HTTPS may fail), unpublished unbuilt descendants only get `newBaseSha` persisted (the orchestrator ignores it), and there is no crash resume from `mutation_intents`. |
| Internal LLM gateway | OpenAI-compatible `POST /v1/chat/completions` on `factory-net`; agents hold only the internal token. Upstream Bedrock-proxy URL/headers stay in host env vars on this trusted service; calls are retried and logged to SQLite. Prompt payloads are **off by default** in the gateway service (`CALM_SYNC_CAPTURE_PROMPTS=1` to enable; the agent layer captures per-profile `capture_prompts`). The agent runner now enforces the run token budget cumulatively across calls. |
| Observability | OTel-shaped spans in SQLite, agent-call records (model/tokens/hashes/timing; payloads only when capture is enabled), UI timeline + alerts, opt-in OTLP/HTTP JSON export to `<endpoint>/v1/traces` at run end (export failures become local error spans, never fail a run). Alert thresholds are hardcoded constants, and there is no cost (only token) accounting. |
| Docker | `npm run start:docker` builds the UI and starts state-service, policy-kernel, ui-api (llm-gateway via `depends_on`) plus a one-shot offline orchestrator container (`--rm`). SQLite/artifacts live in the `state-data` volume, so the next run resumes local work and, when `remote.reconcile` is enabled, checks own PRs. **No DinD** (no TestContainers in the target tests). Container mode must run from the host CLI (the Compose orchestrator has no Docker socket by design). |
| Local proof | 89/89 tests pass. `spike:bundle` (named-ref bundle → verify → fresh clone) and `spike:mcp` (bearer boundary) run locally; `spike:topology` is Compose string checks only; `spike:version` runs the quarantine/verifier unit tests. A real container-builder run through the kernel relay was verified manually in an earlier session; it is not a regression test in the suite. |

### 1.1 Audit fixes applied in the 2026-12-05 pass

- `src/build/` (classifier, local/typed/container builders) was **untracked**:
  a global `**/build` gitignore pattern hid it, so a fresh clone could not
  import the builders. Repo `.gitignore` now negates it and the files are
  tracked.
- Merge extraction no longer misclassifies multi-commit squash PRs as
  rebase-merge, and rebase mapping anchors on the first PR commit's parent.
- Typed builder preserves per-commit author/date/full message/trailers and
  re-bundles after signing; container builder commits full messages.
- Classifier handles all landed commits (files, presence, cherry-pick).
- Publication for repoint/stack-link reads `prs` rows, not the OSS PR number;
  stack-link numbers come from private PR rows.
- GitHub adapter: stack bases accepted, PR listing pinned to the private
  repo, reused-PR base correction, unparseable create output →
  `PR_CREATE_FAILED`.
- Reviewer completion re-requests reviewers; API/CLI lock sets aligned.
- Approval hash binds expiry/actor/createdAt/kind; kind validated.
- Gateway prompt capture off by default; cumulative run budget in `Agents`.
- Glob matching fixes root-level patterns (`security-insights.yml`, `*.ts`,
  bare `brand/**` directory).
- `private_remote` rejects embedded credentials; API validates
  `builder.kernelTokenRef` as a secret reference; state-service refuses
  identical admin/executor tokens; `spike:token` now fails until all
  readiness checks pass.
- Planner re-runs continue plan versions after a decision and receive the
  evidence summary; UI artifact links use authenticated downloads.

---

## 2. Pending work — detail, requirements, acceptance

Priority: **P0** blocks real use (inputs, §5), **P1** required by the plan
before unattended operation, **P2** hardening/completeness. Everything in
P1/P2 below is code-only work on fixtures — none of it needs your secrets.

### P0-1. Supply real deployment inputs and replace dev defaults

**Pending:** The factory has only been proven against local fixtures
(`oss_path == private_path == ../architecture-as-code`, `commit_signing: none`,
public OSS `private_remote`, offline agents, fake `gh`). Compose still carries
dev-only token fallbacks (admin and kernel share `dev-only-change-me`;
executor is now distinct; LLM gateway falls back to `dev-internal-token`) and
the LLM gateway reports `upstreamConfigured: false` when upstream env vars are
unset.

**Required inputs:** see §5.

**Acceptance:** `npm run spike:token` passes (it now requires every check);
spikes 2/3/5/6/8 (§3) pass against the real remote; one real OSS PR travels
end-to-end to a draft private PR with correct label, reviewers and stack
bases; no dev-default token remains in any running service environment.

### P1-1. Wire the 72-hour version rule into the pipeline (plan §8)

**Today:** `src/version/quarantine.js` implements the evaluator (publish-time
age check, `QUARANTINED` with `candidate_version`/`eligible_at`, unknown time →
`AWAITING_DECISION(VERSION_TIME)`) and is unit-tested, but **nothing calls
`checkVersions`** and `npmPublishedAt` is the only resolver (no Maven/GitHub/
PyPI). No versions are collected, resolved or gated before a build.

**Required:**

- Collect the complete direct + transitive exact-version set for npm and Maven *before* any install/build/test executes: resolve/regenerate the npm lockfile in a fresh no-secret scratch tree with lifecycle scripts disabled (e.g. `npm install --package-lock-only --ignore-scripts`); resolve Maven dependency/plugin versions without running the lifecycle.
- Resolve publish times (npm registry `time`, Maven Central, GitHub Releases, PyPI); age ≥ 72h → proceed, < 72h → `QUARANTINED` (no builder install/build/test/PR), unknown → `AWAITING_DECISION(VERSION_TIME)`.
- Pin the `calm-schema-<major.minor>` alias; run `node scripts/validate-lockfile-platforms.js`; follow the repo regeneration rule (delete `node_modules` + lockfile first, never regenerate over existing `node_modules`).
- Re-check the final diff so a regenerated lockfile cannot introduce a <72h version. Reject snapshot/range dependencies unless explicitly approved; require checksums.

**Acceptance:** a fixture capability introducing a young transitive npm version is quarantined before any install/postinstall/test marker runs; tests cover young/unknown/ok paths.

### P1-2. Populate and enforce the full verification contract (plan §11)

**Today:** the example profile carries `verification.npm`/`verification.java`
shell-string templates, but the pipeline ignores them and runs only
`verification.hostCommands` (`git diff --check`). The verifier splits commands
on whitespace with no shell, so the templates (with `&&` and `<workspace>`)
cannot run as-is; there is no per-project command selection and no cwd support
for the Java command. Container `builderCommands` are likewise ungated.

**Required profile wiring (per touched project), as argv+cwd command objects:**

- npm workspaces: `npm run build`, `npm test --workspace <name> -- --coverage`, `npm run lint`; `shared/` → all workspace tests; `calm-hub-ui` → `npm run build:calm-hub-ui` + workspace tests.
- `calm-hub` Java: `../mvnw -P integration verify` from `calm-hub` (root wrapper), in the Java verifier image, on the signed final commit with no repo writes.
- Schema/deps: alias pin, `node scripts/calm-schema-compat.mjs test <tool>`, `node scripts/validate-lockfile-platforms.js`, plus the §8 pre-execution age check and final-diff recheck.
- Commits: Conventional Commits (commitlint), landed-commit policy, signature verification per `commit_signing`.
- Security/license: secret scan (`gitleaks`/`trufflehog`), dependency review, lockfile integrity; repo license workflows (`license-checker-rseidelsohn`, `license-maven-plugin`); preserve `LICENSE`/`LICENSE.spdx`/`NOTICE`; never edit human-owned `security-insights.yml` (flag only).

**Acceptance:** fixture capabilities touching npm, `shared/`, Java and UI paths each run their required commands on the signed final SHA, record exit codes/output in `builds.json`/`logs.txt`, and cannot reach `AWAITING_APPROVAL` on a red command.

### P1-3. Private-capability manifest refresh and generated-path handling (plan §3, §7)

**Today:** the verifier intersects the final diff with a *supplied* manifest
(example manifest is empty) and fails closed on ambiguous mappings, but the
orchestrator does not derive or refresh the manifest at run start, and
generated paths (`dist/`, lockfiles, schema copies) are cherry-picked like any
other file. `profile.generated_paths` is never read.

**Required:**

- Seed the manifest once from `git log`/patch-id against OSS (private-only commits, files, base-side hunk ranges, rationale, owner), review it, then refresh it every run: remap ranges onto the current private base with blame/patch mapping; ambiguous moves/renames → whole-file protection + contention.
- Treat `generated_paths` as rebuild-don't-cherry-pick (lockfiles regenerated per §8/§11, schema aliases pinned) unless explicitly approved.

**Acceptance:** tests where a private-only hunk shifts line numbers (still protected) and where a file is renamed (fails closed to whole-file protection + contention); a lockfile-only change is regenerated and platform-validated rather than cherry-picked.

### P1-4. Sandbox egress proxy, caches, image pinning, and quotas (plan §2, §9, §13)

**Today:** the sandbox network is `--internal` (no egress at all — secure, but
registry-dependent verification cannot download), there are no npm/Maven cache
volumes, the builder image is referenced by tag (`calm-sync-builder:0.1.0`),
CPU/memory/pids are hardcoded client defaults, timeouts are per-tool (no
overall wall-clock budget), and the tmpfs `/work` has no size limit. The
policy kernel attaches to each sandbox network as a client; its HTTP listener
binds all interfaces **inside** its container (host publishing is loopback,
token-gated).

**Required:**

- Allowlisted logging proxy reachable from sandboxes only: npm registry, Maven Central, configured mirrors, Docker registry if ever needed; GET/HEAD only (block uploads), block all other egress and link-local/metadata endpoints; log redirects. Host registry proxy holds any credentials; containers hold none.
- Host-written RO cache seeds keyed by profile/trust domain + image digest (`npm-cache/<profile>/<digest>`, `maven-cache/<profile>/<digest>`), with a per-capability writable copy (`cache-<cap>`) deleted after verification; never shared writable, never across trust domains, no credentials inside.
- Pin the builder (and verifier) images by digest in the profile; verify digest/cosign at start and record in audit. Add explicit seccomp profile if policy requires it beyond Docker defaults. Enforce per-capability wall-clock timeout and artifact/`/work` disk quotas (tmpfs size) in the client/orchestrator cleanup path.

**Acceptance:** a container-mode capability can run its fast verification using only allowlisted registries while arbitrary egress and `169.254.169.254` are blocked; cache copies are isolated per capability and gone after the run.

### P1-5. Complete the state layer (plan §4, §10)

**Today:** behaviour is covered by capability/PR/checkpoint/intent JSON packets
plus separate messages/events/calls tables, but several plan tables (`runs`,
`capability_edges`, `capability_evidence`, `plans`, `plan_reviews`,
`decisions`, `builds`, `sandboxes`, `quarantine`) exist only as fields inside
those packets. `setCapability` does not enforce `transition()`; only host
actions and the state-service admin API guard transitions (the admin guard
permits extra cases such as `FAILED → PLANNED`). `run_lock` is not keyed by
profile. Approvals live only in SQLite (no append-only approval files),
expiry is checked on use rather than transitioned back to `VERIFIED`/`PLANNED`,
and there is no rebuild-from-git/GitHub procedure.

**Required:**

- Either normalize the missing tables or formally document the packet mapping in this file and keep it stable.
- Enforce `transition()` inside `StateStore.setCapability` for state changes (with the documented mitigated/retry exceptions), and update internal callers/tests accordingly.
- Write approvals as append-only hashed files under `/state/approvals/`, chain them into `audit`, and rebuild the `approvals` table from those files; define and test a full SQLite rebuild from git + GitHub labels + artifacts.
- Export a periodic external audit anchor (append-only host/remote destination + local `/state/audit/` copy) and verify it at run start.
- On approval expiry/artifact change, transition back to `VERIFIED` (re-verify) or `PLANNED` (re-plan) instead of only rejecting at submit time.
- Key `run_lock` by profile id; scope DB/artifacts/caches per repo/trust domain.

**Acceptance:** illegal internal transitions throw; deleting the SQLite file and running the documented rebuild recovers capabilities/PRs/approvals from git/GitHub/artifacts; a tampered audit chain or anchor mismatch is detected at run start.

### P1-6. Remote-path and run-start completeness (plan §6, §10, §27)

**Today:**

- Run start does not refresh the OSS checkout to `main`, fetch the private remote (the seed mirror fetches local paths), reconcile orphan containers/sandboxes, or resume `mutation_intents` after a crash; no cursor-ancestor check.
- Agent/LLM failures inside `processCapability` abort the whole run instead of landing the capability in `EVIDENCE_INCOMPLETE`/`FAILED`.
- Prepare-repoint fetches descendant bases **by SHA** from the remote, which multi-level HTTPS fetches may reject; unpublished unbuilt descendants persist `newBaseSha` that the orchestrator never consumes.
- Typed-executor/kernel path confinement is lexical (`resolve` + `..` segment checks); symlinks inside `/work` are not resolved with `realpath`.
- Gateway-service and agent-layer call records duplicate each other (metrics double-count) when the real gateway is used.
- `PARENT_CLOSED` covers only three descendant states (see §1 Resume).
- LFS/submodule detection (§27 row 24) is not implemented.

**Required:** implement the above run-start steps; fetch bases by branch refspec with explicit remote-tracking refs; make the orchestrator consume persisted descendant bases; resolve symlinks before confinement checks; emit one authoritative call record per gateway call (carry `runId` in gateway metadata); contain per-capability agent failures; detect LFS/submodules → contention.

**Acceptance:** fixtures for crash-after-push resume from intents, orphan sandbox cleanup, symlink escape rejection, single call record per gateway call, and agent-failure containment.

### P2-1. Pipeline completion details (plan §6)

**Today:** revert PRs, oldest-first backfill with a cap, automatic manual-port
creation, and builder fix cycles are not implemented. (Plan-version increment
after a decision and evidence-summary inputs were fixed in the audit pass.)

**Required:**

- Revert handling: revert merged before its private PR exists → `CANCELLED(oss_reverted)`; after → a new linked revert capability (§27 row 1).
- Backfill mode: oldest-first with a cap (plan default 50/run, profile-configurable), distinct from the normal cursor path.
- Manual port: after a human contention decision, produce the plan's single conventional manual-port commit with provenance footer (today `MANUAL_PORT` always waits for a human and then re-plans).
- Builder fix cycles: bounded (2) fix attempts driven by clarification/evidence, then `FAILED` with evidence or `AWAITING_DECISION(CONTENTION)` if the plan is ambiguous — never an implicit loop. Today a builder exception is recorded as `FAILED` after one attempt.

**Acceptance:** fixtures for revert-before/after, backfill cap/ordering, manual-port-after-decision, and builder-fix exhaustion.

### P2-2. Repoint/PR real-wire drills (plan §6.2–6.3, §9.3, §26)

**Today:** prepare/rewrite/approve/push and base-edit repoints are implemented
and fixture-tested (local bare repo + fake `gh`), including reviewer
re-requests. `gh stack link` is an optional argv plan (`gh stack link …`)
with no pinned `gh-stack` version and no contract test against real output;
newly created PR bases are trusted from the create argv rather than verified
with `gh pr view` (reused PRs are corrected).

**Required:**

- Multi-level fixtures mixing published and unpublished descendants, `BLOCKED`/`PARENT_CLOSED` descendants staying on their release paths, and crash drills (after parent force-push before DB update; after push before PR creation) resuming from `mutation_intents`.
- If `pr.stackLink` is enabled: pin the `gh-stack` version, wrap it in the adapter, and contract-test its `--json` shape; remember pushes are non-atomic and explicit bases remain authoritative.
- Verify every created/reused PR's base/head/draft/label with `gh pr view` before recording `PR_CREATED`.

**Acceptance:** spikes 2 and 3 pass against the real remote (see §3); a second consecutive repoint uses updated coordinates.

### P2-3. Production hardening (plan §13, §14)

**Today:** alerts (stuck locks, ageing quarantine, long approval waits, gap
states, broken audit) and the runbook exist. There is no factory CI, no
coverage measurement (plan §14 wants >80% overall, 100% on approval/
protection/72h logic), no SBOM, no scheduled backups/retention, no SLO
reporting, no external audit anchoring, no volume encryption, and no
launchd/systemd unit (§27 row 46).

**Required:**

- Factory CI: build/lint/test the factory itself on push, pinned deps, coverage gate on the critical modules, SBOM, documented upgrade path.
- Scheduled `VACUUM INTO` backups with tested restore cadence; retention enforcement (delete `/work` + writable caches after verification — already ephemeral — and start the 7-day artifact retention clock only at terminal/closed state; never delete bundles/approvals for open waits/PRs); disk quotas.
- Filesystem/volume encryption with keys in the host OS (not SQLCipher, not in the repo/containers) — host infrastructure, documented here for completeness.
- SLO metrics from existing events/calls: run success rate, time per capability, human-intervention rate, false `ALREADY_PRESENT` rate.
- Host service unit (launchd/systemd) for the orchestrator.

**Acceptance:** CI runs the full suite + coverage gate on push; a restore drill from a scheduled backup; stuck-lock and quarantine-ageing alerts fire in the UI.

### P2-4. Literal plan deviations to accept or change (plan §3, §5, §12, §15)

These are conscious implementation choices vs. plan wording; record a decision
for each rather than leaving them implicit:

- Profiles/roles are JSON files, not `profiles/<repo>.yaml` / `agents/<role>.yaml` (UI edits JSON).
- The API is Express 5, not Hono (user-directed); the executor is a deterministic orchestrator calling role functions sequentially, not LangGraph.js (checkpoints are the SQLite state + resume points).
- Several §4 tables are represented inside capability/PR packets instead of normalized tables (see P1-5).
- The LLM gateway is a custom internal service (user-directed; a mature OSS gateway can sit behind `CALM_SYNC_GATEWAY_URL`).
- No DinD sidecar (user-directed: target integration tests do not use TestContainers); spike 4 remains N/A unless that changes.
- The Compose orchestrator container has no Docker socket by design, so `build.mode: "container"` must run from the host CLI/orchestrator process while Compose provides kernel/state/gateway/UI.

---

## 3. Spike register (plan §26)

Run before enabling remote writes against real infrastructure. "Local" means
fixture/script coverage in this repo; "real" means re-run with real
credentials/repos.

| # | Spike | Local status | Still required |
|---|---|---|---|
| 1 | Bundle seed → verify → fresh clone resolves every SHA → container commit → host import/sign/verify/push | ✅ `npm run spike:bundle` (bundle/verify/fresh-clone part) + manual container-builder run in an earlier session (not a regression test) | Turn the container path into a scripted spike; record bundle size/time on the real repos; decide shared RO bare-cache if >500 MB |
| 2 | Push/PR matrix + CODEOWNERS + labels + credential-helper path | ✅ fixture tests (`test/submit.test.js`), `npm run spike:remote` (runs those tests) | Real remote: absent/equal/lease/no-lease, `PR_CREATE_FAILED` resume, reviewer routing outcomes, credential-helper fetch/push |
| 3 | Chain repoint (all merge strategies, published + unpublished, crash resume) | ✅ fixture tests (`test/repoint-rewrite.test.js`, `test/reconcile.test.js`), `npm run spike:repoint` | Real multi-level PR chain + signing key + second-repoint coordinate proof + crash drills |
| 4 | Rootless DinD TestContainers | N/A by decision (P2-4) | Revisit only if integration tests gain a Docker dependency |
| 5 | Scoped token via HTTPS credential helper | ⚠️ `npm run spike:token` presence/format checks (now fails until all present) | Real fetch/push works; OSS write and admin fail; `/private` never a push target |
| 6 | Loopback-only admin/kernel, per-sandbox networks, token injection, egress allowlist, MCP auth | ⚠️ `spike:topology` is Compose string checks; MCP bearer tests + kernel-relay builder tests cover auth/network shape | Real egress allowlist (P1-4) in place, then re-verify |
| 7 | Merge-strategy extraction (squash/merge/internal merge/rebase) | ✅ `test/merge-strategy.test.js` incl. multi-commit squash and internal-merge replay | Real PR fixtures incl. replay-tree mismatch → manual port/contention, fork PR commits fetched |
| 8 | Young transitive version quarantined pre-execution; shifted private hunk fails closed; cache isolation | ⚠️ unit tests for the evaluator/verifier only | P1-1 + P1-3 + P1-4 implementation, then real-registry/real-hunk fixtures |

---

## 4. Requirement coverage map (plan §16, briefly)

Covered locally: OSS→private only, one capability per merged PR, discovery
review + planner/reviewer per capability, project/ignore/protected-path
handling, landed-commit preservation (all three builders), isolated clones,
SQLite coordination + message channel, gateway-only LLM access, MCP typed
tools, optional `gh stack link` argv, next-run own-PR checks (subset, §1),
all-level repoint approvals, rich loopback UI, quarantine evaluator, locks,
traces/calls/alerts.

Covered only as gated seams until P0 inputs arrive: real push/PR creation,
real signing, real gateway calls (upstream unconfigured in this environment).

Not yet implemented: P1-1 (72h wiring), P1-2 (verification-contract
selection), P1-3 (manifest refresh + generated paths), P1-4 (egress
proxy/caches/digest pinning/quotas), P1-5 (normalized/transition-enforced
store + approval files + rebuild + anchoring), P1-6 (run-start reconciliation,
crash resume, per-capability agent-failure containment), P2-1 items,
P2-3 items.

---

## 5. Required-inputs checklist

Set profile values in the UI Config screen (stored in `.state/profile.json`,
hashed at run start) or by editing the profile JSON directly. Set **secrets
only** as host environment variables or a host secret store — never literal
values in the profile, and never inside containers. The API rejects literal
secrets in `llm.headers.*`, `signing_key_ref` and `builder.kernelTokenRef`
(only `${ENV_VAR}` references or the empty string pass); direct file edits
bypass that check, but `loadProfile` rejects credential-bearing
`private_remote` URLs. Unresolved `${VAR}` references fail closed at the
point of use.

| Input | Where | Secret? | Blocks |
|---|---|---|---|
| `oss_path`, `private_path` | UI Config / profile | No | Real runs |
| `private_remote` (HTTPS, no credentials embedded) | UI Config / profile | No | Submit/repoint fetch+push |
| `discovery.source`, `discovery.repo`, `discovery.since`, `cursor`, `last_shared_oss_sha` | UI Config / profile | No | GitHub discovery/backfill |
| `commit_signing`, `signing_key_ref` (`${ENV_VAR}` → secret store) | UI Config / profile | Ref only | Signed approvals/PRs |
| `builder.image` (pin by digest once built), `builder.kernelUrl`, `builder.kernelTokenRef` | Profile (advanced JSON) | Ref only | Container mode |
| `observability.otlpEndpoint` | UI Config / profile | No | Span export |
| `GH_TOKEN` (scoped, private repo only) | Host env / secret store | **Yes** | Reconcile + remote writes |
| `CALM_SYNC_ALLOW_REMOTE_WRITE=1` | Host env | No | Any remote mutation |
| `CALM_SYNC_LLM_TOKEN` (internal gateway token) | Host env | **Yes** | Gateway/agent calls (§P0) |
| `CALM_SYNC_GATEWAY_URL`, `CALM_SYNC_GATEWAY_AUTH`, `CALM_SYNC_UPSTREAM_HEADERS_JSON` | Host env (gateway container only) | **Yes** (auth/headers) | Real Bedrock calls |
| `CALM_SYNC_CAPTURE_PROMPTS=1` (optional) | Host env (gateway container) | No | Gateway-side prompt capture |
| `CALM_SYNC_KERNEL_TOKEN` (must match kernel `CONTROL_TOKEN`) | Host env | **Yes** | Container mode via kernel relay |
| `CALM_SYNC_STATE_ADMIN_TOKEN`, `CALM_SYNC_EXECUTOR_TOKEN` (must differ) | Host env | **Yes** | State-service (replace dev defaults) |
| Node ≥ 26, Docker, `gh` (host only), builder image build | Machine setup | No | Local/container runs |

Compose dev fallbacks (`dev-only-change-me`, `dev-executor-only-change-me`,
`dev-internal-token`) exist only so `npm run start:docker` works offline;
override every one of them via a host `.env`/secret store before any shared
or production use.

---

## 6. Definition of done for "complete"

1. All P0 inputs supplied (§5); no dev-default credentials in running services.
2. P1-1…P1-6 implemented with their acceptance fixtures (code-only; no secrets needed).
3. Spikes 1, 2, 3, 5, 6, 7, 8 pass against real repos/registries/credentials (4 remains N/A unless TestContainers appear).
4. One real OSS PR completes: discovery → evidence → plan → build (container mode) → host verification → human approval → lease-checked push → draft PR with label + reviewers (+ stack link if enabled).
5. A real parent merge triggers next-run reconciliation and an approved multi-level repoint; a second repoint proves coordinates are fresh.
6. A young-version fixture is quarantined before any dependency code executes; a shifted private hunk fails closed.
7. Restore drill: scheduled backup → fresh volume → `/api/status` audit valid → work resumes from SQLite.
8. Full suite + coverage gate green in factory CI; runbook (§13 topics) exercised for at least stuck run, orphan container, unknown lease, and token rotation.
