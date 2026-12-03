# CALM Sync Factory — orchestration skeleton

Phase-1/2 implementation of the OSS → private capability sync factory. Discovery, multi-agent review and planning, deterministic classification, local build, host verification and the approval gate run end to end. Remote writes and real gateway calls are off by default.

## What runs today

- `npm test` — 36 tests, including a full pipeline test on a temporary git fixture that reaches `AWAITING_APPROVAL` with a persisted commit bundle and a valid audit chain.
- `npm run check` — validates the profile, roles and placeholder LLM config; prints the hashes recorded on each run.
- `node src/cli.js run --offline` — runs the pipeline with deterministic fixture agent responses. `--limit N` caps capabilities per run (default 3). Without `--offline`, the real gateway client is used and needs real config.
- `node src/cli.js status`, `approve <cap>`, `submit-approved <cap>`, `repoint <cap>`, `retry-capability <cap>` — durable wait, approval, dry-run push/PR plans, repoint plans and explicit retry. Mutating commands refuse to touch a remote without `--apply`.
- `npm run spike:bundle` — real git spike: named refs → bundle → verify → fresh clone resolves every required SHA, and omits an unnamed SHA.
- `npm run spike:dind` — prints the rootless DinD sidecar command; `--apply` starts it.
- `docker compose up` — state-service and policy kernel on `127.0.0.1`, plus the DinD sidecar on `factory-net`.

## Pipeline

`DISCOVERED` → discovery review (LLM, schema-only) → DAG (hard edges stack true dependents, soft edges order only) → planner hints → plan → plan review (bounded two reject cycles) → deterministic conflict ladder → build → host verification + private-hunk check → `AWAITING_APPROVAL`.

The LLM roles are in `roles/*.json` and `prompts/*.md`. All declare `tools: []`; the policy kernel validates tool calls, paths, commands and protected paths. Reviewers get no file-write tools. Agent config and prompts are hashed at run start; edits during a run are rejected.

The conflict ladder uses patch-id/`git cherry`, a clean cherry-pick test, a ≤10-line trivial rule, and protected-path/hunk overlap → `PRIVATE_DIVERGENT` contention. `ALREADY_PRESENT` is terminal. Ambiguous private-hunk mappings fail closed.

## Configure the LLM connection

Edit `config/profile.example.json` (or copy it and pass `--profile <path>`):

- `llm.gateway` and `llm.headers` are `${ENV_VAR}` references. Set `CALM_SYNC_GATEWAY_URL` and `CALM_SYNC_GATEWAY_AUTH` on the host; values are never written to the profile, the snapshot or a container.
- `llm.model` is the gateway model ID (`REPLACE_WITH_GATEWAY_MODEL_ID`). A role's `modelRef: "default"` uses it; an explicit `modelRef` overrides it.
- `llm.protocol` is `openai-chat` (JSON-object response, no `tools` field). `src/llm/gateway-client.js` is the only gateway caller.
- `data_governance.capture_prompts` is `false`: only hashes, model and token usage are returned.

## Development assumptions (replace before production)

- `oss_path` and `private_path` both point at `../architecture-as-code`. This fixture has no private-only commits, so the private-manifest file is empty.
- `discovery_ref` defaults to `HEAD`; the pipeline test uses a feature ref so the landed commit is not already in the base.
- `commit_signing` is `none` for the fixture. Production must take it from private branch protection and set `signing_key_ref`; the signer already supports `all` and `tip` and fails closed without a key.
- `private_remote` is a placeholder HTTPS URL. No code pushes to it. `submit-approved` and `repoint` print argv plans and refuse `--apply`.
- Remote writes additionally require `CALM_SYNC_ALLOW_REMOTE_WRITE=1` and a scoped `GH_TOKEN`; the developer's `gh` login is never used.
- Builder, verifier, state-service, policy-kernel and DinD images are placeholders. The builder command sets `--read-only`, `--cap-drop ALL`, `no-new-privileges` and a per-capability network, and rejects host-socket mounts. The DinD sidecar still uses `--privileged`; §26 spike 4 must be run for real before engine work and record the remaining privilege.

## Still outside this implementation

- The UI (§12) and its approval queue.
- Real gateway calls, real private repo, scoped token, signing key and `private_remote` credentials.
- Actual remote push, `gh pr create`, `gh stack link`, base edits and force-push leases; these are dry-run argv plans with transition and approval guards.
- The plan's base-movement/diff-hash rule is still unresolved: recomputing `git diff <base_sha>..<final_sha>` cannot change. Implement it against the new base before enabling submit.
- §26 spikes 2, 3, 5, 6 and 8 still need their real external fixtures. Spikes 1, 4 (command) and 7 (pipeline fixture) are exercised locally.
