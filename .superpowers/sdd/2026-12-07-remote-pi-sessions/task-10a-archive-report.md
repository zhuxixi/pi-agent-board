# Task 10A archive split report

## Status

**Implemented and committed.** Archive admission, fencing/verified-exit, and reservation release now run across API and executor ownership boundaries. Focused tests and typecheck pass.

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

## Exact root causes and fixes

1. **HTTPS barrier timeout:** the old `afterApiCommit` test hook used to run inside adapter archive code. After ownership moved, the API wrapper called `beginArchive` without invoking the exposed hook, so the test's barrier was never reached. The admission service now invokes `await executor.hooks?.afterApiCommit?.(admitted)` directly after API `admitArchive` and before `beginArchive`. A hook exception leaves the API receipt in `archiving` and does not start executor fencing. The integration test also waits for this barrier before asserting attach closure, which correctly occurs only once executor work starts.
2. **False API atomicity fault injection:** `failEvent('archiving')` was installed on the executor database (`f.receiptPath`), although the assertion expected API admission rollback. Admission and prompt cancellations are an API-ledger transaction, not an executor-event transaction. The test now injects an API DB `operations` insert failure at `f.ledgerPath` and strictly asserts no archive receipt, queued prompt unchanged, no fence, and live host. A separate executor-store `archiving` publication failure asserts API receipt/cancellation are committed but no fence/stop/release is fabricated; recovery then completes the phase.
3. **Recovery test owner mismatch:** archived progress publication is executor-owned, so a failure to publish the terminal event can happen after API complete/release committed. The test now asserts this valid split state (archived API receipt, released reservation, verified executor exit) and verifies recovery republishes the terminal event once. The API store no longer carries archive progress snapshots/events.

## Files changed by this task

- `src/remote/admission-service.mjs` (new)
- `src/remote/executor-adapter.mjs`
- `src/remote/request-store.mjs`
- `src/remote/http-api.mjs`
- `runner/remote-api.mjs`
- `test/remote-worker.integration.test.mjs`

Pre-existing unrelated changes in `src/remote/workspace-registry.mjs` and `test/remote-workspace-registry.test.mjs` remain untouched and unstaged.

## RED/GREEN evidence

- **RED:** Prior baseline showed the HTTPS archive test waiting on an `afterApiCommit` barrier that no longer fired; archive fault injection targeted the wrong DB and therefore did not validate API rollback.
- **GREEN focused:** `node --test --test-name-pattern='A09: archive ledger transitions|A05/A09: the HTTPS composition' test/remote-worker.integration.test.mjs` — 2 passed, 0 failed.
- **GREEN required suite:** `node --test test/remote-worker.integration.test.mjs test/remote-request-store.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs` — 54 passed, 0 failed, 0 cancelled (52 top-level tests; nested cases included).
- **GREEN typecheck:** `npm run typecheck` — passed (`tsc --noEmit`).
- `git diff --check` — passed before commit.

## Self-review and concerns

- API admission/cancellations, executor fence/progress, and API verified-exit completion/release are separately owned. Tests cover API rollback, executor publication failure, crash after admission before fence, verified exit and terminal event recovery.
- Retry after lost receipt, ordered rejections, delayed handoff fencing, distinct second worktree, and both archive events through executor progress are covered by the focused suite.
- No staged unrelated files were included in the commit.
