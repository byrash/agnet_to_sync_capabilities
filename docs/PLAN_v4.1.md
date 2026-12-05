# Plan v4.1: OSS → Private Capability Sync Factory

Status: **v4.1 — architecture signed off; gap register in §27.** Earlier versions are superseded. The v1 "No unresolved gaps" claim is withdrawn.

Scope: independent multi-agent system that moves capabilities from OSS `finos/architecture-as-code` into a private repository. Flow is OSS → private only.

This version intentionally supersedes the v3 statement that the host creates linked git worktrees under `private/worktrees/` and bind-mounts them into containers. That model cannot satisfy a read-only canonical repo plus a container-local worktree. It is replaced by one standalone clone per capability with a bundle handoff (§2, §9).

---

## 1. Goal and boundaries

**Goal.** Discover capabilities merged to OSS `main`, plan how each lands in the private repo, apply them in isolated sandboxes, and create ordered draft PRs after human approval.

**In scope:** one capability = one merged OSS PR on `main`. One private PR per capability. Stack only true dependents.

**Out of scope:** writing to OSS, auto-merge, merge detection, `gh stack sync`, and autonomous post-merge repair. Humans own merge decisions and out-of-order repair. After PR creation the host may perform only approved deterministic PR/stack mutations: repoint, base edits and reviewer routing.

**Non-goals:** no agent credentials in execution containers, no raw shell in untrusted containers, no automatic semantic-equivalence claims, no "single source of truth" claim for SQLite (it is a rebuildable index).

**Approval unit:** every PR is reviewed and approved independently, including every stack member. Stack only true dependents. After a parent PR merges, the direct child is re-pointed to `main` and descendants to their rebased parent by a host action; each must be reviewed and approved again (§6.3).

**Commit policy:** one PR per capability. Preserve the commits that landed on OSS `main`, not an unmerged PR-head series. Squash merge → one squash commit; merge commit → the non-merge PR commits, but only when their replay tree equals the landed merge tree; rebase-merge → the mapped landed commits on `main`; manual port → one conventional commit with a provenance footer. Preserve landed authors, messages and references. If extraction or replay is ambiguous, use one manual port of the landed diff or contention; never guess. This supersedes v3's "one commit per PR" and the earlier "count follows the OSS PR" wording.

---

## 2. Trust model, topology and mount table (B9, M19, M20, M22)

The LLM and verification live on the trusted host. Containers are typed tool executors, not autonomous shell agents.

```
Control plane (trusted)
├── Orchestrator        host process; deterministic state machine, locks, reconciliation
├── LLM runtime         host process; gateway URL + custom headers → Bedrock; structured output only
├── Policy kernel       Compose service on factory-net; control API published on 127.0.0.1:<kernel-port> for host only; validates tool calls, paths, commands
├── GitHub adapter      host process; dedicated scoped token, PR/stack operations, labels
├── Docker adapter      host process; sandbox lifecycle, rootless DinD sidecar, limits, digests
├── Verifier            host process; re-runs commands on final commit, recomputes diff
└── State service       Compose service on factory-net; SQLite, role-scoped API, transition guards

Execution plane (one container per capability, untrusted)
└── Typed tool executor
    ├── MCP server on an isolated per-sandbox network; holds its own bearer token and validates it
    ├── tools: clone_seed, read_file, search, apply_patch, run_verification, post_evidence, bundle_commit
    ├── no GitHub token, no gateway URL/headers, no LLM credentials, no other sandbox token
    ├── no Docker socket, no host repo bind mounts, non-root, read-only rootfs
    ├── --cap-drop ALL, no-new-privileges, seccomp, CPU/memory/pids/time limits
    └── egress: allowlisted logging proxy — npm registry, Maven Central, configured mirrors,
                Docker registry for TestContainers; block all else and metadata endpoints
```

### Concrete mount table

| Path | Mode | Contents | Owner |
|---|---|---|---|
| `/seed/<cap>.bundle` | read-only | Host-generated bundle with base tree and needed history (private base plus fetched OSS objects) | Host |
| `/work` | RW, **container-local volume** | Standalone clone created from the seed; own `.git`, `node_modules`, `dist` | Container |
| `/artifacts/out/<cap>/` | RW volume | `commit.bundle`, `evidence.json`, `builds.json`, logs | Container |
| `/prompts`, `/agents` | read-only | Agent YAML and prompts | Host |
| `/oss` | host-only, not mounted into builder | Full OSS clone used by host to fetch missing objects | Host |
| `/private` | host-only, not mounted into builder | Fetch-only canonical seed source. Scratch clones use the private remote URL as `origin`; never push into `/private` | Host |
| `npm-cache/<profile>/<digest>` | RO seed volume | Host-written npm cache for one profile/trust domain; no credentials | Host |
| `maven-cache/<profile>/<digest>` | RO seed volume | Host-written Maven cache for one profile/trust domain; no credentials | Host |
| `cache-<cap>` | RW, container-local volume | Per-capability writable copy of the required npm/Maven cache seeds; deleted after verification | Container |
| `bare-cache/<repo>` | RO volume, optional | Shared bare repository read via `--shared`; host owns writes; no credential-bearing objects | Host |
| `state-service:PORT` | network only | State API with per-container token | Host/Compose |
| `127.0.0.1:<kernel-port>` | host loopback only | Policy kernel control API for host orchestrator, planner and verifier; no listener on any sandbox network | Host/Compose |
| `exec-<cap>:PORT` | network only | MCP tool server in container; the policy kernel connects using the sandbox token | Container |

The only host-origin paths are `seed`, `prompts`, `agents`, `artifacts`, `npm-cache`, `maven-cache` and optional `bare-cache` volumes owned by the factory. No OSS or private repository checkout is bind-mounted into a builder container. `node_modules` and build output live entirely inside the container-local `/work` volume; no macOS bind mount is used for builds. Cache seeds are keyed by profile/trust domain and image digest and are never shared across profiles with different registry credentials. Builders receive per-capability writable cache copies; a cache is never shared writable across builders. Cache volumes hold no credentials.

All OSS text (PR body, comments, review comments, issues) is **data**. A separate schema-only extraction call produces structured evidence with no tools. Agent text never becomes a shell command or tool argument without policy-kernel validation.

### State service, policy kernel and MCP details

- `state-service` and `policy-kernel` are Docker Compose services on `factory-net`. They are not published to the LAN. The state-service **admin** endpoint and the policy kernel **control API** are published on `127.0.0.1` only, for the host orchestrator, planner and verifier. The UI reaches the public state API on `127.0.0.1`; containers use `http://state-service:PORT`. The policy kernel is a Compose service, so it can resolve sandbox container names that the host process cannot; the host reaches the kernel through its loopback control API, never through a sandbox network.
- Each sandbox container joins its own isolated Docker network `sandbox-<cap>`. The sandbox can reach only `state-service` and the allowlisted egress proxy; the policy kernel attaches to the sandbox network only as an MCP client and exposes no listener. This prevents one sandbox from sniffing another's MCP or state traffic. mTLS may be added later; network isolation is the primary control.
- Token direction: the host orchestrator mints a per-sandbox bearer token at container start, injects it into that container's MCP server, and gives the **same token** to the policy kernel as the client credential. The container holds only its own capability-scoped tokens: the MCP bearer and the state-service evidence token. It never holds another sandbox's token, a GitHub token, gateway headers or an LLM credential. The bearer token is a local transport token, not an agent credential.
- Only the policy kernel connects to a sandbox MCP endpoint. Host orchestrator, planner and verifier call the policy kernel control API on `127.0.0.1`. Every tool response is schema-validated and treated as untrusted; only host/verifier sets terminal state.
- **Only the host LLM runtime calls the gateway.** No container has the gateway URL, headers or Bedrock credentials. Corrects v3 §24.3 wording.

---

## 3. Configuration and repo profile

Runtime config is versioned and snapshotted at run start. Mid-run edits are rejected.

| Setting | Meaning |
|---|---|
| `profiles/<repo>.yaml` | Repo profile: project map, build order, verification commands, protected paths, version sources, PR template. |
| `oss_path`, `private_path` | Local repo paths. OSS checkout refreshed to `main` at run start. `private_path` is a fetch-only canonical seed source. |
| `private_remote` | Private Git remote URL used for fetch and push. Scratch clones use it as `origin`; credentials come from the host helper, never the URL. |
| `commit_signing` | `none`, `tip`, or `all`. Default from private branch protection: `all` when every new commit must be signed; `tip` only when policy explicitly permits it; `none` only when signing is not required. |
| `signing_key_ref` | Host secret-store reference for the signing key. The host alone reads it; containers never receive the key. |
| `cursor` | Last processed OSS `main` SHA. Baseline date is only a one-off starting hint. Backfill mode covers older unported work with a cap. |
| `scope.projects` | E.g. `["cli", "calm-hub"]`. |
| `transitive_deps` | From workspace `package.json` graph, Maven reactor, root workspaces `calm-guard` and `calm-guard/docs`, and documented build order. `cli` → `shared`; `calm-models` is npm + Maven. |
| `ignore_rules` | Per-project capability patterns to skip. |
| `protected_paths` | Includes private-only files, branding, secrets, `security-insights.yml`, `.github/workflows/**`, and high-risk files: `.github/actions/**`, `CODEOWNERS`, `renovate.json`, `.npmrc`, `.mvn/**`, `scripts/**`, root build config. Patterns use gitignore-style pathspec from the repo root, are case-sensitive, and resolve symlinks. |
| `private_capabilities` | Machine-readable manifest: private-only commit, files, base-side hunk ranges, rationale, owner. Seeded via `git log`/patch-id against OSS, reviewed once, refreshed each run. Recompute line ranges on the current private base with blame/patch mapping; ambiguous moves or renames fail closed to whole-file protection and contention. |
| `generated_paths` | `dist/`, lockfiles, schema copies: rebuild rather than cherry-pick unless explicitly approved. |
| `providers.default` | Internal gateway URL plus required custom headers on the host; the gateway delegates to Bedrock. Model ID comes from gateway config. Explicit per-agent override only. |
| `data_governance` | Private code may be sent through the gateway to Bedrock. Gateway URL/headers live on the host; retention, redaction and residency settings are recorded in the profile. |
| `agents[].modelRef`, `agents[].tools` | Per-agent model override, tool allow/deny, approval triggers, timeouts, retries. |

