

## Fix round 1 (review findings)

### Changes
- Added per-session HTTPS SSE subscriptions from the last persisted cursor, parsing `snapshot`/`session_updated`, persisting cursor + snapshot, retaining event snapshots as authoritative against list responses already in flight, and accepting server-provided reset snapshots. Transport loss marks snapshots stale and reconnects from the applied cursor; close now cancels streams/retry timers, waits for in-flight refresh work, and suppresses cache writes after shutdown.
- Confirmed receipts now immediately scrub persisted prompt payloads and save. Unresolved operations expose durable operation metadata, query operation status on reconnect without replaying a scrubbed payload, and preserve queued/observed/needs-answer/recovery-required/outcome-unknown states. Deterministic API problems surface as rejected rather than unknown.
- Remote session rows are skipped by local prewarm and local attach exits with an explanatory notice. Remote stop now reads run IDs from projected state; dashboard stop handles asynchronous results and rejections.
- Added remote row keys `(workerId, sessionId)` for selection/render/batch lookup, mapped wire state into dashboard semantic states and preview/tool summary, and surfaced a separate connectivity stale badge. Active-list reconciliation removes missing sessions.
- Added client tests against a real TLS server/client certificate pair for SSE snapshot/cursor behavior, abrupt transport disconnect/stale state/reconnect, confirmed payload scrubbing, stop body, and attach metadata. Existing transport integration suites cover authorized/unauthorized mTLS API peers.

### Tests and commands
- `node --test test/dashboard-remote.test.mjs`: 3 passed, 0 failed.
- `node --test test/dashboard-remote.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs`: 15 passed, 0 failed.
- `npm run typecheck`: passed.
- `node --test test/dashboard-render.test.mjs test/dashboard-navigation.test.mjs test/dashboard-tui-modes.test.mjs test/dashboard-selection.test.mjs`: 11 passed, 0 failed.
- `git diff --check`: passed.

### Remaining concerns
- The TLS client fixture uses real TLS with a valid mTLS client certificate; positive/negative peer authorization is additionally exercised by the existing worker transport integration suite, rather than directly through createRemoteBackend.
- Dashboard identity and transport regressions are partly asserted through client-level tests and existing rendering/navigation tests; this round did not add a full component-level fake-backend dashboard harness.
- SSE retries use a one-second delay. Heartbeat frames are deliberately ignored and do not advance the durable cursor.

## Fix round 2 (review findings)

### Exact changes
- Non-200 event-stream responses now mark the last applied snapshot stale and schedule cursor-preserving reconnect. `Last-Event-ID` accompanies `after`; snapshots and `session_updated` events atomically replace cache state/cursor, while heartbeat comments do not advance the cursor. Active list results reconcile removals but consult the newest cache value before committing to avoid replacing newer SSE data.
- Confirmed receipts are processed by a shared receipt handler that removes or scrubs payload and persists immediately before processing the next mutation. Durable unresolved operations expose sanitized operation metadata, and reconnect looks up known receipts without replaying a scrubbed prompt. Transport failures become `outcome_unknown`; deterministic protocol errors become `rejected`.
- Stop derives active run ID from actual `queue.entries` records in `claimed`/`submitted` state, with host identity available in the projected row state; its API body remains protocol-compliant `{runId}`. `toRow` projects queue, active run, semantic state, outstanding work, tool observations, and assistant preview.
- Dashboard deps expose unresolved operation status and render a persistent summary. Remote row keys remain worker-scoped. Remote rows are not prewarmed or sent to local attach. Local batch-completion filters remote rows and batch-delete rejects mixed/remote selection with a warning.
- Added an actual `DashboardComponent` harness covering selection survival, colliding local/remote IDs, remote reply routing, unresolved notice rendering, remote prewarm/attach no-ops, and local-only bulk mutation. Client tests use a real mTLS HTTPS listener and worker-shaped queue snapshots; they cover receipt persistence/reconstruction, stop, archive, attach metadata, SSE cursors, replay/reset, heartbeat, disconnect and non-200 reconnect.

### Commands and outputs
- `node --test test/dashboard-remote.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck` — PASS, 17 tests passed (5 client/dashboard tests + 12 existing transport/progress tests), typecheck passed.
- `node --test test/dashboard-render.test.mjs test/dashboard-navigation.test.mjs test/dashboard-tui-modes.test.mjs test/dashboard-selection.test.mjs` — PASS, 11 tests passed.
- `git diff --check` — PASS.

### Remaining limitations
- No attach relay or deployment behavior was added.

## Fix round 3 (review findings)

