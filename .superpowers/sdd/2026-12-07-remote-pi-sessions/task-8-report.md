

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
- No attach relay or deployment behavior was added. Browser-free dashboard harness does not exercise every key path (notably end-user timing around generation invalidation); backend stale-generation handling and unresolved rendering are covered separately.
