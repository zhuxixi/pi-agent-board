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
		terminal: { cols: 156, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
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

test("A6: a frame wider than its advertised begin geometry skips the commit and resyncs exactly once", () => {
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			// Upstream anomaly: begin advertises the target (156) but the frame is
			// 157 wide and wraps in the parser. (The sizeless-begin variant of this
			// row is unreachable: the client only emits snapshotBegin when the
			// begin carries numeric sizes — terminal-attach-client.mjs:524 — so a
			// sizeless begin is dropped by the collecting-identity gate; follow-up.)
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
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
	// budgetMs is read from a trivial probe run first: it is needed to build
	// the program (the advance step), so it cannot come from the same run.
	const { budgetMs } = readouts({ terminal: { cols: 156, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "first" },
			// The client is "resyncing" after requestResync: a fresh begin is accepted.
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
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

/** The mismatch topology: target 156, child at 157. The early size-sync fires
 *  (intent 1), the frame hydrates at 157 and the parser resizes to 156. */
const MISMATCH_PREFIX = [
	{ op: "hello", witness: true },
	{ op: "connect" },
	{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
];

test("A4 (gate): no commit before the target F; the F plus a drained frame commits clean", () => {
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "noop", label: "hydrated" },
			// A child frame still at 157 lands in the 156 parser: wraps. Must not commit.
			{ op: "output", width: 157, text: "Working…" },
			{ op: "noop", label: "wrapped" },
			// Wire order (controller ruling): the F for a frame always follows that
			// frame's bytes on the one in-order socket, so the record is delivered
			// while the target frame is still queued (holdDrain; no yields until the
			// f-arrived readout, so the write timer cannot fire in between).
			{ op: "output", width: 156, text: "Working…", holdDrain: true },
			{ op: "record", marker: "F", settle: false },
			{ op: "noop", label: "f-arrived", settle: false },
			// The queued 156 frame drains → commit-on-open.
			{ op: "noop", label: "open", waitDrain: true },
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
		terminal: { cols: 156, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			// Spec §3 A5 ordering: frame bytes and F record back-to-back, the record
			// processed while the bytes are still queued (controller ruling: the
			// wire-realistic order — the F for a frame follows that frame's bytes).
			{ op: "output", width: 156, text: "Working…", holdDrain: true },
			{ op: "record", marker: "F", settle: false },
			{ op: "noop", label: "f-before-bytes", settle: false },
			{ op: "noop", label: "drained", waitDrain: true },
		],
	});
	assert.equal(byLabel["f-before-bytes"].commitOnOpenPending, true);
	assert.equal(byLabel["f-before-bytes"].committed, null, "no commit at the flip (the parser holds the 157-wide frame, reflowed to 156)");
	assert.equal(byLabel.drained.committed?.rows, 38);
	assert.equal(byLabel.drained.workingRows, 1);
	assert.equal(byLabel.drained.firstRow.startsWith("row0"), true, "the committed grid is the 156-wide frame, not reflow residue");
});

test("A8: with no F ever, the per-intent deadline opens the gate and the next frame commits", () => {
	// budgetMs is read from a trivial probe run first: it is needed to build
	// the program (the advance step), so it cannot come from the same run.
	const { budgetMs } = readouts({ terminal: { cols: 156, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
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
	// Same probe-run pattern as A7/A8: budgetMs builds the program.
	const { budgetMs } = readouts({ terminal: { cols: 156, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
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

test("queued-old-then-F: frames queued behind the F publish no intermediate old-geometry commit", () => {
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			// Both frames are queued behind the F; the old-geometry (157) frame
			// parses FIRST after the gate opened and must not be published — the
			// drained write callback performs the one commit (final-review C1).
			{ op: "output", width: 157, text: "Working…", holdDrain: true },
			{ op: "output", width: 156, text: "Working…", holdDrain: true },
			{ op: "record", marker: "F", settle: false },
			{ op: "noop", label: "opened", settle: false },
			{ op: "noop", label: "drained", waitDrain: true },
		],
	});
	assert.equal(byLabel.opened.commitOnOpenPending, true);
	assert.equal(byLabel.opened.committed, null, "nothing parsed yet — the queued frames must not have committed");
	const commits = byLabel.drained.commitsWhilePending;
	assert.equal(commits.length, 1, `exactly one commit (the drained F frame), no intermediate/double commit; got ${JSON.stringify(commits)}`);
	assert.equal(commits[0].sourceCols, 156);
	assert.ok(commits[0].firstRow?.startsWith("row0") === true, `the only commit is the clean 156 frame, not the wrapped 157 one: ${JSON.stringify(commits)}`);
	assert.equal(byLabel.drained.committed?.sourceCols, 156);
	assert.equal(byLabel.drained.workingRows, 1);
});

test("drained-target-then-F: an F arriving after its frame drained commits without further output", () => {
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "output", width: 156, text: "Working…" },
			{ op: "noop", label: "still-gated" },
			{ op: "record", marker: "F" },
			{ op: "noop", label: "opened" },
		],
	});
	assert.equal(byLabel["still-gated"].committed, null, "the drained target frame is gated until its F");
	assert.equal(byLabel.opened.committed?.sourceCols, 156, "the F commits the already-drained frame immediately — no later output");
	assert.equal(byLabel.opened.workingRows, 1);
	assert.equal(byLabel.opened.commitOnOpenPending, false);
});

test("quiet-deadline: the per-intent deadline publishes the degraded commit with no later output", () => {
	// budgetMs is read from a trivial probe run first (same pattern as A7/A8).
	const { budgetMs } = readouts({ terminal: { cols: 156, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			...MISMATCH_PREFIX,
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "noop", label: "expired" },
		],
	});
	assert.equal(byLabel.expired.commitGateDeadlineElapsed, true);
	assert.notEqual(byLabel.expired.committed, null, "the deadline override commits without waiting for later output");
	assert.equal(byLabel.expired.commitsWhilePending.length, 1, `simultaneous budget+deadline expiry coalesces to one degraded commit; got ${JSON.stringify(byLabel.expired.commitsWhilePending)}`);
});

test("reconnect-before-deadline: expiry must not publish the pre-reconnect parser under the new identity", () => {
	// budgetMs is read from a trivial probe run first (same pattern as A7/A8).
	const { budgetMs } = readouts({ terminal: { cols: 157, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			// Same-geometry attach: stable, committed, no gate.
			{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "stable" },
			// A local resize closes the gate (intent 1, revision 1; view cleared).
			{ op: "geometry", cols: 156, rows: 38 },
			{ op: "noop", label: "gate-closed" },
			// Reconnect BEFORE the 250ms intent deadline: the parser still holds
			// the old connection's bytes.
			{ op: "reconnect" },
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "noop", label: "expired-after-reconnect" },
			// A fresh snapshot on the new connection (begin matches the target;
			// the carried F satisfies the pending intent) rehydrates and commits.
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 156, text: "Working…", scrollbackLines: 0, records: [
				{ marker: "F", seq: 2, frameId: 2, metadata: { protocol: 1, cols: 156, rows: 38, mode: "fullscreen", rendererEpoch: 1, sessionEpoch: 1, focusPresent: true, overlayPresent: false, intentId: 1, geometryRevision: 1 } },
			] },
			{ op: "noop", label: "rehydrated" },
		],
	});
	assert.equal(byLabel.stable.committed?.identityConnectionToken, 1);
	assert.equal(byLabel["gate-closed"].committed, null, "the resize intent cleared the view");
	assert.equal(byLabel["expired-after-reconnect"].committed, null, "the old connection's deadline/budget must not publish its parser under the new identity");
	assert.notEqual(byLabel.rehydrated.committed, null, "the fresh snapshot commits");
	assert.equal(byLabel.rehydrated.committed?.identityConnectionToken, byLabel.rehydrated.connectionToken, "the commit belongs to the current connection");
});

test("reconnect-rearms-deadline: a same-geometry post-reconnect snapshot re-arms the pending intent's deadline", () => {
	// budgetMs is read from a trivial probe run first (same pattern as A7/A8).
	const { budgetMs } = readouts({ terminal: { cols: 157, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 157, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", beginCols: 157, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "stable" },
			// Spend the attach budget BEFORE the resize (a settled attach never
			// records it), so only the per-intent deadline can open the gate later.
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "geometry", cols: 156, rows: 38 },
			{ op: "noop", label: "gate-closed" },
			// Reconnect before the 250ms intent deadline: the connect handler
			// clears the old connection's deadline; the intent stays pending.
			{ op: "reconnect" },
			// Same-geometry snapshot (begin == target, no F): does not call
			// noteGeometryIntent — the deadline must be re-armed at the baseline.
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 156, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "rehydrated" },
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "noop", label: "degraded" },
		],
	});
	assert.equal(byLabel.rehydrated.resizeIntentRequired, true, "the reconnect kept the pending intent");
	assert.equal(byLabel.rehydrated.resizeIntentSatisfied, false);
	assert.equal(byLabel.rehydrated.committed, null, "the gate still holds the fresh hydration before any F");
	assert.equal(byLabel.degraded.commitGateDeadlineElapsed, true, "the re-armed deadline fired");
	assert.notEqual(byLabel.degraded.committed, null, "a no-F session still degrades after a reconnect");
	assert.equal(byLabel.degraded.committed?.sourceCols, 156);
});

test("quiet-budget: the overflow-capped attach budget publishes the degraded commit with no later output", () => {
	// A7's overflow-capped program without the final output step (budgetMs probe
	// pattern as above).
	const { budgetMs } = readouts({ terminal: { cols: 156, rows: 40 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 156, rows: 40 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "snapshot", beginCols: 156, beginRows: 38, width: 157, text: "Working…", scrollbackLines: 0 },
			{ op: "noop", label: "capped" },
			{ op: "advance", ms: budgetMs + 50 },
			{ op: "noop", label: "degraded" },
		],
	});
	assert.ok(byLabel.capped.diagnostics.includes("hydrate_overflow_capped"), byLabel.capped.diagnostics.join(","));
	assert.equal(byLabel.capped.committed, null, "nothing published before the override");
	assert.equal(byLabel.degraded.budgetElapsed, true);
	assert.notEqual(byLabel.degraded.committed, null, "the budget override commits without waiting for later output");
});
