# Remote Pi Sessions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Board on a laptop while one strong workstation hosts interactive Pi sessions in PTYs, with workspace-grouped concurrent sessions, full remote Attach, encrypted transport, and durable recovery.

**Architecture:** Keep Board's existing PTY runner, View State Coordinator, and terminal attach state machine inside the workstation. Add a narrow worker session API above them. The API identity owns request/event SQLite state and TLS. The executor identity owns checkouts, Board state, PTY hosts, and durable execution receipts. The laptop renders cached remote state through a backend that mirrors the local service surface.

**Tech Stack:** Node 22.23.4 worker (`node:sqlite`, `node:https`, `node:tls`, WebSocket), Pi 1.8.0, `node-pty`, existing `createService()` and `createTerminalAttachClient`, TypeScript/ESM with tabs, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-07-remote-pi-sessions-design.md` (English) and `docs/superpowers/specs/2026-12-07-remote-pi-sessions-design.zh-CN.md` (中文). Read both spec §7 acceptance IDs and the task's acceptance mapping before implementing.

## Global Constraints

- Worker bundle pins `@earendil-works/pi-coding-agent` **1.8.0** and Node **22.23.4**. Local Board keeps its existing compatibility path; worker-only imports (`node:sqlite`, remote entry points) must never load from the local extension entry point.
- Worker-created remote views are **PTY-only**. No silent JSON fallback; no `AGENT_BOARD_ALLOW_PIPE_FALLBACK` in production. Remote views bypass legacy `agent_end` terminal classification, follow-up draining, and warm-host sweeps.
- Network mutations use one UUID for `Idempotency-Key` = receipt `requestId`, plus `Board-Worker-Generation`. Worker identity is `(workerId, sessionId)` on the laptop.
- One live write-capable session per **worktree**. A workspace groups multiple sessions; the pilot proves **3 concurrent sessions** in one workspace.
- Remote Attach is **first-release scope**, not a later milestone. Reuse `PtyAttachComponent` and `createTerminalAttachClient`; change transport, not terminal semantics.
- Security baseline: TLS 1.3 mutual authentication, workspace-scoped authorization on every request/stream/retry, no caller-selected paths or executables, no prompt/tool text in service diagnostics.
- Local test artifacts use temp dirs and tracked process teardown. Product code stays out of the main checkout: all work happens in `/home/elling/work/git-repo/pi-agent-board/.pi/worktrees/issue-314-remote-pi-sessions`.
- Every commit subject uses conventional format with `(#314)`. Run `npm run typecheck` plus the task's focused tests before each commit. Full gate before the final review: `npm run verify`.

## Acceptance-to-Task Map

| Spec ID | Owning task(s) |
| --- | --- |
| A01 contract validation | T1 |
| A02 reserved-view PTY launch, worktree reservations | T4 |
| A03 handoff/recovery/run identity | T5 |
| A04 hosted-control lifecycle (injected) | T3 |
| A05 progress replay/snapshot/transcript | T2, T7 |
| A06 mTLS, authorization, revocation | T7 |
| A07 laptop backend/dashboard routing | T8 |
| A08 bundle and type-resolution | T10 |
| A09 archive fence/release/history | T6 |
| A10 real Pi PTY launch (required pilot) | T10 |
| U01–U03 two-machine/dialog/restart tours | T10 runbook |
| **Added in this plan:** A11 remote Attach relay | T9 |
| **Added in this plan:** U04 concurrent sessions + tunnel tour | T10 runbook |

A11 and U04 close coverage the approved spec leaves implicit for remote Attach and the three-session/tunnel workflow. Before T9 starts, append them to both spec files in the same acceptance-table style (English + 中文) so spec and plan stay traceable.

## Review Focus

1. **A lost acknowledgement is not proof of failure.** Replayed create/follow-up/archive must return the original receipt; unprovable execution becomes `outcome_unknown`, never a blind retry. Covered by T2 (atomic admit) and T5 (recovery decisions).
2. **A delayed stop or handoff must not hit a new turn or a new host.** Target identity is `(sessionId, runId, hostInstanceId)` checked inside the Pi event-loop callback, not from a stale Board row. Covered by T3/T5.
3. **`agent_end` is not idle.** Automatic retries and compaction keep the run active until `agent_settled`. Remote views must not be reaped by legacy warm-host logic during that window. Covered by T3/T4.
4. **Network text is not terminal-safe text.** Sanitize every preview/transcript field before rendering; SSE heartbeats never advance cursors. Covered by T1/T7.
5. **Identity boundaries are enforced, not assumed.** Only the API listens on the network; the executor socket is mode `0600` API-owned; the PTY attach channel is per-session authorized. Covered by T7/T9/T10.
6. **Restart scopes differ.** API restart preserves PTY hosts and active runs; executor/host loss marks interrupted runs and requires explicit resume. Covered by T5/T10.

---

### Task 1: Protocol contract, fingerprinting, and sanitization (A01)

**Files:**
- Create: `src/remote/protocol.mjs`
- Test: `test/remote-contract.test.mjs`

**Interfaces:**
- Produces: `ApiProblem extends Error {status, code}`; `parseRequest({method,path,headers,body}) -> {kind,target,payload,requestId,generation}`; `requestFingerprint({kind,target,payload}) -> string`; `sanitizeTerminalText(text) -> string`; `errorBody(problem) -> object`.
- Later tasks consume these exact names. No HTTP listener in this task.

- [ ] **Step 1: Write failing contract tests**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { parseRequest, requestFingerprint, sanitizeTerminalText } from "../src/remote/protocol.mjs";

test("A01: mutation identity, fingerprint stability, and generation guard", () => {
	const req = parseRequest({ method: "POST", path: "/v1/sessions", headers: { "idempotency-key": crypto.randomUUID(), "board-worker-generation": "g1" }, body: { workspaceId: "ws1", prompt: "inspect" } });
	assert.equal(req.kind, "create");
	assert.equal(req.requestId, req.headers["idempotency-key"]);
	assert.throws(() => parseRequest({ method: "POST", path: "/v1/sessions", headers: {}, body: {} }), /idempotency/i);
	const a = requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "x" } });
	assert.equal(a, requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "x" } }));
	assert.notEqual(a, requestFingerprint({ kind: "follow_up", target: "ws1", payload: { prompt: "x" } }));
});

