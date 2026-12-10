# Stale Foreground Projection Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop a delayed, older `sync_foreground` projection from overwriting the terminal row (and its auto-state classification) after `agent_end`, so a finished foreground/hosted session never stays RUNNING.

**Architecture:** The foreground mirror already stamps every projection with a strictly increasing per-view number (`foregroundProjectionCache.nextStamp`). The coordinator now honors that order at the write site: `sync_foreground` records the applied stamp as `state.foregroundStamp` and rejects a strictly older projection as a decided `stale_projection`. The writer floors its next stamp on the persisted one so a restart or clock rollback cannot freeze a view. The `sync_foreground` decision contract changes, so `COORDINATOR_PROTOCOL_VERSION` goes 3 → 4 to replace long-lived coordinators.

**Tech Stack:** Node 22, `node:test` + `assert/strict`, plain ESM `.mjs`, no build step.

**Spec:** `docs/superpowers/specs/2026-12-09-issue-320-stale-foreground-projection-guard-design.md`

## Global Constraints

- Tabs for indentation; English comments and commit messages.
- Conventional commit subjects; the PR number is appended at merge time.
- Run `npm run verify` before claiming completion (`npm test` alone skips the perf gate and coverage thresholds).
- Spec I2: a `sync_foreground` whose projection stamp is strictly older than `state.foregroundStamp` must not change `state.json`.
- Spec I3: only `sync_foreground` writes `foregroundStamp`; every other command kind preserves it (their patches never contain the key).
- Spec I4: a state without `foregroundStamp`, or a projection without a finite numeric `updatedAt`, keeps the pre-fix apply semantics (never stale).
- Spec I5: a rejection is a decided verdict — journaled by the existing reject path, `materializedRevision` unchanged, no `mutate`.
- Spec I6: the guard is a pure predicate over `(incomingStamp, lastForegroundStamp)`; no I/O in the decision layer.
- Reject reason name: `stale_projection`; it is a member of `DECIDED_REJECT_REASONS`.
- `COORDINATOR_PROTOCOL_VERSION` must be exactly `4`.
- Non-goals (do not touch): no serialization queue for `sync_foreground`, no `reconcile()` self-heal, no changes to `reduceEvent`, `deriveSummary`, auto-state classification, evidence writes, or `src/core/foreground-preview-cache.mjs`.
- Tests use `node:test` with `assert/strict`; every fixture lives under a temp dir, never the host repository.

## Review Focus

- **Equal stamps apply**: only a strictly older projection is stale; equal means "already applied" and must not be rejected (a duplicate delivery must stay idempotent).
- **Legacy rows**: a row without `foregroundStamp` accepts any projection and installs the stamp; a stamp-less projection never installs or clears one.
- **Floor wiring**: `writeForegroundState` must read the previous state before allocating the stamp; a stamp below the persisted `foregroundStamp` would freeze the view (every later beat rejected).
- **Other writers preserve the stamp**: `auto_state_classified`, `patch_fields`, `mark_completed`, `run_finalized` patches must not carry `foregroundStamp`.
- **Rejected ≠ retried**: the rejection is journaled once and replied; nothing retries the stale command.
- **Diagnostics**: `sendLifecycleCommand` logs the rejection as a warn `state_command_not_applied` (spec §3.2 documents this; do not re-route it in this change).

## Acceptance mapping

| Task | Spec IDs | Deliverable |
|---|---|---|
| Task 1 | A1, A5 | Pure predicate + `sync_foreground` guard + `DECIDED_REJECT_REASONS` + `ViewState.foregroundStamp` type; unit tests |
| Task 2 | A6 | `nextStamp(viewId, floor)` + `writeForegroundState` floor wiring; unit + service-level tests |
| Task 3 | A2, A3, A4 | Real-coordinator integration proofs: late older projection rejected (A3), service-layer inversion keeps the terminal row + classification (A2), normal turn lands its newest beat (A4) |
| Task 4 | A9 | `COORDINATOR_PROTOCOL_VERSION` = 4 with a pinned test |
| Task 5 | A7, A8, U1 | `npm run verify` gate + acceptance reconciliation record |

Spec §5 testability split → tasks: predicate + decision (Task 1, unit), `nextStamp` (Task 2, unit), `writeForegroundState` shell (Task 2, service-level integration), coordinator end-to-end (Task 3, integration).

A4 note (refinement of the spec wording "zero `stale_projection` rejections"): the `agent_start` beat is fire-and-forget and may legitimately arrive after the `message_end` beat; rejecting that older beat is the guard working, not a regression. A4 therefore pins the invariant that matters — the newest beat (maximum stamp) is applied and the row settles — and does not assert zero rejections of older beats.

