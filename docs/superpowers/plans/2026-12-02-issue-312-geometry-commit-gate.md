# Geometry commit gate in attach (issue #312) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `commitCommittedView` publish only frames the local xterm consumed at the geometry the child rendered them for, so a mismatched snapshot frame or an in-flight frame across a local resize can no longer paint the child's status block twice.

**Architecture:** Four coordinated changes in the attach UI. (C1) Hydrate the snapshot at the geometry `snapshot_begin` advertised, then (C2) resize to the component target under a closed gate and re-derive the #205 wheel floor. (C3) Fail closed — one bounded resync — when a frame overflows at its own geometry. (C4) Gate every commit on "no pending resize intent", with a drained-parser commit-on-open and a per-intent 250 ms degraded deadline. Pure predicates live in `src/core/*.mjs` and are unit-tested without xterm; `src/ui/pty-attach.ts` is a thin shell; integration coverage drives the real `PtyAttachComponent` through the real attach-client message path with a scripted socket and a virtual clock.

**Tech Stack:** TypeScript (`src/ui/pty-attach.ts`, loaded via `--experimental-transform-types`), ESM `.mjs` core modules, `@xterm/headless`, `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-02-issue-312-geometry-commit-gate-design.md`

## Global Constraints

- Tabs for indentation; English comments and commit messages.
- Conventional commit subjects (`fix`/`test`/`docs`/`refactor`), referencing `(issue #312)` until the PR number exists.
- Pure functions with a thin I/O shell: new predicates go in `src/core/`, the component only calls them.
- Focus runs: `node --test <file>`. Canonical regression: `npm test` (includes the leaked-coordinator gate). Done means `npm run verify` passes: typecheck + perf gate + tests + coverage thresholds (lines 85 / funcs 80 / branches 70) + pack:dry.
- Zero-resize contract: when `snapshot_begin` geometry equals the component target there is no early size-sync, no post-hydration resize, no gate (A10).
- `commitCommittedView` must never run while `parserWritesInFlight > 0` or `localHydrationState === "hydrating"`.
- Every geometry change (`noteGeometryIntent`) closes the gate; only a target-geometry `F` (`resizeIntentEvidenceFromRecords`), `budgetElapsed`, or the per-intent 250 ms deadline opens it.
- Research/spec drafts stay under `~/.github-issue-driven/`; only the spec copy in `docs/superpowers/specs/` enters the repo.
- `git add <file>` by file; never `git add -A`.

## Review Focus

1. A #284 latched session that lost the reporter capability (`frameWitnessAvailable=false`, `witnessLatched=true`) is resized: the gate must not freeze it — Task 5 case `latch-after-capability-loss`.
2. A view whose attach budget already expired is resized again and an `F` is pending: the reflowed buffer must still not be committed before the `F` — Task 5 case `override-is-per-intent`.
3. An upstream anomaly — begin advertises the target size but the frame is wider: overflow must resync exactly once, then wait for the deadline, never loop — Task 4 cases `A6` and `A7`. (A truly sizeless `snapshot_begin` never reaches the component — the client drops it, terminal-attach-client.mjs:524 — and stays an uncovered client-contract follow-up.)
4. A same-geometry attach must emit no resize, no resync, no gate diagnostics — Task 3 case `A10-same-geometry`.
5. The production 65-row frame topology must keep the #205 floor pins at 27/27 and forward the first wheel notch — Task 3 step "Run A9", re-run in Task 5 after the gate lands.

---

### Task 1: `hydrateOverflowed` — the overflow predicate (A3)

**Files:**
- Modify: `src/core/pty-scroll.mjs` (after `historyFloorAfterHydrate`, ~line 400)
- Test: `test/pty-scroll.test.mjs` (append; add `hydrateOverflowed` to the import list at the top)

**Interfaces:**
- Produces: `hydrateOverflowed(baseYAfter: number, scrollbackLines: number | undefined): boolean` — exported from `src/core/pty-scroll.mjs`.

- [ ] **Step 1: Write the failing tests**

Append to `test/pty-scroll.test.mjs` (and add `hydrateOverflowed` to the import list):

```js
test("hydrateOverflowed is true only when hydration manufactured rows", () => {
	assert.equal(hydrateOverflowed(27, 0), true);
	assert.equal(hydrateOverflowed(127, 100), true);
	assert.equal(hydrateOverflowed(10, 10), false);
	assert.equal(hydrateOverflowed(5, 10), false);
	assert.equal(hydrateOverflowed(0, 0), false);
	assert.equal(hydrateOverflowed(0, undefined), false);
	assert.equal(hydrateOverflowed(3, undefined), true);
	assert.equal(hydrateOverflowed(Number.NaN, 4), false);
});

test("historyFloorAfterHydrate agrees with hydrateOverflowed on every case", () => {
	for (const [baseY, scrollbackLines] of [[27, 0], [127, 100], [10, 10], [5, 10], [0, 0], [3, undefined], [Number.NaN, 4], [-1, 0]]) {
		const overflowed = hydrateOverflowed(baseY, scrollbackLines);
		const floor = historyFloorAfterHydrate(baseY, scrollbackLines);
		if (overflowed) assert.equal(floor, Math.max(0, Math.floor(baseY)), `baseY=${baseY} scrollback=${scrollbackLines}`);
		else assert.equal(floor, 0, `baseY=${baseY} scrollback=${scrollbackLines}`);
	}
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/pty-scroll.test.mjs`
Expected: FAIL — `hydrateOverflowed` is not exported / not a function.

- [ ] **Step 3: Implement**

In `src/core/pty-scroll.mjs`, add above `historyFloorAfterHydrate`:

```js
/**
 * Issue #312: did hydrating a frame manufacture rows? `baseYAfter` is the
 * buffer's baseY once the frame parsed; anything above the runner-vouched
 * `scrollbackLines` is a row the hydration itself pushed into scrollback (a
 * frame that wrapped or scrolled). Unvalidated input degrades to "no
 * vouched scrollback", never NaN. Pure by contract.
 *
 * @param {number} baseYAfter
 * @param {number|undefined} scrollbackLines
 * @returns {boolean}
 */
export function hydrateOverflowed(baseYAfter, scrollbackLines) {
	const safeBase = Number.isFinite(baseYAfter) ? Math.max(0, Math.floor(baseYAfter)) : 0;
	const safeScrollback = Number.isFinite(scrollbackLines) ? Math.max(0, Math.floor(scrollbackLines)) : 0;
	return safeBase > safeScrollback;
}
```

Then re-express the existing function's `return` through it (keep its doc comment and its `safeBase`):

```js
	return hydrateOverflowed(baseYAfter, scrollbackLines) ? safeBase : 0;
```

- [ ] **Step 4: Run to verify they pass**

Run: `node --test test/pty-scroll.test.mjs`
Expected: PASS (all existing `historyFloorAfterHydrate` cases unchanged, two new tests pass).

- [ ] **Step 5: Commit**

