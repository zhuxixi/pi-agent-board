# Issue #315 `21A delayed-B` & `21A undecided` Fixture Race Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate the `21A delayed-B` non-empty covered-snapshot timeout and `21A undecided` non-empty drain / fake-clock observer idle / stale `F1` fallback races (plus `openTimingTrial` chunk-split JSON line drops) in `test-support/pty-attach-timing-scenario.ts`, with full unit and deterministic covered-snapshot integration coverage in `test/pty-attach-timing.test.mjs`, so `#315` can be closed cleanly.

**Architecture:** Split all new logic into pure, side-effect-free or dependency-injected helpers exported from `test-support/pty-attach-timing-scenario.ts` (`isCompleteViewProofMessage`, `hasCompleteViewProof`, `countStandaloneCompleteProofs`, `parseProtocolJsonChunk`, `drainVirtualIdle`, `hasRunnerSeedProof`, `waitForRunnerSeedProof`, and extended `parse21ACli`) with thin wiring in `openTimingTrial`, `runDelayedB`, `runUndecided`, and `runCase21A`. Unit tests exercise every pure/DI seam and failure branch directly via `import(scenarioPath)`; real-runner covered-snapshot regression tests spawn the CLI via `runCli` with `--seed-before-subscribe 1` so the process-wide `Socket.prototype.write` tap stays isolated.

**Tech Stack:** TypeScript (executed directly via Node `--experimental-transform-types`), Node.js `node:test` + `node:assert/strict` + `node:string_decoder`, `c8`, `tsc --noEmit`.

## Global Constraints

- **Scope boundary (non-goals):** Modify ONLY `test-support/pty-attach-timing-scenario.ts` and `test/pty-attach-timing.test.mjs` (plus this plan/spec under `docs/superpowers/`). Zero edits to `src/`, `runner/`, `index.ts`, `test-support/attach-frame-failure-child.mjs`, `test/attach-frame-witness.integration.test.mjs`, or the other five 21A scenario functions (`runSameSizeB`, `runSplitS`, `runDelayedSplit`, `runLateTimers`).
- **Contract & guard preservation:** Do not relax `MODERN_PUBLISH_BUDGET_MS`, `evaluateDelayed`, `evaluateUndecided`, `evaluatePublishCursor`, `evaluatePublishOrdering`, or `describeDelayedBFailure`. Preserve every static guard in `test/attach-evidence-diagnostics.test.mjs` (A4 checks on `function runCli` and `test("step 21A delayed-B CONTRACT:`).
- **Code style:** Tabs for indentation, English comments and commit messages, `interface` for TypeScript object types where appropriate.
- **Test naming contract (spec R1-D1):** Every new unit test for D1 / D2 / D3 / D4 `hasRunnerSeedProof` / `waitForRunnerSeedProof` MUST start with the exact prefix `step 21A: ` so `--test-name-pattern='^step 21A:'` selects it; every new CLI test MUST start with `step 21A CLI: ` so `--test-name-pattern='^step 21A CLI:'` selects it.
- **Node version note (spec R1-D3):** Single-file commands (A1–A4) omit `--test-concurrency=1` (Node ≥ 20 compatible); multi-file / coverage commands (A5/A6) use `--test-concurrency=1` on Node ≥ 21 (CI Node 22/24 and local Node 24.22.1; drop the flag and run sequentially on Node 20).
- **Acceptance traceability:**
  - `A1`, `A2` → Task 1
  - `A3` → Task 2
  - `A4`, `A5`, `A6` → Task 3

---

### Task 1: Complete view-proof predicate (D1) & protocol NDJSON chunk accumulator (D2)

**Acceptance IDs:** `A1`, `A2`

**Files:**
- Modify: `test-support/pty-attach-timing-scenario.ts:21-28, 430-450, 565-600`
- Test: `test/pty-attach-timing.test.mjs:215-225`

**Interfaces:**
- Consumes: existing `TimingTrial`, `FakeClock`, `openTimingTrial` in `test-support/pty-attach-timing-scenario.ts`; `StringDecoder` from `"node:string_decoder"`.
- Produces (exported from `test-support/pty-attach-timing-scenario.ts`):
  - `isCompleteViewProofMessage(msg: unknown): boolean`
  - `hasCompleteViewProof(rx: ReadonlyArray<{ msg?: unknown }>): boolean`
  - `countStandaloneCompleteProofs(rx: ReadonlyArray<{ msg?: unknown }>): number`
  - `parseProtocolJsonChunk(carry: string, text: string): { messages: Array<Record<string, unknown>>; carry: string }`

- [ ] **Step 1: Write failing unit tests for D1 (`A1`) and D2 (`A2`) in `test/pty-attach-timing.test.mjs`**

Insert two new `step 21A: ` unit tests directly before the `// Real integration` section divider in `test/pty-attach-timing.test.mjs` (right after `step 21A: publish ordering is derived from drain/render event indices, not timestamps`), and import `StringDecoder` from `"node:string_decoder"` at the top of `test/pty-attach-timing.test.mjs`:

```js
import { StringDecoder } from "node:string_decoder";
```

