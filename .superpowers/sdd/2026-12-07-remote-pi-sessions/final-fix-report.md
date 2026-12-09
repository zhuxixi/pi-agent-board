# Issue #314 final review fixes

| Finding | Change | Regression coverage |
| --- | --- | --- |
| 1. Stop and Attach | The executor publishes the active run and matching host activity and liveness. The client projects these independently of transport freshness. Dashboard Stop sends the selected row’s run ID, and a live PTY attaches directly. | `remote-worker.integration.test.mjs` drives `DashboardComponent` over the real backend, mTLS API and executor queue. Ctrl+s produces a keyed `abort_requested` receipt for the displayed run, and `l` returns `stopFirst: false`. |
| 2. Start deadline | The deadline survives `input` and `before_agent_start`. The first accepted `agent_start` clears it. | `remote-hosted-control.integration.test.mjs` fires the injected clock after `before_agent_start`, verifies `outcome_unknown`, and verifies that a late start cannot revive the binding. |
| 3. Settlement readiness | Ordered settlement requires both an idle Pi context and zero pending messages. Failure keeps the original quarantined binding and emits only an unknown outcome. | The hosted suite uses an injected context that stays non-idle at settlement, checks for no terminal observation, and verifies a later submission is refused. The pending-message regression also passes. |
| 4. SSE size and replay | The executor commits private FIFO state, keyed raw evidence and the corresponding public cursor in one SQLite transaction. Public snapshots contain the latest observation summary, bounded previews and the last 16 compact queue entries, alongside the current active run and exact queued count. Executor replay returns up to 32 records per poll. Legacy snapshots are projected on read and their evidence is moved into the private store on a queue write. | The worker HTTPS suite commits a 300 KiB assistant observation, confirms the original text is in the durable store, and verifies a fresh SSE snapshot, later live update and ordered replay of both cursors. The store suite verifies contiguous replay across pages. FIFO, archive restart and the inherited-socket composition also pass. The opt-in A10 harness now queries raw evidence in executor SQLite. |
| 5. Receipt reconciliation | Immediate responses and operation lookup share a state mapping. `claimed` and `submitted` stay pending, `settled` clears the pending receipt as observed completion, and `interrupted` is terminal. A worker-interrupted session projects an explicit Interrupted summary. | `dashboard-remote.test.mjs` returns full production-shaped receipts for a queued operation and a lost acknowledgement. It checks lookup transitions, immediate outcomes, durable prompt scrubbing and zero retries of acknowledged prompts. |
| 6. Archive history | The client refreshes the authorized catalog with `includeArchived=true`. Archived sessions project to Done. Dashboard transcript reads use the authenticated remote transcript endpoint. | The worker Dashboard integration archives by keyboard, verifies checkout release after host exit, starts a fresh backend/cache, rediscovers the Done row and renders the saved transcript with `v`. |

## Commands and results

Node v22.23.4 and npm 10.9.9.

```sh
node --experimental-transform-types --test --test-name-pattern='before_agent_start without|remains non-idle' test/remote-hosted-control.integration.test.mjs
```

Before the fixes, both targeted tests failed. The stalled start remained `submitted`, and the non-idle settlement lost its run binding. Both passed in the final focused run.

```sh
node --experimental-transform-types --test --test-concurrency=1 test/dashboard-remote.test.mjs test/dashboard-tui-modes.test.mjs test/remote-hosted-control.integration.test.mjs test/remote-worker.integration.test.mjs test/remote-request-store.test.mjs test/remote-progress.integration.test.mjs test/remote-transport.integration.test.mjs test/remote-executor.integration.test.mjs test/remote-attach-relay.integration.test.mjs
```

```text
# tests 112
# suites 0
# pass 112
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 50623.801422
```

```sh
npm run typecheck
git diff --check
```

`tsc --noEmit` exited 0. `git diff --check` exited 0 without output.

The dispatch used focused suites. Real Pi 1.8.0 A10 and the two-machine U01–U04 pilot checks remain pending. The ledger records the prior full `npm run verify` timeout.
