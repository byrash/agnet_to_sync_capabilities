# CALM Sync Factory

OSS → private capability sync with a multi-agent orchestration engine, a loopback UI and a SQLite coordination state service. This is a working local implementation; remote writes are gated and several plan sections are still pending — see `docs/STATUS_AND_PENDING.md` for the detailed, audited register (the signed-off plan itself is `docs/PLAN_v4.1.md`).

## Start everything in Docker

```bash
npm run start:docker    # builds the UI, starts all Compose services, runs one orchestrator pass
```

`state-service`, `policy-kernel`, `llm-gateway` and `ui-api` stay up; the `orchestrator` container is `--rm`, so it disappears when the run finishes. SQLite lives in the `state-data` volume, so the next run skips already-processed capabilities, re-evaluates quarantine, resumes interrupted builds and checks previously created PRs at run start. No DinD container is used.

For local development without Compose:

```bash
npm install
npm run start          # builds the React UI, then starts the Express API on http://127.0.0.1:5179
```

The API writes a random per-run token to `.state/ui-token`, injects it into the served page with a CSP nonce, and requires it as `Authorization: Bearer <token>` plus `X-CSRF-Token` on mutations. Origin is restricted to loopback and CORS is disabled. The UI edits `.state/profile.json`; the checked-in `config/profile.example.json` stays untouched.

Other commands:

```bash
npm test               # 89 tests, including full pipelines and the API
npm run check          # validate profile, roles and LLM config
npm run spike:bundle   # real git named-ref bundle → verify → fresh clone
npm run spike:mcp      # bearer-token MCP tool server boundary
node src/cli.js run --offline --limit 1
docker compose up      # state-service and policy kernel on 127.0.0.1 (no DinD)
```

## What the UI does

Screens: run dashboard and history; config editor (repos, Bedrock proxy, custom headers, signing policy); capabilities with evidence/build/plan artifacts; capability DAG and stack graph; decision queue; durable approval queue; chain repoint plan; agent registry; **SQLite message channel**; **Observability** (traces, agent calls, alerts, build logs); append-only audit log.

The run button executes the pipeline:

`DISCOVERED` → discovery review → DAG → planner hints → plan → plan review (bounded two reject cycles) → deterministic conflict ladder → build → host verification and private-hunk check → `AWAITING_APPROVAL`.

Human gates in the UI: decide/re-plan, approval, submit preview/apply, repoint prepare/preview/apply, retry/release.

## Multi-agent coordination

All roles are in `roles/*.json` + `prompts/*.md`: `evidence-summarizer`, `discovery-reviewer`, `planner-hints`, `plan-reviewer`, `clarification`. Every role declares `tools: []`; the policy kernel validates tool calls, paths, commands, protected paths and branches. Roles and prompts are hashed at run start; mid-run edits are rejected.

Agents coordinate through the state service's `messages` table (`src/state/messages.js`): each role receives messages addressed to it as untrusted data and posts its structured output back to the orchestrator with a hash. The UI shows the channel and the `agent_registry` (role → config hash, model ref, tools). The state-service HTTP API exposes `GET/POST /messages` and `GET /agents` with role-scoped tokens.

## Storage and trust boundary

- SQLite (`node:sqlite`) with forward-only schema versions, WAL, hashed audit chain, `VACUUM INTO` backup and a tested restore path. Git + artifacts remain the rebuildable source of truth.
- Builder mode `local` uses a host scratch clone. Mode `typed` (`profile.build.mode = "typed"`) routes work through the validated tools on the host. Mode `container` starts one ephemeral non-root builder container per capability on an internal sandbox network (no egress, no host socket, no credentials), drives it only through the policy kernel (`POST /execute` on loopback), and lets the container itself clone the seed, apply each landed patch, commit with landed author/message/trailers and bundle; the trusted host then imports, signs and verifies that bundle. The seed is built in a scratch clone so neither checkout is ever written to, and a distinct private base is preserved via a combined seed mirror (private base plus fetched OSS objects).
- `run_lock`, `submit_lock` and `mutation_lock` have owner, heartbeat, expiry and takeover.
- Signed-tip approval binding (hash covers expiry/actor/kind) and Docker argv plans that reject host-socket mounts are implemented. The 72-hour rule exists as a tested evaluator (`src/version/quarantine.js`) but is **not yet wired** into version collection/resolution (STATUS_AND_PENDING P1-1).
- **No DinD.** There are no TestContainers in the target integration tests, so the sidecar was removed; host Docker remains the only daemon used by the orchestrator.

## Internal LLM gateway

Agents never know the upstream provider details. They call the internal gateway on `factory-net`:

- `POST /v1/chat/completions` — OpenAI-compatible; requires `Authorization: Bearer <CALM_SYNC_LLM_TOKEN>`.
- The gateway forwards to `CALM_SYNC_GATEWAY_URL` (your Bedrock proxy) using host-only `CALM_SYNC_GATEWAY_AUTH` / `CALM_SYNC_UPSTREAM_HEADERS_JSON`. It retries 429/5xx and writes every call to SQLite with role, capability, token usage, request/response hashes, timing and redacted prompts.
- `GET /health`, `GET /metrics` — health and call/token totals.

`src/gateway/server.js` is the only component holding upstream credentials. A mature OSS gateway (LiteLLM, One-API, etc.) can be placed at `CALM_SYNC_GATEWAY_URL` if you prefer; the internal gateway and agent-facing contract stay unchanged.

## Observability

