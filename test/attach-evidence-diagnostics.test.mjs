import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { testCaseBody } from "../test-support/test-source-scan.mjs";

// Issue #315 Task 1 (A1-A4): controlled-failure evidence for the two terminal
// CI tests. The 21A delayed-B formatter must surface the scenario-captured
// trial error; the 20B D2 path must snapshot the existing F0 witnesses at the
// exact wait timeout; both CLI collectors must parse stdout at `close`, never
// `exit`, so late stdio (the final JSON, stderr warnings) is never lost.
// Synthetic negatives drive the seams directly, two real controlled children
// feed the formatters, and static guards pin the wiring in the real sources.
// This file imports the 20B scenario module, so it is process-class.

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
const scenarioPath = resolve(REPO_ROOT, "test-support/pty-attach-20b-scenario.ts");
const TIMING_TEST = "test/pty-attach-timing.test.mjs";
const TWENTY_B_TEST = "test/pty-attach-20b.test.mjs";
const TWENTY_B_SCENARIO = "test-support/pty-attach-20b-scenario.ts";
const READ_CAP = 65536;
const SEED_LINE = "gen-1 F0 HEADER controlled generation surface";
const DELAYED_B_ERROR = "Error: timed out waiting for: delayed-B baseline\n    at async pumpUntilReal (test-support/pty-attach-timing-scenario.ts:1379:9)\n    at async runDelayedB";

// Dynamic imports with assertion-checked lookups: a missing export in one area
// fails only the tests that need it, never the whole file.
async function diagnostics(...names) {
	const mod = await import("../test-support/attach-evidence-diagnostics.mjs");
	for (const name of names) {
		assert.equal(typeof mod[name], "function", `${name} must be exported from attach-evidence-diagnostics.mjs`);
	}
	return mod;
}

async function scenarioSeam(...names) {
	const mod = await import(scenarioPath);
	for (const name of names) {
		assert.equal(typeof mod[name], "function", `${name} must be exported from the 20B scenario`);
	}
	return mod;
}

/** Source of one top-level `function name(...)` up to its column-0 close. */
function topLevelFunctionBody(source, marker) {
	const start = source.indexOf(marker);
	assert.notEqual(start, -1, `function not found: ${marker}`);
	assert.ok(start === 0 || source[start - 1] === "\n", `marker is not at top level: ${marker}`);
	const close = source.indexOf("\n}", start);
	assert.notEqual(close, -1, `function end not found: ${marker}`);
	return source.slice(start, close + 2);
}

/** The `trial.error=` log value from a delayed-B failure message. */
function trialErrorValue(message) {
	const match = message.match(/trial\.error=("(?:[^"\\]|\\.)*"|unavailable)/);
	assert.notEqual(match, null, `the message must carry the trial.error log value: ${message}`);
	return match[1];
}

function delayedBResult(overrides) {
	return {
		code: 1,
		signal: null,
		parsed: { trials: [{ error: DELAYED_B_ERROR }] },
		stderr: "warning",
		...overrides,
	};
}

function childEventsFile(lines) {
	return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

function evidenceDir(t) {
	const dir = mkdtempSync(join(tmpdir(), "s315-d2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function collectFrom(dir, overrides) {
	return {
		childEventsPath: join(dir, "child-events.jsonl"),
		runnerScreenLogPath: join(dir, "screen.log"),
		hostJsonPath: join(dir, "host.json"),
		transport: { txLines: [], rxLines: [] },
		observer: null,
		policy: null,
		seedFrameMatches: () => false,
		seedLiteralLine: SEED_LINE,
		...overrides,
	};
}

function fakeChild() {
	const child = new EventEmitter();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	return child;
}

function controlledChild(t, stderrLine, payload) {
	// `process.exitCode` (never `process.exit`) lets Node drain stdout naturally.
	const script = `process.stderr.write(${JSON.stringify(`${stderrLine}\n`)}); process.stdout.write(${JSON.stringify(`${JSON.stringify(payload)}\n`)}); process.exitCode = 1;`;
	const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => {
		child.kill();
	});
	return child;
}

// ---------------------------------------------------------------------------
// A1: delayed-B failure formatting
// ---------------------------------------------------------------------------

test("A1: describeDelayedBFailure renders the original trial error, exit code and stderr tail", async () => {
	const diag = await diagnostics("describeDelayedBFailure");
	const message = diag.describeDelayedBFailure(delayedBResult());
	assert.match(message, /delayed-B must record valid evidence/);
	assert.match(message, /exit code 1/);
	assert.doesNotMatch(message, /signal/, "no signal part when the child exited normally");
	const escaped = trialErrorValue(message);
	assert.equal(JSON.parse(escaped), DELAYED_B_ERROR, "the encoded log value decodes back to the original error");
	assert.match(message, /stderr: warning\)$/, "the stderr tail is retained");
});

test("A1: missing JSON, missing trials and empty errors fall back to trial.error=unavailable", async () => {
	const diag = await diagnostics("describeDelayedBFailure");
	for (const result of [
		delayedBResult({ parsed: null }),
		delayedBResult({ parsed: {} }),
		delayedBResult({ parsed: { trials: [] } }),
		delayedBResult({ parsed: { trials: [{ error: "   \n\t  " }] } }),
		delayedBResult({ parsed: { trials: [{ error: 7 }] } }),
	]) {
		const message = diag.describeDelayedBFailure(result);
		assert.equal(trialErrorValue(message), "unavailable", `a readable fallback is required: ${message}`);
		assert.match(message, /exit code 1/);
		assert.match(message, /stderr: warning\)$/);
	}
});

test("A1: a signal is rendered next to the exit code", async () => {
	const diag = await diagnostics("describeDelayedBFailure");
	const message = diag.describeDelayedBFailure(delayedBResult({ code: null, signal: "SIGTERM", parsed: null }));
	assert.match(message, /exit code null, signal SIGTERM/);
	assert.equal(trialErrorValue(message), "unavailable", "no parsed trials in this synthetic input");
});

test("A1: an overlong trial error is capped at 2048 encoded bytes and keeps the first error line", async () => {
	const diag = await diagnostics("describeDelayedBFailure");
	const firstLine = "Error: timed out waiting for: delayed-B baseline";
	const error = `${firstLine}\n    at emoji ${"🌟".repeat(3000)}\n${"\u0007control\u0000noise".repeat(600)}`;
	const message = diag.describeDelayedBFailure(delayedBResult({ parsed: { trials: [{ error }] } }));
	const escaped = trialErrorValue(message);
	assert.ok(
		Buffer.byteLength(escaped, "utf8") <= 2048,
		`the escaped value including quotes and marker must stay within budget (${Buffer.byteLength(escaped, "utf8")} bytes)`,
	);
	const decoded = JSON.parse(escaped);
	assert.ok(decoded.startsWith(firstLine), "the first error line is retained");
	assert.ok(decoded.includes("[truncated]"), "the truncation marker is present");
	assert.doesNotMatch(JSON.stringify(decoded), /\\u[dD][89abAB][0-9a-f]{2}/, "truncation never splits a surrogate pair");
	assert.match(message, /stderr: warning\)$/);
});

