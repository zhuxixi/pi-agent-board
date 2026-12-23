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

/** Issue #316 A1 fixture: body 175×36, outer terminal height 38. One extra cell
 *  in the last row scrolls the frame one row locally (baseY=1) and overflows. */
const fixtureRows = Array.from({ length: 36 }, (_, i) =>
	(i === 33 ? "Working…" : `row${i + 1}`).padEnd(175));
const snapshot = (lines) => `\x1b[?2026h\x1b[2J\x1b[1;1H${lines.join("\r\n")}\x1b[?2026l`;
const overflowingFrame = snapshot([...fixtureRows.slice(0, -1), fixtureRows.at(-1) + "X"]);
const cleanFrame = snapshot(fixtureRows);
const repaint = "\x1b[34;1H\x1b[2KWorking…";

/** Marker frames for the post-settle external-ownership case (A4c). */
function markerFrame(marker) {
	const rows = Array.from({ length: 36 }, (_, i) => (i === 33 ? marker : `row${i + 1}`).padEnd(175));
	return snapshot(rows);
}
function overflowingMarkerFrame(marker) {
	const rows = Array.from({ length: 36 }, (_, i) => (i === 33 ? marker : `row${i + 1}`).padEnd(175));
	return snapshot([...rows.slice(0, -1), rows.at(-1) + "X"]);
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

test("A1: a capped overflow never publishes, at the budget or after a differential repaint", () => {
	const { budgetMs } = readouts({ terminal: { cols: 175, rows: 38 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "first" },
			{ op: "snapshot", raw: overflowingFrame, label: "capped" },
			{ op: "advance", ms: budgetMs + 50, label: "budget", render: true },
			{ op: "output", raw: repaint, label: "repainted", render: true },
		],
	});
	// Both overflows are observed, with one resync and the cap diagnostic.
	assert.deepEqual(byLabel.first.resyncs, ["hydrate-overflow"]);
	assert.equal(byLabel.first.hydrateOverflowSkip, true);
	assert.ok(byLabel.first.diagnostics.includes("hydrate_overflow"), byLabel.first.diagnostics.join(","));
	assert.deepEqual(byLabel.capped.resyncs, ["hydrate-overflow"], "no second resync");
	assert.equal(byLabel.capped.hydrateOverflowResyncs, 1, "the per-connection resync cap stays at one");
	assert.ok(byLabel.capped.diagnostics.includes("hydrate_overflow_capped"), byLabel.capped.diagnostics.join(","));
	// The budget elapses but funds no commit, and the same-geometry differential
	// repaint commits nothing either (the old code committed two Working… rows).
	assert.equal(byLabel.budget.budgetElapsed, true);
	assert.equal(
		byLabel.repainted.committed,
		null,
		`differential repaint must not publish; old code published ${byLabel.repainted.workingRows} Working… rows with contentKind ${byLabel.repainted.committed?.contentKind ?? "none"}`,
	);
	assert.equal(
		byLabel.budget.committed,
		null,
		`budget must not publish; old code published ${byLabel.budget.workingRows} Working… rows with contentKind ${byLabel.budget.committed?.contentKind ?? "none"}`,
	);
	for (const label of ["budget", "repainted"]) {
		const render = byLabel[label].render;
		assert.equal(render.body.some((line) => line.includes("Working…")), false, `${label}: no rejected buffer row may be painted`);
		assert.ok(render.header.includes("Terminal snapshot recovery failed"), `${label} header: ${render.header}`);
		assert.ok(render.body.some((line) => line.includes("detach")), `${label}: detach guidance must be visible`);
	}
});

test("A2: a resize deadline on an overflowed parser never commits or opens the gate", () => {
	const { budgetMs } = readouts({ terminal: { cols: 175, rows: 38 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed" },
			{ op: "geometry", cols: 174, rows: 36, label: "resized" },
			{ op: "advance", ms: budgetMs + 50, label: "deadline" },
		],
	});
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.equal(byLabel.resized.resizeIntentRequired, true);
	assert.equal(byLabel.resized.hydrateOverflowSkip, true, "a local resize never clears the overflow flag");
	assert.equal(byLabel.deadline.commitGateDeadlineElapsed, true, "the per-intent deadline still records expiry");
	assert.equal(byLabel.deadline.committed, null, "the deadline must not publish the flagged parser");
	assert.equal(byLabel.deadline.diagnostics.includes("commit_gate_open"), false, byLabel.deadline.diagnostics.join(","));
});

test("A2: a matching F after frame bytes on an overflowed parser satisfies the intent but never opens the gate", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed" },
			{ op: "geometry", cols: 174, rows: 36, label: "resized" },
			{ op: "output", width: 174, rows: 36, text: "Working…", label: "frame-drained" },
			{ op: "record", marker: "F", label: "f-arrived" },
		],
	});
	assert.equal(byLabel["f-arrived"].resizeIntentSatisfied, true, "the F still proves the resize intent");
	assert.equal(byLabel["f-arrived"].commitOnOpenPending, false);
	assert.equal(byLabel["f-arrived"].committed, null, "the flagged parser never publishes");
	assert.equal(byLabel["f-arrived"].diagnostics.includes("commit_gate_open"), false, byLabel["f-arrived"].diagnostics.join(","));
});