### Repo profile

A repo profile is the per-repository input to the otherwise fixed factory. It says *where the repos are, what the projects are, how to build them, and what must never be touched*. The engine stays the same. Adding another repo means adding a profile and its tests, not forking the engine.

```yaml
profiles/finos-architecture-as-code.yaml:
  id: finos-architecture-as-code
  oss_path: /path/to/architecture-as-code
  private_path: /path/to/private-repo
  private_remote: https://github.com/org/private-repo.git
  commit_signing: all
  signing_key_ref: host-secret-store://calm-sync/signing-key
  default_branch: main
  last_shared_oss_sha: <oldest/common OSS commit still present in private>
  projects:
    cli: { workspace: cli, deps: [calm-models, shared] }
    calm-hub: { maven_module: calm-hub, deps: [calm-models] }
    calm-hub-ui: { workspace: calm-hub-ui, deps: [calm-models] }
  verification:
    npm: "npm test --workspace <workspace> -- --coverage"   # iterate in-scope workspaces
    java: "../mvnw -P integration verify"                  # from calm-hub, root wrapper
  protected_paths:
    - "**/security-insights.yml"
    - ".github/workflows/**"
    - ".github/actions/**"
    - "brand/**"
  ignore_rules:
    calm-hub: ["calm-hub-extensions/c4/**", "calm-hub-extensions/ea-layers/**"]
  version_sources: [npm, maven, github-releases]
  pr:
    branch_prefix: calm-sync/
    label: calm-sync
    template: .github/pull_request_template.md
  llm:
    gateway: https://llm-gateway.internal/v1
    headers_from: host-secret-store       # never in containers
```

The profile hash is recorded at run start on every plan and PR, so a run is reproducible even if the profile is later edited. It includes `private_remote` and the non-secret signing policy/key reference, but never key material. The initial profile deliberately lists only `cli`, `calm-hub` and `calm-hub-ui`; the factory supports all root workspaces when they are added to a profile.

Agent definitions are harness-neutral: `agents/<role>.yaml` + `prompts/<role>.md`, tools over MCP. LangGraph.js is the current executor; the definition format is not tied to it.

Environment facts are read, not hardcoded: Node from `.nvmrc` (currently **26.13.1**), image pinned by digest; Java **21** in the image (host has 27); `packageManager` from root `package.json` (`npm@11.20.0`).

---

## 4. State model and state machine (M21, M25)

Tables: `runs`, `capabilities`, `capability_edges`, `capability_evidence`, `plans`, `plan_reviews`, `decisions`, `approvals`, `checkpoints`, `agent_registry`, `agent_tokens`, `messages`, `sandboxes`, `builds`, `mutation_intents`, `prs`, `quarantine`, `audit`.

Every row carries hash/version where it is approved or verified. `audit` is append-only with a hash chain and periodic external anchor. `prs` includes branch prefix `calm-sync/`, nullable PR number, label, stack ID, base branch, `base_sha`, `old_base_sha`, `head_sha` and `recorded_remote_sha`. `old_base_sha` is the current rebase upstream, not only the value at creation. `mutation_intents` records the expected old/new heads and bases for a push, rewrite or chain repoint before any remote mutation, so a crash can resume or stop deterministically.

```
DISCOVERED → PLANNED | EVIDENCE_INCOMPLETE | AWAITING_DECISION | FAILED
EVIDENCE_INCOMPLETE → PLANNED | AWAITING_DECISION | FAILED
PLANNED → PLAN_APPROVED | AWAITING_DECISION
PLAN_APPROVED → BUILDING → BUILT → VERIFIED
VERIFIED → AWAITING_APPROVAL | AWAITING_DECISION | BLOCKED
AWAITING_APPROVAL → PR_APPROVED | AWAITING_DECISION | VERIFIED
PR_APPROVED → PR_CREATED | AWAITING_DECISION | PR_CREATE_FAILED → PR_APPROVED (retry)
PR_CREATED → AWAITING_APPROVAL (repoint/rewrite only; signed and verified first)
AWAITING_DECISION → PLANNED | VERIFIED | AWAITING_APPROVAL | PR_CREATED | CANCELLED
BUILDING/BUILT/VERIFIED → BLOCKED → PLANNED (human release)
any pre-merge child state, including PR_CREATED → PARENT_CLOSED → PLANNED
mitigated/terminal: IGNORED, ALREADY_PRESENT, QUARANTINED,
                    NO_EFFECTIVE_DIFF, CANCELLED(reason)
blocked/retryable: FAILED → RETRY_QUEUED → PLANNED
```

- `AWAITING_APPROVAL` is the durable PR-creation or rewrite approval wait. Entry requires a signed, verified final SHA and a gap-check pass. Approval records `approval_kind=create|rewrite|repoint` and binds `(capability, final SHA, diff hash, base SHA, plan version)`. Approve → `PR_APPROVED`; reject/request changes → `AWAITING_DECISION`; expiry or artifact change → `VERIFIED` for re-verification or `PLANNED` for re-planning. After submit, `PR_APPROVED` normally returns to `PR_CREATED`; a repoint of a capability that was in `AWAITING_DECISION` returns to that recorded wait.
- `AWAITING_DECISION` is the durable non-PR-approval wait. `CONTENTION` is a reason/classification for this wait, not a separate lock-holding state. Other reasons are `REVIEWERS`, `VERSION_TIME` and exhausted `EVIDENCE_INCOMPLETE`. Persist `reason`, `return_state`, findings and decision. Exit to the recorded return state; a contention answer normally re-plans to `PLANNED`, re-reviews and versions the plan. Reviewer completion can return to `PR_CREATED`. A published `AWAITING_DECISION` capability may enter `AWAITING_APPROVAL` for a repoint/rewrite; the mutation intent preserves its original reason and `return_state`, and the approved rewrite returns it to `AWAITING_DECISION`. `BLOCKED` and `PARENT_CLOSED` remain distinct states, not duplicate `AWAITING_DECISION` rows. The UI decision queue projects those states as blocked items, but transition guards use the capability state as the only source of truth.
- `CONTENTION_RESOLVED` is not terminal. After a human answer, re-plan with the decision as a constraint, re-review, version the plan, then continue to `PLAN_APPROVED`.
- `NO_EFFECTIVE_DIFF` is terminal/mitigated and does not block the run.
- `EVIDENCE_INCOMPLETE` retries discovery up to 3 times, then goes to `AWAITING_DECISION` with reason `CONTENTION`; the gap verifier treats it as a gap until then.
- `BLOCKED` means the required verification cannot run (for example rootless DinD fails). Only a human can release it; release re-plans to `PLANNED`, and the build and verification run again before approval. It never silently passes.
- `PR_CREATE_FAILED` retries PR creation for that capability only; other PRs are not rolled back. The pushed head is recorded before PR creation, so the retry does not treat its own branch as unknown.
- `PARENT_CLOSED` applies to any child state before the child itself merges, including `PR_CREATED`, when its parent closes unmerged. Next-run discovery may set or leave it blocked; it never auto-replans. Explicit `retry-capability`/human release re-plans it to `PLANNED` against current private `main`, and the normal review, verification and approval gates apply again. An existing child branch and PR keep their `prs` coordinates and are updated by the approved rewrite path in §6.2, not duplicated.
- `CANCELLED` carries a `reason` field (`oss_reverted`, `human`, `superseded`, `policy`) and is terminal for automatic processing; only an explicit human retry reopens it. `FAILED` and `CANCELLED` block PR creation and are flagged to the user. `retry-capability <id>` re-enters `PLANNED` using current private state, independent of the cursor. The cursor controls discovery only; the capabilities table owns pending work. Retry limit then human escalation. An existing branch is rewritten only with its recorded lease.
- Plan review is bounded to 2 reject cycles, then `AWAITING_DECISION` with reason `CONTENTION` and the findings. Builder fix exhaustion after 2 cycles becomes `FAILED` with evidence, or `AWAITING_DECISION` with reason `CONTENTION` when the plan is ambiguous. Neither loop can approve implicitly.
- Builders may append evidence for their own capability only, using a per-role token. They cannot set terminal status or write `VERIFIED`.
- Only the host/verifier sets `BUILT`, `VERIFIED`, `PR_APPROVED`, `PR_CREATED`.

---

## 5. Roles

| Role | Plane | Job |
|---|---|---|
| Orchestrator | Host | Deterministic state machine, locks, reconciliation, resume |
| LLM runtime | Host | Structured summaries and bounded judgment only; sole caller of the gateway |
| Policy kernel | Compose service on factory-net (trusted) | Validates tool calls, paths, commands, protected diffs, approval hashes |
| GitHub adapter | Host | Dedicated scoped token, PR creation, `gh stack link`, labels |
| Docker adapter | Host | Sandbox lifecycle, rootless DinD sidecar, limits, image digests |
| Verifier | Host | Re-runs required commands on final commit, recomputes diff/protected paths |
| Discovery reviewer | LLM, structured | Verifies discovery completeness and accuracy |
| Planner | LLM, structured | Produces plan JSON validated by policy kernel; LLM only for manual-port hints |
| Plan reviewer | LLM, structured | Independent structured findings; can reject |
| Clarification | LLM, structured | Answers builder questions from approved plan/evidence |
| Typed tool executor | Container | Executes validated tool calls via MCP; posts evidence; no shell autonomy |

Reviewers get no file-write tools. Executors get no credentials and no network beyond the allowlisted proxy.

---

## 6. Pipeline, PR flow and repoint flow

### 6.1 Main pipeline

