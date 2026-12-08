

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