```bash
git add src/core/pty-scroll.mjs test/pty-scroll.test.mjs
git commit -m "fix(core): add hydrateOverflowed beside historyFloorAfterHydrate (issue #312)"
```

---

### Task 2: `shouldCommitCommittedView`, `parserGeometryForHydrate`, `HYDRATE_OVERFLOW_RESYNC_CAP` (A1, A2)

**Files:**
- Modify: `src/core/pty-attach-render.mjs` (append after `resizeIntentEvidenceFromRecords`, ~line 190)
- Test: `test/pty-attach-render.test.mjs` (append; extend the import list)

**Interfaces:**
- Produces:
  - `HYDRATE_OVERFLOW_RESYNC_CAP = 1`
  - `shouldCommitCommittedView(facts: { gateApplies: boolean, resizeIntentRequired: boolean, resizeIntentSatisfied: boolean, gateOverride: boolean }): boolean`
  - `parserGeometryForHydrate(begin: { cols?: unknown, rows?: unknown } | null | undefined, target: { cols: number, rows: number }): { hydrate: { cols: number, rows: number }, resizeTo: { cols: number, rows: number } | null }`

- [ ] **Step 1: Write the failing tests**

Append to `test/pty-attach-render.test.mjs` (add the three names to the import list):

```js
test("parserGeometryForHydrate hydrates at the begin geometry and resizes to the target when they differ", () => {
	assert.deepEqual(parserGeometryForHydrate({ cols: 157, rows: 40 }, { cols: 157, rows: 38 }), {
		hydrate: { cols: 157, rows: 40 },
		resizeTo: { cols: 157, rows: 38 },
	});
	assert.deepEqual(parserGeometryForHydrate({ cols: 157, rows: 38 }, { cols: 157, rows: 38 }), {
		hydrate: { cols: 157, rows: 38 },
		resizeTo: null,
	});
});

test("parserGeometryForHydrate falls back to the target for an absent or invalid begin", () => {
	for (const begin of [null, undefined, {}, { cols: 157 }, { cols: 0, rows: 38 }, { cols: 157.5, rows: 38 }, { cols: "157", rows: 38 }]) {
		assert.deepEqual(parserGeometryForHydrate(begin, { cols: 156, rows: 38 }), {
			hydrate: { cols: 156, rows: 38 },
			resizeTo: null,
		}, `begin=${JSON.stringify(begin)}`);
	}
});

test("shouldCommitCommittedView blocks only while an applicable intent is pending", () => {
	const closed = { gateApplies: true, resizeIntentRequired: true, resizeIntentSatisfied: false, gateOverride: false };
	assert.equal(shouldCommitCommittedView(closed), false);
	assert.equal(shouldCommitCommittedView({ ...closed, resizeIntentSatisfied: true }), true);
	assert.equal(shouldCommitCommittedView({ ...closed, resizeIntentRequired: false }), true);
	assert.equal(shouldCommitCommittedView({ ...closed, gateOverride: true }), true);
	assert.equal(shouldCommitCommittedView({ ...closed, gateApplies: false }), true);
	assert.equal(shouldCommitCommittedView({ gateApplies: false, resizeIntentRequired: true, resizeIntentSatisfied: false, gateOverride: false }), true);
});

test("HYDRATE_OVERFLOW_RESYNC_CAP is one resync per connection", () => {
	assert.equal(HYDRATE_OVERFLOW_RESYNC_CAP, 1);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/pty-attach-render.test.mjs`
Expected: FAIL — the three names are not exported.

- [ ] **Step 3: Implement**

Append to `src/core/pty-attach-render.mjs`:

