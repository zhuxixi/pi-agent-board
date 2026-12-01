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
