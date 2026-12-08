# Task 10A archive split report

## Status

**Implemented and committed.** Archive admission, fencing/verified-exit, and reservation release now run across API and executor ownership boundaries. The focused suite passes.

## Old → new call map

| Old call | New ownership / call |
|---|---|
| HTTP API → `executor.archiveSession(input)` | HTTP API → `admission.archive(input)` |
| Adapter validates queue then calls `store.admitArchive(...)` | `executor.prepareArchive({sessionId})` supplies eligibility, queued cancellations, and host identity; API admission service calls `store.admitArchive(...)` transactionally |
| Adapter writes fence and stops host in same method as API admission | API service calls executor `beginArchive(...)`; executor rechecks eligibility, persists fence/progress in executorStore, closes attach, requests stop, and returns exit evidence |
| Adapter calls API `store.completeArchive(...)` | API admission service calls `completeArchive(...)` after executor returns verified runner/child death evidence |
| Adapter archive recovery reads API archive records | API `recoverArchives()` enumerates its unsettled archive receipts, then calls executor evidence/reconciliation methods |
| API `archiving`/`archived` event writes | Removed from request-store archive transactions; executor publishes progress transitions via executorStore |

## Implementation

Added `src/remote/admission-service.mjs`, wired it into `runner/remote-api.mjs` and `src/remote/http-api.mjs`, and replaced executor adapter `archiveSession` with executor-only `prepareArchive`, `beginArchive`, `reconcileArchive`, and `archiveEvidence` methods. `completeArchive` remains an API transaction and release requires fence plus verified exit identities. The adapter has no direct archive-store calls.

The prepare/begin race fails closed with `handoff_conflict`; API recovery re-prepares and reconciles rather than stopping or releasing against changed queue state. Executor events remain the sole source for archive progress. Terminal publication recovery is idempotent.

## Previous split fixes: root causes and evidence

1. **HTTPS barrier timeout:** after the ownership change, the API wrapper did not invoke the old `afterApiCommit` barrier. The admission service now invokes the exposed executor hook immediately after API `admitArchive` and before `beginArchive`. A hook exception leaves the receipt `archiving` and prevents executor fencing.
2. **False API atomicity fault injection:** the previous test placed a `failEvent('archiving')` trigger in the executor DB while asserting API rollback. Tests now separately inject an API `operations` insert failure (asserting receipt and cancellation rollback, no fence, host alive) and executor progress publication failure (asserting committed API receipt/cancellation, recoverable fence/progress state, no false release).
3. **Recovery state owner mismatch:** tests now assert API completion/release can commit before terminal executor event publication and that retry republishes the terminal transition once.

## Fix round 1 — archive-first production recovery

### Review findings and exact fixes

- **Critical root cause:** API admission could cancel a prompt while the executor queue still recorded it queued. Generic recovery mirrored that state back into the API receipt and could dispatch it before fencing. `mirrorReceipts` now preserves API-cancelled receipts and durably marks matching queued executor entries cancelled before dispatch. The coordinated production recovery runs archive reconciliation before generic executor recovery and excludes admitted-archive sessions from dispatch in that pass.
- **Important root cause:** only the test fixture composed executor recovery with archive recovery. `runRemoteApi` now creates and exposes coordinated `recover`, passes it to HTTP API, and gates HTTP routes and WebSocket attach upgrades on `recoveryReady`. Create-triggered recovery uses the same coordinator. Startup/route use therefore cannot dispatch before archive reconciliation.
- The HTTPS test now supplies the raw executor adapter to `runRemoteApi` and exercises production `api.recover()` instead of a fixture composite. It verifies verified-exit recovery releases the reservation and archive transitions replay from the executor event source.
- Added a regression that crashes after API admission with a discarded queued prompt, invokes the production recovery seam, and asserts no additional prompt handoff, persisted cancellation, archive fence, and retained reservation.

### Covering tests and commands

- Regression: `A09: production recovery fences cancelled queued prompts before executor dispatch`.
- Focused test: `node --test --test-name-pattern='production recovery fences cancelled|A09: archive ledger transitions|HTTPS composition replays' test/remote-worker.integration.test.mjs` — 3 passed, 0 failed.
- Required suite: `node --test test/remote-worker.integration.test.mjs test/remote-request-store.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck` — **55 passed, 0 failed, 0 cancelled** (53 top-level tests including nested cases); `tsc --noEmit` passed.
- `git diff --check` passed. No executor archive-store lookups were reintroduced.

## Files changed

- `src/remote/admission-service.mjs`
- `src/remote/executor-adapter.mjs`
- `src/remote/queue-machine.mjs`
- `src/remote/request-store.mjs`
- `src/remote/http-api.mjs`
- `runner/remote-api.mjs`
- `test/remote-worker.integration.test.mjs`

Pre-existing unrelated changes in `src/remote/workspace-registry.mjs` and `test/remote-workspace-registry.test.mjs` remain untouched and unstaged.

## Commit

Previous implementation: `ddbaefb589d35cf0440a32389f83772e4cb4e04a` — `refactor(remote): split archive admission from executor fencing (#314)`.

Fix round 1 commit: `<pending>`.