```js
/** Issue #312: at most this many `hydrate-overflow` resyncs per connection. */
export const HYDRATE_OVERFLOW_RESYNC_CAP = 1;

/**
 * Issue #312: which geometry to hydrate a snapshot frame at, and whether the
 * parser must then be resized to the component target. `begin` is the geometry
 * advertised by snapshot_begin — the geometry the frame was synthesized for;
 * absent or non-positive-integer values fall back to the target (older
 * runners). Pure by contract.
 * @param {{ cols?: unknown, rows?: unknown } | null | undefined} begin
 * @param {{ cols: number, rows: number }} target
 * @returns {{ hydrate: { cols: number, rows: number }, resizeTo: { cols: number, rows: number } | null }}
 */
export function parserGeometryForHydrate(begin, target) {
	const positiveInt = (value) => Number.isInteger(value) && value > 0;
	const hydrate =
		begin !== null && typeof begin === "object" && positiveInt(begin.cols) && positiveInt(begin.rows)
			? { cols: begin.cols, rows: begin.rows }
			: { cols: target.cols, rows: target.rows };
	const resizeTo = hydrate.cols !== target.cols || hydrate.rows !== target.rows ? { cols: target.cols, rows: target.rows } : null;
	return { hydrate, resizeTo };
}

/**
 * Issue #312: may the committed view be published from the local buffer now?
 * `gateApplies` is whether proof records can still arrive on this baseline
 * (frame-witness capability present): a latched session after capability loss
 * must not be frozen by a gate whose F can never come. Pure by contract.
 * @param {{ gateApplies: boolean, resizeIntentRequired: boolean, resizeIntentSatisfied: boolean, gateOverride: boolean }} facts
 * @returns {boolean}
 */
export function shouldCommitCommittedView(facts) {
	if (facts.gateApplies !== true) return true;
	if (facts.gateOverride === true) return true;
	if (facts.resizeIntentRequired !== true) return true;
	return facts.resizeIntentSatisfied === true;
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `node --test test/pty-attach-render.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/pty-attach-render.mjs test/pty-attach-render.test.mjs
git commit -m "fix(core): add the geometry commit gate predicates (issue #312)"
```

---

### Task 3: Component C1/C2 — hydrate at the begin geometry, resize under the gate, re-derive the floor; scenario harness (A4 hydrate, A9, A10)

**Files:**
- Modify: `src/ui/pty-attach.ts` (imports ~line 14/24; fields ~line 480; `replaceParser` ~1025-1064; `snapshot_begin` ~2850-2862; `snapshotReady` ~2865-2885; authoritative write callback ~3129-3140)
- Create: `test-support/pty-attach-geometry-gate-scenario.ts`
- Create: `test/pty-attach-geometry-gate.test.mjs`
- Test (regression, unchanged): `test/pty-attach-frame-overflow.test.mjs`

**Interfaces:**
- Consumes: `hydrateOverflowed`, `parserGeometryForHydrate` (Tasks 1–2).
- Produces (component internals, read by the scenario through `component as any`): `collectingBeginSize`, `hydrateResizeTo`, `hydrateOverflowSkip`, `hydrateOverflowResyncs`, `commitOnOpenPending`, `commitGateDeadlineElapsed`, `commitGateDeadlineTimer`; diagnostics `hydrate_overflow`, `hydrate_overflow_capped`, `hydrate_resized_to_target`, `commit_gate_blocked`, `commit_gate_open`.

- [ ] **Step 1: Write the scenario harness**

Create `test-support/pty-attach-geometry-gate-scenario.ts`:

```ts
// Issue #312: geometry commit gate harness — the real PtyAttachComponent and
// the real attach-client message path (onSocketData JSON lines), a scripted
// socket, an injected virtual clock, and a spy on requestResync. Pattern:
// test-support/attach-recovery-scenario.ts.
//
// Usage: node --experimental-transform-types pty-attach-geometry-gate-scenario.ts '<json program>'
// The program is { terminal: { cols, rows }, steps: [...] }; the result is one
// JSON line on stdout with a readout per step. Assertions live in
// test/pty-attach-geometry-gate.test.mjs.
import { ATTACH_RECOVERY_BUDGET_MS, PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { exitAfterStdout } from "./stdout-flush.mjs";

const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
const keybindings = {} as never;

function createVirtualClock(startAt: number) {
	let nowMs = startAt;
	let order = 0;
	let nextId = 1;
	const queue: Array<{ id: number; order: number; due: number; fn: () => void }> = [];
	const idOf = (handle: unknown): number => (typeof handle === "number" ? handle : -1);
	return {
		now: () => nowMs,
		schedule(fn: () => void, ms: number) {
			const entry = { id: nextId++, order: order++, due: nowMs + Math.max(0, ms), fn };
			queue.push(entry);
			queue.sort((a, b) => a.due - b.due || a.order - b.order);
			return entry.id;
		},
		clear(handle: unknown) {
			const index = queue.findIndex((entry) => entry.id === idOf(handle));
			if (index >= 0) queue.splice(index, 1);
		},
		advance(ms: number) {
			const target = nowMs + Math.max(0, ms);
			for (;;) {
				const entry = queue[0];
				if (entry === undefined || entry.due > target) break;
				queue.shift();
				nowMs = entry.due;
				entry.fn();
			}
			nowMs = target;
		},
	};
}

type Clock = ReturnType<typeof createVirtualClock>;

function createHarness(clockStart: number, terminal: { cols: number; rows: number }) {
	const clock = createVirtualClock(clockStart);
	const diagnostics: Array<Record<string, unknown>> = [];
	const tuiTerminal = { rows: terminal.rows, cols: terminal.cols, columns: terminal.cols, write: () => {} };
	const tui = { terminal: tuiTerminal, requestRender: () => {} };
	const component = new PtyAttachComponent(tui as never, theme, keybindings, () => {}, {
		socketPath: "/no/such/geometry-gate-socket",
		title: "geometry-gate",
		clock: { now: clock.now, schedule: clock.schedule, clear: clock.clear },
		onDiagnostic: (event: unknown) => {
			diagnostics.push(event as Record<string, unknown>);
		},
	});
	const c = component as any;
	// requestResync goes through the real client (it resubscribes and moves the
	// client to "resyncing"); the spy only records the reason.
	const resyncs: string[] = [];
	const originalRequestResync = c.attachClient.requestResync.bind(c.attachClient);
	c.attachClient.requestResync = (reason?: string) => {
		resyncs.push(reason ?? "requested");
		return originalRequestResync(reason);
	};
	return { clock, component, c, tuiTerminal, diagnostics, resyncs };
}

type Harness = ReturnType<typeof createHarness>;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (predicate()) return;
		if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function settleTicks(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
}

/** The socket 'connect' handler's attach-lifecycle effects on the same
 *  component instance (see connect() in src/ui/pty-attach.ts). */
function simulateConnect(c: any): void {
	c.outputRenderScheduler.cancel();
	c.captureRecoveryView();
	c.connected = true;
	c.everConnected = true;
	c.connectionToken += 1;
	c.committedView = null;
	c.latestViewProof = null;
	c.viewProofIdentity = null;
	c.viewProofTrailing.reset();
	c.currentWireGeneration = null;
	c.emptyResetPending = true;
	c.disconnectedAt = null;
	c.status = "attached";
	if (c.attachMode === "protocol") c.attachClient.reconnect(c.attachClient.getLastSeq());
	c.startAttachSettle();
}

/** F metadata that matches the component's CURRENT intent, so
 *  resizeIntentEvidenceFromRecords accepts it. `stale` pins intentId 0 /
 *  geometryRevision 0 so the record can never satisfy a pending intent. */
function frameMetadata(c: any, stale = false): Record<string, unknown> {
	return {
		protocol: 1,
		cols: c.cols,
		rows: c.rows,
		mode: "fullscreen",
		rendererEpoch: 1,
		sessionEpoch: 1,
		focusPresent: true,
		overlayPresent: false,
		intentId: stale ? 0 : c.resizeIntentId,
		geometryRevision: stale ? 0 : c.geometryRevision,
	};
}

/** A full-width frame: `text` padded to `width` columns so a narrower parser
 *  would wrap every row. Rows: `rows` viewport rows, each on its own line. */
function frameFor(step: Record<string, any>): string {
	const width = typeof step.width === "number" ? step.width : 157;
	const rows = typeof step.rows === "number" ? step.rows : 38;
	const text = typeof step.text === "string" ? step.text : "Working…";
	const lines: string[] = [];
	for (let index = 0; index < rows; index += 1) {
		const label = index === rows - 3 ? text : `row${index}`;
		lines.push(`${label}${" ".repeat(Math.max(0, width - label.length))}`);
	}
	return `\x1b[2J\x1b[H\x1b[?2026h\x1b[1;1H${lines.join("\r\n")}\x1b[?2026l`;
}

async function applySnapshot(h: Harness, step: Record<string, any>, state: { lastSeq: number }): Promise<void> {
	const c = h.c;
	const begin = step.beginOmitSizes === true
		? {}
		: { cols: typeof step.beginCols === "number" ? step.beginCols : c.cols, rows: typeof step.beginRows === "number" ? step.beginRows : c.rows };
	const beginSeq = state.lastSeq + 1;
	const nextSeq = beginSeq + 1;
	c.onSocketData(`${JSON.stringify({ type: "snapshot_begin", ...begin, generation: "gen-1", snapshotSeq: beginSeq })}\n`);
	c.onSocketData(`${JSON.stringify({ type: "snapshot_frame", data: frameFor(step) })}\n`);
	for (const record of Array.isArray(step.records) ? step.records : []) {
		c.onSocketData(`${JSON.stringify({ type: "view_proof", record })}\n`);
	}
	c.onSocketData(`${JSON.stringify({ type: "snapshot_end", nextSeq, scrollbackLines: typeof step.scrollbackLines === "number" ? step.scrollbackLines : 0 })}\n`);
	state.lastSeq = nextSeq;
	await waitFor(() => c.parserWritesInFlight === 0, "snapshot hydration drain");
	await settleTicks();
}

async function applyOutput(h: Harness, step: Record<string, any>, state: { lastSeq: number }): Promise<void> {
	const c = h.c;
	const data = `\x1b[?2026h${frameFor(step)}\x1b[?2026l`;
	state.lastSeq += 1;
	c.onSocketData(`${JSON.stringify({ type: "output", seq: state.lastSeq, data })}\n`);
	if (step.holdDrain !== true) {
		await waitFor(() => c.parserWritesInFlight === 0, "output parse drain", 1000);
	}
	await settleTicks();
}

function applyRecord(h: Harness, step: Record<string, any>, state: { lastSeq: number }): void {
	const c = h.c;
	const marker = step.marker ?? "F";
	const seq = typeof step.seq === "number" ? step.seq : state.lastSeq;
	const record = marker === "F"
		? { marker, seq, frameId: seq, metadata: step.metadata ?? frameMetadata(c, step.stale === true) }
		: { marker, seq, frameId: seq };
	c.onSocketData(`${JSON.stringify({ type: "view_proof", record })}\n`);
}

function applyGeometry(h: Harness, step: Record<string, any>): void {
	const cols = typeof step.cols === "number" ? step.cols : h.c.cols;
	const rows = typeof step.rows === "number" ? step.rows : h.c.rows;
	h.tuiTerminal.cols = cols;
	h.tuiTerminal.columns = cols;
	h.tuiTerminal.rows = rows + 2;
	h.component.render(cols);
}

function committedLines(c: any): string[] | null {
	const view = c.committedView;
	if (view === null || view === undefined) return null;
	return view.rows.map((row: any) => row.cells.translateToString(true).trim());
}

function readout(h: Harness, step: Record<string, any>): Record<string, unknown> {
	const c = h.c;
	const buf = c.term?.buffer?.active;
	const lines = committedLines(c);
	return {
		op: step.op,
		label: step.label ?? null,
		committed: lines === null ? null : { rows: lines.length, source: c.committedView.source, sourceCols: c.committedView.sourceCols, sourceRows: c.committedView.sourceRows },
		workingRows: lines === null ? null : lines.filter((line) => line.includes("Working")).length,
		firstRow: lines === null ? null : lines[0],
		lastRows: lines === null ? null : lines.slice(-3),
		term: { cols: c.term?.cols ?? null, rows: c.term?.rows ?? null, baseY: buf?.baseY ?? null, length: buf?.length ?? null },
		historyFloor: c.historyFloor,
		geometryRevision: c.geometryRevision,
		resizeIntentRequired: c.resizeIntentRequired === true,
		resizeIntentSatisfied: c.resizeIntentSatisfied === true,
		commitOnOpenPending: c.commitOnOpenPending === true,
		commitGateDeadlineElapsed: c.commitGateDeadlineElapsed === true,
		budgetElapsed: c.budgetElapsed === true,
		hydrateOverflowSkip: c.hydrateOverflowSkip === true,
		hydrateOverflowResyncs: c.hydrateOverflowResyncs,
		resyncs: h.resyncs.slice(),
		parserWritesInFlight: c.parserWritesInFlight,
		attaching: c.attaching === true,
		diagnostics: h.diagnostics.map((event) => event.code),
	};
}

async function applyStep(h: Harness, step: Record<string, any>, state: { lastSeq: number }): Promise<void> {
	switch (step.op) {
		case "connect":
			simulateConnect(h.c);
			break;
		case "hello":
		case "status":
			h.c.onSocketData(`${JSON.stringify({ type: step.op, status: { frameWitness: { enabled: step.witness !== false } }, generation: "gen-1" })}\n`);
			break;
		case "snapshot":
			await applySnapshot(h, step, state);
			break;
		case "output":
			await applyOutput(h, step, state);
			break;
		case "record":
			applyRecord(h, step, state);
			break;
		case "geometry":
			applyGeometry(h, step);
			break;
		case "advance":
			h.clock.advance(typeof step.ms === "number" ? step.ms : 0);
			break;
		case "detach":
			h.c.detach();
			break;
		case "dispose":
			h.component.dispose();
			break;
		case "noop":
			break;
		default:
			throw new Error(`unknown op: ${String(step.op)}`);
	}
	await settleTicks();
}

async function runProgram(program: Record<string, any>): Promise<Record<string, unknown>> {
	const h = createHarness(typeof program.clockStart === "number" ? program.clockStart : 0, {
		cols: program.terminal?.cols ?? 157,
		rows: program.terminal?.rows ?? 40,
	});
	const state = { lastSeq: 0 };
	const steps: Array<Record<string, unknown>> = [];
	for (const step of program.steps ?? []) {
		await applyStep(h, step, state);
		steps.push(readout(h, step));
	}
	h.component.dispose();
	return { budgetMs: ATTACH_RECOVERY_BUDGET_MS, steps };
}

const program = JSON.parse(process.argv[2] ?? "{}");
runProgram(program).then(
	(result) => exitAfterStdout(`${JSON.stringify(result)}\n`),
	(error) => {
		exitAfterStdout(`${JSON.stringify({ error: String(error?.stack ?? error) })}\n`);
		process.exitCode = 1;
	},
);
```

- [ ] **Step 2: Write the failing test file**

Create `test/pty-attach-geometry-gate.test.mjs`:

```js
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const SCENARIO = join(ROOT_DIR, "test-support", "pty-attach-geometry-gate-scenario.ts");

/** Run a program and return the per-step readouts keyed by label. */
function readouts(program) {
	const out = execFileSync(process.execPath, ["--experimental-transform-types", SCENARIO, JSON.stringify(program)], {
		encoding: "utf8",
		timeout: 90_000,
	});
	const parsed = JSON.parse(out.trim().split("\n").filter(Boolean).pop());
	assert.equal(parsed.error, undefined, `scenario error: ${parsed.error}`);
	const byLabel = {};
	for (const step of parsed.steps) if (step.label) byLabel[step.label] = step;
	return { byLabel, budgetMs: parsed.budgetMs };
}

test("A10: a same-geometry attach hydrates, commits, and emits no resize, no resync, no gate", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "output", width: 157, text: "Working…" },
			{ op: "noop", label: "after" },
		],
	});
	const after = byLabel.after;
	assert.equal(after.committed?.rows, 38);
	assert.equal(after.committed.sourceCols, 157);
	assert.equal(after.workingRows, 1);
	assert.equal(after.geometryRevision, 0);
	assert.equal(after.resizeIntentRequired, false);
	assert.deepEqual(after.resyncs, []);
	assert.equal(after.historyFloor, 0);
	assert.ok(!after.diagnostics.includes("hydrate_resized_to_target"), after.diagnostics.join(","));
	assert.ok(!after.diagnostics.includes("commit_gate_blocked"), after.diagnostics.join(","));
});