1. **Run start** — acquire `run_lock` with owner, heartbeat and expiry; reconcile orphan containers, sandboxes and `mutation_intents` from a prior crash; snapshot config and prompt hashes; refresh OSS checkout to `main`; fetch the private remote into the canonical seed mirror with explicit refspecs and record its fresh base SHA; read cursor; refresh the private-capability manifest and remap its hunk ranges.
2. **Next-run checks** — re-evaluate `QUARANTINED` rows whose `eligible_at` passed. Query **only PRs this system created**, identified by branch prefix `calm-sync/` and label `calm-sync`. Still open → available stack parent; merged → run the repoint flow (§6.3); closed unmerged → not a parent and set/leave affected descendants `PARENT_CLOSED` pending explicit retry. Use `capability_edges`, checkpoints and artifacts to find descendants without PR rows. No automatic merge polling during a run.
3. **Discovery** — git + GitHub API, deterministic. Detect merge strategy (squash, merge commit, rebase-and-merge) and handle revert PRs. Preserve landed commits: for squash, use the single squash commit on `main`; for a merge commit, use non-merge PR commits in topological order, replay them onto the first parent in scratch, and require the replay tree to equal the landed merge tree. Do not cherry-pick internal merge commits; if their conflict resolution changes the tree, fall back to one manual port of the landed diff or contention. For rebase-merge, map each non-merge PR commit to a landed commit in the first-parent range on `main` by `patch-id`/`git cherry`, and record the landed SHAs; do not use original head SHAs. Require a complete one-to-one mapping. Missing, duplicate or ambiguous matches go to `EVIDENCE_INCOMPLETE` when evidence is incomplete, otherwise `AWAITING_DECISION`; never guess. Snapshot raw evidence with URL, fetch time, ETag, hash, and `complete`/`truncated`/`partial_fetch` flags. LLM summarizes intent with a strict schema and no tools. Backfill mode covers older unported work with a cap. Release-bot bumps are capabilities classified by §8.
4. **Discovery review** — independent structured verdict; corrections before fan-out. Incomplete evidence fails review; no plan is produced.
5. **Fan-out planning** — build a **capability DAG** from explicit references, overlapping files/hunks, and build order. Deterministic steps; LLM gives manual-port hints as JSON validated by policy kernel. Resolve in-scope projects and ignore rules. Classify conflicts by §7 ladder. Persist the current base branch/SHA for every capability, including capabilities that have no branch or PR yet.
6. **Plan review** — one reviewer per plan; bounded 2 reject cycles; structured findings. Exhaustion → `AWAITING_DECISION` with reason `CONTENTION`; no implicit approval.
7. **Contention** — persist `AWAITING_DECISION` with reason `CONTENTION`; human decision via UI; re-plan with decision as constraint; re-review; version plan; approval bound to new version.
8. **Builder execution** — ordered integration queue. Typed tools only; policy kernel validates each call. Host computes protected-path diff from git. Trusted verifier re-runs required commands on the final commit. Two build-fix cycles, then `FAILED` with evidence, or `AWAITING_DECISION` with reason `CONTENTION` if the plan is ambiguous. No implicit loop.
9. **Gap verifier** — deterministic check of terminal/mitigated states. `IGNORED`, `ALREADY_PRESENT`, `QUARANTINED`, `NO_EFFECTIVE_DIFF` count as mitigated. `EVIDENCE_INCOMPLETE`, `AWAITING_APPROVAL`, `AWAITING_DECISION`, `BLOCKED`, `FAILED`, `PR_CREATE_FAILED`, `PARENT_CLOSED`, `CANCELLED`, non-terminal or red states are gaps and block PR creation for that capability only.
10. **Approval** — durable `AWAITING_APPROVAL` / `AWAITING_DECISION`. Containers and their volumes are torn down while waiting; bundles, artifacts and DB rows persist until the retention rule in §27 row 49 permits deletion. Approval binds `(capability, final SHA, diff hash, base SHA, plan version)`. The diff hash is the hash of `git diff <base_sha>..<final_sha>` and is an integrity check on the approved artifact. If `origin/<base>` is `base_sha` or a descendant, recompute that diff hash: unchanged means the approval stays valid and base movement alone does not force re-verification or re-approval; changed means re-verify and re-approve. If it is neither, stop. Submit is a separate `submit-approved` command.
11. **PR creation** — §6.2. No `submit --auto`.
12. **Shutdown** — containers terminate; no merge polling, no `gh stack sync`, and no autonomous post-merge repair. Only §6.2/§6.3 approved deterministic mutations run on a later invocation.

### 6.2 PR creation flow (M17, M18)

After human approval from the UI:

1. `submit-approved` acquires `submit_lock`, then `mutation_lock`. Under `mutation_lock`, re-read the approval nonce, state and artifact hashes; abort if a repoint, replan or newer approval has revoked them.
2. In a host scratch clone, not the canonical `/private` checkout, set `origin` to `private_remote` and import the already signed and verified bundle produced in §9.1 as branch `calm-sync/<cap>`. Assert that the imported SHA equals the approved final SHA. Do not re-sign or re-verify after approval. If signing is deferred to submit, the prior approval is invalid and a fresh approval is required before push.
3. Fetch `origin/<base>` into its remote-tracking ref immediately before the assertion, using `git fetch origin +refs/heads/<base>:refs/remotes/origin/<base>` (or a verified equivalent configured refspec). Assert that the freshly fetched ref is the `base_sha` bound in the approval or a descendant of it. For a descendant, recompute the diff hash as the hash of `git diff <base_sha>..<final_sha>`: unchanged means the approval stays valid and base movement alone does not invalidate it; changed means re-verify and re-approve. If it is neither, stop. A stale local remote-tracking ref is not evidence.
4. Query the remote branch and any open PR with `git ls-remote` and `gh pr list --state open --head calm-sync/<cap> --json number,url,headRefOid,baseRefName`:
   - Remote branch absent and no recorded lease → first publication; use a normal push.
   - Remote branch already equals the approved final SHA → skip the push and continue. This is the normal resume path after a crash between push and PR creation.
   - Remote branch differs and `prs.recorded_remote_sha` exists → approved rewrite; require the remote head to equal that lease and use explicit `--force-with-lease`. If the lease does not match, stop.
   - Remote branch differs and no recorded lease exists → stop for a human. Never adopt or overwrite an unknown branch.
   - Recorded lease exists but the remote branch is absent → stop for a human.
   Persist a `mutation_intent` with the expected old and new heads before any push.
5. Push **after approval**, using an explicit refspec:
   - First publication: `git push -u origin refs/heads/calm-sync/<cap>:refs/heads/calm-sync/<cap>`.
   - Existing branch: `git push --force-with-lease=refs/heads/calm-sync/<cap>:<recorded_remote_sha> origin refs/heads/calm-sync/<cap>:refs/heads/calm-sync/<cap>`.
6. Before calling GitHub PR creation, durably record `head_sha` and `recorded_remote_sha` in `prs` (PR number may be null). A `PR_CREATE_FAILED` retry therefore resumes from a known branch and lease.
7. If no open PR exists, create it with `gh pr create --draft --base <base> --head calm-sync/<cap> --title ... --body-file ... --label calm-sync`. If one exists, reuse it and skip creation:
   - Root: `--base main`.
   - Stack child: `--base <parent-branch>`.
   - The `calm-sync` label must be pre-created in the private repo. If the token lacks label scope, add `--label` only after confirming the required `issues: write` scope, or set the label in the spike.
8. After creation or reuse, derive final changed paths and reviewer routing from the approved `base_sha..final_sha` and the private base's `CODEOWNERS`. Request matching users/teams with argv-safe `gh pr edit --add-reviewer` or `gh api` calls and record the result. No match or a permission failure → `AWAITING_DECISION` with reason `REVIEWERS` and `return_state=PR_CREATED`; do not guess reviewers.
9. After all PRs in the chain exist, `gh stack link <pr-numbers in order>` adds stack metadata. The branches are already approved and pushed, so this call does not need to push branches.
10. Assert each PR base with `gh pr view --json baseRefName`; if wrong, correct with `gh pr edit --base <expected>`. Retry this base edit inside the same approved mutation flow. It needs no new approval while the approved head, diff and base tuple is unchanged; any new head or non-descendant base requires re-preparation and fresh approval.
11. If `gh stack link` proves unreliable, skip it. Explicit bases, labels, branch prefix and ordering are mandatory; stack metadata is optional.
12. Record PR number, branch, head SHA, base, `base_sha`, `old_base_sha`, stack ID and creation time in `prs`. Release locks.

A rewrite of a parent with published descendants is a chain operation. Prepare, fence and persist every affected descendant as in §6.3. Do not push any level while a published descendant lacks its fresh approval. Under one `submit_lock` and `mutation_lock`, revalidate all approvals, fetch the relevant bases, then push and edit bases bottom-up. If any level **selected for push** lacks approval or a valid lease, push none of that chain. Unpublished descendants keep their persisted new base, stay gated, and rebuild later; they have no PR approval or lease to collect yet.

No push before approval. No PR body generated from agent text. Use argv arrays, never shell strings, for agent-derived values.

### 6.3 Repoint flow after any merge strategy (B12, C3)

Triggered at next run start or by explicit `repoint <cap>` — never by polling.

1. **Coordinate and enumerate.** A next-run repoint already holds `run_lock`. An explicit `repoint` acquires `run_lock` first, waiting for an active run to reach a non-runnable point, then takes `mutation_lock`; it cannot race a builder. Read the parent PR state and merge strategy. Find the complete descendant closure from `capability_edges`, then join `checkpoints`, artifacts and `prs`; PR rows alone are insufficient. Increment a fencing generation for every in-flight builder.
2. **Fetch and prepare in scratch.** Set scratch `origin` to `private_remote`, never `/private`. Fetch `main` and relevant parent branches into their remote-tracking refs with explicit refspecs, for example `git fetch origin +refs/heads/main:refs/remotes/origin/main` and the equivalent for each parent branch. For each descendant with commits, assert `git merge-base --is-ancestor <old_base_sha> calm-sync/<cap>`; failure goes to the human runbook. Rebase bottom-up: the direct child uses `git rebase --onto origin/main <old_base_sha> calm-sync/<cap>`; each descendant uses `git rebase --onto <new parent head> <old parent head> calm-sync/<descendant>`. This drops the parent's original commits, which the merge on `main` has replaced or duplicated for squash, merge commit or rebase-merge.
3. **Cover every non-terminal descendant.** Persist the new base branch and, when materialized, SHA on the capability/plan even when no branch or PR exists. Publication is an orthogonal fact from `prs` plus remote-branch existence, not a state name: any descendant with a branch or PR row follows the published rewrite path, including one currently in `AWAITING_DECISION`, `FAILED` or `PARENT_CLOSED`. The state bullets only determine pre-processing:
   - `DISCOVERED`, `EVIDENCE_INCOMPLETE`, `PLANNED`, `AWAITING_DECISION`, `FAILED` and `RETRY_QUEUED`: record the new base; `PLANNED` uses it before any build. Decision/blocked waits keep their return state but cannot reuse stale artifacts.
   - `BUILDING` and `BUILT`: fence the builder, reject late results by generation, discard stale build state, and rebuild or rebase on the new base.
   - `VERIFIED`, `AWAITING_APPROVAL` and `PR_APPROVED`: revoke the prior approval, rebase, re-sign and re-verify.
   - `PR_CREATE_FAILED` and `PR_CREATED`: preserve the existing branch/PR coordinates, rebase, re-sign, re-verify and enter the rewrite approval path.
   - `BLOCKED`: persist the new base; only a human release re-plans to `PLANNED`.
   - `PARENT_CLOSED`: persist the new base; next-run discovery leaves it blocked, and only explicit `retry-capability`/human release re-plans to `PLANNED`.
   A published descendant enters `AWAITING_APPROVAL` with `approval_kind=repoint|rewrite` after re-verification only when its state path permits it. Publication controls whether a later approved rewrite must update a branch/PR; it does not release a wait or blocked state. A published `AWAITING_DECISION` descendant with an open PR still needs fresh repoint approval before its parent is pushed; after the approved rewrite it returns to `AWAITING_DECISION` with its original reason and `return_state`. `FAILED`/`RETRY_QUEUED` first follow their normal retry/re-plan path. `BLOCKED` and `PARENT_CLOSED` do not enter approval until their explicit release path.
