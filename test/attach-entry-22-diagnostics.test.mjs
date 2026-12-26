import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { describeEntry22Failure, describeEntry22Summary } from "../test-support/attach-evidence-diagnostics.mjs";
import { hasProcessCallSite } from "../test-support/test-partition.mjs";
import { testCaseBody } from "../test-support/test-source-scan.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY22_TEST = "test/attach-entry-22.test.mjs";
const read = (rel) => readFileSync(join(PACKAGE_ROOT, rel), "utf8");

test("issue #325: describeEntry22Summary emits timing and observer/transport evidence", () => {
	const line = describeEntry22Summary("B", {
		measured: true,
		totalEntryMs: 70.7,
		componentMs: 43.7,
		overlayMs: 4.57,
		resolverMs: 12.1,
		fastAndCorrect: true,
		continuity: { childFramesAfterSeed: 140, outerCommitsAfterFirst: 197 },
		evidenceCounts: {
			observer: { observations: 198, completeCommits: 197, markerCommits: 197, halfOrStaleCommits: 0 },
			transport: { rx: { chunks: 50, messages: 60, byType: { snapshot_end: 1, view_proof: 4 } }, tx: { chunks: 2, messages: 2, byType: { subscribe_terminal: 1 } } },
		},
	});
	assert.match(line, /^B: measured=true total=70\.7ms component=43\.7ms overlay=4\.6ms resolver=12\.1ms fastAndCorrect=true/);
	assert.match(line, /childFrames=140/);
	assert.match(line, /outerCommits=197/);
	assert.match(line, /"view_proof":4/);
	assert.doesNotMatch(line, /timeline=/, "healthy runs omit verbose timeline breakdown");
});

test("issue #325: describeEntry22Summary includes timeline deltas and trial.error on UNMEASURED or overrun", () => {
	const unmeasured = describeEntry22Summary("B", {
		measured: false,
		totalEntryMs: null,
		componentMs: null,
		overlayMs: 3.5,
		resolverMs: 11.0,
		fastAndCorrect: false,
		timeline: {
			select: 1000,
			resolverStart: 1001,
			resolverEnd: 1012,
			overlayMounted: 1016,
			connected: 1020,
			snapshotBeginReceived: 1030,
			snapshotValidated: 1035,
			snapshotParsed: 1040,
			renderRequested: 1041,
			terminalCommitted: null,
		},
		evidenceCounts: {
			observer: { observations: 0, completeCommits: 0, markerCommits: 0, halfOrStaleCommits: 0 },
			transport: { rx: { chunks: 3, messages: 3, byType: { snapshot_begin: 1, snapshot_end: 1, output: 1 } }, tx: { chunks: 1, messages: 1, byType: { subscribe_terminal: 1 } } },
		},
		error: "Error: timed out waiting for first frame commit\n    at waitForFirstCommit",
	});
	assert.match(unmeasured, /measured=false/);
	assert.match(unmeasured, /timeline=\{.*"snapParsed":"\+40\.0ms".*"committed":null/);
	assert.match(unmeasured, /trial\.error="Error: timed out waiting for first frame commit\\n/);
	assert.equal(describeEntry22Summary("B", null), "B: parsed=null");
});

test("issue #325: describeEntry22Failure reports exit/signal, milestones, counts, bounded trial.error and stderr tail", () => {
	const longError = `First line of failure\n${"中".repeat(1500)}`;
	const msg = describeEntry22Failure("B", {
		code: 1,
		signal: "SIGTERM",
		parsed: {
			measured: false,
			totalEntryMs: null,
			componentMs: null,
			overlayMs: 4.2,
			resolverMs: 15.0,
			selectToOverlayMs: 19.2,
			fastAndCorrect: false,
			correctness: { all: false },
			cleanup: { ok: true },
			firstContentFrameId: null,
			timeline: { select: 500, resolverEnd: 515, terminalCommitted: null },
			frames: { childFrameWrites: 10, completeOuterCommits: 0, markerCommits: 0 },
			evidenceCounts: {
				observer: { observations: 1, completeCommits: 0, markerCommits: 0, halfOrStaleCommits: 0 },
				transport: { rx: { chunks: 2, messages: 2, byType: { snapshot_end: 1 } }, tx: { chunks: 1, messages: 1, byType: { subscribe_terminal: 1 } } },
			},
			error: longError,
		},
		stderr: `${"x".repeat(600)}TAIL_STDERR`,
	}, "the real entry was measured");

	assert.match(msg, /^the real entry was measured \(exit code 1, signal SIGTERM, summary=/);
	assert.match(msg, /"resolverEnd":"\+15\.0ms"/);
	assert.match(msg, /"evidenceCounts":\{"observer":/);
	const errMatch = msg.match(/trial\.error=("(?:[^"\\]|\\.)*"|unavailable)/);
	assert.ok(errMatch, `expected trial.error in: ${msg}`);
	assert.ok(Buffer.byteLength(errMatch[1], "utf8") <= 2048, "trial.error stays within the 2 KiB UTF-8 cap");
	assert.match(errMatch[1], /First line of failure/);
	assert.match(errMatch[1], /\[truncated\]/);
	assert.match(msg, /TAIL_STDERR\)$/);

	const fallback = describeEntry22Failure("Q", { code: 2, signal: null, parsed: null, stderr: "boom" });
	assert.match(fallback, /^Q must run \(exit code 2, summary=null, trial\.error=unavailable, stderr: boom\)$/);
});

test("issue #325: attach-entry-22 test wires close-based collection and pre-assertion failure diagnostics", () => {
	const source = read(ENTRY22_TEST);
	assert.match(source, /collectScenarioResult\(child\)/, "runCli must collect on stream close");
	assert.doesNotMatch(source, /child\.once\("exit",/, "runCli must not parse stdout on exit");
	for (const marker of ['test("step 22/24 B:', 'test("step 22/24 Q:']) {
		const body = testCaseBody(source, marker);
		const diagIdx = body.indexOf("describeEntry22Summary(");
		const measuredIdx = body.indexOf("assert.equal(tr.measured, true");
		assert.ok(diagIdx !== -1 && measuredIdx !== -1 && diagIdx < measuredIdx, `${marker} must emit summary diagnostic before asserting measured`);
		assert.match(body, /describeEntry22Failure\(/, `${marker} must format failures via describeEntry22Failure`);
	}
});

test("issue #325: this unit test file classifies itself as unit", () => {
	const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
	assert.equal(hasProcessCallSite(self), false);
});