test("A4 (hydrate): a wider snapshot frame is hydrated at the begin geometry and the parser is resized to the target", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "geometry", cols: 156, rows: 38 },
			{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "hydrated" },
		],
	});
	const hydrated = byLabel.hydrated;
	assert.equal(hydrated.term.cols, 156, "parser ends at the component target");
	assert.equal(hydrated.term.rows, 38);
	assert.equal(hydrated.resizeIntentRequired, true, "the early size-sync fired (begin ≠ target)");
	assert.equal(hydrated.geometryRevision, 1);
	assert.ok(hydrated.diagnostics.includes("hydrate_resized_to_target"), hydrated.diagnostics.join(","));
	assert.equal(hydrated.resyncs.length, 0, "a frame that fits its own geometry never overflows");
});
```

- [ ] **Step 3: Run to verify the harness runs and the second test fails on the new fields**

Run: `node --test test/pty-attach-geometry-gate.test.mjs`
Expected: `A10` passes already (it guards the unchanged same-geometry path); `A4 (hydrate)` FAILS on the missing `hydrate_resized_to_target` diagnostic (the parser is still built at the target and never resized).

- [ ] **Step 4: Wire imports and fields**

In `src/ui/pty-attach.ts`:

Line 14 import — add `HYDRATE_OVERFLOW_RESYNC_CAP, parserGeometryForHydrate, shouldCommitCommittedView` to the `../core/pty-attach-render.mjs` import list (alphabetical).

Line 24 import — add `hydrateOverflowed` to the `../core/pty-scroll.mjs` import list (alphabetical, after `historyFloorAfterHydrate`).

After `private resizeIntentId = 0;` (~line 480) add:

```ts
	/** Issue #312: geometry advertised by the current snapshot_begin (what its
	 *  frame was synthesized for); null once the snapshot is consumed. */
	private collectingBeginSize: { cols: number; rows: number } | null = null;
	/** Issue #312: the resize the authoritative write callback must apply after
	 *  the frame parsed (begin ≠ target), or null when the frame fits. */
	private hydrateResizeTo: { cols: number; rows: number } | null = null;
	/** Issue #312: the current snapshot overflowed at its own geometry; the
	 *  commit stays skipped until the gate override. Reset per parser. */
	private hydrateOverflowSkip = false;
	/** Issue #312: hydrate-overflow resyncs issued on the current connection. */
	private hydrateOverflowResyncs = 0;
	/** Issue #312: the resize intent opened while no committed view existed;
	 *  the next drained write callback commits (commit-on-open). */
	private commitOnOpenPending = false;
	/** Issue #312: per-intent degraded deadline (see noteGeometryIntent). */
	private commitGateDeadlineElapsed = false;
	private commitGateDeadlineTimer: unknown = null;