4. **Sign and verify before approval.** For every rewritten level, the host re-signs every new commit when `commit_signing=all`, or only the tip when `tip` is explicitly allowed, preserving author, message, order and count. Verify the required signatures, then run the verifier on the signed final SHA. Recompute the child-only diff against its new base. No remote push occurs in this phase.
5. **Persist intents and wait.** Write `mutation_intents` for the whole affected chain with old/new heads, bases, leases and a chain ID. Revoke old approvals before setting published descendants to `AWAITING_APPROVAL` with `approval_kind=repoint|rewrite`. Release `mutation_lock` and release `run_lock` when the chain is quiescent awaiting approvals. Every affected descendant is gated on the chain's `mutation_intent`: unpublished descendants cannot be built, and published descendants cannot be re-prepared or submitted outside the intent until the approved parent mutation completes. The final `submit-approved` uses `submit_lock` + `mutation_lock` with the persisted intents and fences; it does not need `run_lock`.
6. **Collect all published approvals.** A fresh independent approval binds each new signed final SHA, diff hash, new base SHA and current plan version. Direct-child base is the `origin/main` SHA used for the rebase; descendant base is the rewritten parent head. A descendant with an open PR must be approved before its parent is pushed. If any published level is rejected or not approved, push none of that chain. Unpublished descendants have no PR approval to collect; they retain the new base and rebuild after the parent mutation. If no level is selected for push, mark the intents complete after persisting bases; no approval or submit is needed, and the gated descendants become runnable.
7. **Revalidate immediately before mutation.** `submit-approved` takes `submit_lock`, then `mutation_lock`, and re-reads every approval nonce and state. Re-fetch `main` and the relevant bases into their remote-tracking refs with the explicit refspecs from step 2. For a direct child, apply §6.2's rule: freshly fetched `origin/main` must be the approved `base_sha` or a descendant and the recomputed diff hash must be unchanged; base movement alone does not invalidate approval. For descendants, assert that the prepared parent head is the approved base and that the parent's remote head still matches its recorded lease. A non-descendant base, changed diff or lease mismatch stops the whole chain before any push; re-prepare, re-verify and re-approve as needed.
8. **Push and edit bottom-up.** Under the same `mutation_lock`, push each approved level with `git push --force-with-lease=refs/heads/calm-sync/<cap>:<recorded_remote_sha> origin refs/heads/calm-sync/<cap>:refs/heads/calm-sync/<cap>`, then set the direct child's PR base to `main` and each descendant's base to its new parent branch. Retry a failed base edit in this same approved flow while the tuple is unchanged. If any level **selected for push** has no approval or no valid lease, push none of that chain. Unpublished descendants stay gated and are not selected.
9. **Persist coordinates after every level.** Update `prs.head_sha` and `recorded_remote_sha` to the new signed tip, `base_branch`, and both `base_sha` and `old_base_sha` to the new base (the `origin/main` SHA for a direct child, the rewritten parent head for a descendant). Keep the PR number and stack ID. For unpublished descendants, persist the new base on the capability/plan; do not create a fake `prs` row.
10. **Reviewers and return.** Re-derive CODEOWNERS routing from the rewritten final paths, request reviewers and record the result as in §6.2. Published capabilities return to `PR_CREATED` only after the approved push/base edit, except a capability taken from `AWAITING_DECISION`, which returns to that wait with its original reason and `return_state`. Unpublished capabilities return to their recorded runnable or wait state, with one guard: an unpublished capability that had already reached `PR_APPROVED` must enter `AWAITING_APPROVAL` with the new signed artifact and obtain a fresh approval. It must never return directly to `PR_APPROVED` under the old approval. Release locks.
11. **Crash recovery.** Resume from `mutation_intents`: if the remote head equals the intended new SHA, continue the base edit and DB update; if it still equals the old SHA, retry the approved push with the recorded lease; anything else stops for a human. Never restart a multi-level repoint from stale coordinates.
12. Multiple independent child chains are processed bottom-up. Rebase conflicts go to a human runbook; agents do not auto-resolve.

### Human gates

| Gate | When | Scope |
|---|---|---|
| Plan contention approval | Machine cannot resolve a conflict | Contended plans only, then re-plan/re-review |
| PR creation/rewrite approval | After host verification and gap check, before any push that creates or rewrites a PR | Every PR, including every stack member and every repoint/rewrite; each approved independently |
| PR merge approval | In GitHub, normal review | Entirely human, outside this system |

---

## 7. Conflict classes and `ALREADY_PRESENT`

Classes: `CLEAN_CHERRY_PICK`, `TRIVIAL_CONFLICT`, `MANUAL_PORT`, `PRIVATE_DIVERGENT`, `IGNORED_BY_POLICY`, `ALREADY_PRESENT`, `QUARANTINED`, `NO_EFFECTIVE_DIFF`.

Deterministic ladder:

1. `git patch-id` / `git cherry` match → `ALREADY_PRESENT`.
2. `git cherry-pick --no-commit` clean → `CLEAN_CHERRY_PICK` (step 1 already ruled out presence).
3. Conflict confined to non-protected files, at most 10 changed lines, and `git apply --3way` resolves cleanly → `TRIVIAL_CONFLICT`; anything larger or unclear → `MANUAL_PORT`.
4. Protected path touched, or final diff overlaps a private-only hunk → `PRIVATE_DIVERGENT` → contention.
5. Otherwise human contention. Never auto-mark semantic equivalence without evidence.

Private-only hunk protection: the manifest stores private-only commit IDs and base-side hunk ranges, not immutable line numbers. At run start and before verification, remap those commits' added lines to the current private base with `git blame`/patch mapping and refresh the ranges. The host computes `git diff <base_sha>..<final_sha>` and intersects base-side changed line ranges with the remapped ranges. Any overlap blocks the build and raises contention. If a file move, rename or refactor makes the mapping ambiguous, protect the union or the whole file and raise contention; never skip the check. `git apply --3way --check` is an applicability test only, not a presence test.

Every applied change lands as a git commit. Manual ports carry a provenance footer naming the OSS PR/SHA. Cherry-picks preserve the landed commits and authors selected by §6.1.

Private-repo history model: small amount of old OSS ancestry plus private-only commits. The profile records the last shared OSS SHA. The host fetches any missing OSS objects from the full read-only `/oss` clone before cherry-picking. `ALREADY_PRESENT` uses patch-id/3-way against both local ancestry and fetched objects; private-only commits stay protected by the manifest. Private `main` never auto-merges OSS `main`; drift is selective cherry-picking under a human-owned policy.

---

## 8. Version bumps and the 72-hour rule

The planner marks each bump `required` or `optional` from PR body, advisory and code. All bumps still follow the policy.

Resolve the complete direct/transitive version set before any dependency lifecycle script, build or test executes. For npm, resolve or regenerate the lockfile in a fresh, no-secret scratch tree with no `node_modules` and lifecycle scripts disabled (for example `npm install --package-lock-only --ignore-scripts`), then enumerate exact versions. For Maven, resolve dependency and plugin versions without running the project lifecycle. Only after every version passes the age check may a builder install packages, run scripts or execute tests. The final-diff recheck in §11 remains a second guard, not the first execution of untrusted dependency code.

For every newly introduced exact version — direct or transitive, npm / Maven / `@finos/calm-schema`:

- Resolve publish time from npm registry `time`, GitHub Releases, Maven Central, or PyPI.
- Age ≥ 72h → normal capability.
- Age < 72h → `QUARANTINED` with `candidate_version`, `published_at`, `eligible_at`, source, PR/SHA. No builder install, build, test or PR.
- Re-evaluated next run. Superseded versions closed with a recorded reason.
- Unknown timestamp → `AWAITING_DECISION` with reason `VERSION_TIME`.

Schema bumps must also pin the `calm-schema-<major.minor>` alias. Lockfile changes must pass `node scripts/validate-lockfile-platforms.js` from the repo root, matching `.github/workflows/validate-lockfile.yml`. Follow the repo regeneration rule: delete `node_modules` and the lockfile first; never regenerate over an existing `node_modules`.

---

## 9. Sandbox lifecycle, integration sidecar, gh-stack

### 9.1 Builder sandbox lifecycle

1. Host creates a self-contained seed bundle in a scratch repo that contains the private base and fetched OSS objects. Create temporary **named refs** for the base and every required OSS landed tip/range, then run `git bundle create seed.bundle <named-base-ref> <named-oss-refs>` and `git bundle verify seed.bundle`. A bare `<oss-sha>` argument is not a ref and can be omitted from the bundle. For stack children, the base ref is the parent branch head, not always `main`. Clone the seed into a fresh scratch directory and assert that the base and every required OSS SHA resolve before delivery.
2. Container clones the seed into container-local `/work`, checks out the named base, applies the selected landed commits, commits, and writes `commit.bundle` plus evidence into `/artifacts/out/<cap>/`. It bundles its named `calm-sync/<cap>` ref; no raw shell is used.
3. Host fetches the bundle into a host scratch clone and checks its refs and object closure. If signing is required, the host signs every new commit in the capability range when `commit_signing=all`, or only the tip when `tip` is explicitly allowed, preserving authors, messages, order and count. Verify the required signatures, then run the verifier on the signed final SHA and record that SHA. Approval binds the signed tip. The order is import → sign → verify signed SHA → approve → push; §6.2 never re-signs or re-verifies after approval.
4. Host deletes the container, its `/work` volume and its writable cache copy after verification or when approval wait begins.