test("A01: terminal control sequences are stripped", () => {
	assert.equal(sanitizeTerminalText("ok\x1b[2J\x1b[?1049h\x1b[31mred\x1b[0m\n"), "okred\n");
});
```

- [ ] **Step 2: Run and confirm failure**

Run: `node --test test/remote-contract.test.mjs`
Expected: FAIL — module `src/remote/protocol.mjs` does not exist.

- [ ] **Step 3: Implement the pure contract layer**

Implement route table for the §4 routes (`workspaces`, `sessions`, `follow-ups`, `stop`, `archive`, `operations`, `transcript`, `events`, `attach`). Validate UUID, required generation, route version, payload keys, and 64 KiB prompt limit. Fingerprint = SHA-256 of canonical JSON `{kind,target,payload}` with recursively sorted object keys. `sanitizeTerminalText` strips CSI/OSC/DCS sequences and control bytes except `\n` and `\t`. Throw `ApiProblem` with the spec's stable codes (`409 stale_worker_generation`, `409 request_conflict`, etc.). Keep all functions synchronous and I/O-free.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --test test/remote-contract.test.mjs && npm run typecheck`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/remote/protocol.mjs test/remote-contract.test.mjs
git commit -m "feat(remote): add protocol contract and text sanitization (#314)"
```

---

### Task 2: SQLite request ledger and progress event log (supports A02/A03/A05)

**Files:**
- Create: `src/remote/request-store.mjs`
- Test: `test/remote-request-store.test.mjs`

**Interfaces:**
- Produces `openRequestStore(dbPath)` returning:
  - `admitOperation({generation,principalId,requestId,kind,target,payload,sessionId,runId,now}) -> {receipt, created}` (throws `ApiProblem(409,"request_conflict")` on fingerprint mismatch)
  - `getOperation({generation,principalId,requestId}) -> receipt|null`
  - `setOperationState(requestId, patch, now)`, `listUnsettledOperations()`
  - `appendSessionEvent({sessionId,kind,payload,now}) -> {cursor,snapshot}`
  - `getSessionSnapshot(sessionId)`, `readEventsAfter({sessionId,cursor}) -> {events,resetRequired}`
  - `getGeneration()/setGeneration(value)`, `expireProgress({now, maxAgeMs, maxPerSession})`
- Cursor is opaque base64url JSON `{g,sessionId,seq}`; sequence is per-session monotonic. All writes that pair an operation/event with its snapshot happen in one SQLite transaction.

- [ ] **Step 1: Failing tests for atomicity and replay**

```js
test("ledger: duplicate create returns the original receipt; conflict is rejected", () => {
	const store = openRequestStore(join(tmp, "api.db"));
	const input = { generation: "g1", principalId: "p1", requestId: crypto.randomUUID(), kind: "create", target: "ws1", payload: { prompt: "x" }, sessionId: "s1", runId: "r1", now: 1 };
	const first = store.admitOperation(input);
	const again = store.admitOperation(input);
	assert.equal(again.created, false);
	assert.deepEqual(again.receipt, first.receipt);
	assert.throws(() => store.admitOperation({ ...input, payload: { prompt: "different" } }), /request_conflict/);
});

