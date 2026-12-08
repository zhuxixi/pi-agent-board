# Task 7 — HTTPS API, mTLS authorization, SSE, and transcript

## Status

Finalized and committed Task 7 implementation for issue #314. Scope remains limited to the worker HTTPS API, grant authorization, and resumable progress/transcript transport. `/attach`, dashboard clients, and deployment remain out of scope.

## Implementation

- Added an injectable HTTPS API composition with TLS 1.3-only mutual TLS, certificate-fingerprint grant authorization, metadata-scoped workspace/session access, and reauthorization on requests and during SSE polling. Grant rotation allows overlapping fingerprints for one principal; revocation removes access and closes matching streams/connections.
- Kept receipts, reservations, and grant metadata in the API request store. The runner composition exposes progress only from the injected executor store's snapshot/event-log interface, consistent with ruling R13.
- Added bounded request/connection/stream handling, sanitized public session/receipt/error output, and transcript output limited to the latest 20 user/assistant entries with terminal-control and size sanitization. No caller-selected filesystem paths or tool/terminal roles are exposed.
- Added SSE snapshot/replay/live behavior with durable cursors, fresh snapshots for invalid/expired history, periodic cursor-free heartbeat comments, and slow-consumer disconnection for cursor-based recovery.
- Extended the executor adapter with workspace-scoped session listing and a bounded transcript reader. Added API-store certificate grant metadata operations.
- Added temporary-CA mTLS integration coverage and progress-stream ordering, replay, expiry, heartbeat, transcript, and slow-consumer coverage.

## Files

- `src/remote/authz.mjs` — grant/authorize/revoke and revocation notifications.
- `src/remote/http-api.mjs` — injectable HTTPS/mTLS HTTP and SSE API.
- `runner/remote-api.mjs` — worker composition root; API ledger plus executor progress source.
- `src/remote/request-store.mjs` — certificate grant metadata persistence.
- `src/remote/executor-adapter.mjs` — workspace-filtered session catalog and bounded transcript access.
- `test/remote-transport.integration.test.mjs` — transport/auth/TLS/rotation/revocation/input-limit tests.
- `test/remote-progress.integration.test.mjs` — SSE/progress/transcript tests.
- `.superpowers/sdd/2026-12-07-remote-pi-sessions/task-7-report.md` — this report.

## RED/GREEN evidence

- RED: No pre-implementation failing run or saved RED output was present when resuming after the DNS interruption. It is not represented as observed evidence. The focused integration tests exercise the specified rejection and recovery cases; the current run is the GREEN evidence below.
- GREEN: The requested focused integration command passed all 9 tests; typecheck passed.

## Exact commands and results

1. `node --test test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck`
   - PASS — 9 tests, 9 passed, 0 failed; `tsc --noEmit` passed.
2. `git diff --check`
   - PASS — no whitespace errors.

No full-suite verification, push, or PR was run/opened, per task instruction.

## Self-review and concerns

- Reviewed the final uncommitted changes against the Task 7 brief and R13. Progress queries use the composed executor-store methods only; API authorization and operation receipt lookups use the API ledger. Snapshot cursor is captured before replay polling, and heartbeat frames carry no event ID.
- Transport tests verify TLS 1.3, client-certificate enforcement, workspace authorization, overlapping rotation, revocation of streams and subsequent requests, bounded prompt input, and safe public receipts. Progress tests verify snapshot-first ordering, replay, reset on invalid/expired cursors, heartbeat cursor behavior, transcript role/size/control sanitization, and paused-consumer recovery.
- RED evidence is unavailable from the interrupted prior work; only the current passing run is claimed.
- This is transport-level integration coverage, not an operational deployment/certificate lifecycle test. Those concerns remain outside this Task 7 scope.
- No staged files remained after committing the task changes.

## Fix round 1

### Changes and regression coverage

| Finding | Change | Evidence |
| --- | --- | --- |
| Critical · R13 archive progress | `runRemoteApi` requires the worker's existing `executorStore`. The executor publishes `archiving` with the persisted queue fence and `archived` after verified checkout release. The API ledger retains its atomic receipt, cancellation, and reservation transactions. Archive reconciliation uses the durable API archive record to recover missed publications under the session lock. Executor event keys and events commit together, with keys retained independently of replay history. | The composition-root HTTPS test uses the real adapter with the owned-process fixture. It observes both transitions live through `/events` and replays them after archive from the original cursor. The worker fault test covers API rollback at both boundaries, interruption after admission, failure to publish terminal release, and exactly-once publication after reopen, expiry, and archive retry. |
| Important 1 · Operation lookup | SQLite constrains the query by generation, principal, and authorized workspace or session IDs before decoding a receipt. The handler rechecks scope and principal after resolution and returns `404 operation_not_found` for both hidden and unknown receipts. | A rotated certificate can read receipts within its scope. A certificate for the same principal with different grants gets identical 404 responses for unknown IDs and out-of-scope create and follow-up receipts whose stored payloads are deliberately invalid JSON. |
| Important 2 · Rotation revocation | Workspace filtering precedes an exact fingerprint match when a notice names a certificate. Principal matching applies to notices without a fingerprint. | Both rotated certificates subscribe. Revoking the old certificate's workspace closes its stream while the new certificate's stream stays open. |
| Important 3 · Empty progress | Streams track the baseline independently of the replay cursor. The trusted internal null anchor replays from sequence zero when the first commits arrive. | A subscriber receives one cursorless baseline while the log is empty, followed by two committed updates in order without repeated frames. |
| Important 4 · TLS socket cleanup | Each TLS socket removes its own entry on close. Full-certificate revocation also skips destroyed sockets. | The TLS regression checks revocation closes a live socket and does not visit an already-disconnected one. |
| Important 5 · Session preview | The adapter commits a sanitized, bounded assistant preview from the keyed `message_end` observation and preserves it in later snapshots. Both list routes project the preview through the composed executor snapshot method. | The real-adapter composition test delivers an assistant observation containing ANSI controls, settles the run, and checks both list routes return `Done now`. |

### Validation

- `node --test --test-name-pattern='missed executor|composition|scopes create|visits live|workspace revocation|first committed' test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs test/remote-worker.integration.test.mjs` reported `tests 6`, `pass 6`, `fail 0`. After tightening the TLS socket assertion, `node --test --test-name-pattern='visits live' test/remote-transport.integration.test.mjs` reported `tests 1`, `pass 1`, `fail 0`.
- `node --test test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs test/remote-worker.integration.test.mjs && npm run typecheck` exited 0. TAP reported `1..40`, `tests 42`, `pass 42`, `fail 0`, `cancelled 0`, `skipped 0`. Typecheck ran `tsc --noEmit` and exited 0. An intermediate run exposed a test instrumentation issue in the TLS socket assertion. The final probe restores the socket property descriptor synchronously before teardown.
- `node --test test/remote-request-store.test.mjs && git diff --check` exited 0. TAP reported `tests 11`, `pass 11`, `fail 0`. The diff check produced no output.

### Review notes

Executor reconciliation is the recovery entry point for missed archive publication. The composition regression calls it after the fixture's owned processes exit. The controller's two Minor findings remain deferred: oversized transcript-record handling and direct assertions on diagnostic-record contents.
