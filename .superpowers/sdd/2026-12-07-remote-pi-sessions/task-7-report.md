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