```js
test("step 21A: hasCompleteViewProof accepts standalone F, covered snapshot_end, and covered view_proof_state while rejecting begin/incomplete/stale proofs", async () => {
	const s = await scenario();
	const coveredProof = { status: "covered", reason: "exact-proof", proof: { marker: "F", seq: 2, frameId: 1 }, throughSeq: 2 };
	// Direct message predicate: accepted shapes
	assert.equal(s.isCompleteViewProofMessage({ type: "view_proof", record: { marker: "F", seq: 2 } }), true);
	assert.equal(s.isCompleteViewProofMessage({ type: "snapshot_end", nextSeq: 3, viewProof: coveredProof }), true);
	assert.equal(s.isCompleteViewProofMessage({ type: "view_proof_state", viewProof: { ...coveredProof, reason: "safe-trailing" } }), true);
	// Direct message predicate: rejected shapes
	for (const bad of [
		null,
		undefined,
		"view_proof",
		[],
		{ type: "view_proof", record: { marker: "S", seq: 1 } },
		{ type: "view_proof", record: { marker: "A", seq: 1 } },
		{ type: "view_proof", record: null },
		{ type: "snapshot_begin", viewProof: coveredProof },
		{ type: "snapshot_end", nextSeq: 1 },
		{ type: "snapshot_end", nextSeq: 1, viewProof: { status: "unknown", reason: "empty-baseline", proof: null } },
		{ type: "snapshot_end", nextSeq: 2, viewProof: { status: "unavailable", reason: "candidate-open", proof: null } },
		{ type: "snapshot_end", nextSeq: 2, viewProof: { status: "covered", proof: null } },
		{ type: "snapshot_end", nextSeq: 2, viewProof: { status: "covered", proof: { marker: "S" } } },
		{ type: "view_proof_state", viewProof: { status: "unknown", proof: null } },
		{ type: "output", seq: 2, data: "hello" },
	]) {
		assert.equal(s.isCompleteViewProofMessage(bad), false, `must reject ${JSON.stringify(bad)}`);
	}
	// Empty baseline -> no complete proof until live view_proof(F) arrives
	const emptyBaseline = [
		{ msg: { type: "snapshot_begin", empty: true, viewProof: { status: "unknown" } } },
		{ msg: { type: "snapshot_end", nextSeq: 1, viewProof: { status: "unknown" } } },
	];
	assert.equal(s.hasCompleteViewProof(emptyBaseline), false);
	assert.equal(s.countStandaloneCompleteProofs(emptyBaseline), 0);
	const withLiveF = [...emptyBaseline, { msg: { type: "view_proof", record: { marker: "S" } } }, { msg: { type: "view_proof", record: { marker: "F" } } }];
	assert.equal(s.hasCompleteViewProof(withLiveF), true);
	assert.equal(s.countStandaloneCompleteProofs(withLiveF), 1);
	// Covered non-empty snapshot -> complete proof satisfied with 0 standalone view_proof(F)
	const coveredSnapshot = [
		{ msg: { type: "snapshot_begin", snapshotSeq: 2, viewProof: coveredProof } },
		{ msg: { type: "snapshot_frame", data: "..." } },
		{ msg: { type: "snapshot_end", nextSeq: 3, viewProof: coveredProof } },
	];
	assert.equal(s.hasCompleteViewProof(coveredSnapshot), true);
	assert.equal(s.countStandaloneCompleteProofs(coveredSnapshot), 0);
	// snapshot_begin covered alone (before snapshot_end) is NOT complete proof
	assert.equal(s.hasCompleteViewProof([{ msg: { type: "snapshot_begin", snapshotSeq: 2, viewProof: coveredProof } }]), false);
	// Resnapshot boundary: a later snapshot_begin supersedes an earlier baseline's proof
	const resnapshotUnproven = [
		...withLiveF,
		{ msg: { type: "snapshot_begin", empty: true, resnapshot: true, viewProof: { status: "unknown" } } },
		{ msg: { type: "snapshot_end", nextSeq: 1, viewProof: { status: "unknown" } } },
	];
	assert.equal(s.hasCompleteViewProof(resnapshotUnproven), false, "superseded pre-resnapshot proof must not satisfy the new baseline");
	assert.equal(s.countStandaloneCompleteProofs(resnapshotUnproven), 0);
	// Direct proof without snapshot_begin still works
	assert.equal(s.hasCompleteViewProof([{ msg: { type: "view_proof", record: { marker: "F" } } }]), true);
});

test("step 21A: parseProtocolJsonChunk reassembles split NDJSON lines, skips malformed/non-object lines, and preserves multibyte UTF-8 with StringDecoder", async () => {
	const s = await scenario();
	const line1 = JSON.stringify({ type: "snapshot_end", nextSeq: 3, viewProof: { status: "covered", proof: { marker: "F" } } });
	const line2 = JSON.stringify({ type: "view_proof", record: { marker: "F", seq: 4 } });
	const stream = `${line1}\n   \nnot-json\n[1,2,3]\n42\n"str"\nnull\n${line2}\n`;
	// Split across 3 chunks mid-line
	const cut1 = 18;
	const cut2 = line1.length + 22;
	const r1 = s.parseProtocolJsonChunk("", stream.slice(0, cut1));
	assert.deepEqual(r1.messages, []);
	assert.equal(r1.carry, stream.slice(0, cut1));
	const r2 = s.parseProtocolJsonChunk(r1.carry, stream.slice(cut1, cut2));
	assert.deepEqual(r2.messages, [JSON.parse(line1)]);
	const r3 = s.parseProtocolJsonChunk(r2.carry, stream.slice(cut2));
	assert.deepEqual(r3.messages, [JSON.parse(line2)]);
	assert.equal(r3.carry, "");
	// Stateful UTF-8 decode across a 3-byte character ("…") split between Buffer chunks
	const utf8Payload = Buffer.from(`${JSON.stringify({ type: "output", text: "Working…" })}\n`, "utf8");
	const ellipsisAt = utf8Payload.indexOf(Buffer.from("…", "utf8"));
	assert.ok(ellipsisAt > 0);
	const decoder = new StringDecoder("utf8");
	const d1 = s.parseProtocolJsonChunk("", decoder.write(utf8Payload.subarray(0, ellipsisAt + 1)));
	const d2 = s.parseProtocolJsonChunk(d1.carry, decoder.write(utf8Payload.subarray(ellipsisAt + 1)));
	assert.deepEqual(d1.messages, []);
	assert.deepEqual(d2.messages, [{ type: "output", text: "Working…" }]);
	assert.equal(d2.carry, "");
});
```

- [ ] **Step 2: Run the new unit tests to confirm they FAIL (RED)**

Run: `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs`
Expected: FAIL — `s.isCompleteViewProofMessage is not a function` and `s.parseProtocolJsonChunk is not a function`.

- [ ] **Step 3: Implement D1 and D2 in `test-support/pty-attach-timing-scenario.ts`**