Record bundle size and creation time in the spike. For large repositories, use a shared read-only bare cache instead of per-capability bundles.

### 9.2 Integration sidecar (B10)

Use a dedicated ephemeral **rootless Docker-in-Docker** daemon, not the host socket.

- No host Docker socket and no host mounts except the artifacts volume carrying the final commit bundle.
- Disposable clone inside the sidecar; `../mvnw -P integration verify` from `calm-hub` (root wrapper present in the image) with TestContainers inside DinD.
- Egress allowlist to Maven Central, configured mirrors, and the Docker registry used by TestContainers images; block all other traffic and link-local/metadata endpoints.
- CPU, memory, pids and wall-clock limits; daemon destroyed after each run.
- If rootless DinD cannot run TestContainers in the spike, do **not** use the host Docker socket. Set that project's integration verification to `BLOCKED`, record an accepted correctness gap, and require an explicit human decision to proceed without it or to supply a dedicated remote runner.

### 9.3 gh-stack

- `gh-stack` is v0.1.1 (pre-1.0). Pin the version, wrap in an adapter, contract-test its `--json` shape.
- Its worktree-metadata sharing is no longer relied upon; each capability has an isolated clone.
- Use `gh pr create` + optional `gh stack link`; never `submit --auto`.
- Assume pushes are non-atomic.
- Human out-of-order merge repair is a documented runbook action; agents do not do it.

---

## 10. Locks and crash recovery (M16)

| Lock | Held by | Released when |
|---|---|---|
| `run_lock` | Active run | When no runnable capability remains: all remaining work is human-wait, gated on a mutation intent, or terminal. Also on completion or expiry. One capability waiting does not release it while others can build |
| `submit_lock` | `submit-approved` only | After PR creation/link verification |
| `mutation_lock` | Any push/rebase/repoint/PR-base change | After the remote mutation completes |

A run waiting for a human holds no lock. `submit-approved` takes `submit_lock` then `mutation_lock`, never `run_lock`. In-run remote mutations take `mutation_lock` briefly. An explicit `repoint` takes `run_lock` before `mutation_lock` so it cannot race an active builder. After a repoint chain becomes quiescent in `AWAITING_APPROVAL`, it releases `run_lock`; all affected descendants remain gated on the chain's `mutation_intent` so another run cannot build unpublished work or re-prepare published work until the approved parent mutation completes. Final submission uses only `submit_lock` + `mutation_lock` with the persisted intents and fencing generations. All locks have owner, heartbeat, expiry and takeover.

- Startup reconciliation: list containers, bundles, sandboxes, branches and `mutation_intents`; match to DB; mark orphans; clean up. For each intent, compare the remote head with the expected old/new head before deciding to resume, retry or stop.
- Durable checkpoint per capability: `discovered → planned → approved → building → built → verified → pr_approved → pr_created`, plus wait states and mutation intents.
- Resume from last checkpoint, not from the beginning. LangGraph checkpoints are persisted.
- SQLite is a **rebuildable index**. Source of truth is git + GitHub labels (`calm-sync`) + artifacts. Define and test a rebuild procedure if SQLite is lost.
- Approvals are also written as append-only files under `/state/approvals/`; their hashes are chained into `audit`, and the `approvals` table is rebuilt from those files.
- State-service enforces schema validation, path-traversal protection, size limits, atomic temp-file+rename, per-role tokens and transition guards.

---

## 11. Verification contract

| Change touches | Required proof |
|---|---|
| npm workspaces | `npm run build`, per-workspace `npm test --workspace <name> -- --coverage`, `npm run lint` |
| `shared/` | all workspace tests |
| `calm-hub` Java | `../mvnw -P integration verify` from `calm-hub` in the Java/rootless-DinD verifier image, on the signed final commit only, no repo writes |
| `calm-hub-ui` | `npm run build:calm-hub-ui`, workspace tests |
| Schema/deps | `calm-schema-<major.minor>` alias pin, `node scripts/calm-schema-compat.mjs test <tool>`, `node scripts/validate-lockfile-platforms.js`, and the 72h check before dependency script execution plus a final-diff recheck so a regenerated lockfile cannot introduce a <72h version |
| Commits | Conventional Commits via commitlint/husky; landed-commit rule from §1/§6.1; manual ports one conventional commit; verify signatures required by `commit_signing` |
| Security | secret scan (`gitleaks`/`trufflehog`), dependency review, lockfile integrity |
| License | run the repo's dependency checks: `license-scanning-node.yml` (`license-checker-rseidelsohn` allowlist) and `license-scanning-maven.yml` (`license-maven-plugin` allowlist). Preserve `LICENSE`, `LICENSE.spdx` and `NOTICE`; do not require SPDX headers on changed files and do not use `reuse lint` (no REUSE config). `security-insights.yml` is human-owned; the factory flags but never edits its date |
| PR body | repository template where applicable; `calm-sync` label; CODEOWNERS users/teams requested by §6.2/§6.3 and recorded |

Commands come from `AGENTS.md`, `package.json`, and `.github/workflows/build-*.yml`. The verifier, not the builder, runs them and records exit codes. npm verification runs in a fresh verification container with the Node/npm image and no secrets, from the final bundle in a scratch clone; it never reads the deleted `/work` volume. Java verification uses the Java 21/Maven image. `gh` and `gh-stack` live only in the trusted host/adapter image, never in the untrusted builder.

---

## 12. UI

React + Vite, Hono API, Tailwind + shadcn/ui, React Flow. Bound to `127.0.0.1`, but **not** unauthenticated: per-run random token in a header, `Origin` check, CSRF protection, strict CSP, CORS disabled. The state-service is never exposed beyond `127.0.0.1`, and its admin endpoint is reachable only by the host orchestrator. Record actor and approved artifact hash.

Screens: run dashboard/history; discovery with raw evidence links and hashes; plan viewer (humans may read any plan; contended plans can be approved or sent back); DAG and stack graph; decision queue (projects `AWAITING_DECISION`, `BLOCKED` and `PARENT_CLOSED` from their state rows); durable approval queue with expiry and lock status; chain-repoint approval/intent status; policy/profile editor; agent registry editor with config hashes; quarantine queue; build evidence; audit log; decision log panel (§24).

---

## 13. Production concerns

- Single-command startup (`docker compose up` + orchestrator script) and documented runbook.
- OpenTelemetry traces keyed by run/capability; token and cost metrics with hard per-run budget; gateway retry/backoff and fallback; health checks; alerts for stuck runs, quarantine ageing, approval waits and lock contention.
- SLOs: run success rate, time per capability, human-intervention rate, false `ALREADY_PRESENT` rate.
- Backups with `VACUUM INTO`/`.backup` plus WAL checkpoint; tested restore; retention. Forward-only migrations with version table.
- Runbook: stuck run, orphan containers/sandboxes, gh-stack divergence, out-of-order merge repair, partial chain rewrite, unknown branch lease, token rotation, quarantine ageing, DB restore, gateway outage.
- GitHub credentials: dedicated App installation token or fine-grained PAT scoped to private repo only (`contents: write`, `pull requests: write`, `metadata: read`, plus `issues: write` only if needed to apply the pre-created `calm-sync` label; otherwise set the label in the spike). Host secret store; host adapter sole reader; no OSS scope, `workflow`, `admin`, `gist` or org scope. Never reuse the developer's interactive `gh` login. Remote URLs contain no embedded token.
- Factory CI: build, lint and test the factory itself; pinned dependencies; SBOM; documented upgrade path.
- Validate branch names with strict regex; use argv arrays; no agent-derived shell strings.
- Encryption at rest for SQLite volume, artifacts and backups; retention/redaction/residency per data policy. Retention never deletes bundles or approvals for open waits or open PRs.
- npm/Maven caches are isolated by profile/trust domain and image digest. The host owns read-only seeds; builders get per-capability writable copies.

---

## 14. Tests

- Unit: DAG resolution, wait-state transition guards, bounded plan/build loops, 72h rule, approval hash binding, conflict ladder, cursor/backfill, retry. Cover squash, merge-commit and rebase-merge extraction, internal merges, complete/ambiguous patch-id mapping, landed commit count and authors.
- Integration: temporary git repos; state-service contract tests; gh adapter seam with a fake; bundle named refs plus a fresh-clone resolution check; private remote/push URL; normal/equal/lease/no-lease push matrix; CODEOWNERS user/team/none routing; per-profile writable cache copies; `node scripts/validate-lockfile-platforms.js`.
- Adversarial: prompt-injection fixtures, malicious postinstall, forged state, path traversal, approval replay, closed parent, out-of-order merge, CSRF/DNS-rebinding attempt, shifted/renamed private-only hunks, young transitive dependency with an execution marker, missing OSS ref in a bundle, unapproved parent push.
- Crash: restart at each checkpoint and each `mutation_intent` phase, including after a parent force-push but before its DB update; stale-lock takeover; DB restore. Assert all-level approvals precede every chain push and that a second repoint uses updated coordinates.
- E2E: golden-path replay of `3cb67f570`; assert one landed squash commit, branch, commit trailer, diff, PR body and stack order. Add multi-commit squash, merge-commit with an internal merge, rebase-merge mapping, unpublished descendants at parent merge, and multi-level repoint fixtures. Real gh-stack validation is opt-in nightly, not PR CI.
- Spike acceptance (§26): execute every spike before engine work starts. Each must pass, except the rootless-DinD check may use the explicitly recorded human-accepted `BLOCKED` fallback in §9.2. Any other failure blocks engine work.
- Coverage: >80% overall, 100% on approval, private-capability protection, 72h logic.

---

## 15. Delivery phases

