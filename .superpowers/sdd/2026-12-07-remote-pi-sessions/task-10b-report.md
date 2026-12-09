# Task 10B — systemd executor handoff and attach proxy

## Ownership and implementation

`runner/remote-api.mjs` starts the existing mTLS API from the worker JSON. Production opens the API database and TLS files. The Board root is an input to reservation path planning. The injectable `runRemoteApi` still supports the in-process fixtures. Startup waits for generation and worker identity agreement and for archive-first recovery. A production timer repeats recovery every 700 ms by default. One FIFO coordinator serializes recovery with create, follow-up, stop and archive admissions.

`runner/remote-executor.mjs` owns the Board service, workspace provisioning, runner/Pi processes, executor progress store and receipt journal. The executor database holds both its progress tables and the journal, with independent handles. The executor adopts systemd descriptor 3 using `net.Server.listen({ fd })`. It checks `LISTEN_PID`, `LISTEN_FDS`, the listening Unix stream and its configured path, and close-on-exec before spawning. The executor checks mode `0600`. The API checks mode `0600` and ownership by its effective UID before dialing. Activation variables and the worker JSON are removed from the executor's child environment. Both entry points are guarded against execution on import.

For attach, the API checks the peer certificate, workspace grant, session admission and archive status. It opens `executor.openAttachChannel(sessionId, hostInstanceId)` using the host ID from the executor catalog. The executor rechecks worker/view ownership, active host binding and live process identity. The existing terminal frame relay runs against the executor-local PTY. Its stream and close status traverse the internal channel and the existing public WebSocket. No PTY socket path crosses the interface. Graceful close flushes detach. Archive fencing closes open channels with `4001` before requesting local host shutdown. Reservation release follows the executor's verified exit evidence.

## Handoff method map

| Adapter methods | Handoff responsibility |
|---|---|
| `checkGeneration` | Require matching generation and effective worker ID. Both identities accompany every request. |
| `enqueueOperation(operation, pending)` | Transfer admitted operations with their original IDs. Create includes the original reservation and uses existing reserved-view launch. |
| `prepareOperation`, `observations` | Return target preparation for follow-up/stop and keyed receipt evidence. |
| `recoverOperations` | Transfer API pending operations and archive exclusions. Return executor observations, including durable evidence on recovery errors. |
| `prepareArchive`, `beginArchive`, `reconcileArchive`, `archiveEvidence` | Prepare, fence, close attach, request host stop and supply verified exit evidence. |
| `publishArchiveTerminal` | Publish the idempotent archived event after API ledger completion. |
| `listSessions`, `readTranscript` | Read executor catalog and transcript. Catalog carries host instance IDs and omits local paths. |
| `getSessionSnapshot`, `readEventsAfter` | Read current progress and replay by cursor. The executor remains the event source. |
| `openAttachChannel` | Switch the connection to terminal data and close messages after executor authorization. |

Ordinary calls use a single request/reply on a Unix connection. The explicit method allowlist checks argument shape. The socket never exposes the stores or a general invocation endpoint. HTTPS retains its existing routes, public frame format and SSE cursor behavior.

## Worker JSON schema

`AGENT_BOARD_REMOTE_WORKER_CONFIG` contains the JSON object itself. The same generation and effective worker ID are required in both service environments.

| Key | Value |
|---|---|
| `generation` | Required bounded string, persisted and checked in both databases. |
| `workerId` | Optional bounded string, defaults to `generation`. |
| `boardRoot`, `apiDatabasePath`, `executorDatabasePath`, `executorSocketPath` | Required absolute paths. The database pathnames must differ. |
| `workspaces` | Array of registered entries with `id`, absolute `baseCheckout`, `defaultBranch` and optional `maxWriters` (1–3, default 3). |
| `api` | `host` string and `port` integer (0–65535, with 0 for ephemeral binding). |
| `tls` | Absolute `caPath`, `certPath` and `keyPath`. The API reads their contents. Startup diagnostics use stable codes. |
| `grants` | Array of `certificateFingerprint` (SHA-256 hex), `principalId` and `workspaceIds` referencing registered workspaces. The API reconciles configured grants on startup. |
| `piCommand` | Optional executable name or path, defaults to `pi` on the executor service PATH. |
| `recoveryIntervalMs` | Optional positive integer, defaults to 700. |

## Files

- `runner/remote-api.mjs`, `runner/remote-executor.mjs` — guarded process composition and recovery lifecycle.
- `src/remote/worker-config.mjs`, `src/remote/executor-handoff.mjs`, `src/remote/workspace-registry.mjs` — configuration, inherited Unix listener, and bounded typed handoff.
- `src/remote/admission-service.mjs`, `src/remote/http-api.mjs`, `src/remote/executor-adapter.mjs`, `src/remote/attach-relay.mjs` — async API-facing adapter reads, archive reconciliation, and PTY channel relay.
- `test/remote-executor.integration.test.mjs`, `test/remote-workspace-registry.test.mjs`, `test-support/remote-executor-pi.mjs`, `test-support/remote-executor-attach-scenario.ts` — real descriptor handoff and targeted fixture support.

## RED / GREEN