---

### Task 1: Decision layer — stale projection guard (A1, A5)

**Files:**
- Modify: `src/core/state-commands.mjs` (`DECIDED_REJECT_REASONS` at `:74-83`, new predicate after `commandRejectDiagnostic` at `:98-103`, `sync_foreground` case at `:612-619`)
- Modify: `src/core/types.mjs:114-140` (`ViewState` typedef)
- Test: `test/state-commands.test.mjs`

**Interfaces:**
- Produces: `isStaleForegroundProjection(incomingStamp: unknown, lastForegroundStamp: unknown): boolean` — exported from `src/core/state-commands.mjs`; `true` only when both arguments are finite numbers and `incomingStamp < lastForegroundStamp`.
- Produces: `sync_foreground` decisions now carry `mutate.state.foregroundStamp` (number) when the projection's `updatedAt` is a finite number, and reject with reason `"stale_projection"` for a strictly older stamp.
- Consumes: nothing from other tasks.

- [ ] **Step 1: Write the failing tests**

In `test/state-commands.test.mjs`, extend the import on line 3:

```js
import { validateCommand, decideStateTransition, commandRejectDiagnostic, isStaleForegroundProjection, DECIDED_REJECT_REASONS, STATE_COMMAND_KINDS, COMMAND_SOURCES, TRANSIENT_KINDS, PATCHABLE_FIELDS } from "../src/core/state-commands.mjs";
```

Append at the end of the file:

```js
// -- issue #320: stale foreground projection guard --

test("isStaleForegroundProjection: only a strictly older numeric pair is stale", () => {
	assert.equal(isStaleForegroundProjection(99, 100), true);
	assert.equal(isStaleForegroundProjection(100, 100), false);
	assert.equal(isStaleForegroundProjection(101, 100), false);
	// Missing / non-numeric stamps on either side keep the pre-guard semantics.
	assert.equal(isStaleForegroundProjection(undefined, 100), false);
	assert.equal(isStaleForegroundProjection("99", 100), false);
	assert.equal(isStaleForegroundProjection(Number.NaN, 100), false);
	assert.equal(isStaleForegroundProjection(Number.POSITIVE_INFINITY, 100), false);
	assert.equal(isStaleForegroundProjection(99, undefined), false);
	assert.equal(isStaleForegroundProjection(99, "100"), false);
	assert.equal(isStaleForegroundProjection(99, null), false);
});

function foregroundBeat(updatedAt, overrides = {}) {
	return {
		...baseCmd, source: "service", kind: "sync_foreground",
		payload: { projection: { semanticState: "working", processState: "alive", summary: "Running…", updatedAt, ...overrides } },
	};
}

test("sync_foreground rejects a strictly older projection as stale_projection (issue #320)", () => {
	const state = { ...liveState, foregroundStamp: 100 };
	const d = decideStateTransition(foregroundBeat(99, { semanticState: "idle", processState: "exited" }), state, null, 50);
	assert.deepEqual(d, { action: "reject", reason: "stale_projection" });
	assert.equal(DECIDED_REJECT_REASONS.has("stale_projection"), true);
	assert.equal(commandRejectDiagnostic("sync_foreground", "Foreground mirror", "stale_projection", "tail").level, "info");
});

test("sync_foreground applies an equal or newer stamp and records it (issue #320)", () => {
	const equal = decideStateTransition(foregroundBeat(100), { ...liveState, foregroundStamp: 100 }, null, 50);
	assert.equal(equal.action, "apply");
	assert.equal(equal.mutate.state.foregroundStamp, undefined, "an unchanged stamp is not in the diff");
	assert.equal(equal.mutate.state.currentRunId, null, "the forced-null run id still applies");

	const newer = decideStateTransition(foregroundBeat(101, { semanticState: "idle", processState: "exited" }), { ...liveState, foregroundStamp: 100 }, null, 50);
	assert.equal(newer.action, "apply");
	assert.equal(newer.mutate.state.foregroundStamp, 101);
	assert.equal(newer.mutate.state.semanticState, "idle");
	assert.equal(newer.mutate.state.processState, "exited");
});

test("sync_foreground without stamps keeps the legacy apply semantics (issue #320)", () => {
	// Legacy row (no foregroundStamp) + an old-looking stamp: applies and installs the stamp.
	const legacy = decideStateTransition(foregroundBeat(5), { ...liveState, updatedAt: 5 }, null, 50);
	assert.equal(legacy.action, "apply");
	assert.equal(legacy.mutate.state.foregroundStamp, 5);
	// Stamp-less projection on a guarded row: applies and preserves the recorded stamp.
	const bare = { ...baseCmd, source: "service", kind: "sync_foreground", payload: { projection: { semanticState: "idle", processState: "exited" } } };
	const d = decideStateTransition(bare, { ...liveState, foregroundStamp: 100 }, null, 50);
	assert.equal(d.action, "apply");
	assert.equal(d.mutate.state.semanticState, "idle");
	assert.equal(d.mutate.state.foregroundStamp, undefined);
});

test("non-foreground writers never carry foregroundStamp in their patches (issue #320, spec I3/A5)", () => {
	const guarded = { ...liveState, foregroundStamp: 500 };
	const idleGuarded = { ...manualCompletedState, semanticState: "idle", autoState: { source: "model" }, foregroundStamp: 500 };
	const cases = [
		["auto_state_classified", baseCmd, { ...manualCompletedState, semanticState: "idle", autoState: { source: "heuristic" }, foregroundStamp: 500 }, null],
		["patch_fields", { ...baseCmd, source: "service", kind: "patch_fields", payload: { state: { lastVisitedAt: 1 } } }, guarded, makeStatus()],
		["mark_completed", { ...baseCmd, source: "dashboard-user", kind: "mark_completed", payload: {} }, idleGuarded, null],
		["run_finalized", { ...baseCmd, source: "job-runner", kind: "run_finalized", payload: { exitCode: 0, endedAt: 100 } }, guarded, makeStatus()],
	];
	for (const [kind, cmd, state, status] of cases) {
		const d = decideStateTransition(cmd, state, status, 100);
		assert.equal(d.action, "apply", `${kind} must apply against the fixture`);
		assert.equal(Object.hasOwn(d.mutate.state ?? {}, "foregroundStamp"), false, `${kind} must not patch foregroundStamp`);
	}
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/state-commands.test.mjs`
Expected: FAIL — `isStaleForegroundProjection` is not exported (import error), and the `stale_projection` cases do not reject.