1. Add `import { StringDecoder } from "node:string_decoder";` alongside the existing Node built-in imports at the top of `test-support/pty-attach-timing-scenario.ts`.
2. Add and export the pure helpers right after `evaluatePublishIdentity` (around line 438):

```ts
function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True when one protocol rx message carries a verified complete F proof:
 *  either a standalone live/catch-up `view_proof` record with `marker === "F"`,
 *  or a `snapshot_end` / `view_proof_state` message whose `viewProof` coverage
 *  is `covered` with an embedded `F` proof. `snapshot_begin` is deliberately
 *  rejected because capture-time events can downgrade `snapshot_end` to unknown. */
export function isCompleteViewProofMessage(msg: unknown): boolean {
	if (!isPlainObject(msg)) return false;
	if (msg.type === "view_proof") {
		return isPlainObject(msg.record) && msg.record.marker === "F";
	}
	if (msg.type === "snapshot_end" || msg.type === "view_proof_state") {
		if (!isPlainObject(msg.viewProof) || msg.viewProof.status !== "covered") return false;
		return isPlainObject(msg.viewProof.proof) && msg.viewProof.proof.marker === "F";
	}
	return false;
}

function currentBaselineRxStart(rx: ReadonlyArray<{ msg?: unknown }>): number {
	for (let i = rx.length - 1; i >= 0; i -= 1) {
		const msg = rx[i]?.msg;
		if (isPlainObject(msg) && msg.type === "snapshot_begin") return i + 1;
	}
	return 0;
}

/** True when the current baseline window (after the latest `snapshot_begin`, or
 *  from index 0 if none exists) contains a complete F view proof. */
export function hasCompleteViewProof(rx: ReadonlyArray<{ msg?: unknown }>): boolean {
	const start = currentBaselineRxStart(rx);
	for (let i = start; i < rx.length; i += 1) {
		if (isCompleteViewProofMessage(rx[i]?.msg)) return true;
	}
	return false;
}

/** Count standalone `type === "view_proof"` F records in the current baseline
 *  window (after the latest `snapshot_begin`). */
export function countStandaloneCompleteProofs(rx: ReadonlyArray<{ msg?: unknown }>): number {
	const start = currentBaselineRxStart(rx);
	let count = 0;
	for (let i = start; i < rx.length; i += 1) {
		const msg = rx[i]?.msg;
		if (isPlainObject(msg) && msg.type === "view_proof" && isPlainObject(msg.record) && msg.record.marker === "F") {
			count += 1;
		}
	}
	return count;
}

/** Pure NDJSON chunk accumulator for protocol transport capture: splits
 *  `carry + text` on newlines, parses complete plain-object JSON lines while
 *  skipping blank/malformed/non-object lines, and returns the trailing partial
 *  fragment as `carry`. */
export function parseProtocolJsonChunk(
	carry: string,
	text: string,
): { messages: Array<Record<string, unknown>>; carry: string } {
	const parts = (carry + text).split("\n");
	const nextCarry = parts.pop() ?? "";
	const messages: Array<Record<string, unknown>> = [];
	for (const line of parts) {
		if (!line.trim()) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (isPlainObject(parsed)) messages.push(parsed);
		} catch {
			/* non-protocol bytes */
		}
	}
	return { messages, carry: nextCarry };
}
```

3. Replace the raw `socket.on("data", ...)` splitter inside `openTimingTrial` (`test-support/pty-attach-timing-scenario.ts:581–593`) with per-socket `StringDecoder("utf8")` + `rxCarry` fed through `parseProtocolJsonChunk`:

```ts
		const socket = this as unknown as { on: (event: string, cb: (chunk: Buffer | string) => void) => void; _s21aRx?: boolean };
		if (socket._s21aRx !== true && typeof socket.on === "function") {
			socket._s21aRx = true;
			let rxCarry = "";
			const decoder = new StringDecoder("utf8");
			socket.on("data", (chunk: Buffer | string) => {
				const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
				const parsed = parseProtocolJsonChunk(rxCarry, text);
				rxCarry = parsed.carry;
				for (const msg of parsed.messages) {
					rx.push({ at: clock.now(), type: "rx", msg });
				}
			});
		}
```

- [ ] **Step 4: Run `A1` / `A2` unit tests and typecheck to verify GREEN**

Run:
1. `npm run typecheck`
2. `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs`
Expected: `tsc --noEmit` exits 0; runner output shows all 10 `step 21A:` tests (8 existing + 2 new) executed and passed.

- [ ] **Step 5: Commit Task 1**

```bash
git add test-support/pty-attach-timing-scenario.ts test/pty-attach-timing.test.mjs
git commit -m "test(attach): add complete view-proof predicate and rx line framing helpers (issue #315)"
```

---

### Task 2: Deadlock-free zero-virtual-time-advance `drainVirtualIdle` (D3)

**Acceptance IDs:** `A3`

**Files:**
- Modify: `test-support/pty-attach-timing-scenario.ts:520-540`
- Test: `test/pty-attach-timing.test.mjs` (directly after the Task 1 unit tests)

**Interfaces:**
- Consumes: `FakeClock`, `TimingTrial`, `flushRealTurn`, `realSleep` in `test-support/pty-attach-timing-scenario.ts`.
- Produces (exported from `test-support/pty-attach-timing-scenario.ts`):
  - `export interface VirtualDrainResult` (`{ settled, passes, fired, clockBefore, clockAfter, timedOut, componentIdle, tuiIdle, observerIdle }`)
  - `export async function drainVirtualIdle(input: { clock: Pick<FakeClock, "now" | "fireDueNow">; observer: { whenIdle: () => Promise<void> }; isComponentIdle?: () => boolean; isTuiIdle?: () => boolean; maxPasses?: number; timeoutMs?: number; quietPasses?: number; yieldTurn?: () => Promise<void>; waitRealStep?: () => Promise<void>; }): Promise<VirtualDrainResult>`
  - Internal thin wrapper `drainTrialVirtualIdle(trial: TimingTrial, options?: { maxPasses?: number; timeoutMs?: number; quietPasses?: number }): Promise<VirtualDrainResult>`