### Exact changes
- SSE tests now assert a heartbeat after cursor c1 leaves the cursor unchanged, exercise a 503 after the initial fresh snapshot, assert stale→fresh after recovery, verify reconnect uses `after=c1` / `after=c2`, apply a replay update and a reset snapshot, and assert snapshot replacement.
- Added multi-mutation immediate disk scrub assertions after each receipt, reconstructed the client and ran refresh to prove no repeated POST for confirmed payloads. Transport failure remains unresolved as `outcome_unknown` with payload scrubbed; deterministic `needs_answer` protocol response remains a rejection. Reconnect operation lookup and generation change to `recovery_required` are asserted, including persistence across reconstruction.
- Queue-derived active run IDs now take precedence over all legacy run IDs in stop and projected state. A realistic worker queue snapshot contains a conflicting stale top-level ID and claimed queue entry; stop posts the queue entry run ID. Projection now includes queue-follow-up summary at `state.followUps.queuedCount`, assistant preview and both row/state tool-activity fields.
- Extended the component harness for remote-only and mixed colliding bulk completion/deletion, asserting actual local row state and archive remain untouched where remote work is excluded. It also exercises component remote archive routing, remote attach callback no-op, remote prewarm exclusion, selection survival and unresolved status.

### Commands and outputs
- `node --test test/dashboard-remote.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck` — PASS, 19 tests passed (7 focused + 12 existing transport/progress), typecheck passed.
- `node --test test/dashboard-render.test.mjs test/dashboard-navigation.test.mjs test/dashboard-tui-modes.test.mjs test/dashboard-selection.test.mjs` — PASS, 11 tests passed.
- `git diff --check` — PASS.

## Fix round 4 (verification gaps)

### Exact changes
- Reworked client SSE verification so `c1` is applied first, a heartbeat is then sent on that already-open stream, and the cache cursor is checked immediately to remain `c1`. Replay from `c1` and reset from `c2` remain covered.
- Split the 503 case into its own fresh session. The server returns a successful session listing and a 503 on its first SSE request; the test observes `stale` without destroying a previously-open server response or stream.
- Expanded the real `DashboardComponent` harness to render unresolved-operation notices for `outcome_unknown` (transport failure), `needs_answer` (deterministic protocol rejection), `queued` (reconnect lookup), and `recovery_required` (generation invalidation), and assert each rendered label after component calls/state transitions.
- Extended bulk-action assertions across remote-only, mixed colliding local/remote IDs, and local-only selections. Mixed completion invokes `markCompletedMany` only for the local ID and the local row transitions to completed. Remote-only completion/deletion do not invoke local mutations. Mixed deletion now confirms and invokes `archiveMany` with the local ID only; local-only deletion separately confirms invocation and local archive state. `DashboardComponent.confirmDeleteSelection()` filters remote rows before calling local `archiveMany`, matching existing bulk-completion handling.

### Commands and outputs
- `node --test test/dashboard-remote.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck` — PASS, 20 tests passed (8 dashboard-remote, 12 transport/progress), typecheck passed.
- `node --test test/dashboard-render.test.mjs test/dashboard-navigation.test.mjs test/dashboard-tui-modes.test.mjs test/dashboard-selection.test.mjs` — PASS, 11 tests passed.
- `git diff --check` — PASS after final whitespace cleanup.

### Remaining concerns
- None identified for this fix round. Component harness directly verifies rendered recovery notices and bulk action routing; SSE cursor/replay/reset/heartbeat and isolated 503 behavior are exercised against the TLS backend fixture.

## Fix round 5 (final verification)

### Exact changes
- Replaced the component harness's synthetic remote backend/state mutations with a real `createRemoteBackend` connected to the harness's mTLS HTTPS fixture. The `DashboardComponent` now receives actual backend rows/transitions for this coverage.
- Exercised component-rendered SSE state through the real backend refresh path: a heartbeat while cursor `c1` is applied keeps the row fresh and renders the `c1` snapshot; transport loss renders stale; reconnect applies replay cursor `c2`; a reset snapshot applies cursor `c3` and clears stale.
- Exercised unresolved notices through component calls to the real remote service: actual socket failure yields `outcome_unknown`, backend `needs_answer` rejection yields `needs_answer`, refresh performs operation receipt lookup and yields `queued`, and a later refresh seeing a new generation invalidates both operations to `recovery_required`. Assertions verify notice values, rendered frames, receipt lookup count, and observed generation.
- For remote-only bulk completion and deletion, captured local row and local-call-count snapshots before and after and asserted equality. Mixed-collision completion/deletion confirm and invoke local bulk APIs only with the colliding local ID; separate local-only deletion still invokes and updates the local row.
- Kept the independent client-level SSE test's post-`c1` heartbeat cursor assertion immediate, and held the isolated 503 event request until asserting the newly-listed session was fresh before observing stale.

### Commands and outputs
- `node --test test/dashboard-remote.test.mjs test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck` — PASS. TAP: 20 tests, 20 passed, 0 failed; `tsc --noEmit` passed.
- `git diff --check` — PASS.
- The two previous full `npm run verify` attempts exceeded command/time limits; neither was a clean pass. Per task instruction, no further full verify was run.

### Remaining concerns
- The full verification gate remains unverified because both previous full-verify attempts exceeded limits. Focused tests and typecheck passed.