test("A3: a clean first retry installs a fresh parser and commits one Working… row", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed" },
			{ op: "snapshot", raw: cleanFrame, label: "recovered" },
		],
	});
	assert.deepEqual(byLabel.overflowed.resyncs, ["hydrate-overflow"]);
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.equal(byLabel.overflowed.committed, null);
	assert.equal(byLabel.recovered.parserEpoch, byLabel.overflowed.parserEpoch + 1, "the retry installs a fresh parser");
	assert.equal(byLabel.recovered.hydrateOverflowSkip, false, "a successful replacement clears the overflow flag");
	assert.notEqual(byLabel.recovered.committed, null);
	assert.equal(byLabel.recovered.workingRows, 1, "only the clean content commits");
});

test("A3: a clean transport resnapshot after the cap installs a fresh parser and commits", () => {
	const { budgetMs } = readouts({ terminal: { cols: 175, rows: 38 }, steps: [{ op: "noop" }] });
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "first" },
			{ op: "snapshot", raw: overflowingFrame, label: "capped" },
			{ op: "advance", ms: budgetMs + 50, label: "budget" },
			{ op: "snapshot", raw: cleanFrame, resnapshot: true, label: "recovered" },
		],
	});
	assert.deepEqual(byLabel.capped.resyncs, ["hydrate-overflow"]);
	assert.equal(byLabel.capped.hydrateOverflowResyncs, 1);
	assert.ok(byLabel.capped.diagnostics.includes("hydrate_overflow_capped"), byLabel.capped.diagnostics.join(","));
	assert.equal(byLabel.budget.budgetElapsed, true);
	assert.equal(byLabel.budget.committed, null);
	assert.equal(byLabel.recovered.parserEpoch, byLabel.capped.parserEpoch + 1);
	assert.equal(byLabel.recovered.hydrateOverflowSkip, false);
	assert.notEqual(byLabel.recovered.committed, null);
	assert.equal(byLabel.recovered.workingRows, 1);
});

test("A3: an accepted empty replacement clears the overflow and a later live frame commits", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed" },
			{ op: "snapshot", empty: true, label: "empty" },
			{ op: "output", width: 175, rows: 36, text: "Working…", label: "live" },
		],
	});
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.equal(byLabel.empty.hydrateOverflowSkip, false, "the empty replacement installs a fresh parser");
	assert.equal(byLabel.empty.emptyResetPending, true);
	assert.equal(byLabel.empty.committed, null);
	assert.notEqual(byLabel.live.committed, null);
	assert.equal(byLabel.live.workingRows, 1);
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

test("A4: a capped first attach renders the failure surface, never the rejected buffer", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "first" },
			{ op: "snapshot", raw: overflowingFrame, label: "capped", render: true },
		],
	});
	assert.equal(byLabel.capped.committed, null);
	assert.ok(byLabel.capped.render.header.includes("Terminal snapshot recovery failed"), byLabel.capped.render.header);
	assert.equal(byLabel.capped.render.body.some((line) => line.includes("Working…")), false, "the rejected buffer is never painted");
	assert.ok(byLabel.capped.render.body.some((line) => line.includes("detach")), "detach guidance is visible");
	assert.equal(byLabel.capped.hydrateOverflowCapped, true);
});

test("A4: an unanswered first retry stays recoverable through the hard deadline", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed", render: true },
			{ op: "advance", ms: 1000, label: "mid", render: true },
			{ op: "advance", ms: 1600, label: "hard", render: true },
		],
	});
	assert.deepEqual(byLabel.overflowed.resyncs, ["hydrate-overflow"]);
	assert.equal(byLabel.overflowed.committed, null);
	assert.ok(byLabel.overflowed.render.header.includes("Recovering terminal snapshot…"), byLabel.overflowed.render.header);
	assert.ok(byLabel.mid.render.header.includes("Recovering terminal snapshot…"), byLabel.mid.render.header);
	assert.equal(byLabel.mid.committed, null);
	assert.ok(byLabel.hard.render.header.includes("Terminal snapshot recovery failed"), byLabel.hard.render.header);
	assert.equal(byLabel.hard.committed, null);
	assert.equal(byLabel.hard.render.body.some((line) => line.includes("Working…")), false);
});