// ---------------------------------------------------------------------------
// A4: shared scenario-result collection
// ---------------------------------------------------------------------------

test("A4: collectScenarioResult settles on close, not exit, and keeps stdout that arrives after exit", async () => {
	const diag = await diagnostics("collectScenarioResult");
	const child = fakeChild();
	const pending = diag.collectScenarioResult(child);
	let settled = false;
	const tracked = pending.then(
		(value) => {
			settled = true;
			return value;
		},
		(err) => {
			settled = true;
			throw err;
		},
	);
	child.stderr.write("warn");
	child.stderr.write("ing: late stderr\n");
	child.stdout.write('{"trials":');
	child.emit("exit", 1, null);
	child.stdout.write('[{"ok":true}]}\n');
	await new Promise((resolveTick) => setImmediate(resolveTick));
	assert.equal(settled, false, "the collection must still be pending after exit; only close settles it");
	child.emit("close", 1, null);
	const result = await tracked;
	assert.deepEqual(result, { code: 1, signal: null, parsed: { trials: [{ ok: true }] }, stderr: "warning: late stderr\n" }, "the full payload across the exit boundary is retained");
});

test("A4: collectScenarioResult rejects with the spawn error itself", async () => {
	const diag = await diagnostics("collectScenarioResult");
	const child = fakeChild();
	const pending = diag.collectScenarioResult(child);
	const spawnError = new Error("spawn ENOENT");
	child.emit("error", spawnError);
	await assert.rejects(pending, (err) => err === spawnError, "the rejection IS the spawn error object");
});

test("A4: a signalled child with invalid or absent final JSON reports the signal and parsed null", async () => {
	const diag = await diagnostics("collectScenarioResult");
	const signalled = fakeChild();
	const signalledPending = diag.collectScenarioResult(signalled);
	signalled.stdout.write("not json at all\n");
	signalled.emit("close", null, "SIGKILL");
	assert.deepEqual(await signalledPending, { code: null, signal: "SIGKILL", parsed: null, stderr: "" });
	const silent = fakeChild();
	const silentPending = diag.collectScenarioResult(silent);
	silent.emit("close", 1, null);
	assert.deepEqual(await silentPending, { code: 1, signal: null, parsed: null, stderr: "" }, "absent final JSON yields parsed null");
});

test("A4: a real controlled child feeds describeDelayedBFailure with the original diagnostic", async (t) => {
	const diag = await diagnostics("collectScenarioResult", "describeDelayedBFailure");
	const payload = { ok: false, exitCode: 1, caseId: "delayed-B", trials: [{ caseId: "delayed-B", ok: false, error: DELAYED_B_ERROR }] };
	const result = await diag.collectScenarioResult(controlledChild(t, "warning: controlled stderr line", payload));
	assert.equal(result.code, 1);
	assert.equal(result.signal, null);
	assert.match(result.stderr, /warning: controlled stderr line/);
	const message = diag.describeDelayedBFailure(result);
	assert.match(message, /delayed-B must record valid evidence/);
	assert.match(message, /Error: timed out waiting for: delayed-B baseline/, "the original diagnostic is visible");
	assert.match(message, /warning: controlled stderr line/);
	assert.equal(JSON.parse(trialErrorValue(message)), DELAYED_B_ERROR);
});

test("A4: a real controlled child feeds describeD2Failure with the original failure and the snapshot", async (t) => {
	const diag = await diagnostics("collectScenarioResult", "describeD2Failure");
	const snapshot = {
		status: "collected",
		child: { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: false },
		runner: { readStatus: "partial", bytes: 65536, sawSeedLine: true },
		transport: { status: "collected", uiSockets: 1, hello: 1, snapshotBegin: 1, snapshotEnd: 1, output: 0, viewProof: 0 },
		observer: { status: "collected", renderRequests: 2, observerWrites: 3, frameObservations: 1, seedMatchedFrames: 0 },
	};
	const payload = {
		ok: false,
		exitCode: 1,
		caseId: "D",
		trials: [{
			caseId: "D",
			iterationsRun: 1,
			infrastructureErrors: [{ iteration: 2, shape: "quiet", infrastructureError: "Error: timed out waiting for: D iteration 2 F0 commit\n    at async waitFor" }],
			complianceFailures: [],
			error: "Error: timed out waiting for: D iteration 2 F0 commit\n    at async waitFor",
			iterations: [{ iteration: 1, shape: "quiet" }, { iteration: 2, shape: "quiet", f0TimeoutEvidence: snapshot }],
		}],
	};
	const result = await diag.collectScenarioResult(controlledChild(t, "warning: controlled d2 stderr", payload));
	assert.equal(result.code, 1);
	const message = diag.describeD2Failure(result);
	assert.match(message, /D2 new30 must record valid evidence with no infrastructure failure/);
	assert.match(message, /timed out waiting for: D iteration 2 F0 commit/, "the original failure is visible");
	assert.ok(message.includes(`f0TimeoutEvidence=${JSON.stringify(snapshot)}`), `the snapshot is appended after the summary: ${message}`);
	assert.match(message, /warning: controlled d2 stderr\n\)$/);
});

// ---------------------------------------------------------------------------
// A4: static wiring of the two real CLI collectors and failure branches
// ---------------------------------------------------------------------------