1. Repo profile, config snapshot, state schema/migrations, Docker/Compose setup, trust boundary, mount/bundle spike.
2. GitHub adapter, cursor discovery, API pagination/rate limits, evidence snapshot, discovery review.
3. DAG, deterministic classification, planners, plan reviewers, contention re-plan loop.
4. Typed tool executors, policy kernel, trusted verifier, ordered queue, crash recovery, rootless DinD sidecar.
5. Durable approvals, locks, PR creation via `gh pr create` + optional `gh stack link`, repoint, shutdown/resume.
6. UI.
7. Hardening, runbook, adversarial tests, docs.

---

## 16. Requirements coverage

| Requirement | Where |
|---|---|
| OSS `main` only; squash/merge/revert handling; PR/comments/issue evidence | §6 step 3 |
| One capability per merged PR; release-bot bumps classified by §8 | §1, §6, §8 |
| Discovery review before fan-out; planner + plan reviewer per capability | §5, §6 |
| Configurable subprojects, ignore rules, transitive deps | §3 |
| Never disturb private capabilities; remapped private hunks; high-risk paths protected; contention only | §3, §7, §11 |
| Manual ports as commits with provenance; landed OSS commits/authors preserved | §1, §6.1, §7 |
| 72h quarantine before dependency script execution, next-run retry and final-diff recheck | §8, §11 |
| Isolated container clones, full toolchain, host GitHub access, per-profile caches | §2, §9 |
| SQLite service, role-scoped messages, editable agent policy, durable wait/mutation states | §2, §4, §12 |
| LangGraph.js, gateway-only Bedrock, harness-neutral agents, MCP | §2, §3, §5 |
| gh-stack pinned, stacked PRs, no auto-merge, no autonomous post-merge repair | §6, §9 |
| Next-run check of only own PRs; all-descendant repoint with chain approval before push | §6.1, §6.3 |
| Coverage map; mitigated states, accepted risks and deferred gaps in §27 | §4, §6 step 9, §17, §27 |
| Rich local UI with human review and approval | §12 |
| Self-sufficient, production-grade operation | §13, §15 |

---

## 17. Residual risks (with mitigation)

| Risk | Mitigation |
|---|---|
| Human merges stack PRs out of order | Agents do not repair; documented human runbook; next run reads only own PRs. |
| Untrusted build scripts attempt egress or read sandbox | No secrets, egress allowlist, non-root sandbox, host re-verification; residual risk documented. |
| gh-stack 0.1.1 schema changes | Pinned version, adapter, contract tests; stack metadata optional. |
| Partial shared history makes cherry-pick fail | Host fetches missing OSS objects from full read-only clone; patch-id/3-way ladder. |
| Private code sent to Bedrock | Accepted; traffic through internal gateway with host-side headers. |
| Rootless DinD cannot run TestContainers | No host Docker socket. Set integration verification to `BLOCKED`; a human must accept the correctness gap or supply a remote runner. |
| DLP on allowed registries | Registry proxy permits GET/HEAD and blocks uploads; exfiltration through allowed requests remains an accepted residual risk. |
| MCP plaintext on isolated bridge | Per-sandbox network isolation and short-lived tokens. mTLS is deferred while networks stay isolated; documented residual risk. |
| `gh stack link` does not re-chain bases | Explicit `--base` at PR creation; verify and correct with `gh pr edit`; metadata optional. |

---

## 18. Runtime artifacts

- SQLite tables for structured state.
- `/state/artifacts/plans/<capability_id>/`: `plan.md`, `evidence.json` (raw + hash + ETag + completeness), `conflict_report.md`, `builds.json`, `review.md`, `clarifications.md`, `decision.json`, `checkpoint.json`.
- `/artifacts/out/<capability_id>/`: `commit.bundle`, `evidence.json`, `builds.json`, logs.

---

## 19. Worked example (v4)

Real PR: `fix(calm-hub-ui): encode path segments in resource requests and routes (#3932)`, commit `3cb67f570`, 4 files, +49/−10.

```markdown
---
id: cap-3cb67f570
provenance_hash: sha256:...
status: PLANNED
conflict_class: CLEAN_CHERRY_PICK
target_projects: [calm-hub-ui]
transitive_projects: []
ignore_decisions: []
stack_member: false            # independent PR; no global stack
parent_pr: null                # from run-start check of OUR PRs only
protected_check: host-side
commit_policy: landed OSS main commit  # squash → one commit; preserve landed author
---

# Encode path segments in CALM Hub UI resource requests

## Why
OSS PR #3932, squash commit on main, 2026-12-02. PR body, issue and review
comments captured with URL/fetch time/ETag/hash and completeness flags.
No linked issue; intent derived from diff and test names via schema-only extraction.

## Source
- 3cb67f570: calm-service.tsx, calm-service.test.tsx,
  navigation-loaders.ts, navigation-loaders.test.ts

## Code instructions (typed tools, not raw shell)
1. Host creates a self-contained seed bundle from named refs for the private base (parent branch head for stack children) and the landed OSS SHA, verifies it, and proves a fresh clone resolves both.
2. Container clones seed into /work and applies the landed OSS patch via apply_patch/cherry-pick.
3. Keep every encodeURIComponent(...) wrapping exactly as in the OSS diff.
4. If private calm-service.tsx has a private-only encoding helper,
   STOP and flag PRIVATE_DIVERGENT — do not delete or bypass it.
5. Keep the added tests as proof and preserve the landed OSS commit/author.

## Verification (trusted verifier re-runs on final commit)
- npm run build --workspace calm-hub-ui
- npm run test --workspace calm-hub-ui
- npm run lint --workspace calm-hub-ui
- host-side protected-diff check

## Human decision required
No. PR creation approval required before push and `gh pr create`.
```

---

## 20. Builder runbook (v4)

```bash
# host: named refs are required; a bare OSS SHA is not a bundle ref
git update-ref refs/heads/calm-sync-seed/cap/base <base_sha>
git update-ref refs/heads/calm-sync-seed/cap/oss <landed_tip_sha>
git bundle create /seed/cap-3cb67f570.bundle \
  refs/heads/calm-sync-seed/cap/base refs/heads/calm-sync-seed/cap/oss
git bundle verify /seed/cap-3cb67f570.bundle
# fresh-clone test must resolve both <base_sha> and every required OSS SHA

# container, via typed tools only
clone_seed  { seed: /seed/cap-3cb67f570.bundle, base_ref: refs/heads/calm-sync-seed/cap/base, work: /work }
apply_patch { capability: cap-3cb67f570, patch_ref: 3cb67f570 }
run_verification { commands: [...] }
post_evidence    { diff_ref: "...", log_ref: "..." }   # own capability only
bundle_commit { ref: refs/heads/calm-sync/cap-3cb67f570, out: /artifacts/out/cap-3cb67f570/commit.bundle }

# host/verifier, not builder
sign_new_commits { range: <base_sha>..<unsigned_tip>, policy: all|tip }
verify_final_commit { sha, commands, protected_paths, signatures }
approve_pr  { capability, sha, diff_hash, base_sha, plan_version }   # human in UI
git remote set-url origin <private_remote>                # never /private
git fetch origin +refs/heads/<base>:refs/remotes/origin/<base>
# preflight per §6.2; first publication shown, existing branch uses explicit lease
git push -u origin refs/heads/calm-sync/cap-3cb67f570:refs/heads/calm-sync/cap-3cb67f570
gh pr create --draft --base main --head calm-sync/cap-3cb67f570 --body-file ...
gh pr edit <pr> --add-reviewer <user-or-team>            # from CODEOWNERS; argv-safe
gh stack link <pr-number>                                # optional metadata; branches already pushed
```

Container evidence is a claim; only host output sets `BUILT`/`VERIFIED`.

---

## 21. Do / Don't

| Role | Do | Don't |
|---|---|---|
| Planner | Use deterministic classification; LLM only for hints as validated JSON. Build capability DAG. | Guess intent from title; claim semantic equivalence without patch-id evidence. |
| Builder executor | Use typed tools via authenticated MCP; stay in container-local `/work`; post evidence for own capability. | Use raw shell, call GitHub, read secrets, set terminal status, fake logs, use host worktree or Docker socket. |
| Host verifier | Re-run commands on signed final commit; recompute diff and remapped protected paths. | Trust builder-reported success or fixed manifest line numbers. |
| Orchestrator | Durable approval wait, release run lock when quiescent, separate `submit_lock` and `mutation_lock`, per-PR `gh pr create`, lease-checked rewrites, all-level approvals before chain push. | Use `submit --auto`, push unapproved branches or parents, poll merges, run `gh stack sync`. |
| Version handling | Resolve every new exact version before lifecycle scripts; pin aliases; run `node scripts/validate-lockfile-platforms.js`. | Use a version younger than 72h; regenerate lockfile over `node_modules`; downgrade Node. |
| Reviewer | Produce structured findings with evidence. | Approve an unverified plan. |

---

## 22. Contention example

If OSS PR #3932 also deleted a private-only `encodePathSegment()` helper:

```yaml
conflict_class: PRIVATE_DIVERGENT
human_decision_required: true
question: "OSS removes encodePathSegment(); private added it for #PRIVATE-221. Keep private helper or adopt OSS calls?"
```

After the answer, the planner re-plans with the decision as a constraint, the plan reviewer re-reviews, the plan is versioned, and approval binds to the new version. Only then does building resume.

---

## 23. Review disposition