test("A4: a post-settle external overflow shows only the eligible prior view, then the recovery surface", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			// Connect first so the runner hello (which carries the wire generation)
			// arrives after the connect handler reset currentWireGeneration.
			{ op: "connect" },
			{ op: "hello", witness: true },
			{ op: "snapshot", raw: markerFrame("CLEAN"), proof: "covered", label: "settled" },
			{ op: "snapshot", raw: overflowingMarkerFrame("DIRTY"), resnapshot: true, externalOutputActive: true, label: "overflowed", render: true },
			{ op: "geometry", cols: 174, rows: 36, label: "resized", render: true },
			{ op: "status", witness: false, label: "witness-loss", render: true },
		],
	});
	// The post-settle overflow never exposes the rejected DIRTY buffer.
	assert.equal(byLabel.settled.committed !== null, true, "the covered proof settles the first attach");
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.equal(byLabel.overflowed.externalOutputActive, true);
	assert.equal(byLabel.overflowed.activeViewSource, "recovery");
	assert.equal(byLabel.overflowed.render.body.some((line) => line.includes("CLEAN")), true, "the eligible prior view appears");
	assert.equal(byLabel.overflowed.render.body.some((line) => line.includes("DIRTY")), false, "the rejected buffer is never painted");
	assert.equal(byLabel.overflowed.interactionRow33, "CLEAN", "interaction lookups read the prior view, not the rejected parser");
	// A geometry change expires the prior view; the recovery surface replaces it.
	assert.equal(byLabel.resized.recoveryViewValid, false);
	assert.equal(byLabel.resized.render.body.some((line) => line.includes("CLEAN")), false, "the prior view expires");
	assert.equal(byLabel.resized.render.body.some((line) => line.includes("DIRTY")), false);
	assert.ok(byLabel.resized.render.header.includes("Recovering terminal snapshot…"), byLabel.resized.render.header);
	// Witness loss keeps the recovery surface; the damaged parser stays hidden.
	assert.equal(byLabel["witness-loss"].usesCommittedProjection, true);
	assert.equal(byLabel["witness-loss"].render.body.some((line) => line.includes("DIRTY")), false);
	assert.ok(byLabel["witness-loss"].render.header.includes("Recovering terminal snapshot…"), byLabel["witness-loss"].render.header);
});

test("A4: a late witness enable cannot reset a spent hard deadline on an overflowed parser", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed" },
			{ op: "status", witness: false, label: "lost" },
			{ op: "advance", ms: 2600, label: "hard" },
			{ op: "status", witness: true, label: "re-enabled", render: true },
		],
	});
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.ok(byLabel["re-enabled"].render.header.includes("Terminal snapshot recovery failed"), byLabel["re-enabled"].render.header);
});

test("A4: a fresh post-settle overflow with a pending retry is not failed by a spent initial deadline", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			// First overflow keeps the initial attach pending past the hard
			// deadline (no committed view), then the clean retry settles late.
			{ op: "snapshot", raw: overflowingFrame, label: "first-overflow" },
			{ op: "advance", ms: 2600, label: "hard" },
			{ op: "snapshot", raw: cleanFrame, label: "settled" },
			// A reconnect resets the per-connection overflow-resync budget, so the
			// fresh post-settle overflow below is its connection's first overflow.
			{ op: "reconnect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed", render: true },
		],
	});
	assert.equal(byLabel.settled.attaching, false, "the clean retry settles the late attach");
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.equal(byLabel.overflowed.hydrateOverflowCapped, false, "the fresh connection's first overflow is still recoverable");
	assert.ok(byLabel.overflowed.render.header.includes("Recovering terminal snapshot…"), byLabel.overflowed.render.header);
	assert.equal(byLabel.overflowed.render.header.includes("Terminal snapshot recovery failed"), false, byLabel.overflowed.render.header);
});

test("A5: a healthy externally owned buffer keeps the raw live projection", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: markerFrame("LIVE"), proof: "covered", externalOutputActive: true, label: "attached", render: true },
		],
	});
	assert.notEqual(byLabel.attached.committed, null, "a healthy external buffer still commits");
	assert.equal(byLabel.attached.usesCommittedProjection, false, "external ownership keeps the raw projection");
	assert.equal(byLabel.attached.render.body.some((line) => line.includes("LIVE")), true, "the live buffer is projected");
});

test("issue #334 + #316: an overflowed initial external snapshot must not settle via external-output", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingMarkerFrame("DIRTY"), externalOutputActive: true, label: "overflowed", render: true },
		],
	});
	assert.equal(byLabel.overflowed.hydrateOverflowSkip, true);
	assert.equal(byLabel.overflowed.attaching, true, "overflowed external parser must not settle");
	assert.equal(byLabel.overflowed.usesCommittedProjection, true, "overflow recovery keeps the damaged parser hidden");
	assert.equal(byLabel.overflowed.render.body.some((line) => line.includes("DIRTY")), false, "rejected buffer is never painted");
	assert.ok(byLabel.overflowed.render.header.includes("Recovering terminal snapshot…"), byLabel.overflowed.render.header);
});

test("A5: the real raw Ctrl+\\ chord detaches from the failure view", () => {
	const { byLabel } = readouts({
		terminal: { cols: 175, rows: 38 },
		steps: [
			{ op: "hello", witness: true },
			{ op: "connect" },
			{ op: "snapshot", raw: overflowingFrame, label: "overflowed" },
			{ op: "snapshot", raw: overflowingFrame, label: "capped" },
			{ op: "input", data: "\x1c", label: "detached" },
		],
	});
	assert.equal(byLabel.detached.closed, true);
	assert.equal(byLabel.detached.detachResults.some((result) => result.action === "detached"), true, `detach result not emitted: ${JSON.stringify(byLabel.detached.detachResults)}`);
});