```

- [ ] **Step 5: `replaceParser(geometry?)` and the reset block**

Change the signature and the constructor call (~line 1025-1032):

```ts
	private replaceParser(geometry?: { cols: number; rows: number }): boolean {
```

```ts
			next = new Terminal({ cols: geometry?.cols ?? this.cols, rows: geometry?.rows ?? this.rows, scrollback: 2000, allowProposedApi: true });
```

In the reset block (where `this.committedView = null; this.historyFloor = 0;` ~line 1063-1064) add:

```ts
		this.hydrateOverflowSkip = false;
		this.commitOnOpenPending = false;
```

- [ ] **Step 6: Record the begin geometry at `snapshot_begin`**

Right after `const beginSize = (payload ?? {}) as { cols?: number; rows?: number };` (~line 2850) add:

```ts
			this.collectingBeginSize =
				typeof beginSize.cols === "number" && typeof beginSize.rows === "number"
					? { cols: beginSize.cols, rows: beginSize.rows }
					: null;
```

- [ ] **Step 7: Use the begin geometry at `snapshotReady`**

Replace `if (!this.replaceParser()) {` (~line 2882) with:

```ts
			const target = { cols: this.cols, rows: this.rows };
			// Issue #312 C1: hydrate at the geometry the frame was synthesized for
			// (snapshot_begin), never at the component target; a frame wider than
			// the target would wrap and a taller one would scroll, and the
			// snapshot commit would publish that misaligned viewport.
			const geometry = parserGeometryForHydrate(typeof snap.frame === "string" ? this.collectingBeginSize : null, target);
			this.collectingBeginSize = null;
			this.hydrateResizeTo = geometry.resizeTo;
			if (!this.replaceParser(geometry.hydrate)) {
```

- [ ] **Step 8: Resize to the target under the gate and re-derive the floor (C2)**

In the authoritative write callback (~line 3129-3140), replace:

```ts
			if (opts.authoritative) {
				this.historyFloor = historyFloorAfterHydrate(term.buffer.active.baseY, opts.scrollbackLines);
				this.localHydrationState = "complete";
```

with:

```ts
			if (opts.authoritative) {
				// Issue #312 C2: the frame parsed at its own geometry; move to the
				// component target BEFORE any commit so no render can observe the
				// A-sized viewport as a committed view, then re-derive the #205
				// floor from the post-resize baseY — the rows the reflow pushed into
				// scrollback are manufactured and the wheel must skip them (the live
				// `floor > 0` re-base rule would leave a zero floor at zero).
				const resizeTo = this.hydrateResizeTo;
				this.hydrateResizeTo = null;
				if (resizeTo !== null && (term.cols !== resizeTo.cols || term.rows !== resizeTo.rows)) {
					term.resize(resizeTo.cols, resizeTo.rows);
					this.emitGeometryDiagnostic("hydrate_resized_to_target", { cols: term.cols, rows: term.rows, scrollbackLines: opts.scrollbackLines ?? null });
				}
				this.historyFloor = historyFloorAfterHydrate(term.buffer.active.baseY, opts.scrollbackLines);
				this.localHydrationState = "complete";
```

Add the diagnostic helper next to `emitAttachWaitExpiredDiagnostic` (~line 1795):

```ts
	/** Issue #312: geometry-gate facts on the onDiagnostic channel (info). */
	private emitGeometryDiagnostic(code: "hydrate_resized_to_target" | "hydrate_overflow" | "hydrate_overflow_capped" | "commit_gate_blocked" | "commit_gate_open", details: Record<string, unknown>): void {
		this.opts.onDiagnostic?.({ source: "attach", level: "info", code, message: code, details });
	}
```

- [ ] **Step 9: Run the new tests and A9**

Run: `node --test test/pty-attach-geometry-gate.test.mjs test/pty-attach-frame-overflow.test.mjs`
Expected: PASS for `A10`, `A4 (hydrate)`; `pty-attach-frame-overflow` passes unchanged (`attachBaseY === 27`, `historyFloor === 27`, `firstForwardAt === 1`). If the frame-overflow test fails on `historyFloor`, the floor is being derived before the resize — fix the ordering, not the test.

- [ ] **Step 10: Commit**

```bash
git add src/ui/pty-attach.ts test-support/pty-attach-geometry-gate-scenario.ts test/pty-attach-geometry-gate.test.mjs
git commit -m "fix(attach): hydrate snapshots at the begin geometry and resize under the gate (issue #312)"
```

---

### Task 4: Component C3 — fail closed on a wrapped hydrate, bounded resync (A6, A7)

**Files:**
- Modify: `src/ui/pty-attach.ts` (authoritative write callback; `commitCommittedView` guard; connect handler ~line 1125)
- Test: `test/pty-attach-geometry-gate.test.mjs` (append cases)

**Interfaces:**
- Consumes: `hydrateOverflowed`, `HYDRATE_OVERFLOW_RESYNC_CAP`.
- Produces: `hydrateOverflowSkip`, `hydrateOverflowResyncs` semantics; diagnostics `hydrate_overflow`, `hydrate_overflow_capped`.

- [ ] **Step 1: Write the failing tests**

Append to `test/pty-attach-geometry-gate.test.mjs`:

```js
test("A6: a frame that overflows at its own geometry skips the commit and resyncs exactly once", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "geometry", cols: 156, rows: 38 },
			// Older runner: no begin sizes → parser falls back to the target (156);
			// the 157-wide frame wraps in it.
			{ op: "snapshot", beginOmitSizes: true, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "overflowed" },
		],
	});
	const overflowed = byLabel.overflowed;
	assert.deepEqual(overflowed.resyncs, ["hydrate-overflow"]);
	assert.equal(overflowed.committed, null, "an overflowing hydrate never commits");
	assert.equal(overflowed.hydrateOverflowSkip, true);
	assert.ok(overflowed.diagnostics.includes("hydrate_overflow"), overflowed.diagnostics.join(","));
});