- [ ] **Step 3: Add the reject reason**

In `src/core/state-commands.mjs`, extend the frozen set:

```js
export const DECIDED_REJECT_REASONS = Object.freeze(new Set([
	"manual_fence",
	"stale_run",
	"no_change",
	"busy",
	"revision_conflict",
	"unknown_view",
	"unknown_kind",
	"field_not_allowed",
	"source_not_allowed",
	// issue #320: a sync_foreground projection strictly older than the last one
	// applied for the view (see isStaleForegroundProjection).
	"stale_projection",
]));
```

- [ ] **Step 4: Add the pure predicate**

Directly below `commandRejectDiagnostic` in `src/core/state-commands.mjs` (before the `PATCHABLE_FIELDS` JSDoc):

```js
/**
 * Issue #320: whether a foreground projection is too old to apply.
 *
 * Foreground mirrors are fire-and-forget and every command pays its own
 * ensure probe, so two beats can reach the coordinator in either order. The
 * writer stamps each projection with a strictly increasing per-view number
 * (`foregroundProjectionCache.nextStamp`) and `sync_foreground` records the
 * applied stamp on `state.foregroundStamp`; a projection strictly older than
 * that record must not overwrite the newer row.
 *
 * A missing or non-finite stamp on either side is never stale: legacy rows and
 * stamp-less projections keep the pre-guard apply semantics (spec I4).
 * Pure: numbers in, boolean out (spec I6).
 * @param {unknown} incomingStamp `payload.projection.updatedAt`
 * @param {unknown} lastForegroundStamp `currentState.foregroundStamp`
 * @returns {boolean}
 */
export function isStaleForegroundProjection(incomingStamp, lastForegroundStamp) {
	return isFiniteStamp(incomingStamp) && isFiniteStamp(lastForegroundStamp) && incomingStamp < lastForegroundStamp;
}

/** @param {unknown} value */
function isFiniteStamp(value) {
	return typeof value === "number" && Number.isFinite(value);
}
```

- [ ] **Step 5: Guard the `sync_foreground` decision**

Replace the `sync_foreground` case in `decideStateTransition` (`src/core/state-commands.mjs:612-619`) with:

```js
		case "sync_foreground": {
			// Foreground mirrors never own a background run: the projection is the
			// caller's, but currentRunId stays null regardless of what it carries.
			// Issue #320: two mirrors can reach the coordinator in either order
			// (each command pays its own ensure probe), so honor the writer's
			// monotonic stamp — a strictly older projection is a decided reject
			// (journaled, no mutate), never an overwrite of the newer row.
			const projection = command.payload.projection;
			if (isStaleForegroundProjection(projection.updatedAt, currentState.foregroundStamp)) {
				return reject("stale_projection");
			}
			const stateClone = cloneJson(currentState);
			Object.assign(stateClone, projection);
			stateClone.currentRunId = null;
			// Only this kind writes the stamp (spec I3); stamp-less projections
			// leave the recorded value untouched (spec I4).
			if (isFiniteStamp(projection.updatedAt)) stateClone.foregroundStamp = projection.updatedAt;
			return { action: "apply", reason: command.kind, mutate: { state: diffFields(currentState, stateClone) } };
		}
```

- [ ] **Step 6: Document the field on the type**

In `src/core/types.mjs`, add one property to the `ViewState` typedef right after the `materializedRevision` line (`:140`):

```js
 * @property {number} [foregroundStamp] Monotonic stamp of the last applied `sync_foreground` projection (issue #320). The coordinator rejects a strictly older projection as `stale_projection`; only `sync_foreground` writes it. Absent on rows no foreground mirror has touched since the guard shipped.
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `node --test test/state-commands.test.mjs`
Expected: PASS — all tests, including the pre-existing `sync_foreground applies the caller projection but forces currentRunId null` and the `F-lift` fence test (their projections carry no stamp).

- [ ] **Step 8: Run the neighbor suites that share the decision layer**

Run: `node --test test/auto-state.test.mjs test/coordinator-journal.test.mjs`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add src/core/state-commands.mjs src/core/types.mjs test/state-commands.test.mjs
git commit -m "feat(state): reject stale foreground projections in sync_foreground (issue #320)"
```

---

### Task 2: Stamp floor — `nextStamp(viewId, floor)` and the `writeForegroundState` wiring (A6)

**Files:**
- Modify: `src/core/foreground-projection-cache.mjs:49-55` (`nextStamp`)
- Modify: `src/runtime/service.mjs:1017-1022` (`writeForegroundState`)
- Test: `test/foreground-projection-cache.test.mjs`, `test/service.test.mjs`

**Interfaces:**
- Consumes: `state.foregroundStamp` written by Task 1's `sync_foreground` decision.
- Produces: `foregroundProjectionCache.nextStamp(viewId: string, floor: number = 0): number` — returns `max(Date.now(), lastStamp + 1, floor + 1)` and remembers it as the view's last stamp. Without a floor the behavior is byte-for-byte the old one.

- [ ] **Step 1: Write the failing unit test**

Append to `test/foreground-projection-cache.test.mjs`:

```js
test("nextStamp stays above the persisted floor even when the clock is behind it (issue #320)", () => {
	const cache = createForegroundProjectionCache();
	const realNow = Date.now;
	Date.now = () => 1_000;
	try {
		const floor = 5_000; // a foregroundStamp persisted before a restart / clock rollback
		assert.equal(cache.nextStamp("v1", floor), floor + 1);
		assert.equal(cache.nextStamp("v1", floor), floor + 2, "the in-process counter still wins once it is ahead");
		assert.equal(cache.nextStamp("v2"), 1_000, "no floor keeps the wall-clock behavior");
		assert.equal(cache.nextStamp("v3", 900), 1_000, "a floor below the clock does not raise the stamp");
	} finally {
		Date.now = realNow;
	}
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test test/foreground-projection-cache.test.mjs`
Expected: FAIL — `nextStamp("v1", 5000)` returns `1000` (the floor is ignored).

- [ ] **Step 3: Implement the floor**

In `src/core/foreground-projection-cache.mjs`, replace `nextStamp`:

```js
	/**
	 * Issue #320: `floor` is the view's persisted `foregroundStamp` — the last
	 * stamp the coordinator applied. A restarted process (empty counter) or a
	 * clock that moved backwards must still allocate ABOVE it: the coordinator
	 * rejects anything strictly older, so a stamp below the floor would freeze
	 * the view (every later beat rejected as stale_projection).
	 * @param {string} viewId
	 * @param {number} [floor]
	 */
	function nextStamp(viewId, floor = 0) {
		const last = stamps.get(viewId) ?? 0;
		const stamp = Math.max(Date.now(), last + 1, floor + 1);
		stamps.set(viewId, stamp);
		return stamp;
	}
```

- [ ] **Step 4: Run the unit test to verify it passes**

Run: `node --test test/foreground-projection-cache.test.mjs`
Expected: PASS (the pre-existing "nextStamp is strictly increasing per view even when the clock is frozen" test still passes: floor `0` never raises a stamp).

- [ ] **Step 5: Write the failing service-level test**