- [ ] **Step 1: Write failing unit tests for D3 (`A3`) in `test/pty-attach-timing.test.mjs`**

Insert a new `step 21A: ` unit test directly after Task 1's unit tests covering all 5 required cases of `A3`:

```js
test("step 21A: drainVirtualIdle settles fake-clock 0ms observer work without deadlock or clock advance, and bounds slow/hung cases", async () => {
	const s = await scenario();
	// 1) Observer whose whenIdle() only resolves once a 0ms FakeClock timer fires
	// (mirrors @xterm/headless WriteBuffer._innerWrite under FakeClock).
	const clock = s.createFakeClock(390);
	clock.install();
	try {
		let pendingWrites = 1;
		const waiters = [];
		globalThis.setTimeout(() => {
			pendingWrites = 0;
			while (waiters.length > 0) waiters.shift()();
		}, 0);
		// A future timer at +250ms MUST NOT fire during drainVirtualIdle.
		let futureFired = false;
		globalThis.setTimeout(() => {
			futureFired = true;
		}, 250);
		const observer = {
			whenIdle() {
				if (pendingWrites === 0) return Promise.resolve();
				return new Promise((resolveIdle) => waiters.push(resolveIdle));
			},
		};
		const r1 = await s.drainVirtualIdle({ clock, observer });
		assert.equal(r1.settled, true);
		assert.equal(r1.timedOut, false);
		assert.equal(r1.clockBefore, 390);
		assert.equal(r1.clockAfter, 390, "virtual time must never advance");
		assert.ok(r1.fired >= 1, "the 0ms observer parse timer fired");
		assert.equal(futureFired, false, "future timers must remain untouched");
		assert.equal(r1.componentIdle, true);
		assert.equal(r1.tuiIdle, true);
		assert.equal(r1.observerIdle, true);

		// 2) Component and TUI start busy, become idle after two passes, then settle after 2 quiet passes.
		let compChecks = 0;
		let tuiChecks = 0;
		const r2 = await s.drainVirtualIdle({
			clock,
			observer: { whenIdle: () => Promise.resolve() },
			isComponentIdle: () => {
				compChecks += 1;
				return compChecks >= 2;
			},
			isTuiIdle: () => {
				tuiChecks += 1;
				return tuiChecks >= 3;
			},
			waitRealStep: async () => {},
		});
		assert.equal(r2.settled, true);
		assert.equal(r2.timedOut, false);
		assert.equal(r2.clockAfter, 390);
		assert.ok(r2.passes >= 4, `must wait for busy predicates + 2 quiet passes (got ${r2.passes})`);

		// 3) Slow real-async observer resolves after 20ms without exhausting maxPasses.
		let slowDone = false;
		const realWait = (ms) => new Promise((r) => setImmediate(() => r()));
		const slowStart = Date.now();
		let realSteps = 0;
		const slowObserver = {
			whenIdle() {
				if (slowDone) return Promise.resolve();
				return new Promise((resolveSlow) => {
					const check = () => {
						if (realSteps >= 3) {
							slowDone = true;
							resolveSlow();
						} else {
							setImmediate(check);
						}
					};
					setImmediate(check);
				});
			},
		};
		const r3 = await s.drainVirtualIdle({
			clock,
			observer: slowObserver,
			maxPasses: 15,
			timeoutMs: 2000,
			waitRealStep: async () => {
				realSteps += 1;
				await realWait(1);
			},
		});
		assert.equal(r3.settled, true, `slow async observer must settle cleanly (elapsed ${Date.now() - slowStart}ms)`);
		assert.equal(r3.timedOut, false);
		assert.ok(realSteps >= 3, "waitRealStep throttled real-async polling");

		// 4) Hung observer / permanently busy component bounds by timeoutMs with zero clock advance.
		const hungObserver = { whenIdle: () => new Promise(() => {}) };
		const r4a = await s.drainVirtualIdle({ clock, observer: hungObserver, timeoutMs: 35, maxPasses: 500 });
		assert.equal(r4a.settled, false);
		assert.equal(r4a.timedOut, true);
		assert.equal(r4a.observerIdle, false);
		assert.equal(r4a.clockAfter, 390);

		const r4b = await s.drainVirtualIdle({
			clock,
			observer: { whenIdle: () => Promise.resolve() },
			isComponentIdle: () => false,
			timeoutMs: 35,
			maxPasses: 500,
		});
		assert.equal(r4b.settled, false);
		assert.equal(r4b.timedOut, true);
		assert.equal(r4b.componentIdle, false);
		assert.equal(r4b.clockAfter, 390);

		// 5) maxPasses exhaustion returns settled: false, timedOut: false.
		const r5 = await s.drainVirtualIdle({
			clock,
			observer: hungObserver,
			maxPasses: 3,
			timeoutMs: 5000,
			waitRealStep: async () => {},
		});
		assert.equal(r5.settled, false);
		assert.equal(r5.timedOut, false);
		assert.equal(r5.passes, 3);
		assert.equal(r5.clockAfter, 390);
	} finally {
		clock.uninstall();
	}
});
```

- [ ] **Step 2: Run the new unit test to confirm it FAILS (RED)**

Run: `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs`
Expected: FAIL — `s.drainVirtualIdle is not a function`.

- [ ] **Step 3: Implement `VirtualDrainResult`, `drainVirtualIdle`, and `drainTrialVirtualIdle` in `test-support/pty-attach-timing-scenario.ts`**

Add directly after `flushVirtual` in `test-support/pty-attach-timing-scenario.ts`:

```ts
export interface VirtualDrainResult {
	settled: boolean;
	passes: number;
	fired: number;
	clockBefore: number;
	clockAfter: number;
	timedOut: boolean;
	componentIdle: boolean;
	tuiIdle: boolean;
	observerIdle: boolean;
}

/** Condition-based virtual drain at the CURRENT virtual instant (never calls
 *  `clock.tick`). `@xterm/headless` schedules `WriteBuffer._innerWrite` via
 *  `globalThis.setTimeout(..., 0)` which is intercepted by `FakeClock`, so
 *  awaiting `observer.whenIdle()` directly would deadlock whenever
 *  `observer.pendingCount > 0`. Instead we attach at most one non-blocking
 *  `whenIdle()` probe while pumping `yieldTurn` + `clock.fireDueNow()` until
 *  `quietPasses` consecutive quiet checks confirm component, TUI, clock and
 *  observer are all idle. */
export async function drainVirtualIdle(input: {
	clock: Pick<FakeClock, "now" | "fireDueNow">;
	observer: { whenIdle: () => Promise<void> };
	isComponentIdle?: () => boolean;
	isTuiIdle?: () => boolean;
	maxPasses?: number;
	timeoutMs?: number;
	quietPasses?: number;
	yieldTurn?: () => Promise<void>;
	waitRealStep?: () => Promise<void>;
}): Promise<VirtualDrainResult> {
	const maxPasses = input.maxPasses ?? 200;
	const timeoutMs = input.timeoutMs ?? 5_000;
	const quietTarget = Math.max(1, input.quietPasses ?? 2);
	const yieldTurn = input.yieldTurn ?? flushRealTurn;
	const waitRealStep = input.waitRealStep ?? (() => realSleep(5));
	const isComponentIdle = input.isComponentIdle ?? (() => true);
	const isTuiIdle = input.isTuiIdle ?? (() => true);
	const clockBefore = input.clock.now();
	const startedAt = Date.now();
	let passes = 0;
	let totalFired = 0;
	let quietStreak = 0;
	let observerIdle = false;
	let observerPending = false;

	const probeObserver = () => {
		if (observerPending) return;
		observerIdle = false;
		observerPending = true;
		void input.observer.whenIdle().then(
			() => {
				observerPending = false;
				observerIdle = true;
			},
			() => {
				observerPending = false;
				observerIdle = true;
			},
		);
	};

	const snapshot = (settled: boolean, timedOut: boolean): VirtualDrainResult => ({
		settled,
		passes,
		fired: totalFired,
		clockBefore,
		clockAfter: input.clock.now(),
		timedOut,
		componentIdle: isComponentIdle(),
		tuiIdle: isTuiIdle(),
		observerIdle,
	});

	while (passes < maxPasses) {
		if (Date.now() - startedAt >= timeoutMs) return snapshot(false, true);
		passes += 1;
		await yieldTurn();
		await Promise.resolve();
		const fired = input.clock.fireDueNow();
		totalFired += fired;
		if (fired > 0) {
			quietStreak = 0;
			continue;
		}
		if (!isComponentIdle() || !isTuiIdle()) {
			quietStreak = 0;
			if (passes < maxPasses && Date.now() - startedAt < timeoutMs) await waitRealStep();
			continue;
		}
		probeObserver();
		await Promise.resolve();
		const extraFired = input.clock.fireDueNow();
		totalFired += extraFired;
		if (extraFired === 0 && observerIdle && isComponentIdle() && isTuiIdle()) {
			quietStreak += 1;
			if (quietStreak >= quietTarget) return snapshot(true, false);
		} else {
			quietStreak = 0;
			if (extraFired === 0 && passes < maxPasses && Date.now() - startedAt < timeoutMs) await waitRealStep();
		}
	}
	return snapshot(false, Date.now() - startedAt >= timeoutMs);
}

function drainTrialVirtualIdle(
	trial: TimingTrial,
	options?: { maxPasses?: number; timeoutMs?: number; quietPasses?: number },
): Promise<VirtualDrainResult> {
	return drainVirtualIdle({
		clock: trial.clock,
		observer: trial.observer,
		isComponentIdle: () => {
			const inFlight = (trial.component as { parserWritesInFlight?: unknown }).parserWritesInFlight;
			return typeof inFlight === "number" ? inFlight === 0 : true;
		},
		isTuiIdle: () => (trial.tui as { immediateRenderScheduled?: unknown }).immediateRenderScheduled !== true,
		...options,
	});
}
```

- [ ] **Step 4: Run `A3` unit tests and typecheck to verify GREEN**

Run:
1. `npm run typecheck`
2. `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs`
Expected: `tsc --noEmit` exits 0; runner output shows all 11 `step 21A:` tests (including the new `drainVirtualIdle` test) executed and passed.

- [ ] **Step 5: Commit Task 2**

```bash
git add test-support/pty-attach-timing-scenario.ts test/pty-attach-timing.test.mjs
git commit -m "test(attach): add deadlock-free virtual-idle drain helper for 21A (issue #315)"
```

---

### Task 3: `hasRunnerSeedProof` / `waitForRunnerSeedProof`, `runDelayedB` & `runUndecided` wiring, CLI flag, and full verification (D4)

**Acceptance IDs:** `A4`, `A5`, `A6`

**Files:**
- Modify: `test-support/pty-attach-timing-scenario.ts` (`hasRunnerSeedProof`, `waitForRunnerSeedProof`, `runUndecided`, `runDelayedB`, `runCase21A`, `parse21ACli`, `isMain` entrypoint)
- Test: `test/pty-attach-timing.test.mjs` (`runCli` `extraArgs`, `step 21A: ` seed-proof unit test, `step 21A CLI: ` flag tests, two deterministic covered-snapshot integration tests)

**Interfaces:**
- Consumes from Tasks 1–2: `hasCompleteViewProof`, `countStandaloneCompleteProofs`, `drainTrialVirtualIdle`.
- Produces (exported from `test-support/pty-attach-timing-scenario.ts`):
  - `hasRunnerSeedProof(host: unknown): boolean`
  - `waitForRunnerSeedProof(target: { root: string; viewId: string }, timeoutMs: number, label: string): Promise<void>`
  - `runUndecided(artifactDir: string, options?: { seedBeforeSubscribe?: boolean }): Promise<CaseRecord>`
  - `runDelayedB(artifactDir: string, options?: { seedBeforeSubscribe?: boolean }): Promise<CaseRecord>`
  - `runCase21A(options: { caseId: string; artifactDir: string; seedBeforeSubscribe?: boolean }): Promise<Record<string, unknown>>`
  - `parse21ACli(argv: string[]): { caseId: string; artifactDir: string; seedBeforeSubscribe: boolean }`