test("A7: a second overflow does not resync again; the deadline override lets the degraded commit through", () => {
	const { byLabel, budgetMs } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "geometry", cols: 156, rows: 38 },
			{ op: "snapshot", beginOmitSizes: true, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "first" },
			// The client is "resyncing" after requestResync: a fresh begin is accepted.
			{ op: "snapshot", beginOmitSizes: true, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "second" },
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "output", width: 157, text: "Working…" },
			{ op: "noop", label: "degraded" },
		],
	});
	assert.deepEqual(byLabel.first.resyncs, ["hydrate-overflow"]);
	assert.deepEqual(byLabel.second.resyncs, ["hydrate-overflow"], "no second resync");
	assert.ok(byLabel.second.diagnostics.includes("hydrate_overflow_capped"), byLabel.second.diagnostics.join(","));
	assert.equal(byLabel.second.committed, null, "still nothing published before the override");
	assert.equal(byLabel.degraded.budgetElapsed, true);
	assert.notEqual(byLabel.degraded.committed, null, "the degraded path publishes after the budget");
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/pty-attach-geometry-gate.test.mjs`
Expected: `A6` FAILS (`resyncs` is `[]`, `hydrateOverflowSkip` undefined); `A7` FAILS.

- [ ] **Step 3: Implement the overflow branch**

In the authoritative write callback, wrap the C2 block from Task 3 so the whole branch reads:

```ts
			if (opts.authoritative) {
				const resizeTo = this.hydrateResizeTo;
				this.hydrateResizeTo = null;
				if (hydrateOverflowed(term.buffer.active.baseY, opts.scrollbackLines)) {
					// Issue #312 C3: the frame did not fit even at its own geometry —
					// begin sizes were absent (fallback to target) or upstream is
					// wrong. Never publish the manufactured rows; ask once for a fresh
					// snapshot, then hold the commit until the gate override.
					this.handleHydrateOverflow(term, opts.scrollbackLines);
				} else {
					if (resizeTo !== null && (term.cols !== resizeTo.cols || term.rows !== resizeTo.rows)) {
						term.resize(resizeTo.cols, resizeTo.rows);
						this.emitGeometryDiagnostic("hydrate_resized_to_target", { cols: term.cols, rows: term.rows, scrollbackLines: opts.scrollbackLines ?? null });
					}
					this.historyFloor = historyFloorAfterHydrate(term.buffer.active.baseY, opts.scrollbackLines);
				}
				this.localHydrationState = "complete";
```

Add the handler next to `emitGeometryDiagnostic`:

```ts
	/** Issue #312 C3: fail closed on a wrapped hydrate. The resync is bounded per
	 *  connection (an older runner without begin sizes never receives an early
	 *  size-sync, so every resnapshot would overflow again); after the cap the
	 *  commit simply stays skipped until the gate override opens it. */
	private handleHydrateOverflow(term: XtermLike, scrollbackLines: number | undefined): void {
		this.hydrateOverflowSkip = true;
		const details = { baseY: term.buffer.active.baseY, scrollbackLines: scrollbackLines ?? null, cols: term.cols, rows: term.rows };
		if (this.hydrateOverflowResyncs < HYDRATE_OVERFLOW_RESYNC_CAP) {
			this.hydrateOverflowResyncs += 1;
			this.emitGeometryDiagnostic("hydrate_overflow", details);
			this.attachClient.requestResync("hydrate-overflow");
			return;
		}
		this.emitGeometryDiagnostic("hydrate_overflow_capped", { ...details, resyncs: this.hydrateOverflowResyncs });
	}
```

- [ ] **Step 4: Guard `commitCommittedView`**

At the top of `commitCommittedView` (~line 1390), after `if (!this.modernCommittedMode() || this.localHydrationState === "hydrating") return;` add:

```ts
		// Issue #312 C3: an overflowing hydrate never publishes; only the gate
		// override (attach budget or per-intent deadline) degrades past it.
		if (this.hydrateOverflowSkip && !this.commitGateOverride()) return;
```

and add the helper used by Task 5 as well:

```ts
	/** Issue #312: the degraded override — the attach budget expired, or the
	 *  per-intent deadline armed when the gate closed elapsed. */
	private commitGateOverride(): boolean {
		return this.budgetElapsed || this.commitGateDeadlineElapsed;
	}
```

- [ ] **Step 5: Reset the per-connection counter on connect**

In the socket connect handler, after `this.connectionToken += 1;` (~line 1125) add:

```ts
			this.hydrateOverflowResyncs = 0;
```

- [ ] **Step 6: Run to verify they pass**

Run: `node --test test/pty-attach-geometry-gate.test.mjs test/pty-attach-frame-overflow.test.mjs`
Expected: PASS (A6, A7, A10, A4 hydrate; frame-overflow unchanged). If `A7` fails because the degraded commit never appears, check that `budgetElapsed` is reached by `advance` (the attach budget is armed by `startAttachSettle` while `attaching`) and that the output step actually parses (the frame is wrapped in `?2026h/l`).

- [ ] **Step 7: Commit**

```bash
git add src/ui/pty-attach.ts test/pty-attach-geometry-gate.test.mjs
git commit -m "fix(attach): fail closed on a wrapped snapshot hydrate with a bounded resync (issue #312)"
```

---

### Task 5: Component C4 — the geometry gate, drained commit-on-open, per-intent deadline, latch exemption (A4, A5, A8, A11)

**Files:**
- Modify: `src/ui/pty-attach.ts` (`commitCommittedView`; `noteGeometryIntent` ~2505-2528; the two `resizeIntentSatisfied` flips ~2903 and ~2982; the write callback tail ~3140; `detach()` ~938)
- Test: `test/pty-attach-geometry-gate.test.mjs` (append cases)

**Interfaces:**
- Consumes: `shouldCommitCommittedView`.
- Produces: gate semantics on every commit; `commitOnOpenPending`; `commitGateDeadlineTimer`/`commitGateDeadlineElapsed`; diagnostics `commit_gate_blocked`, `commit_gate_open`.

- [ ] **Step 1: Write the failing tests**

Append to `test/pty-attach-geometry-gate.test.mjs`:

```js
/** The mismatch topology: target 156, child at 157. The early size-sync fires
 *  (intent 1), the frame hydrates at 157 and the parser resizes to 156. */
const MISMATCH_PREFIX = [
	{ op: "hello", witness: true },
	{ op: "connect" },
	{ op: "geometry", cols: 156, rows: 38 },
	{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
];

test("A4 (gate): no commit before the target F; the F plus a drained frame commits clean", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "noop", label: "hydrated" },
			// A child frame still at 157 lands in the 156 parser: wraps. Must not commit.
			{ op: "output", width: 157, text: "Working…" },
			{ op: "noop", label: "wrapped" },
			{ op: "record", marker: "F" },
			{ op: "noop", label: "f-arrived" },
			// The child's repaint at 156 (every row written) drains → commit-on-open.
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "open" },
		],
	});
	assert.equal(byLabel.hydrated.committed, null, "the resized (reflowed) buffer is never committed");
	assert.equal(byLabel.hydrated.resizeIntentRequired, true);
	assert.equal(byLabel.hydrated.resizeIntentSatisfied, false);
	assert.equal(byLabel.wrapped.committed, null, "a wrapped in-flight frame is not published before the F");
	assert.ok(byLabel.wrapped.diagnostics.includes("commit_gate_blocked"), byLabel.wrapped.diagnostics.join(","));
	assert.equal(byLabel["f-arrived"].resizeIntentSatisfied, true);
	assert.equal(byLabel["f-arrived"].commitOnOpenPending, true);
	assert.equal(byLabel.open.committed?.rows, 38);
	assert.equal(byLabel.open.committed.sourceCols, 156);
	assert.equal(byLabel.open.workingRows, 1, "exactly one Working row after the gate opened");
	assert.equal(byLabel.open.commitOnOpenPending, false);
	assert.ok(byLabel.open.diagnostics.includes("commit_gate_open"), byLabel.open.diagnostics.join(","));
});