Add the import next to the other core imports at the top of `test/service.test.mjs` (line 17 area):

```js
import { sendStateCommand } from "../src/core/coordinator-client.mjs";
```

(Task 3 uses this import too.) Append to `test/service.test.mjs`:

```js
test("a foreground beat is stamped above the persisted foregroundStamp (issue #320, spec A6)", async () => {
	const root = freshRoot();
	const realNow = Date.now;
	// A stamp persisted by an earlier process (or before a clock rollback) that
	// sits ABOVE the current wall clock: the next beat must still exceed it.
	const persisted = 1_700_000_000_000;
	Date.now = () => persisted - 60_000;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const seeded = readState(root, "v1");
		seeded.foregroundStamp = persisted;
		writeState(root, seeded);
		const sent = [];
		const svc = service(root, { sendStateCommand: async (_root, cmd) => { sent.push(cmd); return { status: "applied", reason: cmd.kind }; } });
		await svc.syncHostedEvent("v1", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
		const beats = await waitFor(() => {
			const found = sent.filter((c) => c.kind === "sync_foreground");
			return found.length >= 1 ? found : null;
		});
		assert.ok(beats, "the tool event produced a sync_foreground beat");
		const stamp = beats[0].payload.projection.updatedAt;
		assert.ok(stamp > persisted, `stamp ${stamp} must exceed the persisted floor ${persisted}`);
	} finally {
		Date.now = realNow;
		rmSync(root, { recursive: true, force: true });
	}
});
```

- [ ] **Step 6: Run it to verify it fails**

Run: `node --test --test-name-pattern "issue #320, spec A6" test/service.test.mjs`
Expected: FAIL — the stamp equals the pinned wall clock (`persisted - 60_000`), which is below the floor.

- [ ] **Step 7: Wire the floor into `writeForegroundState`**

In `src/runtime/service.mjs`, replace the first three lines of the `writeForegroundState` body (the comment, `const stamp = …`, and `const projected = …`) with:

```js
		// Issue #225: a strictly increasing stamp lets the next disk rebuild tell a stale
		// snapshot from this write, even when both land in the same millisecond.
		// Issue #320: read the previous state FIRST and floor the stamp on its
		// persisted foregroundStamp — after a restart or a clock rollback the
		// in-process counter is empty, and a stamp below the coordinator's
		// recorded one would be rejected as stale_projection forever.
		const previous = readState(root, row.meta.id) ?? row.state ?? null;
		const floor = typeof previous?.foregroundStamp === "number" && Number.isFinite(previous.foregroundStamp)
			? previous.foregroundStamp
			: 0;
		const stamp = foregroundProjectionCache.nextStamp(row.meta.id, floor);
		const projected = projectViewState(status, stamp, previous);
```

The rest of the function (`foregroundProjectionCache.remember(row.meta.id, status, stamp);` onward) is unchanged.

- [ ] **Step 8: Run the service test to verify it passes**

Run: `node --test --test-name-pattern "issue #320, spec A6" test/service.test.mjs`
Expected: PASS.

- [ ] **Step 9: Run the existing foreground-mirror suites**

Run: `node --test --test-name-pattern "issue 113|issue 225|issue #145" test/service.test.mjs`
Expected: PASS (the floor is `0` for rows without `foregroundStamp`, so existing behavior is unchanged).

- [ ] **Step 10: Commit**

```bash
git add src/core/foreground-projection-cache.mjs src/runtime/service.mjs test/foreground-projection-cache.test.mjs test/service.test.mjs
git commit -m "fix(service): floor foreground stamps on the persisted foregroundStamp (issue #320)"
```

---

### Task 3: Integration proofs against the real coordinator (A2, A3, A4)

**Files:**
- Test: `test/state-coordinator.integration.test.mjs` (A3; helpers `legacyRowState`, `startCoordinator`, `waitFor`, `waitForExit`, `isAlive`, `readJournal`, `sendStateCommand` already exist in the file)
- Test: `test/service.test.mjs` (A2, A4; `startTrackedCoordinator`, `waitFor`, `readDiagnostics`, `sendStateCommand` import from Task 2)

**Interfaces:**
- Consumes: Task 1's guard (`stale_projection`, `foregroundStamp` on the materialized state) and Task 2's floor.
- Produces: no production code; tests only.

- [ ] **Step 1: Write the failing A3 test**

Append to `test/state-coordinator.integration.test.mjs`:

```js
test("issue #320 A3: the coordinator rejects a late older sync_foreground as stale_projection", async (t) => {
	const root = freshRoot();
	let child = null;
	t.after(async () => {
		if (child && isAlive(child.pid)) { child.kill("SIGTERM"); await waitForExit(child); }
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	createView(root, { id: "v1", name: "x", cwd: root });
	writeState(root, legacyRowState("v1"));
	child = startCoordinator(root);
	await waitFor(() => existsSync(P.coordinatorEndpointPathFor(process.platform, root)));

	const beat = (updatedAt, semanticState, processState) => ({
		type: "state_command", viewId: "v1", source: "service", kind: "sync_foreground",
		payload: { projection: { viewId: "v1", semanticState, processState, summary: "beat", updatedAt, currentRunId: null } },
	});
	// The terminal projection (newer stamp) lands first …
	const terminal = await sendStateCommand(root, beat(2000, "idle", "exited"));
	assert.equal(terminal.status, "applied");
	const afterTerminal = readState(root, "v1");
	assert.equal(afterTerminal.semanticState, "idle");
	assert.equal(afterTerminal.foregroundStamp, 2000);
	// … then the mid-turn projection that was delayed in flight.
	const late = await sendStateCommand(root, { ...beat(1000, "working", "alive"), commandId: "late-320" });
	assert.deepEqual(late, { status: "rejected", reason: "stale_projection", materializedRevision: terminal.materializedRevision });
	const afterLate = readState(root, "v1");
	assert.equal(afterLate.semanticState, "idle", "the late projection must not overwrite the terminal row");
	assert.equal(afterLate.processState, "exited");
	assert.equal(afterLate.foregroundStamp, 2000);
	assert.equal(afterLate.materializedRevision, terminal.materializedRevision, "a decided reject does not bump the revision");
	const record = readJournal(root).find((r) => r.command?.commandId === "late-320");
	assert.equal(record?.result?.status, "rejected");
	assert.equal(record?.result?.reason, "stale_projection");
	assert.equal(record?.mutate, undefined, "a rejection journals no patch");
});
```

- [ ] **Step 2: Run A3 to verify it fails before Tasks 1–2 are in place (or passes once they are)**

Run: `node --test --test-name-pattern "issue #320 A3" test/state-coordinator.integration.test.mjs`
Expected after Tasks 1–2: PASS. (Before Task 1 it would FAIL with `late.status === "applied"` and `afterLate.semanticState === "working"` — the reproduced defect.)

- [ ] **Step 3: Write the A2 and A4 tests**

Append to `test/service.test.mjs`:

```js
test("issue #320 A2: a late mid-turn projection cannot clobber the agent_end row or its classification", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const text = "All done with the long task.";
		// Arrival inversion only: the mid-turn message_end beat is held back past
		// agent_end's awaited terminal write, exactly like a slower ensure probe.
		const results = [];
		const delayed = service(root, {
			sendStateCommand: async (targetRoot, cmd) => {
				const projection = cmd.kind === "sync_foreground" ? cmd.payload?.projection : null;
				const midTurn = projection?.semanticState === "working" && projection.latestAssistantPreview === text;
				if (midTurn) await new Promise((resolve) => setTimeout(resolve, 150));
				const result = await sendStateCommand(targetRoot, cmd);
				results.push({ kind: cmd.kind, midTurn, result });
				return result;
			},
		});
		await delayed.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await delayed.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		await delayed.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const late = await waitFor(() => results.find((r) => r.midTurn) ?? null, 3000);
		assert.ok(late, "the delayed mid-turn beat was dispatched");
		assert.equal(late.result.status, "rejected");
		assert.equal(late.result.reason, "stale_projection");
		// Let the remaining fire-and-forget beats settle before reading the row.
		await new Promise((resolve) => setTimeout(resolve, 150));
		const final = readState(root, "v1");
		assert.equal(final.semanticState, "idle");
		assert.equal(final.processState, "exited");
		assert.equal(final.latestAssistantPreview, text);
		assert.ok(final.autoState && final.autoState.semanticState === "idle", "the agent_end classification survives the late beat");
		assert.equal(final.foregroundStamp > 0, true);
		assert.equal(
			readDiagnostics(root, "v1").some((d) => d.code === "state_command_not_applied" && d.details?.reason === "stale_projection"),
			true,
			"sendLifecycleCommand records the decided reject as a warn (spec §3.2)",
		);
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue #320 A4: a normal foreground turn through the real coordinator lands its newest beat", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const text = "A normal turn ends here.";
		const beats = [];
		const svc = service(root, {
			sendStateCommand: async (targetRoot, cmd) => {
				const result = await sendStateCommand(targetRoot, cmd);
				if (cmd.kind === "sync_foreground") beats.push({ stamp: cmd.payload.projection.updatedAt, result });
				return result;
			},
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await svc.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });
		await new Promise((resolve) => setTimeout(resolve, 200));

		const final = readState(root, "v1");
		assert.equal(final.semanticState, "idle");
		assert.equal(final.processState, "exited");
		assert.equal(final.latestAssistantPreview, text);
		assert.ok(final.autoState && final.autoState.semanticState === "idle", "the turn's classification is materialized");
		assert.ok(beats.length >= 3, `expected agent_start, message_end and agent_end beats, got ${beats.length}`);
		const maxStamp = Math.max(...beats.map((b) => b.stamp));
		for (const b of beats.filter((x) => x.stamp === maxStamp)) {
			assert.equal(b.result.status, "applied", "the newest beat must never be rejected");
		}
		assert.equal(final.foregroundStamp, maxStamp, "the row records the newest applied stamp");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});
```