test("A4: both runCli bodies route the spawned child through the shared close-based collector", () => {
	for (const file of [TIMING_TEST, TWENTY_B_TEST]) {
		const source = read(file);
		assert.match(source, /from "\.\.\/test-support\/attach-evidence-diagnostics\.mjs"/, `${file} imports the shared collector`);
		const body = topLevelFunctionBody(source, "function runCli");
		assert.match(body, /return collectScenarioResult\(child\)/, `${file} collects through the shared module`);
		assert.match(body, /t\.after\(\(\) => rmSync\(artifactDir/, `${file} keeps the temp cleanup callback`);
		assert.match(body, /--experimental-transform-types/, `${file} keeps the scenario CLI arguments`);
		assert.match(body, /--artifact-dir/, `${file} keeps the artifact-dir argument`);
		assert.doesNotMatch(body, /child\.once\("exit"/, `${file} must not parse at exit`);
	}
});

test("A4: the delayed-B exit-code failure branch formats through describeDelayedBFailure", () => {
	const body = testCaseBody(read(TIMING_TEST), 'test("step 21A delayed-B CONTRACT:');
	assert.match(body, /if \(r\.code !== 0\) assert\.equal\(r\.code, 0, describeDelayedBFailure\(r\)\);/, "the failure branch formats the diagnostic");
	assert.match(body, /assert\.equal\(ev\.virtualNowBeforeHost, 300/, "the success assertions after the exit-code check are untouched");
	assert.match(body, /assert\.equal\(ev\.delayed\.publishedAtCompleteBoundary, true/, "the delayed-B contract assertion is untouched");
});

test("A4: the D2 exit-code failure branch formats through describeD2Failure", () => {
	const body = testCaseBody(read(TWENTY_B_TEST), 'test("step 20B D2:');
	assert.match(body, /if \(r\.code !== 0\) assert\.equal\(r\.code, 0, describeD2Failure\(r\)\);/, "the failure branch formats the diagnostic");
	assert.match(body, /assert\.equal\(tr\.iterationsRun, 30/, "the success assertions after the exit-code check are untouched");
	assert.match(body, /assert\.equal\(quiet\.iterations, 15/, "the quiet per-shape counts are untouched");
	assert.match(body, /assert\.equal\(rp\.iterations, 15/, "the render-pending counts are untouched");
});

// ---------------------------------------------------------------------------
// A2: D2 seed-timeout summary (pure) and its file-reading I/O wrapper
// ---------------------------------------------------------------------------

test("A2: the D2 summary counts correlated F0 writes/flushes, UI-socket traffic and observer frames", async () => {
	const s = await scenarioSeam("summarizeD2SeedTimeout", "rowsEqual");
	const seedRows = [SEED_LINE, "gen-1 F0 INPUT >"];
	const snapshot = s.summarizeD2SeedTimeout({
		childEvents: {
			readStatus: "ok",
			content: childEventsFile([
				{ event: "start", generation: "gen-1" },
				{ event: "stdout-write", frame: "F0", writeIndex: 3, bytes: 12 },
				{ event: "stdout-write", frame: "F1", writeIndex: 4, bytes: 12 },
				{ event: "stdout-write-flushed", writeIndex: 4 },
				{ event: "stdout-write-flushed", writeIndex: 3 },
			]),
		},
		runnerScreenLog: { readStatus: "ok", content: `before\n${SEED_LINE}\nafter`, bytes: 58 },
		transport: {
			txLines: [
				{ at: 1, socketId: 1, msg: { type: "hello", clientId: "ui-s20b" } },
				{ at: 2, socketId: 2, msg: { type: "hello", clientId: "frame-reporter" } },
			],
			rxLines: [
				{ at: 3, socketId: 1, msg: { type: "hello" } },
				{ at: 4, socketId: 1, msg: { type: "snapshot_begin", empty: true } },
				{ at: 5, socketId: 1, msg: { type: "snapshot_end" } },
				{ at: 6, socketId: 1, msg: { type: "output", data: "a" } },
				{ at: 7, socketId: 1, msg: { type: "output", data: "b" } },
				{ at: 8, socketId: 2, msg: { type: "view_proof" } },
				{ at: 9, socketId: 3, msg: { type: "view_proof" } },
			],
		},
		observer: {
			observations: [
				{ index: 0, kind: "unframed", note: "sync-entry", rows: ["fake pi boot"] },
				{ index: 1, kind: "frame", note: null, rows: seedRows },
				{ index: 2, kind: "frame", note: null, rows: ["gen-1 F1 HEADER controlled generation surface", "gen-1 F1 INPUT >"] },
				{ index: 3, kind: "unframed", note: null, rows: ["⠋ Loading"] },
			],
			writes: [{ index: 0 }, { index: 1 }, { index: 2 }],
			requestRenderLog: [{ seq: 0, at: 1, force: false }, { seq: 1, at: 2, force: true }],
		},
		seedFrameMatches: (o) => o.kind === "frame" && s.rowsEqual(o.rows, seedRows),
		seedLiteralLine: SEED_LINE,
	});
	assert.deepEqual(snapshot, {
		status: "collected",
		child: { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: true },
		runner: { readStatus: "ok", bytes: 58, sawSeedLine: true },
		transport: { status: "collected", uiSockets: 1, hello: 1, snapshotBegin: 1, snapshotEnd: 1, output: 2, viewProof: 0, snapshotFrame: 0, snapshotEmpty: true, snapshotHadSeed: false, outputHadSeed: false },
		observer: { status: "collected", renderRequests: 2, observerWrites: 3, frameObservations: 2, seedMatchedFrames: 1 },
		host: { readStatus: "missing", state: null, frameWitnessEnabled: null },
		policy: {
			status: "unavailable", events: 0, settled: false, readyReason: null, waitExpiredBudget: false, waitExpiredCap: false,
			notReadyReason: null, publishabilityState: null, deadlineState: null, proofStatus: null, committedViewSource: null, committedContentKind: null,
		},
	});
});

test("A2: a mismatched or F1-only flush index never claims F0 flushed", async () => {
	const s = await scenarioSeam("summarizeD2SeedTimeout");
	const summarize = (lines) =>
		s.summarizeD2SeedTimeout({
			childEvents: { readStatus: "ok", content: childEventsFile(lines) },
			runnerScreenLog: { readStatus: "ok", content: "", bytes: 0 },
			transport: { txLines: [], rxLines: [] },
			observer: null,
			seedFrameMatches: () => false,
			seedLiteralLine: SEED_LINE,
		});
	const mismatched = summarize([
		{ event: "start" },
		{ event: "stdout-write", frame: "F0", writeIndex: 3 },
		{ event: "stdout-write-flushed", writeIndex: 4 },
	]);
	assert.deepEqual(mismatched.child, { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: false }, "a flush at another index does not claim F0");
	const f1Only = summarize([
		{ event: "stdout-write", frame: "F0", writeIndex: 3 },
		{ event: "stdout-write", frame: "F1", writeIndex: 4 },
		{ event: "stdout-write-flushed", writeIndex: 4 },
	]);
	assert.deepEqual(f1Only.child, { readStatus: "ok", sawStart: false, sawF0Write: true, sawF0Flushed: false }, "the F1 flush never claims F0");
});

test("A2: no UI socket is unavailable, a silent UI socket is collected with zero counts", async () => {
	const s = await scenarioSeam("summarizeD2SeedTimeout");
	const base = {
		childEvents: { readStatus: "ok", content: "" },
		runnerScreenLog: { readStatus: "ok", content: "", bytes: 0 },
		observer: null,
		seedFrameMatches: () => false,
		seedLiteralLine: SEED_LINE,
	};
	const unavailable = s.summarizeD2SeedTimeout({
		...base,
		transport: {
			txLines: [{ at: 1, socketId: 2, msg: { type: "hello", clientId: "frame-reporter" } }],
			rxLines: [{ at: 2, socketId: 2, msg: { type: "view_proof" } }],
		},
	});
	assert.equal(unavailable.transport.status, "unavailable", "no identified UI socket is an explicit state");
	assert.equal(unavailable.transport.uiSockets, 0);
	assert.equal(unavailable.observer.status, "unavailable", "missing observer input is an explicit state");
	const silent = s.summarizeD2SeedTimeout({
		...base,
		transport: { txLines: [{ at: 1, socketId: 5, msg: { type: "hello", clientId: "ui-s20b" } }], rxLines: [] },
	});
	assert.equal(silent.transport.status, "collected");
	assert.deepEqual(
		{ uiSockets: silent.transport.uiSockets, hello: silent.transport.hello, snapshotBegin: silent.transport.snapshotBegin, snapshotEnd: silent.transport.snapshotEnd, output: silent.transport.output, viewProof: silent.transport.viewProof },
		{ uiSockets: 1, hello: 0, snapshotBegin: 0, snapshotEnd: 0, output: 0, viewProof: 0 },
		"zero counts on a KNOWN UI socket are observations, not the unavailable state",
	);
	const snapshotFacts = (transport) => ({ snapshotFrame: transport.snapshotFrame, snapshotEmpty: transport.snapshotEmpty, snapshotHadSeed: transport.snapshotHadSeed, outputHadSeed: transport.outputHadSeed });
	assert.deepEqual(snapshotFacts(silent.transport), { snapshotFrame: 0, snapshotEmpty: false, snapshotHadSeed: false, outputHadSeed: false }, "a silent UI socket reports zero snapshot facts");
	assert.deepEqual(snapshotFacts(unavailable.transport), { snapshotFrame: 0, snapshotEmpty: false, snapshotHadSeed: false, outputHadSeed: false }, "the unavailable transport carries the fixed zero/false facts");
});

test("A2: missing, unreadable and non-regular inputs are explicit read states", async (t) => {
	const s = await scenarioSeam("collectD2SeedTimeoutEvidence");
	const dir = evidenceDir(t);
	const missing = s.collectD2SeedTimeoutEvidence(collectFrom(dir));
	assert.deepEqual(missing.child, { readStatus: "missing", sawStart: false, sawF0Write: false, sawF0Flushed: false });
	assert.deepEqual(missing.runner, { readStatus: "missing", bytes: 0, sawSeedLine: false });

	// ENOTDIR is deterministic for every user (no chmod, no root-dependence):
	// the path traverses an ordinary file as a directory component, so the
	// real reader's own open fails.
	const ordinaryFile = join(dir, "ordinary.jsonl");
	writeFileSync(ordinaryFile, childEventsFile([{ event: "start" }]));
	const throughFile = join(ordinaryFile, "child.jsonl");
	const unreadable = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { childEventsPath: throughFile }));
	assert.deepEqual(unreadable.child, { readStatus: "unreadable", sawStart: false, sawF0Write: false, sawF0Flushed: false });

	const nonRegularPath = join(dir, "nonregular");
	mkdirSync(nonRegularPath);
	const nonRegular = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { runnerScreenLogPath: nonRegularPath }));
	assert.deepEqual(nonRegular.runner, { readStatus: "not-regular", bytes: 0, sawSeedLine: false });
});

/** Run one child script under a short hard timeout so a blocking reader fails
 *  the test in bounded time instead of hanging the whole run. */
function runWithHardTimeout(t, script, timeoutMs) {
	const child = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => {
		child.kill("SIGKILL");
	});
	let stdout = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (c) => (stdout += c));
	return new Promise((resolveWait) => {
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			resolveWait({ timedOut, code, signal, stdout });
		});
	});
}