The UI's **Observability** tab shows a trace timeline (OTel-shaped `traceId`/`spanId`/capability spans), agent calls with model/tokens/timing, budget totals and audit status. `GET /api/events`, `/api/calls` and `/api/observability` expose the same data.

Prompt/response payload capture is **off by default** at both layers: the agent layer follows `data_governance.capture_prompts: false` in the profile, and the gateway service only stores payloads when `CALM_SYNC_CAPTURE_PROMPTS=1`. Captured text is redacted before storage. Hashes, model, tokens and timings are always recorded. (Known duplicate: gateway-service and agent-layer call rows are separate records for one call — STATUS_AND_PENDING P1-6.)

Build and verification logs are written per capability to `.state/artifacts/<cap>/` (`plan.md`, `evidence.json`, `builds.json`, `logs.txt`, `commit.bundle`; command output is truncated to 4000 chars per command) and surfaced through `/api/artifacts/:id/:file` and the UI's Capabilities and Observability screens. All of this lives in the shared `state-data` volume, so it survives container restarts.

Set `observability.otlpEndpoint` to export spans to `<endpoint>/v1/traces` as OTLP/HTTP JSON at the end of a run; export failures are recorded as error spans and never fail the run. `GET /api/alerts` flags stuck locks, ageing quarantine, long approval waits and gap states. See `docs/RUNBOOK.md` for incidents, security notes and the external spikes still to run against real infrastructure.

## Configure the LLM provider

`config/profile.example.json` (or the UI config editor) uses `${ENV_VAR}` references:

- `llm.gateway` — defaults to `http://llm-gateway:8090/v1/chat/completions` (the internal gateway above).
- `llm.headers.authorization` — `${CALM_SYNC_LLM_TOKEN}` (the internal token).
- `llm.model` — the gateway model ID; a role's `modelRef` overrides it.
- `llm.protocol` — `openai-chat` with JSON-object output, no `tools` field.

The token is **supplied** (env var or the UI's provider-token field, sent as `X-Provider-Token` for one run). It is never read from a Claude config file, written to the profile, persisted, or hashed into the fingerprint. Literal secrets in config fields are rejected; only `${ENV_VAR}` references are accepted. `src/llm/gateway-client.js` is the sole agent-side gateway caller.

## Discovery sources

`discovery.source` is `git` by default (local `git rev-list`, as in the fixture). Set it to `github` with `discovery.repo: "owner/name"` to enumerate merged PRs through the GitHub REST API with `per_page=100` Link pagination, `If-None-Match`/ETag conditional requests and secondary-limit backoff. Raw pull, commit, comment, review and review-comment snapshots carry URL, fetch time, ETag, hash and completeness flags; they are treated as data only.

Landed-commit extraction follows §6.1: squash → one landed commit; merge commit → only non-merge PR commits, replayed onto the first parent and accepted only when the replay tree equals the landed merge tree; rebase-merge → complete one-to-one patch-id mapping against the first-parent range. Internal merges, tree mismatches, missing objects and ambiguous mappings fail closed to `EVIDENCE_INCOMPLETE`/contention instead of guessing a SHA. Multi-commit landings are cherry-picked in order and recorded in the `OSS-Commit` trailer.

## Still outside this implementation

- Remote writes are implemented but gated: `submit-approved --apply` / the UI's "Apply push + PR" imports the signed bundle, asserts the approved SHA, fetches the base, enforces the absent/equal/lease/no-lease push matrix, pushes with `--force-with-lease`, records coordinates before PR creation and creates or reuses a draft PR. `prepare-repoint` rebases, re-signs and re-verifies every published descendant and stages fresh approvals; `repoint --apply` then pushes rewritten branches with recorded leases and edits PR bases bottom-up. Both require `CALM_SYNC_ALLOW_REMOTE_WRITE=1` and a scoped `GH_TOKEN`; dry-run is the default. CODEOWNERS routing reads the private base (or `pr.codeownersPath`), uses last-matching-pattern semantics for users and teams, and requests reviewers with argv-safe `gh pr edit --add-reviewer`; no match or a permission failure enters `AWAITING_DECISION(REVIEWERS)` with `returnState=PR_CREATED`. `gh stack link` is implemented but optional (`pr.stackLink`, default false). Tests use a local bare repo and a fake `gh`.
- GitHub discovery is implemented with pagination, ETag, completeness flags and all three merge strategies; backfill is capped by `discovery.since` rather than the older fixed-50 default. Missing OSS objects from a fork still require the host to fetch them before extraction.
- Container mode must run from the trusted host orchestrator/CLI with Docker access and the Compose policy kernel running (`CALM_SYNC_KERNEL_TOKEN` matching the kernel). The Compose `orchestrator` container intentionally has no Docker socket, so it cannot spawn sibling builders; use `local`/`typed` modes inside Compose or the host CLI for `container` mode. Verification still runs on the trusted host.
- Real private repo, scoped GitHub token and signing key. Current fixtures use `../architecture-as-code` for both OSS and private paths and `commit_signing: none`.
- Remaining §13 hardening: external audit anchoring and filesystem/volume encryption are host-infrastructure tasks; OTLP export, alerts and the runbook are implemented. Spikes 2/3 have local fixture coverage via `npm run spike:remote` / `spike:repoint`; `spike:topology` is Compose string checks and `spike:version` runs unit tests only. Spikes 2/3/5/6/8 must still be re-run against real credentials and infrastructure. Full detail: `docs/STATUS_AND_PENDING.md`.