| Review item | Status in v4 |
|---|---|
| B1–B8 | Closed in v3; v4 preserves fixes |
| B9 sandbox/worktree | Closed: standalone clone + bundle handoff, concrete mount table (§2, §9) |
| B10 integration sidecar | Closed design; fallback is Accepted: no host socket, integration `BLOCKED` (§9.2, §17) |
| B11 credentials | Closed: dedicated scoped token, no developer `gh` login reuse (§13) |
| B12 repoint | Closed: `rebase --onto`, all-descendant discovery, all-level approval before chain push, lease, coordinate persistence, child-only diff (§6.3) |
| M16 locks | Closed: run/submit/mutation locks; run lock releases only when quiescent (§10) |
| M17 push/base | Closed: push after approval, explicit `--base`, normal/equal/lease/no-lease branch matrix (§6.2) |
| M18 stack link | Closed: explicit bases authoritative, link optional, verify/correct (§6.2) |
| M19 state topology | Closed: compose service on factory-net, token minting (§2) |
| M20 gateway | Closed: host-only gateway caller (§2, §13) |
| M21 `NO_EFFECTIVE_DIFF` | Closed: terminal/mitigated (§4) |
| M22 MCP transport/auth | Closed; MCP plaintext on isolated bridge is Accepted/Deferred per §27 row 44 (§2, §17) |
| M23 GitHub API | Closed: pagination, ETag, backoff, completeness flags (§6 step 3) |
| M24 commit policy | Closed: preserve landed `main` commits; squash one commit; merge/rebase extraction validated; manual ports one commit (§1, §6.1) |
| M25 retry | Closed: retry action independent of cursor (§4) |
| H1–H10 hardening | Closed, Accepted or Deferred per §27; no open blockers |
| Final review items 1–7 | Closed: policy kernel as Compose service, per-sandbox networks and token direction, registry egress allowlist, self-contained bundles, PR idempotency/label scope, repoint ancestor guard, and consistency edits (§2, §6, §9, §13, §20, §26) |
| Final pass B13/B14 and items 1–6 | Closed: kernel control API on loopback, token injected into container MCP and held by kernel client, per-level rebase target, approval files and audit hash, base SHA binding and assertion, 72h recheck on final diff, verification container location, scratch-clone import/push (§2, §6, §10, §11, §26) |
| Sign-off consistency 1–6 | Closed: sandbox network wording, base SHA descendant/diff-hash rule in both places, capability-scoped token list, `approve_pr` `base_sha`, open-PR check, explicit force-with-lease ref (§2, §6, §20, §26) |
| Verification corrections | Closed: `../mvnw`, repo license workflows, state-machine states, rebase-merge patch-id mapping, signed-SHA order, §17 residuals, §23 status legend, non-squash repoint, split builder/verifier images, cache mounts, pathspec note, `/work` volume term |
| State/approval sequencing | Closed: §6.2 imports the already signed/verified bundle and asserts the approved SHA; `PARENT_CLOSED` from any non-terminal child state; `BLOCKED` releases to `PLANNED` for re-verification |
| Independent sweep R1–R6 | Closed: repoint prepare/sign/verify/approve before any chain push; persisted PR coordinates and mutation intents; all-new-commit signing policy; explicit wait states; lease-based rewrite matrix including PARENT_CLOSED/retry; descendant discovery beyond `prs` (§4, §6, §9, §10, §26) |
| Independent sweep S1–S10 | Closed: open-work retention, executable lockfile command, isolated writable caches, explicit state alternatives, complete rebase mapping, landed-commit policy, CODEOWNERS execution, private remote freshness, bounded-loop exits, quiescent run lock (§2–§4, §6, §8–§11, §14, §26–§27) |
| Additional sweep findings | Closed: named refs for every seed SHA, pre-execution 72h resolution, remapped private-only hunk ranges, toolchain-specific verifier images, no raw-shell bundle command (§2–§3, §7–§9, §11, §20, §26–§27) |

Status legend: Closed = design complete; Accepted = residual risk recorded in §17; Deferred = tracked in §27 for a later phase. The v1 "No unresolved gaps" claim remains withdrawn.

---

## 24. Decisions

| # | Decision | Resolution |
|---|---|---|
| 1 | Private repo history | Small amount of old OSS ancestry plus private-only commits. Last shared OSS SHA in profile; host fetches missing OSS objects. Selective cherry-picks only; no automatic OSS→private `main` merge. |
| 2 | Approval unit | Every PR in the stack reviewed and approved independently. Stack only true dependents. After parent merge, direct child re-pointed to `main` and descendants to their rebased parent. All published levels are re-verified and freshly approved before any chain push. No automatic merge polling. |
| 3 | LLM and data | Private code and diffs may go through the internal gateway to Bedrock. Only host LLM runtime calls gateway; host-side headers; containers get nothing. |
| 4 | Integration tests | Rootless DinD sidecar, no host socket; accepted risk if spike fails. |
| 5 | Factory scope | Reusable factory with repo profiles. |
| 6 | Credentials and commits | Dedicated scoped GitHub token, not developer `gh` login. Preserve landed `main` commits and authors; squash is one commit; manual ports one conventional commit with provenance. Signing follows private branch policy and occurs before verification/approval. |
| 7 | Remote and rewrites | `private_path` is a fetch-only seed source; scratch `origin` is `private_remote`. First publication uses a normal push. Every rewrite uses the recorded explicit lease after approval. A missing lease on a different remote branch stops for a human. |

B9's standalone-clone model supersedes the earlier `private/worktrees/` instruction; v4 records it as an intentional correction.

---

## 25. Repo profile explained

The factory is the fixed engine: discovery, evidence capture, capability DAG, classification, planner/reviewer agents, policy kernel, typed executors, host verification, approvals, PR creation, repoint and UI.

A repo profile is a small YAML file describing one repository: paths, `private_remote`, default branch, last shared OSS SHA, project map and dependency closure, verification commands, commit-signing policy and key reference, protected paths, private capability manifest, ignore rules, PR conventions and LLM gateway reference. Adding a repo means adding a profile and fixtures, not forking the engine.

The profile hash is recorded on every plan and PR. A dry-run mode prints resolved projects and commands before any agent runs. A stale profile is a correctness risk, so profile validation is phase 1.

---

## 26. Spike acceptance criteria

Before engine work starts, execute every check below. All must pass, except item 4 may use the human-accepted `BLOCKED` fallback in §9.2; record that decision and the affected verification gap. Any other failure blocks engine work.

1. Bundle seed with temporary named refs for the private base and every required OSS landed SHA → `git bundle verify` → fresh clone resolves every required SHA (a bare SHA argument is not enough) → container clone → commit → bundle → host import → sign all new commits for `commit_signing=all` (or tip only for explicit `tip`) → verify required signatures and signed final SHA → approve → push from §6.2, with `node_modules` and writable cache copies container-local. Assert scratch `origin` and push URL are the HTTPS `private_remote`, never `/private`. Record bundle size and creation time; decide if a shared read-only bare cache is needed. Seed base for stack children is the parent branch head. §6.2 asserts the imported SHA equals the approved signed final SHA and does not re-sign or re-verify.
2. Approve with `base_sha` bound → import/push from host scratch clone → fetch `origin/<base>` into its remote-tracking ref with the explicit refspec immediately before the assertion → assert it is `base_sha` or a descendant and apply the diff-hash rule; base movement alone does not invalidate, a non-descendant stops → `gh pr create --draft --base ... --body-file ...` → verify bases/drafts; no unapproved push. Exercise the branch matrix: absent → normal push; already equal to the approved SHA → skip push; differs with lease → approved force-with-lease; differs without lease → stop; lease mismatch → stop. Persist the pushed head before PR creation and prove `PR_CREATE_FAILED` resumes without an unknown-branch stop. Request CODEOWNERS users/teams and prove no-match/permission failure enters `AWAITING_DECISION(REVIEWERS)`. Verify the HTTPS remote uses the same host App/PAT credential-helper path as the token spike.
3. For each merge strategy (squash, merge commit, rebase-merge), build a three-level stack with published PRs and with unpublished descendants. Merge parent → discover descendants through `capability_edges` plus checkpoints/artifacts, not only `prs` → assert `merge-base --is-ancestor` where commits exist → rebase/sign/verify all affected levels → persist bases and mutation intents → revoke old approvals. Assert a published `BLOCKED` or `PARENT_CLOSED` child stays on its release path and does not auto-enter approval. Assert no parent or descendant push occurs while any published descendant lacks fresh approval. Assert `run_lock` is released when the chain is quiescent and another run cannot build the gated unpublished descendants. Approve all levels selected for push (or complete intents when none are selected) → re-fetch bases into their remote-tracking refs with explicit refspecs and apply §6.2/§6.3 base rules → push and edit bases bottom-up under one `submit_lock` + `mutation_lock` with explicit `--force-with-lease=refs/heads/<branch>:<recorded_remote_sha>` → child-only diff. Assert every `prs.head_sha`, `recorded_remote_sha`, `base_sha` and `old_base_sha` is updated, then run a second repoint to prove coordinates are not stale. Crash after a parent push and resume from `mutation_intent`; retry a failed base edit in the same approved flow.
4. Rootless DinD TestContainers run with no host socket and no host mounts except the bundle artifact.
5. Dedicated fine-grained token through the HTTPS `private_remote` credential-helper path: private fetch/push works; OSS write and admin fail. The canonical `/private` path is never a push target.
6. State-service admin and policy-kernel control API on `127.0.0.1` for host only, per-sandbox network isolation, kernel name resolution, token injection into container MCP plus same token to kernel client, egress allowlist for npm/Maven/Docker registry, and MCP token authentication.
7. Discovery extraction for all three merge strategies: multi-commit squash produces one landed commit; merge commit with an internal merge preserves non-merge commits only when replay tree equals the landed merge tree; rebase-merge requires complete one-to-one patch-id mapping. Assert landed authors/count, missing/ambiguous mapping never guesses a SHA, and mismatch falls back to one manual port or contention.
8. A young transitive npm version is quarantined before any install/postinstall/test marker runs; a shifted private-only hunk fails closed when remapping is ambiguous; cache copies are writable, isolated by profile/trust domain, and contain no credentials.

---

## 27. Gap register (triage)

Statuses: **Agree/fix** = rule recorded here or already applied; **Defer** = reason given; **Out of scope** = explicit reason. The body of this plan is authoritative. This register is the disposition record and must be updated when the body changes; it does not override the body.