- [ ] **Step 1: Write failing tests for `A4` (seed-proof helper + CLI flags) and `A5` (covered-snapshot integration tests for `delayed-B` and `undecided`) in `test/pty-attach-timing.test.mjs`**

1. Update `runCli` in `test/pty-attach-timing.test.mjs` to accept optional `extraArgs = []` (preserving every A4 static guard pattern in `test/attach-evidence-diagnostics.test.mjs:276–286`):

```js
function runCli(t, caseId, extraArgs = []) {
	const artifactDir = mkdtempSync(join(tmpdir(), "s21a-cli-"));
	t.after(() => rmSync(artifactDir, { recursive: true, force: true }));
	const child = spawn(process.execPath, ["--experimental-transform-types", scenarioPath, "--case", caseId, "--artifact-dir", join(artifactDir, "trial"), ...extraArgs], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	// Issue #315: collect through the shared close-based collector so late stdio
	// (the final JSON, stderr warnings) is never lost to an exit-time parse.
	return collectScenarioResult(child);
}
```

2. Add the `step 21A: ` unit test for `hasRunnerSeedProof` and `waitForRunnerSeedProof` (including the 50 ms timeout failure branch and `host.json` state transition from disabled/`S` to enabled+`F`) directly after Task 2's unit test (import `mkdirSync`, `writeFileSync` from `"node:fs"` and `hostPath` from `"../src/core/paths.mjs"` as needed, or `claimHost` + `atomicWriteJson` / `mkdirSync` + `writeFileSync` at `P.hostPath(root, viewId)`):

```js
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as P from "../src/core/paths.mjs";
```

```js
test("step 21A: hasRunnerSeedProof and waitForRunnerSeedProof validate host witness state and reject cleanly on timeout", async (t) => {
	const s = await scenario();
	assert.equal(s.hasRunnerSeedProof(null), false);
	assert.equal(s.hasRunnerSeedProof({}), false);
	assert.equal(s.hasRunnerSeedProof({ frameWitness: { enabled: false, proofs: 1, lastProof: { marker: "F" } } }), false);
	assert.equal(s.hasRunnerSeedProof({ frameWitness: { enabled: true, proofs: 0, lastProof: { marker: "F" } } }), false);
	assert.equal(s.hasRunnerSeedProof({ frameWitness: { enabled: true, proofs: 1, lastProof: { marker: "S" } } }), false);
	assert.equal(s.hasRunnerSeedProof({ frameWitness: { enabled: true, proofs: 1, lastProof: { marker: "F" } } }), true);

	// Timeout failure branch: empty temp root with no host.json.
	const emptyRoot = mkdtempSync(join(tmpdir(), "s21a-seed-timeout-"));
	t.after(() => rmSync(emptyRoot, { recursive: true, force: true }));
	await assert.rejects(
		() => s.waitForRunnerSeedProof({ root: emptyRoot, viewId: "v-timeout" }, 50, "seed proof timeout check"),
		/timed out \(real 50ms\) waiting for: seed proof timeout check/,
	);

	// Transition branch: host.json starts with enabled:false / marker:S, then flips to enabled:true + proofs:1 + marker:F.
	const liveRoot = mkdtempSync(join(tmpdir(), "s21a-seed-live-"));
	t.after(() => rmSync(liveRoot, { recursive: true, force: true }));
	const viewId = "v-live";
	const hostFile = P.hostPath(liveRoot, viewId);
	mkdirSync(dirname(hostFile), { recursive: true });
	writeFileSync(hostFile, JSON.stringify({ state: "alive", frameWitness: { enabled: true, proofs: 1, lastProof: { marker: "S" } } }));
	let resolved = false;
	const pending = s.waitForRunnerSeedProof({ root: liveRoot, viewId }, 2000, "seed proof transition").then(() => {
		resolved = true;
	});
	await new Promise((r) => setTimeout(r, 35));
	assert.equal(resolved, false, "must keep waiting while lastProof is S");
	writeFileSync(hostFile, JSON.stringify({ state: "alive", frameWitness: { enabled: true, proofs: 1, lastProof: { marker: "F" } } }));
	await pending;
	assert.equal(resolved, true);
});
```

3. Add two deterministic covered-snapshot integration tests (immediately after the existing `step 21A undecided:` and `step 21A delayed-B CONTRACT:` tests — leaving both existing tests verbatim intact!) and two `step 21A CLI: ` tests at the bottom of `test/pty-attach-timing.test.mjs`:

```js
test("step 21A undecided (covered snapshot): non-empty covered baseline publishes F0 with zero standalone view_proof(F)", async (t) => {
	const r = await runCli(t, "undecided", ["--seed-before-subscribe", "1"]);
	assert.equal(r.code, 0, `undecided covered-snapshot must run (error: ${r.parsed?.trials?.[0]?.error ?? "none"}, stderr: ${r.stderr.slice(-400)})`);
	const tr = r.parsed?.trials?.[0];
	assert.equal(tr?.ok, true, JSON.stringify(tr?.error ?? tr));
	const ev = tr.evidence;
	assert.equal(ev.baselineKind, "snapshot", "seed-before-subscribe must deliver a non-empty snapshot baseline");
	assert.equal(ev.standaloneViewProofFCount, 0, "covered snapshot delivers F inside snapshot_end.viewProof with zero standalone view_proof(F)");
	assert.equal(ev.undecided.ok, true);
	assert.equal(ev.targetFrameId, "F0");
	assert.equal(ev.completeBeforeTransitionLoop, true);
	assert.equal(ev.distinctCompleteContent, 1);
	assert.ok(ev.parserDrains >= 1);
	assert.equal(ev.cursor.matched, true);
	assert.equal(ev.ordering.ok, true);
	assert.deepEqual(ev.hooksAfter, { colorProbe: 1, schemeBridge: 1 });
	assert.equal(ev.cleanup.ok, true);
});
```