test("A2: a FIFO evidence path returns without blocking (nonblocking open)", async (t) => {
	const s = await scenarioSeam("collectD2SeedTimeoutEvidence");
	const dir = evidenceDir(t);
	const fifoPath = join(dir, "fifo-events.jsonl");
	const mkfifo = spawnSync("mkfifo", [fifoPath]);
	assert.equal(mkfifo.status, 0, `mkfifo must create the FIFO (${mkfifo.error ?? String(mkfifo.stderr)})`);
	// The reader runs in a subprocess with a hard kill: a blocking open fails
	// the assertions in bounded time instead of hanging the test run.
	const script = [
		`const s = await import(${JSON.stringify(scenarioPath)});`,
		`const snapshot = s.collectD2SeedTimeoutEvidence({`,
		`	childEventsPath: ${JSON.stringify(fifoPath)},`,
		`	runnerScreenLogPath: ${JSON.stringify(join(dir, "missing-screen.log"))},`,
		`	transport: { txLines: [], rxLines: [] },`,
		`	observer: null,`,
		`	seedFrameMatches: () => false,`,
		`	seedLiteralLine: ${JSON.stringify(SEED_LINE)},`,
		`});`,
		`process.stdout.write(JSON.stringify({ child: snapshot.child, runner: snapshot.runner }) + "\\n");`,
	].join("\n");
	const result = await runWithHardTimeout(t, script, 5000);
	assert.equal(result.timedOut, false, "the evidence reader must not block on a FIFO path (nonblocking open)");
	assert.equal(result.code, 0, `the reader subprocess must complete (signal ${result.signal}; stdout ${result.stdout.slice(-200)})`);
	const parsed = JSON.parse(result.stdout.trim().split("\n").pop());
	assert.deepEqual(parsed.child, { readStatus: "not-regular", sawStart: false, sawF0Write: false, sawF0Flushed: false }, "a FIFO is a nonregular path, reported without reading");
	assert.deepEqual(parsed.runner, { readStatus: "missing", bytes: 0, sawSeedLine: false });
});

test("A2: files over 64 KiB are read as a bounded partial prefix", async (t) => {
	const s = await scenarioSeam("collectD2SeedTimeoutEvidence");
	const dir = evidenceDir(t);
	const childEventsPath = join(dir, "child-events.jsonl");
	const beforeLimit = childEventsFile([
		{ event: "start" },
		{ event: "stdout-write", frame: "F0", writeIndex: 1 },
	]);
	const filler = `${JSON.stringify({ event: "note", pad: "y".repeat(100) })}\n`;
	const afterLimit = childEventsFile([{ event: "stdout-write-flushed", writeIndex: 1 }]);
	const content = `${beforeLimit}${filler.repeat(600)}${afterLimit}`;
	assert.ok(Buffer.byteLength(content, "utf8") > READ_CAP, "the fixture must exceed the 64 KiB read cap");
	writeFileSync(childEventsPath, content);
	const truncated = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { childEventsPath }));
	assert.equal(truncated.child.readStatus, "partial", "a truncated read retains partial evidence");
	assert.deepEqual(
		{ sawStart: truncated.child.sawStart, sawF0Write: truncated.child.sawF0Write, sawF0Flushed: truncated.child.sawF0Flushed },
		{ sawStart: true, sawF0Write: true, sawF0Flushed: false },
		"markers before the limit survive; the flush beyond it does not",
	);

	const runnerScreenLogPath = join(dir, "screen.log");
	writeFileSync(runnerScreenLogPath, `${SEED_LINE}${"z".repeat(READ_CAP + 1024)}`);
	const seedSeen = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { runnerScreenLogPath }));
	assert.deepEqual(seedSeen.runner, { readStatus: "partial", bytes: READ_CAP, sawSeedLine: true }, "the seed line before the limit is seen");

	const seedBeyond = join(dir, "screen-beyond.log");
	writeFileSync(seedBeyond, `${"z".repeat(READ_CAP + 1024)}${SEED_LINE}`);
	const seedMissed = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { runnerScreenLogPath: seedBeyond }));
	assert.deepEqual(seedMissed.runner, { readStatus: "partial", bytes: READ_CAP, sawSeedLine: false }, "the seed line beyond the limit is not seen");
});