test("A5: an F record processed before the frame bytes are parsed does not commit; the drained callback does", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "record", marker: "F" },
			{ op: "noop", label: "f-before-bytes" },
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "drained" },
		],
	});
	assert.equal(byLabel["f-before-bytes"].commitOnOpenPending, true);
	assert.equal(byLabel["f-before-bytes"].committed, null, "no commit at the flip (the parser holds the 157-wide frame, reflowed to 156)");
	assert.equal(byLabel.drained.committed?.rows, 38);
	assert.equal(byLabel.drained.workingRows, 1);
	assert.equal(byLabel.drained.firstRow.startsWith("row0"), true, "the committed grid is the 156-wide frame, not reflow residue");
});

test("A8: with no F ever, the per-intent deadline opens the gate and the next frame commits", () => {
	const { byLabel, budgetMs } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "before-deadline" },
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "after-deadline" },
		],
	});
	assert.equal(byLabel["before-deadline"].committed, null);
	assert.equal(byLabel["before-deadline"].commitGateDeadlineElapsed, false);
	assert.equal(byLabel["after-deadline"].commitGateDeadlineElapsed, true);
	assert.equal(byLabel["after-deadline"].committed?.rows, 38);
});

test("A11: a local resize after a stable attach closes the gate again until the F at the new width", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "stable" },
			{ op: "geometry", cols: 156, rows: 38 },
			{ op: "noop", label: "resized" },
			{ op: "output", width: 157, text: "Working…" },
			{ op: "noop", label: "wrapped" },
			{ op: "record", marker: "F" },
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "reopened" },
		],
	});
	assert.equal(byLabel.stable.committed?.sourceCols, 157);
	assert.equal(byLabel.resized.committed, null, "noteGeometryIntent clears the view; nothing reflowed is published");
	assert.equal(byLabel.resized.commitGateDeadlineElapsed, false, "the override is per intent, not sticky");
	assert.equal(byLabel.wrapped.committed, null);
	assert.equal(byLabel.reopened.committed?.sourceCols, 156);
	assert.equal(byLabel.reopened.workingRows, 1);
});

test("override-is-per-intent: an expired attach budget does not let a later resize commit before its F", () => {
	const { byLabel, budgetMs } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "budget-used" },
			{ op: "geometry", cols: 155, rows: 38 },
			{ op: "output", width: 157, text: "Working…" },
			{ op: "noop", label: "still-gated" },
			{ op: "record", marker: "F" },
			{ op: "output", width: 155, text: "Working…" },
			{ op: "noop", label: "opened" },
		],
	});
	assert.equal(byLabel["budget-used"].budgetElapsed, true);
	assert.equal(byLabel["budget-used"].committed?.sourceCols, 156);
	assert.equal(byLabel["still-gated"].committed, null, "a new intent re-closes the gate even though the attach budget is spent");
	assert.equal(byLabel["still-gated"].commitGateDeadlineElapsed, false);
	assert.equal(byLabel.opened.committed?.sourceCols, 155);
});

test("latch-after-capability-loss: a resize without a reporter must not freeze the view", () => {
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "status", witness: false },
			{ op: "geometry", cols: 156, rows: 38 },
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "after-loss" },
		],
	});
	assert.equal(byLabel["after-loss"].resizeIntentRequired, true);
	assert.ok(byLabel["after-loss"].committed !== null || byLabel["after-loss"].usesCommittedProjection === false, "either a commit happened or the live buffer is projected — never a frozen committed path");
});
```

Add `usesCommittedProjection` to the scenario readout (`usesCommittedProjection: c.usesCommittedProjection() === true`).

- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/pty-attach-geometry-gate.test.mjs`
Expected: `A4 (gate)` FAILS at `wrapped.committed === null` (today the wrapped frame commits); `A5`, `A8`, `A11`, `override-is-per-intent` FAIL; `latch-after-capability-loss` may already pass (no gate yet) — it is a guard for after Step 3.

- [ ] **Step 3: Gate `commitCommittedView`**

After the C3 guard from Task 4, add:

```ts
		if (
			!shouldCommitCommittedView({
				gateApplies: this.frameWitnessAvailable,
				resizeIntentRequired: this.resizeIntentRequired,
				resizeIntentSatisfied: this.resizeIntentSatisfied,
				gateOverride: this.commitGateOverride(),
			})
		) {
			if (this.parserObserverEvents % 16 === 1) {
				this.emitGeometryDiagnostic("commit_gate_blocked", { geometryRevision: this.geometryRevision, source });
			}
			return;
		}
```

