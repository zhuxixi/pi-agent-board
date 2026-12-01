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
		terminal: { cols: 156, rows: 40 },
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