test("A2: mixed valid and malformed JSONL preserves complete records and marks the read partial", async (t) => {
	const s = await scenarioSeam("collectD2SeedTimeoutEvidence");
	const dir = evidenceDir(t);
	const childEventsPath = join(dir, "child-events.jsonl");
	writeFileSync(
		childEventsPath,
		[
			JSON.stringify({ event: "start" }),
			"{not valid json",
			JSON.stringify({ event: "stdout-write", frame: "F0", writeIndex: 1 }),
			JSON.stringify({ event: "stdout-write-flushed", writeIndex: 1 }),
		].join("\n") + "\n",
	);
	const mixed = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { childEventsPath }));
	assert.equal(mixed.child.readStatus, "partial", "a malformed line marks the read partial");
	assert.deepEqual(
		{ sawStart: mixed.child.sawStart, sawF0Write: mixed.child.sawF0Write, sawF0Flushed: mixed.child.sawF0Flushed },
		{ sawStart: true, sawF0Write: true, sawF0Flushed: true },
		"complete records survive the malformed line",
	);
});

test("A2: non-object JSONL records are partial, never fatal, and valid records on either side survive", async (t) => {
	const s = await scenarioSeam("collectD2SeedTimeoutEvidence");
	const dir = evidenceDir(t);
	const childEventsPath = join(dir, "child-events.jsonl");
	writeFileSync(
		childEventsPath,
		[
			JSON.stringify({ event: "start" }),
			"null",
			JSON.stringify({ event: "stdout-write", frame: "F0", writeIndex: 1 }),
			"42",
			'"scalar record"',
			"[1,2,3]",
			JSON.stringify({ event: "stdout-write-flushed", writeIndex: 1 }),
		].join("\n") + "\n",
	);
	const mixed = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { childEventsPath }));
	assert.equal(mixed.child.readStatus, "partial", "null/scalar/array records mark the read partial");
	assert.deepEqual(
		{ sawStart: mixed.child.sawStart, sawF0Write: mixed.child.sawF0Write, sawF0Flushed: mixed.child.sawF0Flushed },
		{ sawStart: true, sawF0Write: true, sawF0Flushed: true },
		"valid records before and after the non-object values are retained",
	);
});

test("A2: the D2 diagnostic cap appends small snapshots and swaps in a fixed status record for oversize payloads", async () => {
	const diag = await diagnostics("describeD2Failure");
	const small = { status: "collected", child: { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: false } };
	const message = diag.describeD2Failure(delayedBResult({ parsed: { trials: [{ iterationsRun: 1, iterations: [{ iteration: 1, f0TimeoutEvidence: small }] }] } }));
	assert.ok(message.includes(`f0TimeoutEvidence=${JSON.stringify(small)}`), "a small snapshot is appended verbatim");
	const capped = diag.describeD2Failure(delayedBResult({ parsed: { trials: [{ iterationsRun: 1, iterations: [{ iteration: 1, f0TimeoutEvidence: { status: "collected", note: "z".repeat(4000) } }] }] } }));
	assert.ok(!capped.includes("zzzz"), "the oversize payload is not retained");
	const fixed = capped.match(/f0TimeoutEvidence=(\{"status":"unavailable","reason":"[^"]*"\})/);
	assert.notEqual(fixed, null, `a fixed status record replaces the oversize snapshot: ${capped}`);
	assert.ok(Buffer.byteLength(fixed[1], "utf8") <= 2048);
});

// ---------------------------------------------------------------------------
// A2 (round 2): snapshot content, host witness state and policy facts
// ---------------------------------------------------------------------------

test("A2: the D2 summary reports whether the delivered snapshot and the live output carried the seed", async () => {
	const s = await scenarioSeam("summarizeD2SeedTimeout");
	const summarize = (rxLines) =>
		s.summarizeD2SeedTimeout({
			childEvents: { readStatus: "ok", content: "" },
			runnerScreenLog: { readStatus: "ok", content: "", bytes: 0 },
			transport: {
				txLines: [
					{ at: 1, socketId: 1, msg: { type: "hello", clientId: "ui-s20b" } },
					{ at: 2, socketId: 2, msg: { type: "hello", clientId: "frame-reporter" } },
				],
				rxLines,
			},
			observer: null,
			seedFrameMatches: () => false,
			seedLiteralLine: SEED_LINE,
		});
	const facts = (transport) => ({ snapshotFrame: transport.snapshotFrame, snapshotEmpty: transport.snapshotEmpty, snapshotHadSeed: transport.snapshotHadSeed, outputHadSeed: transport.outputHadSeed });
	// The 12-08 CI shape: an empty baseline, then the seed arrives as live output.
	const emptyBaseline = summarize([
		{ at: 3, socketId: 1, msg: { type: "snapshot_begin", empty: true } },
		{ at: 4, socketId: 1, msg: { type: "snapshot_end", nextSeq: 1 } },
		{ at: 5, socketId: 1, msg: { type: "output", data: `\u001b[1;1H${SEED_LINE}\u001b[K\r\n` } },
		// Only UI-socket traffic counts: a frame on the reporter socket is ignored.
		{ at: 6, socketId: 2, msg: { type: "snapshot_frame", data: SEED_LINE } },
	]);
	assert.deepEqual(facts(emptyBaseline.transport), { snapshotFrame: 0, snapshotEmpty: true, snapshotHadSeed: false, outputHadSeed: true }, "an empty baseline with the seed only in the live stream is told apart from a snapshot that carried it");
	// A snapshot that already held the seed.
	const seededSnapshot = summarize([
		{ at: 3, socketId: 1, msg: { type: "snapshot_begin", snapshotSeq: 4, rows: 24 } },
		{ at: 4, socketId: 1, msg: { type: "snapshot_frame", data: `\u001b[1;1H${SEED_LINE}\u001b[K` } },
		{ at: 5, socketId: 1, msg: { type: "snapshot_end", nextSeq: 5 } },
	]);
	assert.deepEqual(facts(seededSnapshot.transport), { snapshotFrame: 1, snapshotEmpty: false, snapshotHadSeed: true, outputHadSeed: false });
	// A frame without the seed never claims it.
	const seedless = summarize([
		{ at: 3, socketId: 1, msg: { type: "snapshot_begin", snapshotSeq: 4, rows: 24 } },
		{ at: 4, socketId: 1, msg: { type: "snapshot_frame", data: "fake pi boot" } },
		{ at: 5, socketId: 1, msg: { type: "snapshot_end", nextSeq: 5 } },
	]);
	assert.deepEqual(facts(seedless.transport), { snapshotFrame: 1, snapshotEmpty: false, snapshotHadSeed: false, outputHadSeed: false });
});

test("A2: host.json read states and the witness flag come from the bounded reader", async (t) => {
	const s = await scenarioSeam("collectD2SeedTimeoutEvidence");
	const dir = evidenceDir(t);
	const missing = s.collectD2SeedTimeoutEvidence(collectFrom(dir));
	assert.deepEqual(missing.host, { readStatus: "missing", state: null, frameWitnessEnabled: null }, "no host.json is an explicit state, never a crash");

	const hostJsonPath = join(dir, "host.json");
	writeFileSync(hostJsonPath, JSON.stringify({ state: "alive", frameWitness: { enabled: false } }));
	assert.deepEqual(s.collectD2SeedTimeoutEvidence(collectFrom(dir, { hostJsonPath })).host, { readStatus: "ok", state: "alive", frameWitnessEnabled: false }, "the #324 fingerprint (witness disabled on a live host) is reported");
	writeFileSync(hostJsonPath, JSON.stringify({ state: "exited", frameWitness: { enabled: true }, extra: "ignored" }));
	assert.deepEqual(s.collectD2SeedTimeoutEvidence(collectFrom(dir, { hostJsonPath })).host, { readStatus: "ok", state: "exited", frameWitnessEnabled: true });

	writeFileSync(hostJsonPath, JSON.stringify({ state: "alive" }));
	assert.deepEqual(s.collectD2SeedTimeoutEvidence(collectFrom(dir, { hostJsonPath })).host, { readStatus: "ok", state: "alive", frameWitnessEnabled: null }, "an absent frameWitness summary is null, not false");

	writeFileSync(hostJsonPath, "{not json");
	const malformed = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { hostJsonPath })).host;
	assert.deepEqual([malformed.state, malformed.frameWitnessEnabled], [null, null], "a malformed host.json yields no facts");

	// ENOTDIR: the path traverses an ordinary file as a directory component.
	const unreadable = s.collectD2SeedTimeoutEvidence(collectFrom(dir, { hostJsonPath: join(hostJsonPath, "host.json") })).host;
	assert.equal(unreadable.readStatus, "unreadable");
	assert.deepEqual([unreadable.state, unreadable.frameWitnessEnabled], [null, null]);
});