```js
test("step 21A delayed-B (covered snapshot): non-empty covered baseline publishes F0 at boundary with zero standalone view_proof(F)", async (t) => {
	const r = await runCli(t, "delayed-B", ["--seed-before-subscribe", "1"]);
	if (r.code !== 0) assert.equal(r.code, 0, describeDelayedBFailure(r));
	const ev = r.parsed.trials[0].evidence;
	assert.equal(ev.baselineKind, "snapshot", "seed-before-subscribe must deliver a non-empty snapshot baseline");
	assert.equal(ev.standaloneViewProofFCount, 0, "covered snapshot delivers F inside snapshot_end.viewProof with zero standalone view_proof(F)");
	assert.equal(ev.virtualNowBeforeHost, 300);
	assert.equal(ev.delayed.noEarlyPublish, true);
	assert.deepEqual(ev.beforeHooks, { colorProbe: 0, schemeBridge: 0 });
	assert.equal(ev.delayed.publishedAtCompleteBoundary, true);
	assert.deepEqual(ev.hooksAfter, { colorProbe: 1, schemeBridge: 1 });
	assert.equal(ev.cursor.matched, true);
	assert.equal(ev.ordering.ok, true);
	assert.equal(ev.cleanup.ok, true);
});
```

```js
test("step 21A CLI: parse21ACli parses valid --seed-before-subscribe and rejects invalid values or unsupported cases with exit 2", async (t) => {
	const s = await scenario();
	assert.deepEqual(s.parse21ACli(["--case", "delayed-B", "--artifact-dir", "/tmp/x"]), {
		caseId: "delayed-B",
		artifactDir: "/tmp/x",
		seedBeforeSubscribe: false,
	});
	assert.deepEqual(s.parse21ACli(["--case", "delayed-B", "--artifact-dir", "/tmp/x", "--seed-before-subscribe", "1"]), {
		caseId: "delayed-B",
		artifactDir: "/tmp/x",
		seedBeforeSubscribe: true,
	});
	assert.deepEqual(s.parse21ACli(["--case", "undecided", "--artifact-dir", "/tmp/x", "--seed-before-subscribe", "0"]), {
		caseId: "undecided",
		artifactDir: "/tmp/x",
		seedBeforeSubscribe: false,
	});
	for (const badArgs of [
		["--case", "delayed-B", "--seed-before-subscribe", "2"],
		["--case", "B", "--seed-before-subscribe", "1"],
	]) {
		const artifactDir = mkdtempSync(join(tmpdir(), "s21a-cli-badflag-"));
		t.after(() => rmSync(artifactDir, { recursive: true, force: true }));
		const child = spawn(process.execPath, ["--experimental-transform-types", scenarioPath, ...badArgs, "--artifact-dir", join(artifactDir, "a")], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (c) => (stdout += c));
		child.stderr.on("data", (c) => (stderr += c));
		const code = await new Promise((resolveExit) => child.once("close", resolveExit));
		assert.equal(code, 2, `expected exit 2 for ${JSON.stringify(badArgs)}`);
		assert.equal(stdout, "", `expected empty stdout for ${JSON.stringify(badArgs)}`);
		assert.ok(stderr.length > 0, `expected stderr diagnostic for ${JSON.stringify(badArgs)}`);
	}
});
```

- [ ] **Step 2: Run the new tests to confirm they FAIL (RED)**

Run:
1. `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs`
2. `node --test --test-name-pattern='^step 21A CLI:' test/pty-attach-timing.test.mjs`
Expected: FAIL — `s.hasRunnerSeedProof is not a function` and `parse21ACli` missing `seedBeforeSubscribe`.

- [ ] **Step 3: Implement D4 in `test-support/pty-attach-timing-scenario.ts`**

1. Add and export `hasRunnerSeedProof` and `waitForRunnerSeedProof` near `startLateHost`:

```ts
/** Pure check for whether `host.json` reports a runner-recorded complete F proof
 *  from the active frame witness. */
export function hasRunnerSeedProof(host: unknown): boolean {
	if (!isPlainObject(host) || !isPlainObject(host.frameWitness)) return false;
	const fw = host.frameWitness;
	return (
		fw.enabled === true &&
		typeof fw.proofs === "number" &&
		fw.proofs >= 1 &&
		isPlainObject(fw.lastProof) &&
		fw.lastProof.marker === "F"
	);
}

/** Real-time wait until the runner writes a complete F proof to `host.json`.
 *  Used by the covered-snapshot regression path while `trial.clock` is frozen
 *  so the UI reconnect timer cannot subscribe before F0 enters the runner. */
export async function waitForRunnerSeedProof(
	target: { root: string; viewId: string },
	timeoutMs: number,
	label: string,
): Promise<void> {
	await waitReal(() => hasRunnerSeedProof(readHost(target.root, target.viewId)), timeoutMs, label);
}
```

2. Update `runUndecided(artifactDir: string, options?: { seedBeforeSubscribe?: boolean }): Promise<CaseRecord>`:
   - After `await startLateHost(trial, "plain");`, if `options?.seedBeforeSubscribe === true`, call `await waitForRunnerSeedProof(trial, 12_000, "undecided seed proof before subscribe");`.
   - After `pumpUntilReal(..., snapshot_end)` and reading `baseline` / `qualifiedIdentity` / `baselineEmpty`:
     - Unconditionally run:
       ```ts
       await waitReal(() => hasCompleteViewProof(trial.rx), 12_000, "undecided complete proof");
       const seedDrain = await drainTrialVirtualIdle(trial);
       if (!seedDrain.settled) {
       	throw new Error(`undecided virtual drain did not settle (${JSON.stringify(seedDrain)})`);
       }
       const targetId = "F0";
       const targetLiteral = producerLiteral(targetId);
       const beforeTransition = commitsOf(trial.observer.observations, dims);
       const completeBefore = firstCompleteCommit(beforeTransition, targetLiteral);
       ```
     - Keep the existing `for (let step = 0; step < 20; step += 1)` transition loop and all existing return fields intact; add `standaloneViewProofFCount: countStandaloneCompleteProofs(trial.rx)`.