- RED — the initial guarded-entry test failed against the previous API runner because running it with no worker config exited 0. The executor entry did not yet exist.
- GREEN — `node --test test/remote-executor.integration.test.mjs test/remote-worker.integration.test.mjs test/remote-progress.integration.test.mjs test/remote-attach-relay.integration.test.mjs && npm run typecheck` passed (44 tests).
- Related regressions — transport, hosted control, request store, protocol contract, workspace registry and remote dashboard passed together (72 tests). `npm run pack:dry` passed.
- The two-process fixture uses `systemd-socket-activate`, the production CLIs, node-pty and a fake Pi executable that installs the real hosted control bridge. It verifies reserved-view launch, original IDs on duplicate create, two unattended FIFO settlement cycles, stale and targeted stop, detach acknowledgement, cursor resume after API restart in a real `PtyAttachComponent`, archive `4001`, verified runner/Pi exit, reservation reuse and snapshot/replay through the client. It verifies the systemd listener inode and activation environment are absent from runner and Pi. Additional tests cover a waiting mutation during recovery, activation refusal, database and peer identity disagreement, wrong socket mode/owner and the allowlist.

## Self-review and concerns

- Reviewed socket teardown, detach flush, archive fencing before host exit, startup refusal, and ownership of all durable writes. The integration fixture tracks its children, sockets and retained runner/Pi identities for teardown. No test worker processes remained after validation.
- Full `npm run verify` did not pass. The first run inherited a two-hour warm-host TTL override and hung after warm-host test failures. With that override removed, the perf gate and process suite passed (688 passing, 2 skipped). The full unit run had one remote-dashboard timing failure in the fake-server generation-invalidation assertion (expected `recovery_required`, observed `queued`). That test passed in isolation and in the 72-test related run. The top-level verify chain did not reach coverage.
- The production handoff uses Linux `/proc` for descriptor validation and bounds JSONL messages to 16 MiB. Large aggregate histories or handoffs that exceed that bound return `executor_message_limit`. The focused tests use the deterministic fake Pi executable. Separate service identities/cgroups, installed real-Pi validation, the systemd units, bundle manifest and runbook belong to 10C.

## Fix round 1 — recovery completion gates admission

- `src/remote/executor-handoff.mjs` keeps each recovery RPC pending after connecting until the executor replies. The production 60-second deadline still bounds connection setup for recovery and the full request for ordinary calls. `callTimeoutMs` is injectable for tests. The policy covers `archiveEvidence`, `prepareArchive`, `beginArchive`, `reconcileArchive`, `publishArchiveTerminal`, and `recoverOperations`. Transport loss after connection without a valid reply yields HTTP-compatible `503 outcome_unknown`.
- The same six methods share a FIFO on the executor. A running method holds its place through adapter completion, including if its caller disconnects. A queued invocation whose socket was destroyed before execution can be skipped. Startup reconciliation by a replacement API therefore waits for the old executor invocation to settle.
- `runner/remote-api.mjs` latches an unresolved recovery failure before scheduling another admission task. Pending and subsequent mutations fail with `503 outcome_unknown` and recurring recovery stops. A replacement API uses the existing archive-first startup gate to reconcile before serving. `src/remote/worker-config.mjs` reports the stable `outcome_unknown` code if startup itself loses a recovery reply.
- `test/remote-executor.integration.test.mjs` adds two regressions using the production JSONL client and server on a real Unix socket with an HTTPS mutation queued behind a gate inside the executor. The timeout case holds the gate for twice the injected 200 ms deadline and admits the mutation only after the executor replies. The disconnect case observes `503 outcome_unknown`, no new admission or blind retry, and a replacement API whose startup waits for old executor work. The real adapter and PTY runner deliver the recovered prompt once and preserve the original checkout reservation across both passes.

### Commands and outputs

- RED — `node --test --test-name-pattern='the admission FIFO' test/remote-executor.integration.test.mjs` with the timeout made injectable and the old behavior still in place: 0 passed, 2 failed. The executor saw six recovery invocations in the deadline case and ten in the disconnect case while the original pass was still held. Both expected two invocations total, including startup.
- GREEN — `node --test --test-name-pattern='the admission FIFO|lost recovery replies' test/remote-executor.integration.test.mjs`: 2 passed, 0 failed, including the replacement API ordering check.
- GREEN — `node --test test/remote-executor.integration.test.mjs test/remote-worker.integration.test.mjs test/remote-progress.integration.test.mjs test/remote-attach-relay.integration.test.mjs && npm run typecheck`: 46 passed, 0 failed, 0 skipped. `tsc --noEmit` exited successfully.
- `env -u AGENT_BOARD_WARM_HOST_TTL_MS timeout 65s npm run verify`: typecheck and all three perf tests passed. The unit phase reported 1,607 passed, 0 failed, 7 skipped. The time limit ended the run during the serial process phase before coverage and packaging.
- `git diff --check`: clean.

An executor invocation that never settles can keep startup or admission waiting indefinitely. With a lost reply, the serving API remains blocked until a replacement API completes reconciliation. The JSONL bad-request and attach close-code test Minors are deferred.