(Rate-limit the diagnostic via the existing `parserObserverEvents` counter so a streaming session does not flood `diagnostics.jsonl`; the tests assert at least one `commit_gate_blocked` per gate window — with `parserObserverEvents` starting at 0 and bumped on each marker, the first blocked commit after a resize emits.)

- [ ] **Step 4: Record commit-on-open at the two intent flips**

At the snapshot records path (~line 2903) and the live path (~line 2982), immediately after `this.resizeIntentSatisfied = true` / `= evidence.satisfied`, add:

```ts
				if (this.resizeIntentSatisfied) this.noteCommitGateOpened();
```

Add the helpers next to `commitGateOverride`:

```ts
	/** Issue #312 C4: the intent opened. A flip never commits by itself — at
	 *  the live flip the F frame's bytes are usually still in xterm's write queue
	 *  and at the snapshot flip the parser was just recreated empty — so only a
	 *  pending flag is set and the next DRAINED write callback commits. */
	private noteCommitGateOpened(): void {
		this.commitGateDeadlineElapsed = false;
		if (this.commitGateDeadlineTimer !== null) {
			this.clock.clear(this.commitGateDeadlineTimer);
			this.commitGateDeadlineTimer = null;
		}
		if (this.committedView === null) this.commitOnOpenPending = true;
	}

	/** Issue #312 C4: commit-on-open — only once the write queue drained and no
	 *  frame is open, so the committed grid is the F frame (or later), never the
	 *  reflowed content that preceded it. */
	private maybeCommitOnOpen(term: XtermLike, epoch: number): void {
		if (!this.commitOnOpenPending) return;
		if (this.closed || this.term !== term || this.parserEpoch !== epoch) return;
		if (this.parserSyncOpen || this.parserWritesInFlight > 0 || this.localHydrationState === "hydrating") return;
		if (this.resizeIntentRequired && !this.resizeIntentSatisfied) {
			// A newer intent closed the gate again; the flag is stale.
			this.commitOnOpenPending = false;
			return;
		}
		this.commitOnOpenPending = false;
		this.emitGeometryDiagnostic("commit_gate_open", { geometryRevision: this.geometryRevision });
		this.commitCommittedView(term, epoch, "sync-close");
	}
```

- [ ] **Step 5: Call `maybeCommitOnOpen` at the end of every write callback**

In `pushOutput`'s write callback, after `this.evaluateAttachReady();` (~line 3140, still inside the identity-checked branch) add:

```ts
			this.maybeCommitOnOpen(term, parserEpoch);
```

- [ ] **Step 6: Arm the per-intent deadline when the gate closes**

In `noteGeometryIntent`, after `this.resizeIntentSatisfied = false;` (~line 2522) add:

```ts
		// Issue #312 C4: every new intent re-closes the commit gate and starts a
		// fresh degraded deadline — the attach budget is a per-view fact and must
		// not let later resizes bypass the gate.
		this.commitOnOpenPending = false;
		this.commitGateDeadlineElapsed = false;
		if (this.commitGateDeadlineTimer !== null) this.clock.clear(this.commitGateDeadlineTimer);
		this.commitGateDeadlineTimer = this.clock.schedule(() => {
			this.commitGateDeadlineTimer = null;
			if (this.closed) return;
			this.commitGateDeadlineElapsed = true;
			if (this.term !== null) this.maybeCommitOnOpen(this.term, this.parserEpoch);
		}, ATTACH_RECOVERY_BUDGET_MS);
```

`noteGeometryIntent` is also called with `options.early` from the `snapshot_begin` early size-sync — that is intended: the gate closes at the sync and the deadline runs from there.

- [ ] **Step 7: Clear the timer on detach/dispose**

In `detach()` (~line 938) and in `dispose()`, add:

```ts
		if (this.commitGateDeadlineTimer !== null) {
			this.clock.clear(this.commitGateDeadlineTimer);
			this.commitGateDeadlineTimer = null;
		}
```

- [ ] **Step 8: Run the gate tests and the A9 regression**

Run: `node --test test/pty-attach-geometry-gate.test.mjs test/pty-attach-frame-overflow.test.mjs`
Expected: all PASS. For `pty-attach-frame-overflow`: with the gate, the 65-row first attach now waits for the child's `F@38` or the 250 ms deadline before publishing; the scenario's wheel assertions read `historyFloor`/buffer, not `committedView`, and must stay green. If the scenario's wall-clock wait becomes slower, that is the degraded path's 250 ms — do not weaken the gate to speed it up.

- [ ] **Step 9: Commit**

```bash
git add src/ui/pty-attach.ts test/pty-attach-geometry-gate.test.mjs test-support/pty-attach-geometry-gate-scenario.ts
git commit -m "fix(attach): gate commits on the resize intent with a drained commit-on-open (issue #312)"
```

---

### Task 6: Full regression and verify (A10, A12)

**Files:** none (verification only)

- [ ] **Step 1: Canonical regression**

Run: `npm test`
Expected: all tests pass, including the leaked-coordinator gate. If `test/attach-recovery-component.test.mjs` or any `pty-attach-*-e2e` test now fails on a missing commit where an early size-sync fired, read the failure against the decision table: a mismatched first attach publishes only after `F@target` or the 250 ms deadline. Update that scenario's program to deliver the target `F` (or advance the clock) — never relax the gate.

- [ ] **Step 2: Full gate**

Run: `npm run verify`
Expected: typecheck clean; perf gate passes; tests pass; coverage thresholds met (lines 85 / funcs 80 / branches 70); pack:dry lists the expected files.

- [ ] **Step 3: Commit any test-program updates (only if Step 1 required them)**

```bash
git add <each updated scenario and test file by path>
git commit -m "test(attach): deliver the target F in scenarios that attach at a mismatched geometry (issue #312)"
```

---

### Task 7: Manual verification (U1, U2) — post-implementation

**Files:** none. Record results in the PR description under "Acceptance".

- [ ] **Step 1: Deploy the local checkout**

```bash
git checkout issue-312-attach-geometry-commit-gate
npm install && pi install "$(pwd)"
```

Restart pi, open `/agent-board`, confirm the panel loads the local checkout (not the published 0.14.0).

- [ ] **Step 2: U1 — streaming tool block, first attach**

Run fullscreen `pi` → `/agent-board`; start a session and make it run a multi-tool turn; go back to the board and press Enter to attach; watch the bottom 5–8 rows until the turn ends.
Expected: exactly one `Working…` bar and one `Running (…)` row throughout; no bare `7 ?2026l` / `%` characters; the tree-prefix column intact; no detach/reattach needed.

- [ ] **Step 3: U2 — width oscillation during the attach transition**

Repeat U1 steps 1–2; at the moment of attach, resize the outer terminal by one column and restore it; watch the bottom rows.
Expected: from the first frame after the size settles, no duplicated status block; if a blank window appears it is no longer than one child frame.

- [ ] **Step 4: Record**

Write the observed results (pass/fail per step) into the PR description. A `pending` U1/U2 is reported as pending, never as passed.
