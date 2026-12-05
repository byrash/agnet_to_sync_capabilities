# CALM Sync Factory — operations runbook

## Start and stop

```bash
npm run start:docker   # build UI, start Compose services, run one orchestrator pass
docker compose ps      # state-service, policy-kernel, llm-gateway, ui-api must be Up
docker compose down    # stop; state-data volume keeps SQLite and artifacts
```

The orchestrator container is `--rm`; it exits after the run. All durable state is `/app/.state/state.sqlite` in the `state-data` volume. UI token is `.state/ui-token` (0600). Nothing polls merges after shutdown.

## Health checks

- `GET http://127.0.0.1:5179/api/health`, `/api/status`, `/api/alerts`, `/api/observability`.
- Audit chain must be valid; alerts flag stuck locks, ageing quarantine, long approval waits and gap states.
- Traces are recorded in SQLite (`events`, `agent_calls`) and shown in the UI. If `observability.otlpEndpoint` is set, spans are exported to `<endpoint>/v1/traces` (OTLP/HTTP JSON); export failures are logged as error spans and never fail a run.

## Common incidents

| Symptom | Action |
|---|---|
| Stuck run / stale `run_lock` | Check `/api/alerts`; verify the owning orchestrator is alive. Locks have heartbeat/expiry; an expired owner is taken over automatically. Delete the lock file under `.state/locks/` only after confirming no process is running. |
| Orphan builder container | `docker ps --filter name=exec-`; inspect, then `docker rm -f`. Builders are `--rm` and ephemeral; do not mount the host socket. |
| gh-stack divergence | Explicit PR bases, labels and branch prefix are authoritative; stack metadata is optional. Re-verify bases with `gh pr view --json baseRefName` and correct with the approved base-edit flow. |
| Out-of-order merge | Agents never repair. Mark descendants `PARENT_CLOSED` on the next run check, then use explicit `retry-capability`/UI release to re-plan against current `main`. |
| Partial chain rewrite | Inspect `mutation_intents` in SQLite. If remote head equals intended new SHA, continue base edits; if it still equals old SHA, retry the approved push with the recorded lease; anything else stops for a human. |
| Unknown branch lease | Never adopt or overwrite. `submit-approved` stops; resolve the remote branch manually, then re-approve. |
| Token rotation | Update `CALM_SYNC_LLM_TOKEN` (internal gateway), `CALM_SYNC_GATEWAY_AUTH` (upstream headers) and `GH_TOKEN` as host env/secrets. Remote writes also need `CALM_SYNC_ALLOW_REMOTE_WRITE=1`. Do not put tokens in the profile. |
| Quarantine ageing | Due `QUARANTINED` rows are released to `PLANNED` at run start. Note the 72h evaluator is not yet wired into version collection (STATUS_AND_PENDING P1-1), so rows only reach quarantine if set manually/by future wiring; never install or test code for a young version. |
| DB restore | `StateStore.backup(path)` uses `VACUUM INTO`. Stop writers, restore the file into the `state-data` volume, restart Compose, and check `/api/status` (`auditValid: true`) plus `schema_version`. |
| Gateway outage | The internal gateway retries 429/5xx; a prolonged outage fails agent calls and currently aborts the run (per-capability containment is pending, STATUS_AND_PENDING P1-6). Check `GET /health` on `llm-gateway`, upstream URL/headers, fix, and re-run — persisted states resume. |

## Security notes

- Encryption at rest is delegated to the host filesystem/volume (plan §27 row 39); keys stay in the host OS, not in the repo or containers.
- Containers never receive upstream gateway credentials, GitHub credentials, or signing keys. Signing happens on the host before verification and approval.
- The `policy-kernel` and `state-service` admin endpoints are loopback-only; sandboxes use per-capability networks and tokens.

## External spikes still to run before production

`npm run spike:bundle` and `npm run spike:mcp` run locally. Spikes 2 (remote push/PR matrix) and 3 (chain repoint) have fixture coverage in `test/submit.test.js` and `test/repoint-rewrite.test.js`; spike 5 is presence/format checks (`spike:token`, fails until all inputs exist), spike 6 is Compose string checks plus MCP/kernel tests, and spike 8 is unit tests only (`test/quarantine.test.js`, `test/verifier.test.js`). All must be re-run against real credentials and infrastructure before enabling remote writes — see `docs/STATUS_AND_PENDING.md` §3.