test("A2: policy facts come from the component's onDiagnostic channel, never from private fields", async () => {
	const s = await scenarioSeam("summarizeD2SeedTimeout");
	const base = {
		childEvents: { readStatus: "ok", content: "" },
		runnerScreenLog: { readStatus: "ok", content: "", bytes: 0 },
		transport: { txLines: [], rxLines: [] },
		observer: null,
		seedFrameMatches: () => false,
		seedLiteralLine: SEED_LINE,
	};
	const unavailable = s.summarizeD2SeedTimeout({ ...base, policy: null }).policy;
	assert.equal(unavailable.status, "unavailable", "no diagnostic channel is an explicit state");
	assert.deepEqual([unavailable.events, unavailable.settled, unavailable.readyReason], [0, false, null]);
	// Through the I/O boundary: the collector must hand the channel to the pure
	// summary unchanged (missing evidence files never shadow the policy facts).
	const collected = s.collectD2SeedTimeoutEvidence({
		childEventsPath: "/nonexistent-s315/child-events.jsonl",
		runnerScreenLogPath: "/nonexistent-s315/screen.log",
		hostJsonPath: "/nonexistent-s315/host.json",
		transport: { txLines: [], rxLines: [] },
		observer: null,
		policy: [{ code: "attach_settle_ready", details: { readyReason: "complete", notReadyReason: null, publishabilityState: "ready", deadlineState: "pending", proofStatus: "covered", committedView: { source: "runner-snapshot", contentKind: "complete" } } }],
		seedFrameMatches: () => false,
		seedLiteralLine: SEED_LINE,
	}).policy;
	assert.deepEqual(collected, {
		status: "collected", events: 1, settled: true, readyReason: "complete", waitExpiredBudget: false, waitExpiredCap: false,
		notReadyReason: null, publishabilityState: "ready", deadlineState: "pending", proofStatus: "covered",
		committedViewSource: "runner-snapshot", committedContentKind: "complete",
	}, "the I/O boundary hands the diagnostic channel through to the pure summary");

	const waited = s.summarizeD2SeedTimeout({
		...base,
		policy: [
			{ source: "attach", level: "info", code: "hydrate_overflow", details: { baseY: 0 } },
			{ source: "attach", level: "info", code: "attach_wait_expired", message: "attach wait expired at budget deadline", details: { phase: "budget", notReadyReason: "legacy-deadlines-without-reporter", publishabilityState: "wait", deadlineState: "pending", witnessLatched: false, budgetElapsed: true, proofStatus: "none", committedView: null } },
		],
	}).policy;
	assert.deepEqual(waited, {
		status: "collected", events: 2, settled: false, readyReason: null, waitExpiredBudget: true, waitExpiredCap: false,
		notReadyReason: "legacy-deadlines-without-reporter", publishabilityState: "wait", deadlineState: "pending", proofStatus: "none",
		committedViewSource: null, committedContentKind: null,
	}, "a waiting attach keeps its last wait facts; an unrelated patch is counted but not read");

	const settled = s.summarizeD2SeedTimeout({
		...base,
		policy: [
			{ code: "attach_wait_expired", details: { phase: "budget", notReadyReason: "stale", proofStatus: "invalid" } },
			{ code: "attach_wait_expired", details: { phase: "cap", notReadyReason: "stale", proofStatus: "invalid" } },
			{ code: "attach_settle_ready", details: { readyReason: "committed-degraded", notReadyReason: "stale-reason-kept", publishabilityState: "ready", deadlineState: "expired", proofStatus: "invalid", proofStickyInvalid: true, committedView: { generation: 3, geometryRevision: 0, source: "runner-snapshot", sourceCols: 80, sourceRows: 24, contentKind: "complete" } } },
			"not an object",
		],
	}).policy;
	assert.deepEqual(settled, {
		status: "collected", events: 4, settled: true, readyReason: "committed-degraded", waitExpiredBudget: true, waitExpiredCap: true,
		notReadyReason: "stale-reason-kept", publishabilityState: "ready", deadlineState: "expired", proofStatus: "invalid",
		committedViewSource: "runner-snapshot", committedContentKind: "complete",
	}, "both expired phases and the settle outcome are retained from the component's own records");

	const garbage = s.summarizeD2SeedTimeout({ ...base, policy: [{ code: "attach_settle_ready", details: { readyReason: 7, notReadyReason: { nested: true }, committedView: "nope" } }] }).policy;
	assert.deepEqual(
		{ readyReason: garbage.readyReason, notReadyReason: garbage.notReadyReason, committedViewSource: garbage.committedViewSource },
		{ readyReason: null, notReadyReason: null, committedViewSource: null },
		"only string facts are retained; nested or non-string values never leak into the snapshot",
	);
});