3. Update `runDelayedB(artifactDir: string, options?: { seedBeforeSubscribe?: boolean }): Promise<CaseRecord>`:
   - After `await startLateHost(trial, "plain");`, if `options?.seedBeforeSubscribe === true`, call `await waitForRunnerSeedProof(trial, 12_000, "delayed-B seed proof before subscribe");`.
   - After `pumpUntilReal(..., snapshot_end)`:
     ```ts
     const baseline = trial.rx.filter((line) => line.msg.type === "snapshot_begin").pop() ?? null;
     const baselineEmpty = baseline !== null && baseline.msg.empty === true;
     await waitReal(() => hasCompleteViewProof(trial.rx), 12_000, "delayed-B complete proof");
     const preBudgetDrain = await drainTrialVirtualIdle(trial);
     if (!preBudgetDrain.settled) {
     	throw new Error(`delayed-B virtual drain did not settle (${JSON.stringify(preBudgetDrain)})`);
     }
     const completeFrameAt = trial.clock.now();
     // Small modern budget after the real complete boundary (NOT the hard cap).
     trial.clock.tick(MODERN_PUBLISH_BUDGET_MS);
     const postBudgetDrain = await drainTrialVirtualIdle(trial);
     if (!postBudgetDrain.settled) {
     	throw new Error(`delayed-B post-budget virtual drain did not settle (${JSON.stringify(postBudgetDrain)})`);
     }
     ```
   - Keep all existing return fields intact; add `baselineKind: baselineEmpty ? "empty-live" : "snapshot"` and `standaloneViewProofFCount: countStandaloneCompleteProofs(trial.rx)`.

4. Update `runCase21A`, `parse21ACli`, and `isMain` entrypoint:

```ts
export async function runCase21A(options: { caseId: string; artifactDir: string; seedBeforeSubscribe?: boolean }): Promise<Record<string, unknown>> {
	const invocationId = `inv-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
	const seedOpts = { seedBeforeSubscribe: options.seedBeforeSubscribe === true };
	const record = await (async (): Promise<CaseRecord> => {
		if (options.caseId === "undecided") return runUndecided(options.artifactDir, seedOpts);
		if (options.caseId === "B") return runSameSizeB(options.artifactDir);
		if (options.caseId === "S") return runSplitS(options.artifactDir, false);
		if (options.caseId === "S-close-open") return runSplitS(options.artifactDir, true);
		if (options.caseId === "delayed-B") return runDelayedB(options.artifactDir, seedOpts);
		if (options.caseId === "delayed-S") return runDelayedSplit(options.artifactDir);
		return runLateTimers(options.artifactDir);
	})();
	const result = {
		ok: record.ok === true,
		exitCode: record.exitCode ?? (record.ok ? 0 : 1),
		caseId: options.caseId,
		invocationId,
		trials: [record],
		artifactRoot: options.artifactDir,
	};
	writeFileSync(join(options.artifactDir, `result-${invocationId}.json`), JSON.stringify(result, null, 2));
	return result;
}
```

```ts
export function parse21ACli(argv: string[]): { caseId: string; artifactDir: string; seedBeforeSubscribe: boolean } {
	const args = new Map<string, string>();
	for (let i = 0; i < argv.length; i += 2) {
		if (!argv[i].startsWith("--") || i + 1 >= argv.length) cliError(`malformed arguments: ${argv.join(" ")}`);
		args.set(argv[i].slice(2), argv[i + 1]);
	}
	const caseId = args.get("case") ?? cliError("missing --case");
	if (!CASES.has(caseId)) cliError(`unsupported --case ${JSON.stringify(caseId)} (only ${[...CASES].join(", ")} are implemented)`);
	const artifactDir = args.get("artifact-dir") ?? cliError("missing --artifact-dir");
	const seedFlag = args.get("seed-before-subscribe");
	let seedBeforeSubscribe = false;
	if (seedFlag !== undefined) {
		if (seedFlag !== "0" && seedFlag !== "1") {
			cliError(`invalid --seed-before-subscribe ${JSON.stringify(seedFlag)} (expected "0" or "1")`);
		}
		if (seedFlag === "1" && caseId !== "delayed-B" && caseId !== "undecided") {
			cliError(`--seed-before-subscribe 1 is only supported for delayed-B and undecided (got ${JSON.stringify(caseId)})`);
		}
		seedBeforeSubscribe = seedFlag === "1";
	}
	return { caseId, artifactDir, seedBeforeSubscribe };
}
```

And pass `seedBeforeSubscribe: cli.seedBeforeSubscribe` in `if (isMain)`:
```ts
	runCase21A({ caseId: cli.caseId, artifactDir: cli.artifactDir, seedBeforeSubscribe: cli.seedBeforeSubscribe })
```

- [ ] **Step 4: Run `A4`, `A5`, and `A6` verification commands**

Run in order (all inside the worktree):
1. `npm run typecheck`
2. `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs` (verify runner prints all 12 `step 21A:` tests passing — 8 existing + 4 new)
3. `node --test --test-name-pattern='^step 21A CLI:' test/pty-attach-timing.test.mjs` (verify both CLI tests pass)
4. `node --test --test-concurrency=1 test/pty-attach-timing.test.mjs test/attach-evidence-diagnostics.test.mjs` (verify all 21A tests including both `--seed-before-subscribe 1` tests + all PR #318 A4 guards pass)
5. Focused c8 probe under a temp dir:
   `TMP_C8=$(mktemp -d) && npx c8 --no-check-coverage --reports-dir "$TMP_C8/rep" --temp-directory "$TMP_C8/tmp" node --test --test-concurrency=1 test/pty-attach-timing.test.mjs && rm -rf "$TMP_C8"`
6. Full repository verification: `npm run verify` (must exit 0 with zero leaked coordinators and coverage above 85 / 80 / 70 thresholds).

- [ ] **Step 5: Commit Task 3**

```bash
git add test-support/pty-attach-timing-scenario.ts test/pty-attach-timing.test.mjs
git commit -m "test(attach): handle covered snapshots and virtual idle drain in 21A delayed-B and undecided (issue #315)"
```