| # | Area | Triage | Rule or reason |
|---|---|---|---|
| 1 | A | Agree/fix | Revert before private PR → capability `CANCELLED(oss_reverted)`; after private PR → new linked revert capability. |
| 2 | A | Defer | One PR = one capability is a user decision. Use DAG soft edges and stacks instead of grouping. |
| 3 | A | Agree/fix | Preserve landed `main` commits: squash → one squash commit; merge commit → non-merge PR commits only when replay tree equals landed merge tree, else manual/contention; rebase-merge → complete one-to-one patch-id/`git cherry` mapping with landed SHAs. Internal merges are not cherry-picked; ambiguous/missing mapping never guesses. |
| 4 | A | Agree/fix | If cursor is not an ancestor of `main`, stop, flag human, require a new cursor. |
| 5 | A | Agree/fix | `EVIDENCE_INCOMPLETE` added to §4; retries next run up to 3 times, then contention; gap verifier treats as gap. |
| 6 | A | Agree/fix | Backfill default 50 PRs/run, oldest-first; configurable in profile. |
| 7 | A | Agree/fix | Conditional requests, secondary-limit backoff, mid-run exhaustion checkpoints and resumes. |
| 8 | B | Agree/fix | Hard edges (must precede) stack; soft edges (shared files) order only; cycles → contention. |
| 9 | B | Agree/fix | Already fixed in §7: `apply --3way --check` is applicability, not presence. |
| 10 | B | Agree/fix | Already fixed in §7: trivial only if ≤10 non-protected lines and 3-way resolves cleanly; else manual. |
| 11 | B | Agree/fix | Already fixed in §7: host intersects final diff hunks with private-capability ranges remapped to the current base; ambiguous moves/renames protect the whole file and raise contention. |
| 12 | B | Agree/fix | Gitignore-style pathspec from repo root, case-sensitive, symlinks resolved. |
| 13 | C | Agree/fix | Builder image: Node 26.13.1, npm 11.20.0, git, `ripgrep`. npm verifier image: Node/npm. Java verifier/sidecar: Java 21 + Maven wrapper. `gh`/`gh-stack`: trusted host/adapter image only. Digests in profile. |
| 14 | C | Agree/fix | Builder gets only fast npm/lint checks; Maven integration and final re-run belong to verifier. |
| 15 | C | Agree/fix | Discard OSS lockfile hunks; resolve with scripts disabled before dependency execution; regenerate per AGENTS.md; `node scripts/validate-lockfile-platforms.js`; 72h recheck on result. |
| 16 | C | Agree/fix | `npm-cache/<profile>/<digest>` and `maven-cache/<profile>/<digest>` host-written read-only seeds; per-capability writable `cache-<cap>` copies; no credentials; no cross-profile/trust-domain sharing. |
| 17 | C | Agree/fix | Host registry proxy holds credentials; containers reach it through the allowlist only. |
| 18 | C | Agree/fix | Explicit registry allowlist: docker.io, quay.io, ghcr.io plus configured mirrors; log redirects. |
| 19 | C | Agree/fix | Already fixed in §9.2: no host socket; integration becomes `BLOCKED` pending human decision. |
| 20 | C | Agree/fix | Force DinD daemon through proxy via network policy; verify in spike. |
| 21 | C | Agree/fix | Defaults: 2 CPU, 4 GB, 512 pids, 30 min; 2 GB `/work`, 500 MB artifacts; profile-configurable. |
| 22 | C | Agree/fix | Reject snapshot/version-range deps unless explicitly approved; require checksums. |
| 23 | D | Agree/fix | If bundle >500 MB, use read-only `bare-cache/<repo>` volume with `--shared`; host-owned writes, read-only builders, no credential-bearing objects. |
| 24 | D | Agree/fix (detect) / Defer (support) | Detect LFS/submodules → contention; no auto-port in this version. |
| 25 | D | Agree/fix | `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_SYSTEM=/dev/null`, explicit `-c` values. |
| 26 | D | Agree/fix | Order: bundle import → host re-sign all new commits for `all`, or tip for explicit `tip` → verify signatures and signed SHA → approval binds signed tip → push. Key stays in host secret store (§6.2, §6.3, §9.1). |
| 27 | D | Agree/fix | Committer `CALM Sync <sync@localhost>`; trailers `Capability-ID`, `OSS-PR`, `OSS-Commit`, `Plan-Version`; landed commits/authors preserved. |
| 28 | E | Agree/fix | Body from profile template with provenance fields; title from sanitized OSS title plus capability id. |
| 29 | E | Agree/fix | Executed in §6.2/§6.3: parse private-base CODEOWNERS for final changed paths; request owners/teams with argv-safe calls and record result; none/failure → `AWAITING_DECISION(REVIEWERS)`. |
| 30 | E | Agree/fix | Per-PR `PR_CREATE_FAILED` state; pushed head recorded before PR creation; retry command reuses lease/branch; no rollback of earlier PRs. |
| 31 | E | Agree/fix | `PARENT_CLOSED` from any pre-merge child state; next-run discovery leaves it blocked; explicit `retry-capability`/human release re-plans to `PLANNED`; existing branch/PR keeps coordinates and uses approved lease rewrite. |
| 32 | E | Agree/fix | Same ancestor guard; direct child targets `origin/main` for all merge strategies; descendants stay on parent. All published levels approve before any chain push; coordinates persist for the next repoint. |
| 33 | E | Agree/fix | Host adapter refreshes installation token before mutation and retries on 401. |
| 34 | E | Agree/fix | `GH_TOKEN` from secret store and empty `GH_CONFIG_DIR`; no developer keyring. |
| 35 | E | Agree/fix | Profile declares protected branch patterns and commit-signing policy; blocked force-push or missing lease → stop and human. |
| 36 | F | Agree/fix (actor) / Out of scope (RBAC) | Record OS user plus entered approver name; four-eyes/RBAC out of scope for local single user. |
| 37 | F | Agree/fix | Approval files carry nonce, expiry and artifact hashes; state service rejects replay and revokes on invalidation; submit revalidates under `mutation_lock`. |
| 38 | F | Agree/fix | Daily audit anchor exported outside the state volume to an append-only host/remote destination, with a local copy under `/state/audit/`; verify at run start. |
| 39 | F | Agree/fix | Filesystem/volume encryption, not SQLCipher; keys in host OS. |
| 40 | F | Agree/fix | Host OS keychain or 0600 file outside repo; host adapter only. |
| 41 | F | Agree/fix (partial) | Registry proxy allows GET/HEAD only and blocks uploads; residual exfiltration risk stays in §17. |
| 42 | F | Agree/fix | Strict instruction hierarchy; evidence quoted as data; schema-only extraction; no tools for summarizers. |
| 43 | F | Agree/fix | MCP JSON schemas, path confinement to `/work`, command allowlist, size/time limits. |
| 44 | F | Defer | Isolated per-sandbox network makes sniffing infeasible; document plaintext as residual risk; mTLS if networks are ever shared. |
| 45 | F | Agree/fix | Verify image digest and cosign signature at start; record in audit. |
| 46 | G | Agree/fix | launchd/systemd unit with restart for the host orchestrator. |
| 47 | G | Agree/fix | `run_lock` keyed by profile id and released only when no runnable work remains; DB scoped by profile; artifacts/caches per repo/trust domain. Unpublished descendants stay gated on mutation intents. |
| 48 | G | Agree/fix | Default max 4 parallel builders; 30 min per-capability budget. |
| 49 | G | Agree/fix | Delete standalone `/work` and writable cache volumes after verify. Keep bundles/artifacts for open approvals, open PRs and non-terminal work; start 7-day retention only after terminal/closed state or observed PR close/merge. Disk quotas apply. |
| 50 | G | Defer | Dashboards and alert thresholds are rollout work after the core loop; metrics are named in §13. |
| 51 | G | Agree/fix | Factory version and profile schema version recorded in migration table. |
| 52 | G | Agree/fix | Runbook written in phase 7 with the §13 topics. |
| 53 | H | Agree/fix | Already fixed: ignore paths are `calm-hub-extensions/c4/**` and `ea-layers/**`. |
| 54 | H | Agree/fix | Already fixed: dependency scans from `license-scanning-node.yml` and `license-scanning-maven.yml`; preserve LICENSE/LICENSE.spdx/NOTICE; no SPDX-per-file rule. |
| 55 | H | Agree/fix | Already fixed: `../mvnw -P integration verify` from `calm-hub` (root wrapper in image). |
| 56 | H | Agree/fix | Already fixed: profile scope is explicit; supports all root workspaces when added. |
| 57 | H | Agree/fix | Already fixed: per-workspace `npm test --workspace <name> -- --coverage`. |
| 58 | H | Agree/fix | Already fixed: `security-insights.yml` human-owned; factory flags but never edits. |
| 59 | I | Agree/fix | Status line updated to v4.1 with §27 pointer. |
| 60 | I | Agree/fix | §16 coverage row no longer claims no gaps. |
| 61 | I | Agree/fix | §23 legend distinguishes Closed, Accepted and Deferred. |
| 62 | J | Agree/fix | Seed bundles use named refs for the base and every required OSS landed SHA. A bare SHA can be omitted; a fresh clone must resolve every required SHA (§9.1, §20, §26). |
| 63 | J | Agree/fix | Resolve direct/transitive versions with scripts disabled before any install/build/test; young versions stop before dependency code executes. Final-diff 72h recheck remains (§8, §11, §14, §26). |
| 64 | J | Agree/fix | Private-only hunk ranges are remapped to the current private base; ambiguous moves/renames fail closed to whole-file protection (§3, §7). |
| 65 | J | Agree/fix | Repoint covers all non-terminal descendants through `capability_edges`, checkpoints and artifacts. Publication comes from `prs`/branch existence, not state name. `BLOCKED` and `PARENT_CLOSED` require explicit human release; next-run discovery only detects/leaves `PARENT_CLOSED` blocked (§4, §6.1, §6.3). |
| 66 | J | Agree/fix | Chain repoint prepares/fences/signs/verifies all levels, collects all published approvals, then pushes bottom-up under one mutation lock. Mutation intents persist coordinates and crash recovery; run lock releases when quiescent (§6.3, §10, §26). |
| 67 | J | Agree/fix | HTTPS `private_remote` is scratch origin; `private_path` is fetch-only seed source. Fetch before base assertion. Push matrix: absent normal, equal skip, differs with lease force-with-lease, differs without lease human. Pushed head is durable before PR creation (§3, §6.2, §26). |
| 68 | J | Agree/fix | Toolchain-specific verifier images: Node/npm for npm verification, Java/Maven for sidecar; `gh`/`gh-stack` only in the trusted host/adapter image (§11, §27 row 13). |
| 69 | J | Agree/fix | `AWAITING_APPROVAL` and `AWAITING_DECISION` are explicit states. `CONTENTION` is a wait reason; `BLOCKED` and `PARENT_CLOSED` stay distinct states. Published `AWAITING_DECISION` can take a repoint approval and return to its recorded wait. Plan/build loop exhaustion has terminal exits (§4, §6.1, §6.3). |