test("ledger: snapshot S is followed only by events after S; expired cursor resets", () => {
	const store = openRequestStore(join(tmp, "api.db"));
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "one" }, now: 1 });
	const second = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "two" }, now: 2 });
	const replay = store.readEventsAfter({ sessionId: "s1", cursor: first.cursor });
	assert.equal(replay.resetRequired, false);
	assert.deepEqual(replay.events.map(e => e.cursor), [second.cursor]);
	store.expireProgress({ now: 8 * 24 * 3600 * 1000, maxAgeMs: 7 * 24 * 3600 * 1000, maxPerSession: 1000 });
	assert.equal(store.readEventsAfter({ sessionId: "s1", cursor: first.cursor }).resetRequired, true);
});
```

- [ ] **Step 2:** Run `node --test test/remote-request-store.test.mjs` — FAIL (module missing).

- [ ] **Step 3: Implement storage**

Use `new DatabaseSync(dbPath)` from `node:sqlite`. Tables: `meta`, `operations(generation,principal_id,request_id PK per triple,fingerprint,kind,target,payload,session_id,run_id,state,created_at,updated_at)`, `events(session_id,seq PK per session,kind,payload,snapshot,created_at)`, `runs`. `admitOperation` runs `BEGIN IMMEDIATE`; on existing key compares fingerprint before returning the stored receipt. Event append reads the current max seq inside the same transaction. Retention deletes oldest events beyond 1000/session or 7 days but never deletes operation receipts within the generation. Use small focused modules; no business rules beyond persistence here.

- [ ] **Step 4:** Run `node --test test/remote-request-store.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add durable request and progress ledger (#314)`.

---

### Task 3: Hosted-control bridge inside the Pi process (A04)

**Files:**
- Create: `src/remote/hosted-control-server.ts`
- Create: `src/remote/run-lifecycle.mjs` (pure run/host identity reducer)
- Create: `test-support/remote-fakes.mjs` (`fakePiContext({isIdle,abort})` records prompts/aborts and exposes `pendingPrompts()`; `fakeService({ptyAvailable})` stubs the owned launch path used by T4)
- Modify: `src/index.ts` (load only when `AGENT_BOARD_CHILD=1` **and** `AGENT_BOARD_REMOTE_WORKER=1`)
- Test: `test/remote-hosted-control.integration.test.mjs`

**Interfaces:**
- `reduceRunObservation(state, observation) -> state` — tracks `{runId,hostInstanceId,phase}`; `agent_end` keeps phase active, `agent_settled` finalizes with `aborted` flag.
- `installHostedControl(pi, {viewId, instanceId, onObservation}) -> {endpointPath, close()}`.
- Messages on the dedicated per-host channel: `{type:"hello",instanceId}`, `{type:"submit",operationId,runId,text}`, `{type:"abort",operationId,runId}`, `{type:"observation",runId,kind,payload}`. Submission is admitted only when `ctx.isIdle()` and the bound instance matches; at most one pending prompt per host.

- [ ] **Step 1: Failing lifecycle tests with an injected Pi context**

```js
test("A04: agent_end is progress, settled is terminal, stale stop cannot abort", async () => {
	const calls = [];
	const ctx = fakePiContext({ isIdle: () => false, abort: () => calls.push("abort") });
	const ctl = createHostedControlCore(ctx, { instanceId: "h1", onObservation: () => {} });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	ctl.emit({ type: "agent_end" });
	assert.equal(ctl.activeRun().phase, "active");
	assert.equal(await ctl.handle({ type: "abort", operationId: "o2", runId: "other" }).code, "stale_run");
	assert.deepEqual(calls, []);
	ctl.emit({ type: "agent_settled", aborted: false });
	assert.equal(ctx.pendingPrompts(), 0);
});
```

- [ ] **Step 2:** Run focused test — FAIL.

- [ ] **Step 3: Implement bridge + pure reducer**

`run-lifecycle.mjs` holds identity transitions with no I/O. `hosted-control-server.ts` binds `runId` **before** `pi.sendUserMessage(text)`, calls `ctx.abort()` only after re-checking `ctx.isIdle()===false` and the active run identity in the same callback, and retains observations until the adapter acknowledges persistence. Register `agent_start`, `agent_end`, `agent_settled`, `session_before_compact`, `session_compact`, and existing preview hooks. On `agent_settled`, release the binding and emit the terminal observation. A submission producing no run within the injected clock's start deadline becomes `outcome_unknown`. Guard the load path in `src/index.ts` so ordinary hosted children see zero behavior change.

- [ ] **Step 4:** Run `node --test test/remote-hosted-control.integration.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add hosted Pi control bridge and run identity (#314)`.

---

### Task 4: Executor adapter — reserved-view PTY launch and worktrees (A02)

**Files:**
- Create: `src/remote/workspace-registry.mjs` (pure path/reservation policy + thin fs adapter)
- Create: `src/remote/executor-adapter.mjs`
- Create: `src/remote/receipt-store.mjs` (executor-owned durable claims)
- Test: `test/remote-worker.integration.test.mjs` (start this file here; T5/T6 extend it)

**Interfaces:**
- `resolveWorkspace(registry, workspaceId) -> {baseCheckout, defaultBranch, maxWriters}`; `worktreePathFor(workspaceId, sessionId)`.
- `createExecutorAdapter({root, service, store, receipts, hostedControlFactory, now, hooks})` exposing (`hooks.afterClaim/afterSubmit` are optional test barriers used by T5 fault injection):
  - `ensureReservedSession({requestId,sessionId,runId,workspaceId,prompt}) -> {hostInstanceId,status}`
  - `receiptFor(requestId)`, `reconcileReservedViews()`
- Reserved-view bootstrap calls `createView(root,{id:sessionId,...})` only when missing and never overwrites existing meta/state. Host creation reuses the service's owned launch/claim path with `AGENT_BOARD_ALLOW_PIPE_FALLBACK=0`.

- [ ] **Step 1: Failing launch/reservation tests**

```js
test("A02: retry keeps one view and one host; PTY failure never launches JSON", async () => {
	const launches = [];
	const adapter = createExecutorAdapter({ root: tmp, service: fakeService({ ptyAvailable: false }), ... });
	await assert.rejects(adapter.ensureReservedSession(req), /pty_unavailable/);
	assert.equal(launches.filter(x => x.kind === "json").length, 0);
	assert.equal(existsSync(viewMeta(tmp, req.sessionId)), true); // reserved, no host
});

test("A02: three sessions reserve three distinct worktrees; fourth hits maxWriters", async () => {
	const paths = [];
	for (const sessionId of ["s1", "s2", "s3"]) {
		const r = await adapter.ensureReservedSession({ ...req, sessionId, requestId: crypto.randomUUID() });
		paths.push(r.worktreePath);
	}
	assert.equal(new Set(paths).size, 3);
	await assert.rejects(adapter.ensureReservedSession({ ...req, sessionId: "s4", requestId: crypto.randomUUID() }), /workspace_busy/);
});
```

- [ ] **Step 2:** Run focused tests — FAIL.

- [ ] **Step 3: Implement executor adapter**

Provision worktrees via `git -C <base> worktree add <path> --detach` inside a temp fixture (pure plan function `planWorktree()` + thin shell). Persist a checkout reservation in the same ledger transaction that admits create. Start the host with no initial prompt; wait for host record plus hosted-control `hello` (from T3) before allowing T5 to submit. Executor receipts record `{requestId,phase,hostInstanceId,claimedAt}` before any side effect. On restart, adopt a live matching host or mark the operation unresolved. Remote views are tagged `meta.remote = {workspaceId, workerId}` so sweep/drain exclusions in T3/T5 can recognize them.

- [ ] **Step 4:** Run `node --test test/remote-worker.integration.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add reserved-view PTY launch and worktree provisioning (#314)`.

---

### Task 5: Queue, follow-up delivery, stop, and recovery (A03)

**Files:**
- Create: `src/remote/queue-machine.mjs` (pure admission/recovery reducer)
- Modify: `src/remote/executor-adapter.mjs` (dispatch, stop, reconcile)
- Test: `test/remote-worker.integration.test.mjs`

**Interfaces:**
- `decideAdmission(view, action) -> {ok:true,runId?}|{problem}` implementing ordered checks `recovery_required` → `session_busy` → `needs_answer` → `workspace_busy`.
- Adapter additions: `enqueueFollowUp({requestId,sessionId,prompt,resumeInterrupted})`, `requestStop({requestId,sessionId,runId})`, `recoverOperations()`, `observations(sessionId)`.
- Run states: `queued → claimed → submitted → settled|outcome_unknown|interrupted`. API/executor claim IDs are the stable `requestId` from T2.

- [ ] **Step 1: Failing fault-injection tests**

Cover: disconnect after API commit, after adapter claim, after submit-before-receipt; duplicate handoff reuses receipt; unknown freezes FIFO; `409 needs_answer` while a dialog is open; explicit `resumeInterrupted` creates a new `runId`; a delayed stop against a replaced host is rejected before `ctx.abort()`; restoring both stores requires matching executor generation before admission.

```js
test("A03: a claimed operation with no evidence becomes outcome_unknown and blocks the queue", async () => {
	const a = await adapter.enqueueFollowUp(req);
	await adapter.crashAfterClaim(a.requestId);
	const recovered = await adapter.recoverOperations();
	assert.equal(recovered.state(a.requestId), "outcome_unknown");
	assert.equal(await adapter.enqueueFollowUp(next).code, "recovery_required");
});
```

- [ ] **Step 2:** Run — FAIL.

- [ ] **Step 3: Implement state machine + adapter flow**

Keep `queue-machine.mjs` pure; every transition is `(state,event)=>state`. Adapter persists claim before contacting the hosted bridge (T3), submits only after readiness + previous `agent_settled`, and maps hosted observations to run outcomes. Stop path checks `(runId,hostInstanceId)` in the Pi callback. Host loss verifies process identity, marks live run `interrupted`, clears dialogs, and requires deliberate resumption. Uncertain items can be closed only by the worker-local recovery action after verifying no pending handoff can execute (stop host if needed).

- [ ] **Step 4:** Run `node --test test/remote-worker.integration.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add durable queue, targeted stop, and recovery (#314)`.

---

### Task 6: Archive, durable session fence, and checkout release (A09)

**Files:**
- Modify: `src/remote/executor-adapter.mjs`, `src/remote/queue-machine.mjs`
- Test: `test/remote-worker.integration.test.mjs`

**Interfaces:**
- `archiveSession({requestId,sessionId,discardQueued}) -> {state:"archiving"|"archived"|problem}`; `listSessions({includeArchived})`.
- Adapter persists `archiveFence` under the same per-view lock used for launch/prompt; release happens only after fence + verified runner/Pi exit, in one ledger transaction.

- [ ] **Step 1: Failing archive tests**

Assert each error branch (`session_busy`, `recovery_required`, `queued_follow_ups`), confirmed queued prompts become `cancelled`, unverifiable shutdown keeps reservation + diagnostic, retry after lost receipt does not disturb a later session's reservation, delayed handoff after fence cannot spawn, archive closes the Attach channel (relay hook injected), and history remains readable while a new session reserves the freed worktree.

- [ ] **Step 2:** Run — FAIL.

- [ ] **Step 3: Implement archive lifecycle**

Admission is serialized with prompt admission/dispatch in `queue-machine`. Executor fences the view before stopping the idle host via the existing lifecycle path. Host exit evidence comes from owned process identity, not elapsed time. `archived` releases only the fencing session's worktree reservation. `listSessions` defaults to current, `includeArchived=true` exposes history. Emit a session event for every transition so T7 clients see them.

- [ ] **Step 4:** Run focused tests + typecheck — PASS.

- [ ] **Step 5: Commit** `feat(remote): add archival fencing and checkout release (#314)`.

---

### Task 7: HTTPS API, mTLS authorization, SSE, and transcript (A05/A06)

**Files:**
- Create: `src/remote/http-api.mjs`, `src/remote/authz.mjs`, `runner/remote-api.mjs`
- Test: `test/remote-transport.integration.test.mjs`, `test/remote-progress.integration.test.mjs`

**Interfaces:**
- `createRemoteApi({store,executor,registry,authorizer,tls,clock}) -> {server}` implementing §4 routes except `/attach` (T9).
- `authorizer.authorize({certificateFingerprint,workspaceId,sessionId}) -> principal`; `revoke(fingerprintOrGrant)` closes matching streams.
- SSE: `snapshot` then `session_updated` with cursor `id`, heartbeat comments every 15 s without cursor movement. Transcript returns the latest 20 user/assistant entries, bounded and sanitized via T1.

- [ ] **Step 1: Failing transport tests**

Use temp CA + server/client certs. Cases: valid mTLS create/list; wrong principal workspace denied; rotation overlap maps both certs to one principal; revoked cert cannot reuse an existing connection and its SSE closes; heartbeat leaves cursor unchanged; expiry forces fresh snapshot; a write during subscription arrives after the snapshot; diagnostic records contain no synthetic prompt text.

- [ ] **Step 2:** Run — FAIL.

- [ ] **Step 3: Implement server**

`node:https` with `requestCert:true`, `rejectUnauthorized:true`, TLS 1.3. Every request (including retries and existing connections) re-checks grant before touching stored data. Stream handler uses `getSessionSnapshot` + `readEventsAfter` from T2, never a second event source. Apply prompt size caps, connection caps, and slow-consumer disconnect with cursor recovery. `runner/remote-api.mjs` is a thin composition root; keep handlers injectable for tests.

- [ ] **Step 4:** Run `node --test test/remote-transport.integration.test.mjs test/remote-progress.integration.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add authenticated HTTPS API and resumable progress (#314)`.

---

### Task 8: Laptop remote backend and workspace dashboard (A07)

**Files:**
- Create: `src/remote/client-backend.mjs`
- Modify: `src/ui/dashboard.ts` (backend selection + workspace grouping only), `src/commands/agent-board.ts` (remote attach handoff)
- Test: `test/dashboard-remote.test.mjs`

**Interfaces:**
- `createRemoteBackend({baseUrl,certificate,ca,cacheDir})` implementing the dashboard's service surface used by `dashboard.ts`: `rows()`, `dispatch(text,opts)`, `reply(id,text)`, `stop(id)`, `archive(id)`, `attachTarget(id)`, plus `workspaces()`.
- Local service stays the default. Remote rows carry `{remote:{workerId,sessionId,workspaceId}, stale:boolean}`; dispatch accepts `workspaceId` from the launch form.

- [ ] **Step 1: Failing dashboard/backend tests**

Feed a fake backend two workspaces with three active sessions in one. Assert grouping by workspace, selected row survives reconnect, disconnect marks last confirmed state stale, receipts clear stored prompt payload, `needs_answer` vs `recovery_required` vs `outcome_unknown` render distinctly, and actions route to the correct backend without touching local rows.

- [ ] **Step 2:** Run — FAIL.

- [ ] **Step 3: Implement backend + minimal UI wiring**

Cache snapshots/cursors and unresolved mutations under the client's private dir. On subscribe, replay from cursor or accept fresh snapshot. `attachTarget` returns the authorized attach URL and host identity for T9. Grouping is a presentation concern only—do not refactor existing row-state logic. Add a launch-form workspace selector sourced from `workspaces()` and keep local cwd flow unchanged.

- [ ] **Step 4:** Run `node --test test/dashboard-remote.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add laptop backend and workspace session list (#314)`.

---

### Task 9: Remote Attach relay over secure WebSocket (A11, new)

**Spec sync:** A11 (automated relay coverage) and U04 (concurrent + tunnel walkthrough) are now recorded in both worktree spec files' acceptance tables. Keep any later edits to this area bilingual in the same commit.

**Files:**
- Create: `src/remote/attach-relay.mjs`, `src/remote/client-attach-transport.mjs`
- Modify: `src/commands/agent-board.ts` (open `PtyAttachComponent` with injected transport), `src/ui/pty-attach.ts` (transport injection seam only)
- Test: `test/remote-attach-relay.integration.test.mjs`

**Interfaces:**
- Server: relay maps an authorized WebSocket at `/v1/sessions/{id}/attach` to the owned host's local socket, preserving the existing JSONL message shapes (`hello,input,resize,interrupt,subscribe_terminal,detach,editor_state`, output frames).
- Client: `openAttachTransport({url,tls}) -> EventEmitter` matching the local socket surface consumed by `PtyAttachComponent`; reconnect reuses `createTerminalAttachClient.reconnect(lastSeq)` semantics. Per-session authorization and host-instance binding are mandatory; no raw public PTY endpoint.

- [ ] **Step 1: Failing relay tests**

Drive a real `PtyAttachComponent` against the relay with a fake host. Assert snapshot→live ordering, keyboard/mouse/resize frames reach the host unchanged, interactive question text is displayed and the answer returns through the same channel, unauthorized session attach is refused, drop→reconnect resumes from the last cursor (or requests a fresh snapshot), and archive closes the channel back to the workspace list.

- [ ] **Step 2:** Run — FAIL.

- [ ] **Step 3: Implement relay + transport seam**

Relay performs per-session auth before proxying and scopes each frame to the bound `instanceId`. Reuse the existing attach client state machine for seq/gap/resync; do not alter frame content or detach semantics (`Ctrl+Left` etc. keep working). Network staleness is surfaced separately from execution state. API restart leaves the host running and the relay re-establishes the channel.

- [ ] **Step 4:** Run `node --test test/remote-attach-relay.integration.test.mjs && npm run typecheck` — PASS.

- [ ] **Step 5: Commit** `feat(remote): add live remote terminal attach channel (#314)`.

---

### Task 10: Release bundle, systemd units, real-Pi gate, and two-machine runbook (A08/A10/U01–U04)

**Files:**
- Create: `deploy/pi-agent-board-remote-api.service`, `deploy/pi-agent-board-remote-executor.service`, `deploy/pi-agent-board-remote-executor.socket`, `scripts/build-remote-bundle.mjs`, `test/remote-bundle.test.mjs`, `test/remote-hosted-control.real.test.mjs`, `test-support/remote-loopback-provider.mjs`, `docs/REMOTE_PILOT.md`
- Modify: `package.json` (worker bundle manifest only; local scripts unchanged)

**Interfaces:**
- Bundle manifest records Board revision, Pi `1.8.0`, Node `22.23.4`, entry points, and extension path. Services run as separate OS identities; the executor socket is API-owned mode `0600`; PTY subprocesses never inherit its listener.
- `PI_BOARD_REMOTE_REAL_PI=1 PI_BOARD_REMOTE_BUNDLE_DIR=/opt/pi-agent-board-remote node --test --test-concurrency=1 test/remote-hosted-control.real.test.mjs` drives the installed executor → reserved-view PTY-only entry → real runner → real Pi with a deterministic loopback provider (no live credentials).

- [ ] **Step 1: Failing bundle test**

Assert the manifest, both entry points, three unit files, and extension path exist in a temp staged bundle; assert the local entry point does not import `node:sqlite` or any `src/remote/server` module on the supported baseline.

- [ ] **Step 2: Implement bundle/systemd + A10 harness**

A10 must use the test file from the checkout matching the bundle revision, temp Board root/Pi config/test worktree, and hold hosted readiness at a checkpoint to prove the first prompt is withheld. Verify prompt binding, automatic continuation (`agent_end` still active), targeted stop with observed `agent_settled.aborted`, and natural completion. Missing/mismatched bundle or unusable PTY fails loudly.

- [ ] **Step 3: Write `docs/REMOTE_PILOT.md` runbook**

Include credential provisioning, registration of one workspace with 3 worktrees, and executable U01 (workspace list → Attach → in-place answer → detach → disconnect/reconnect → follow-up → stop → archive → history → second session), U02 (socket perms + API-only restart preserving run, full shutdown with `ControlGroup`/`cgroup.events populated 0` verification), U03 (dialog stop behavior recorded honestly), and **U04** (three concurrent sessions with per-worktree evidence, plus one end-to-end session through an SSH forwarded port using `-L` or `-R` as appropriate). Record versions, backend `node-pty`, host/run IDs, and observed capacity notes.

- [ ] **Step 4: Verify**

Run: `node --test test/remote-bundle.test.mjs && npm run typecheck && npm run pack:dry`, then `npm run verify`.
Real-Pi A10 and U01–U04 run on 7700K per runbook; record outputs in the PR, marking manual items pending until actually executed.

- [ ] **Step 5: Commit** `feat(remote): add pilot bundle and two-machine validation runbook (#314)`.

---

## Self-Review Notes

- Every spec acceptance ID has exactly one owning task; T2/T7 jointly own A05 (storage replay + transport behavior).
- All later-task interface names (`admitOperation`, `ensureReservedSession`, `decideAdmission`, `installHostedControl`, `openAttachTransport`) are defined in the task that introduces them.
- No placeholders: each task has concrete tests, commands, and commit step. Pilot manual checks remain explicitly marked pending until executed on 7700K.
- Out of scope for this plan: multi-worker scheduling, automatic checkout sync, JSON-RPC runtime alternative, and any rewrite of the existing local attach semantics.
