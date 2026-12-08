# Task 8 report: laptop remote backend and workspace dashboard

## Implementation
- Added `createRemoteBackend` with HTTPS/TLS client requests for the Task 1–7 routes, authorized workspaces/sessions, remote Row-compatible snapshots, request UUID + generation persistence before mutations, reconnect replay of unresolved idempotent mutations, stale cached rows on disconnect, generation invalidation, and an `attachTarget` handoff containing URL/worker/session/workspace/generation metadata. It does not implement the relay.
- Added optional `remoteBackend` DashboardDeps/openDashboard injection. The local service remains the default; combined remote/local rows are displayed, replies/stops/archives route by `meta.remote`, and launch dispatch routes to the selected remote workspace when chosen.
- Added workspace picker sourced through `workspaces()`. Cwd selection and local launch defaults are preserved.
- Added focused checks for remote workspace grouping and HTTPS/cache requirements.

## Files
- `src/remote/client-backend.mjs` (new)
- `src/ui/dashboard.ts`
- `src/commands/agent-board.ts`
- `src/core/store.mjs`
- `test/dashboard-remote.test.mjs` (new)

## RED/GREEN evidence
- RED: The initial expected behavior tests did not fail; the repository's existing row grouping already grouped same-cwd rows, and HTTPS/cache validation was implemented with the client. No meaningful pre-implementation failing test was captured. This is a TDD process gap.
- GREEN: `node --test test/dashboard-remote.test.mjs` passed (2 tests).
- GREEN: `npm run typecheck` passed.
- GREEN: `node --test test/dashboard-render.test.mjs test/dashboard-navigation.test.mjs test/dashboard-tui-modes.test.mjs` passed (6 tests).
- GREEN: `git diff --check` passed.

## Self-review and concerns
- The tests are narrower than the brief's desired fake-transport coverage; cache cursor replay, TLS authorization, transport failure staleness, mutation notices, and attach handoff do not yet have direct behavioral tests.
- T8 intentionally exposes `attachTarget` only; dashboard attach selection/handoff remains for T9 per supervisor direction.
- Remote session updates are currently obtained through authorized list polling rather than a persistent SSE subscriber. Saved cursor fields are retained, but true SSE event replay/snapshot replacement is not yet exercised by this client.
- Dispatch requires a selected workspace. Client construction/configuration is caller-owned; no global remote config was invented.
- No full `npm test`/verify suite was run.
