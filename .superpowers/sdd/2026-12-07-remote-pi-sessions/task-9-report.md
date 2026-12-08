# Task 9 — Remote Attach relay report

## Implementation

- Added an mTLS-only WebSocket relay for `/v1/sessions/{id}/attach`, authorizing the client certificate against the exact non-archived session/workspace before target resolution. Frames are JSONL proxied unchanged to the currently verified executor-owned PTY socket; every client frame rechecks authorization and the bound host instance/socket. Revocation and archive close active channels.
- Added `ws` as a direct runtime dependency (per approved supervisor direction), with per-message deflate disabled.
- Added `openAttachTransport({url,tls})`, an EventEmitter adapter for the component's existing connect/data/error/close/write/destroy surface. Existing `createTerminalAttachClient` handles snapshots, cursor resubscribe, sequence/gap recovery and fresh snapshots without changes.
- Added `PtyAttachComponent` transport factory injection while preserving local `socketPath` use. Dashboard attach results now mark remote rows; `agent-board` opens the real component with a client transport for those rows.
- Added an environment-path configuration loader for the shared remote backend. It is inert when `AGENT_BOARD_REMOTE_URL` is absent; it rejects missing/unreadable credentials without displaying secrets and closes the backend on shutdown.
- Added remote dashboard harness assertions for the attach result and tests for relay frame proxying, session refusal, archive closure and credential configuration.

## Files

- `src/remote/attach-relay.mjs` (new)
- `src/remote/client-attach-transport.mjs` (new)
- `src/remote/client-config.mjs` (new)
- `src/remote/client-backend.mjs`
- `src/remote/executor-adapter.mjs`
- `src/remote/http-api.mjs`
- `src/ui/pty-attach.ts`
- `src/ui/dashboard.ts`
- `src/commands/agent-board.ts`
- `src/index.ts`
- `test/remote-attach-relay.integration.test.mjs` (new)
- `test/remote-client-config.test.mjs` (new)
- `test-support/dashboard-remote-harness.ts`
- `test/dashboard-remote.test.mjs`
- `package.json`, `package-lock.json`

## RED/GREEN record

- RED: first relay integration execution failed while waiting for the relay greeting. This exposed a client/relay framing assumption in the test setup; the client must wait for WebSocket `connect`, then send the ordinary JSONL `hello` (the relay intentionally does not synthesize a host greeting). A subsequent assertion exposed that the server must emit the Unix-socket stream as WebSocket text rather than binary.
- GREEN: after correcting the client event sequencing and text-frame forwarding, relay tests passed. Follow-up archive close and authorization assertions also passed.

## Validation

- `node --test test/remote-attach-relay.integration.test.mjs && npm run typecheck` — passed (relay integration 1/1; TypeScript check passed).
- `node --test test/remote-client-config.test.mjs test/dashboard-remote.test.mjs test/terminal-attach-client.test.mjs test/pty-attach-protocol-e2e.test.mjs` — passed (69/69 tests).
- `git diff --check` — passed.

## Self-review / concerns

- No raw PTY endpoint is returned to the remote client; the API only exposes the relay URL. Local attach continues using `socketPath`.
- The relay integration test uses a fake local PTY server and real mTLS WebSocket, but does not instantiate the real `PtyAttachComponent`. Existing component protocol tests independently cover the unchanged snapshot/reconnect state machine, and dashboard tests cover remote attach result routing. An end-to-end real component-through-relay test would strengthen coverage of rendered interactive question text and physical keyboard/mouse input.
- The basic relay test checks authorized frame ordering, input/resize/interrupt/editor-state forwarding, unauthorized refusal and archive closure. It does not currently simulate a dropped live channel followed by component reconnect or a mouse report from the real UI.
- No API restart or remote Pi pilot/deployment bundle was attempted (T10 explicitly excluded).
- `npm install ws` reported 8 dependency audit advisories in the repository's full dependency tree; no audit remediation was in this scope.