test("A2: a full round-2 snapshot stays under the 2 KiB diagnostic cap and is appended verbatim", async () => {
	const diag = await diagnostics("describeD2Failure");
	const snapshot = {
		status: "collected",
		child: { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: true },
		runner: { readStatus: "ok", bytes: 522, sawSeedLine: true },
		transport: { status: "collected", uiSockets: 1, hello: 2, snapshotBegin: 1, snapshotEnd: 1, output: 1, viewProof: 0, snapshotFrame: 0, snapshotEmpty: true, snapshotHadSeed: false, outputHadSeed: true },
		observer: { status: "collected", renderRequests: 12, observerWrites: 11, frameObservations: 8, seedMatchedFrames: 0 },
		host: { readStatus: "ok", state: "alive", frameWitnessEnabled: true },
		policy: { status: "collected", events: 3, settled: true, readyReason: "committed-degraded", waitExpiredBudget: true, waitExpiredCap: true, notReadyReason: "legacy-deadlines-without-reporter", publishabilityState: "ready", deadlineState: "expired", proofStatus: "none", committedViewSource: "runner-snapshot", committedContentKind: "complete" },
	};
	const encoded = JSON.stringify(snapshot);
	assert.ok(Buffer.byteLength(encoded, "utf8") <= 2048, `the full round-2 shape must fit the cap (${Buffer.byteLength(encoded, "utf8")} bytes)`);
	const message = diag.describeD2Failure(delayedBResult({ parsed: { trials: [{ iterationsRun: 1, iterations: [{ iteration: 1, f0TimeoutEvidence: snapshot }] }] } }));
	assert.ok(message.includes(`f0TimeoutEvidence=${encoded}`), "the extended snapshot is appended verbatim, not swapped for the fixed record");
});

test("A3: runDSingle feeds host.json and the component diagnostics into the evidence collection", () => {
	const body = topLevelFunctionBody(read(TWENTY_B_SCENARIO), "async function runDSingle");
	const collectAt = body.indexOf("collectD2SeedTimeoutEvidence({");
	assert.notEqual(collectAt, -1, "runDSingle collects through the shared collector");
	const call = body.slice(collectAt, collectAt + 1500);
	assert.match(call, /hostJsonPath:\s*P\.hostPath\(host!\.root, host!\.viewId\)/, "the host.json path comes from the trial's own host");
	assert.match(call, /policy:\s*side !== null \? side\.diagnostics : null/, "the policy facts come from the component's onDiagnostic channel, not from private fields");
});

test("A3: mountRestartSide forwards the component's onDiagnostic channel to side.diagnostics", () => {
	const body = topLevelFunctionBody(read(TWENTY_B_SCENARIO), "async function mountRestartSide");
	assert.match(body, /onDiagnostic:\s*\(event: unknown\) => side\.diagnostics\.push\(event\)/, "every diagnostic patch of the mounted component is retained for the evidence");
});

// ---------------------------------------------------------------------------
// A3: the D2 wait seam and the scenario wiring
// ---------------------------------------------------------------------------

test("A3: the wait seam collects exactly once on the exact F0 timeout and rethrows the original error", async () => {
	const s = await scenarioSeam("waitForD2SeedCommit");
	const original = new Error("timed out waiting for: D iteration 4 F0 commit");
	const snapshot = { status: "collected", child: { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: false } };
	const calls = { wait: 0, collect: 0 };
	const saved = [];
	await assert.rejects(
		s.waitForD2SeedCommit(
			async () => {
				calls.wait += 1;
				throw original;
			},
			"D iteration 4 F0 commit",
			() => {
				calls.collect += 1;
				return snapshot;
			},
			(value) => {
				saved.push(value);
			},
		),
		(err) => err === original,
		"the SAME error object is rethrown",
	);
	assert.deepEqual(calls, { wait: 1, collect: 1 }, "the wait closure and the collection each run exactly once");
	assert.deepEqual(saved, [snapshot], "the collected snapshot is handed to the save callback");
});

test("A3: only the exact F0 timeout label collects; other failures and successes collect nothing", async () => {
	const s = await scenarioSeam("waitForD2SeedCommit");
	const label = "D iteration 4 F0 commit";
	const snapshot = { status: "collected", child: { readStatus: "ok", sawStart: true, sawF0Write: false, sawF0Flushed: false } };
	const probe = () => {
		const calls = { collect: 0 };
		const saved = [];
		return {
			calls,
			saved,
			collect: () => {
				calls.collect += 1;
				return snapshot;
			},
			save: (value) => {
				saved.push(value);
			},
		};
	};
	const otherLabel = probe();
	await assert.rejects(
		s.waitForD2SeedCommit(async () => { throw new Error("timed out waiting for: D iteration 4 initial hooks"); }, label, otherLabel.collect, otherLabel.save),
		/timed out waiting for: D iteration 4 initial hooks/,
	);
	assert.deepEqual(otherLabel.calls, { collect: 0 }, "a different wait timeout collects nothing");
	assert.deepEqual(otherLabel.saved, []);
	const nonError = probe();
	await assert.rejects(s.waitForD2SeedCommit(() => Promise.reject("boom"), label, nonError.collect, nonError.save), (err) => err === "boom");
	assert.deepEqual(nonError.calls, { collect: 0 }, "a non-Error rejection is not the F0 timeout");
	assert.deepEqual(nonError.saved, []);
	const success = probe();
	await s.waitForD2SeedCommit(async () => undefined, label, success.collect, success.save);
	assert.deepEqual(success.calls, { collect: 0 }, "a successful wait collects nothing");
	assert.deepEqual(success.saved, []);
});

test("A3: a failing collection keeps the fixed unavailable state and never masks the original error", async () => {
	const s = await scenarioSeam("waitForD2SeedCommit");
	const original = new Error("timed out waiting for: D iteration 4 F0 commit");
	const saved = [];
	await assert.rejects(
		s.waitForD2SeedCommit(
			async () => {
				throw original;
			},
			"D iteration 4 F0 commit",
			() => {
				throw new Error("collection exploded");
			},
			(value) => {
				saved.push(value);
			},
		),
		(err) => err === original,
		"the ORIGINAL timeout stays the reported failure",
	);
	assert.equal(saved.length, 1);
	assert.equal(saved[0].status, "unavailable", "the fixed unavailable marker is retained");
	assert.equal(typeof saved[0].reason, "string");
});

test("A3: a failing save is isolated: one save attempt, no marker retry, original error kept", async () => {
	const s = await scenarioSeam("waitForD2SeedCommit");
	const original = new Error("timed out waiting for: D iteration 4 F0 commit");
	const snapshot = { status: "collected", child: { readStatus: "ok", sawStart: true, sawF0Write: true, sawF0Flushed: false } };
	const saved = [];
	await assert.rejects(
		s.waitForD2SeedCommit(
			async () => {
				throw original;
			},
			"D iteration 4 F0 commit",
			() => snapshot,
			(value) => {
				saved.push(value);
				throw new Error("save exploded");
			},
		),
		(err) => err === original,
		"the exact original error identity survives a throwing save",
	);
	assert.deepEqual(saved, [snapshot], "the collected snapshot is saved exactly once; a failed save is never retried with the marker");
});