- [ ] **Step 4: Run A2 and A4**

Run: `node --test --test-name-pattern "issue #320 A2|issue #320 A4" test/service.test.mjs`
Expected: PASS. (A2 fails before Task 1 with `final.semanticState === "working"` — the reported defect.)

- [ ] **Step 5: Run the three touched files together, twice, to check for flakiness**

Run: `node --test test/state-coordinator.integration.test.mjs test/service.test.mjs test/state-commands.test.mjs test/foreground-projection-cache.test.mjs && node --test --test-name-pattern "issue #320" test/state-coordinator.integration.test.mjs test/service.test.mjs`
Expected: PASS both times.

- [ ] **Step 6: Commit**

```bash
git add test/state-coordinator.integration.test.mjs test/service.test.mjs
git commit -m "test: coordinator and service integration proofs for the stale projection guard (issue #320)"
```

---

### Task 4: Coordinator protocol bump 3 → 4 (A9)

**Files:**
- Modify: `src/core/coordinator-protocol.mjs:1-14`
- Test: `test/coordinator-client.test.mjs`

**Interfaces:**
- Produces: `COORDINATOR_PROTOCOL_VERSION === 4`; `ensureCoordinator` refuses (and replaces) any coordinator whose pong reports `< 4`.

- [ ] **Step 1: Write the failing test**

Append to `test/coordinator-client.test.mjs`:

```js
test("A9 (issue #320): the sync_foreground stale-projection guard ships as protocol 4", async (t) => {
	assert.equal(COORDINATOR_PROTOCOL_VERSION, 4);
	// A live version-3 coordinator still applies every projection wholesale; the
	// bump makes ensureCoordinator replace it instead of trusting it.
	const fake = await startFakeServer({ protocolVersion: 3 }); // in-process fake: no lease pid to SIGTERM
	t.after(() => fake.close());

	const ensured = await ensureCoordinator(fake.root, { runnerScript: COORDINATOR_SCRIPT });
	assert.deepEqual(ensured, { ok: false, error: "coordinator_stale_protocol" });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test --test-name-pattern "A9 \(issue #320\)" test/coordinator-client.test.mjs`
Expected: FAIL — `COORDINATOR_PROTOCOL_VERSION` is `3`.

- [ ] **Step 3: Bump the version and its doc**

In `src/core/coordinator-protocol.mjs`, extend the doc comment and change the constant:

```js
 * Version 3 adds mark_holding / clear_holding (issue #145).
 *
 * Version 4 changes the sync_foreground decision contract (issue #320): a
 * projection strictly older than the view's recorded foregroundStamp is
 * rejected as stale_projection. A long-lived version-3 coordinator would keep
 * applying every projection wholesale, so it must be replaced, not served.
 */
export const COORDINATOR_PROTOCOL_VERSION = 4;
```

- [ ] **Step 4: Run the client suite**

Run: `node --test test/coordinator-client.test.mjs test/state-coordinator.integration.test.mjs`
Expected: PASS (the existing `assert.ok(COORDINATOR_PROTOCOL_VERSION >= 3)` and the symbolic pong assertion adapt automatically).

- [ ] **Step 5: Commit**

```bash
git add src/core/coordinator-protocol.mjs test/coordinator-client.test.mjs
git commit -m "chore(coordinator): bump the protocol version to 4 for the sync_foreground guard (issue #320)"
```

---

### Task 5: Full gate and acceptance reconciliation (A7, A8, U1)

**Files:**
- Modify: `docs/superpowers/plans/2026-12-09-issue-320-stale-foreground-projection-guard.md` (append the reconciliation record below)

- [ ] **Step 1: Run the full gate**

Run: `npm run verify` (typecheck + perf gate + tests + coverage thresholds + pack dry-run)
Expected: every phase exits 0. Record the pass/fail counts it prints.

