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

## Fix round 1

- Replaced the transport-only fixture with a real `PtyAttachComponent` scenario using the existing restart harness pattern. The mTLS API and local fake host exchange valid `snapshot_begin`, `snapshot_frame`, and `snapshot_end.nextSeq` frames. The test renders the question before releasing live output, forwards the keyboard answer and fullscreen wheel event, and asserts exact mouse and resize frames. The fake host splits `é` over two writes and waits for the client to receive the first part before releasing the second.
- Verified that the same component renders live output after a dropped channel and after restarting `createRemoteApi` on the same port. Both paths resume from the exact terminal cursor. Ctrl+Left delivers the original detach frame. A valid but unauthorized certificate is refused. Archive returns the command to the workspace list.
- Reserved WebSocket close code 4001 for archive and used 1012 for relay shutdown. The component checks the current transport before acting on an archive close. The relay uses a per-channel UTF-8 decoder and flushes it on host EOF.
- Connected the API relay to the executor's archive close hook at durable admission, before stopping the host. The worker integration test pauses the real archive operation at that point, observes close code 4001 while the host is still alive, and verifies that upgrades are refused during and after archive. The executor checks the archive record and queue fence. Upgrade handling rechecks authorization and ownership after asynchronous target resolution. The initial attach probes the owned PTY endpoint so a busy Pi can still receive interactive input.
- Centralized attach upgrade delegation in the HTTPS API. The injected-relay test verifies one invocation for the attach path and zero for the events path or an extra path segment. The existing authorized HTTP route returns 426 when a relay is available and 501 when absent.
- Added configured worker-ID fallback and preserved cached server identity when a later response omits its ID. The configuration test drives real HTTPS refreshes and inspects the persisted identity across backend restarts.
- Forwarded confirmed stop to the remote backend before attach, and forwarded confirmed in-attach delete to remote archive. The real dashboard and attach command scenario verifies both call orders, the delete notice, and selection of the namespaced neighboring row.

### Fix round 1 validation

- `node --test test/remote-attach-relay.integration.test.mjs && npm run typecheck` passed. TAP reported `tests 1`, `pass 1`, `fail 0`, and `tsc --noEmit` exited successfully.
- `node --test test/remote-client-config.test.mjs test/remote-progress.integration.test.mjs test/remote-worker.integration.test.mjs test/remote-transport.integration.test.mjs test/dashboard-remote.test.mjs test/terminal-attach-client.test.mjs test/pty-attach-protocol-e2e.test.mjs test/attach-delete-flow.test.mjs test/pty-attach-detach-gate.test.mjs` passed. TAP reported `tests 117`, `pass 117`, `fail 0`.
- `npm run verify` passed typecheck and the three perf tests. The full test stage reported `pass total = 2281`, six failures and no leaked coordinators. Five failures concern existing warm-host TTL behavior. One failure concerned dashboard worker-generation invalidation and passed in the final 117-test rerun. Coverage and packaging did not run. A standalone `AGENT_BOARD_WARM_HOST_TTL_MS=1 timeout 20s node --test --test-reporter=dot test/warm-host-sweep.integration.test.mjs` passed all seven cases, and `AGENT_BOARD_WARM_HOST_TTL_MS=1 node --test --test-name-pattern='pruneWarmHosts revokes' test/host-recovery.test.mjs` passed the remaining warm-host case.
- `git diff --check` passed. Startup auto-open attach and remote screen-log namespacing remain deferred as directed.