test("A3: collection and save both failing still attempt one save and keep the original error", async () => {
	const s = await scenarioSeam("waitForD2SeedCommit");
	const original = new Error("timed out waiting for: D iteration 4 F0 commit");
	const saved = [];
	await assert.rejects(
		s.waitForD2SeedCommit(
			async () => {
				throw original;
			},
			"D iteration 4 F0 commit",
			() => {
				throw new Error("collect exploded");
			},
			(value) => {
				saved.push(value);
				throw new Error("save exploded");
			},
		),
		(err) => err === original,
		"the exact original error identity survives collection and save failures",
	);
	assert.equal(saved.length, 1, "exactly one save attempt");
	assert.equal(saved[0].status, "unavailable", "the unavailable marker is the single attempted save");
});

test("A3: describeD2Failure renders the existing summary, the snapshot and the stderr tail together", async () => {
	const diag = await diagnostics("describeD2Failure");
	const snapshot = {
		status: "collected",
		child: { readStatus: "partial", sawStart: true, sawF0Write: true, sawF0Flushed: false },
		runner: { readStatus: "missing", bytes: 0, sawSeedLine: false },
		transport: { status: "collected", uiSockets: 1, hello: 1, snapshotBegin: 1, snapshotEnd: 1, output: 0, viewProof: 0 },
		observer: { status: "unavailable", renderRequests: 0, observerWrites: 0, frameObservations: 0, seedMatchedFrames: 0 },
	};
	const message = diag.describeD2Failure({
		code: 1,
		signal: null,
		stderr: "warning: d2 stderr tail\n",
		parsed: {
			trials: [{
				iterationsRun: 1,
				infrastructureErrors: [{ iteration: 2, shape: "quiet", infrastructureError: "Error: timed out waiting for: D iteration 2 F0 commit" }],
				complianceFailures: [],
				error: null,
				iterations: [{ iteration: 1, shape: "quiet" }, { iteration: 2, shape: "quiet", f0TimeoutEvidence: snapshot }],
			}],
		},
	});
	assert.match(message, /D2 new30 must record valid evidence with no infrastructure failure/);
	assert.match(message, /failure \(\{"iterationsRun":1,"infrastructureErrors":\[/, "the summary opens the single balanced paren group");
	assert.match(message, /"iterationsRun":1/, "the existing summary fields are preserved");
	assert.match(message, /timed out waiting for: D iteration 2 F0 commit/, "the original failure is visible");
	assert.ok(message.includes(`f0TimeoutEvidence=${JSON.stringify(snapshot)}`), "the snapshot is appended after the summary");
	assert.match(message, /"error":null\}; f0TimeoutEvidence=/, "the snapshot follows the summary inside the same paren group (no early close)");
	assert.match(message, /stderr: warning: d2 stderr tail\n\)$/, "the 500-character stderr tail is retained");
});

test("A3: D2 formatter fallbacks retain the existing failure summary and stderr tail", async () => {
	const diag = await diagnostics("describeD2Failure");
	const stderr = "warning: d2 fallback stderr\n";
	const noJson = diag.describeD2Failure({ code: 1, signal: null, stderr, parsed: null });
	assert.equal(
		noJson,
		`D2 new30 must record valid evidence with no infrastructure failure ({}; stderr: ${stderr})`,
		"parsed null preserves the previous fallback summary plus stderr byte-for-byte",
	);
	for (const parsed of [
		{},
		{ trials: [] },
		{ trials: [{}] },
		{ trials: [{ iterationsRun: 2 }] },
		{ trials: [{ iterations: [{ iteration: 1 }, { iteration: 2 }] }] },
	]) {
		const message = diag.describeD2Failure({ code: 1, signal: null, stderr, parsed });
		assert.doesNotMatch(message, /f0TimeoutEvidence=/, `no snapshot part for ${JSON.stringify(parsed)}`);
		assert.match(message, /D2 new30 must record valid evidence with no infrastructure failure/);
		assert.match(message, /stderr: warning: d2 fallback stderr\n\)$/);
	}
});

test("A3: runDSingle wraps the exact F0 wait with the 10s budget, before any cleanup", () => {
	const body = topLevelFunctionBody(read(TWENTY_B_SCENARIO), "async function runDSingle");
	assert.match(body, /const f0Label = `D iteration \$\{iteration\} F0 commit`;/, "the exact F0 wait label is captured once");
	assert.match(
		body,
		/await waitForD2SeedCommit\(\s*\(\) => waitFor\(\(\) => side!\.observer\.observations\.some\(seedFrameMatches\), 10_000, f0Label\)/,
		"the wrapper holds the original 10000 ms wait",
	);
	const wrapperAt = body.indexOf("await waitForD2SeedCommit(");
	const cleanupAt = body.indexOf("} finally {");
	assert.ok(wrapperAt !== -1 && cleanupAt !== -1 && wrapperAt < cleanupAt, "the wrapper (and its synchronous collection) runs before the finally-block cleanup");
	assert.ok((body.match(/seedFrameMatches/g) ?? []).length >= 3, "the F0 predicate is captured once and reused by the wait and the evidence collection");
	assert.ok((body.match(/seedLiteralLine/g) ?? []).length >= 2, "the first nonempty F0 literal line feeds the runner log check");
});

test("A3: f0TimeoutEvidence lands in the returned iteration record", () => {
	const body = topLevelFunctionBody(read(TWENTY_B_SCENARIO), "async function runDSingle");
	const returnAt = body.lastIndexOf("return {");
	assert.notEqual(returnAt, -1, "runDSingle returns a record literal");
	assert.match(
		body.slice(returnAt),
		/\.\.\.\(f0TimeoutEvidence !== null \? \{ f0TimeoutEvidence \} : \{\}\)/,
		"the returned iteration carries the evidence only when collected",
	);
});

test("A3: f0TimeoutEvidence lands in the per-trial summary.json", () => {
	const body = topLevelFunctionBody(read(TWENTY_B_SCENARIO), "async function runDSingle");
	const writeAt = body.indexOf('writeArtifact("summary.json"');
	assert.notEqual(writeAt, -1, "runDSingle writes summary.json");
	const closeAt = body.indexOf("\n\t\t});", writeAt);
	assert.ok(closeAt > writeAt, "the summary.json write call closes");
	assert.match(
		body.slice(writeAt, closeAt),
		/f0TimeoutEvidence/,
		"that round's summary.json retains the evidence",
	);
});

test("A3: f0TimeoutEvidence lands in iterations.jsonl", () => {
	const body = topLevelFunctionBody(read(TWENTY_B_SCENARIO), "async function runD(options");
	const appendAt = body.indexOf("appendFileSync(");
	assert.notEqual(appendAt, -1, "runD appends the per-iteration JSONL");
	assert.match(body.slice(appendAt), /f0TimeoutEvidence/, "iterations.jsonl retains the evidence");
});