- [ ] **Step 2: Record the reconciliation**

Append this section to the plan, filling each row with the command actually run and its observed result; `U1` stays `pending` until the merged commit is deployed to the production clone:

```markdown
## Acceptance reconciliation (issue #320)

| ID | Task | Command / step | Result |
|---|---|---|---|
| A1 | 1 | `node --test test/state-commands.test.mjs` | <pass N / fail 0> |
| A2 | 3 | `node --test --test-name-pattern "issue #320 A2" test/service.test.mjs` | <pass> |
| A3 | 3 | `node --test --test-name-pattern "issue #320 A3" test/state-coordinator.integration.test.mjs` | <pass> |
| A4 | 3 | `node --test --test-name-pattern "issue #320 A4" test/service.test.mjs` | <pass> |
| A5 | 1 | `node --test test/state-commands.test.mjs` | <pass> |
| A6 | 2 | `node --test test/foreground-projection-cache.test.mjs` + `--test-name-pattern "issue #320, spec A6" test/service.test.mjs` | <pass> |
| A7 | 5 | `npm run typecheck` | <exit 0> |
| A8 | 5 | `npm run verify` | <phases + totals> |
| A9 | 4 | `node --test test/coordinator-client.test.mjs` | <pass> |
| U1 | — | production-clone upgrade + 5-turn smoke | pending (requires the merged commit deployed to `~/.pi/agent/git/github.com/zhuxixi/pi-agent-board` and Pi restarted) |
```

- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/plans/2026-12-09-issue-320-stale-foreground-projection-guard.md
git commit -m "docs(plan): mark issue 320 acceptance reconciliation"
```

## Acceptance reconciliation (issue #320)

| ID | Task | Command / step | Result |
|---|---|---|---|
| A1 | 1 | `node --test test/state-commands.test.mjs` | pass 65 / fail 0 (skipped 0); covers `sync_foreground rejects a strictly older projection as stale_projection (issue #320)` |
| A2 | 3 | `node --test --test-name-pattern "issue #320 A2" test/service.test.mjs` | pass 1 / fail 0 — `issue #320 A2: a late mid-turn projection cannot clobber the agent_end row or its classification` |
| A3 | 3 | `node --test --test-name-pattern "issue #320 A3" test/state-coordinator.integration.test.mjs` | pass 1 / fail 0 — `issue #320 A3: the coordinator rejects a late older sync_foreground as stale_projection` |
| A4 | 3 | `node --test --test-name-pattern "issue #320 A4" test/service.test.mjs` | pass 1 / fail 0 — `issue #320 A4: a normal foreground turn through the real coordinator lands its newest beat` |
| A5 | 1 | `node --test test/state-commands.test.mjs` | pass 65 / fail 0 (skipped 0, same run as A1); covers `non-foreground writers never carry foregroundStamp in their patches (issue #320, spec I3/A5)` |
| A6 | 2 | `node --test test/foreground-projection-cache.test.mjs` + `--test-name-pattern "issue #320, spec A6" test/service.test.mjs` | pass 6 / fail 0; then pass 1 / fail 0 — `nextStamp stays above the persisted floor even when the clock is behind it (issue #320)` and `a foreground beat is stamped above the persisted foregroundStamp (issue #320, spec A6)` |
| A7 | 5 | `npm run typecheck` | exit 0, no diagnostics |
| A8 | 5 | `npm run verify` | exit 0 — typecheck clean; test:perf pass 3 / fail 0; test pass total 2220 / fail 0 (unit 1527/0, process 693/0, skips 7+2), no leaked coordinators; test:coverage pass total 2218 / fail 0 (unit 1527/0, process 691/0, skips 7+4 — the two extra skips are the issue #305 `NODE_V8_COVERAGE` exclusion); coverage All files 93.57% lines / 91.7% funcs / 84.73% branch vs thresholds 85 / 80 / 70; pack:dry 352 files, 1.8 MB tarball |
| A9 | 4 | `node --test test/coordinator-client.test.mjs` | pass 36 / fail 0 — includes `A9 (issue #320): the sync_foreground stale-projection guard ships as protocol 4` |
| A6 (final review P2) | fix | `node --test --test-name-pattern "legacy row's updatedAt" test/service.test.mjs` | pass 1 / fail 0 — spec §3.1 floor fallback restored (foregroundStamp → updatedAt → 0) |
| U1 | — | production-clone upgrade + 5-turn smoke | pending (requires the merged commit deployed to `~/.pi/agent/git/github.com/zhuxixi/pi-agent-board` and Pi restarted) |
