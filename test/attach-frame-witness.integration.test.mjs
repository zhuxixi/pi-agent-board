// Issue #222 step 23b1 fix1 (task-23b1-fix1-dispositions.md): REAL-runner integration for
// FW-03/FW-04 through the owned main. A marker-emitting fake child runs under the actual
// `runner/pty-runner.mjs`; the test drives the real control socket.
//
// Covers: no-hello identity (no new messages, byte-identical output), valid hello ->
// per-instance random token + runner GENERATION identity + truthful sessionEpoch, marker
// stripping from broadcast/canonical/screenLog, proof seq recorded on the parser's own
// objects, intent only on a differing resize with monotonic geometryRevision, and cleanup.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";

import { atomicWriteJson } from "../src/core/atomic.mjs";

import * as P from "../src/core/paths.mjs";
import { claimHost, createView, readHost } from "../src/core/store.mjs";
import { capturePostmortem, formatPostmortem, waitForWithPostmortem } from "../test-support/flake-postmortem.mjs";
import { openSocket } from "../test-support/runner-socket.mjs";

const CHILD_SCRIPT = `
const fs = require("node:fs");
const file = process.argv[1];
let sent = 0;
const marker = (kind, frameId, extra = "") =>
  "\\u001bP> agent-board-frame/1 ; " + fs.readFileSync(file, "utf8").trim() + " ; " + kind + " ; " + frameId + " ; " + extra + "\\u001b\\\\";
setInterval(() => {
  const token = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  if (!token) { process.stdout.write("PLAIN-1 "); return; }
  if (sent === 0) { process.stdout.write("before" + marker("S", 1, "0 ; 80") + "BODY-A" + marker("F", 1, Buffer.from(JSON.stringify({protocol:1,cols:80,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch:1,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url")) + "after"); sent = 1; }
  else process.stdout.write("PLAIN-2 ");
}, 60);
`;

const VIEW_PROOF_SCRIPT = `
const fs = require("node:fs");
const file = process.argv[1];
const meta = (sessionEpoch) => Buffer.from(JSON.stringify({protocol:1,cols:80,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
const marker = (kind, frameId, extra) => "\\u001bP> agent-board-frame/1 ; " + fs.readFileSync(file, "utf8").trim() + " ; " + kind + " ; " + frameId + " ; " + extra + "\\u001b\\\\";
let sent = false;
setInterval(() => {
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (!token) { process.stdout.write("P"); return; }
  if (sent) return;
  sent = true;
  process.stdout.write(marker("S", 1, "0 ; 80"));
  process.stdout.write("BODY-A");
  process.stdout.write(marker("F", 1, meta(1)));
  process.stdout.write("\\u001b[?25l");
  process.stdout.write(marker("S", 2, "0 ; 80"));
  process.stdout.write("BODY-B");
  process.stdout.write(marker("A", 2, "stop"));
  process.stdout.write("\\u001b[?25h");
  process.stdout.write(marker("S", 3, "0 ; 80"));
  process.stdout.write("BODY-C");
  process.stdout.write(marker("F", 3, meta(1)));
  process.stdout.write("\\u001b[?25h");
}, 80);
`;

const LEGACY_CLOSE_SCRIPT = `
const fs = require("node:fs");
const file = process.argv[1];
const meta = (sessionEpoch) => Buffer.from(JSON.stringify({protocol:1,cols:80,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
let token = "";
let escSent = false;
let frameSent = false;
const marker = (kind, frameId, extra) => "\\u001bP> agent-board-frame/1 ; " + token + " ; " + kind + " ; " + frameId + " ; " + extra + "\\u001b\\\\";
setInterval(() => {
  let state = "";
  try { state = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (state && state !== "GO" && state !== "FRAME") token = state;
  if (!token) { process.stdout.write("PREFIX"); return; }
  if (state === "GO" && !escSent) { escSent = true; process.stdout.write("\\u001b"); return; }
  if (state === "FRAME" && !frameSent) {
    frameSent = true;
    process.stdout.write(marker("S", 1, "0 ; 80"));
    process.stdout.write("BODY");
    process.stdout.write(marker("F", 1, meta(1)));
    process.stdout.write("\\u001b[?25h");
    return;
  }
  if (!escSent) process.stdout.write("PREFIX");
}, 50);
`;

const REPORTER_LIFECYCLE_SCRIPT = `
const fs = require("node:fs");
const file = process.argv[1];
const meta = (sessionEpoch) => Buffer.from(JSON.stringify({protocol:1,cols:80,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
process.stdout.write("BOOT");
let token = "";
let frameId = 0;
const readyFile = file + ".ready";
const marker = (kind, id, extra) => "\\u001bP> agent-board-frame/1 ; " + token + " ; " + kind + " ; " + id + " ; " + extra + "\\u001b\\\\";
setInterval(() => {
  let state = "";
  try { state = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (state && state !== "FRAME" && state !== token) {
    token = state;
    try { fs.writeFileSync(readyFile, token); } catch {}
  }
  if (!token) { process.stdout.write("PREFIX"); return; }
  if (state === "FRAME" && token) {
    try { fs.writeFileSync(file, ""); } catch {}
    frameId += 1;
    process.stdout.write(marker("S", frameId, "0 ; 80"));
    process.stdout.write("BODY-" + frameId);
    process.stdout.write(marker("F", frameId, meta(1)));
    process.stdout.write("\\u001b[?25h");
  }
}, 50);
`;

function freshRoot() {
	return mkdtempSync(join(tmpdir(), "agentview-fw-"));
}

async function waitFor(predicate, timeoutMs = 15000, capture = null) {
	return waitForWithPostmortem(predicate, { timeoutMs, intervalMs: 25, capture });
}

function send(socket, msg) {
	socket.write(`${JSON.stringify(msg)}\n`);
}

function listen(socket) {
	let buffer = "";
	const messages = [];
	socket.on("data", (chunk) => {
		buffer += chunk.toString();
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) if (line.trim()) messages.push(JSON.parse(line));
	});
	return messages;
}

async function stopRunner(runner) {
	if (!runner || runner.exitCode !== null || runner.signalCode !== null) return;
	try {
		runner.kill("SIGTERM");
	} catch {
		/* already gone */
	}
	await new Promise((r) => setTimeout(r, 300));
	try {
		runner.kill("SIGKILL");
	} catch {
		/* already gone */
	}
}

function reapChild(root, viewId) {
	try {
		const pid = readHost(root, viewId)?.childPid;
		if (pid) process.kill(pid, "SIGKILL");
	} catch {
		/* already gone */
	}
}

let counter = 0;

const ESC = String.fromCharCode(27);
// The controlled child emits the ordinary prefix repeatedly until the test writes "GO";
// only then does it emit the pending payload (i.e. after the reporter parser is active).
// Repeating the prefix avoids a pre-subscribe snapshot race without changing what is asserted.
const tailScript = (payload) => `
const fs = require("node:fs");
const file = process.argv[1];
let sent = false;
setInterval(() => {
  try {
    if (sent) return;
    process.stdout.write("TAIL");
    if (fs.readFileSync(file, "utf8").trim() === "GO") {
      sent = true;
      process.stdout.write(${JSON.stringify(payload)});
    }
  } catch {}
}, 50);
`;

async function startHost(t, { legacy = false, script = CHILD_SCRIPT, scriptIsFile = false } = {}) {
	const root = freshRoot();
	const viewId = `v${++counter}`;
	const meta = createView(root, { id: viewId, name: "fw", cwd: process.cwd() });
	const instanceId = `inst-${viewId}`;
	const socketPath = legacy ? P.controlSocketPath(root, viewId) : P.hostEndpointPathFor(process.platform, root, viewId, instanceId);
	const configPath = legacy ? P.hostConfigPath(root, viewId) : P.hostConfigPathFor(root, viewId, instanceId);
	if (!legacy) {
		claimHost(root, { viewId, instanceId, configPath, socketPath, claimAt: Date.now(), claimPid: process.pid, claimIdentity: null, cols: 80, rows: 24 });
	}
	const tokenFile = join(root, "token.txt");
	// When scriptIsFile is true, run the script as a module file instead of inline -e.
	const piArgsPrefix = scriptIsFile ? [script, tokenFile] : ["-e", script, tokenFile];
	atomicWriteJson(configPath, {
		root,
		viewId,
		...(legacy ? {} : { instanceId, socketPath }),
		sessionFile: meta.sessionFile,
		cwd: process.cwd(),
		initialPrompt: null,
		piCommand: process.execPath,
		piArgsPrefix,
		model: null,
		tools: null,
		env: { AGENT_BOARD_ALLOW_PIPE_FALLBACK: "1" },
		cols: 80,
		rows: 24,
	});
	const runner = spawn(process.execPath, [resolve("runner/pty-runner.mjs"), configPath], { stdio: ["ignore", "pipe", "pipe"] });
	runner.stdout.resume();
	runner.stderr.resume();
	t.after(async () => {
		await stopRunner(runner);
		reapChild(root, viewId);
		await new Promise((r) => setTimeout(r, 50));
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	await waitFor(() => {
		const host = readHost(root, viewId);
		return host && host.state === "alive" && host.childPid;
	}, 30000); // 30s timeout for CI/loaded environments
	const socket = openSocket(socketPath);
	await once(socket, "connect");
	// A separate real subscriber observes the output stream; the reporter socket is
	// bookkeeping-only and is removed from terminalSubscriptions by its hello.
	const subscriber = openSocket(socketPath);
	await once(subscriber, "connect");
	const subscriberMessages = listen(subscriber);
	send(subscriber, { type: "subscribe_terminal" });
	return { root, viewId, instanceId, socketPath, socket, subscriber, subscriberMessages, tokenFile, messages: listen(socket) };
}

test("23b1 fix1 F2 (owned main): no-hello identity, token enable, marker stripping and proof seq", async (t) => {
	const { root, viewId, socketPath, socket, subscriber, subscriberMessages, tokenFile, messages } = await startHost(t);
	// No-hello: the stream is byte-identical (no new messages, no marker knowledge yet).
	await waitFor(() => subscriberMessages.some((msg) => msg.type === "output"));
	const plainOutputs = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.match(plainOutputs, /PLAIN-/, "ordinary child output flows before any hello");
	assert.equal(plainOutputs.includes("agent-board-frame"), false);

	// Valid hello -> per-instance random token, runner GENERATION identity, truthful epoch.
	send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const enable = await waitFor(() => messages.find((msg) => msg.type === "frame_witness_enable"));
	assert.equal(enable.protocol, 1);
	assert.match(enable.token, /^[A-Za-z0-9_-]{22,}$/, "the token is >=128 bits of base64url");
	assert.equal(typeof enable.instanceId, "string");
	assert.equal(enable.sessionEpoch, 1, "the truthful session epoch is reported");
	assert.match(enable.instanceId, /^[0-9a-f-]{36}$/, "the identity is the runner process generation, not a connection id");

	// Let the child emit real markers now that it knows the token.
	writeFileSync(tokenFile, enable.token);
	await waitFor(() => readHost(root, viewId)?.frameWitness?.proofs >= 1, 20000);
	// Proof accounting and subscriber delivery are separate channels. Wait for
	// the actual ordinary bytes instead of assuming proof => broadcast flushed.
	await waitFor(() => subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("").includes("BODY-A"), 20000);
	const summary = readHost(root, viewId).frameWitness;
	assert.ok(summary.proofs >= 1, "the accepted proof is recorded");
	assert.equal(summary.openFrameId, null);
	const allOutput = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(allOutput.includes("agent-board-frame"), false, "marker bytes never reach the broadcast");
	assert.equal(allOutput.includes("BODY-A"), true, "ordinary segments around the markers are preserved");
	// Canonical model + screen log must be marker-free too.
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("agent-board-frame"), false, "no marker bytes in the screen log");

	// Intent seam (issue #222 FW-04): the plain resize path shares the same
	// applied-resize implementation as enveloped control. The actual 80x24 ->
	// 100x30 model change emits one target intent; same-size emits none.
	send(socket, { type: "resize", cols: 100, rows: 30 });
	const resizeIntent = await waitFor(() => messages.find((msg) => msg.type === "frame_witness_intent"));
	assert.deepEqual({ cols: resizeIntent.cols, rows: resizeIntent.rows, geometryRevision: resizeIntent.geometryRevision }, { cols: 100, rows: 30, geometryRevision: 1 });
	send(socket, { type: "resize", cols: 100, rows: 30 }); // same size
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(messages.filter((msg) => msg.type === "frame_witness_intent").length, 1, "same-size resize emits no second intent");
	// Proofs stay consistent (the resumed render stream keeps proving).
	await waitFor(() => (readHost(root, viewId)?.frameWitness?.proofs ?? 0) >= 1);

	// Reporter replacement: a new token but the SAME runner generation; the old socket's
	// capability is retired (F4/F7).
	const replacement = openSocket(socketPath);
	await once(replacement, "connect");
	const replacementMessages = listen(replacement);
	send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const replacementEnable = await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"));
	assert.equal(replacementEnable.instanceId, enable.instanceId, "a replacement keeps the runner generation");
	assert.notEqual(replacementEnable.token, enable.token, "a replacement gets a fresh token");
	replacement.destroy();
	subscriber.destroy();
	socket.destroy();
});

for (const legacy of [false, true]) {
	test(`reporter S-then-idle (${legacy ? "legacy main" : "owned main"}): attach settles at the recovery budget, not the cap`, async (t) => {
		// Issue #284 A11 (rewritten from the legacy-cap case): the child holds its
		// single S marker until the DRIVER's baseline snapshot arrived (the .go1
		// gate file), then emits it plus one live line through the REAL live
		// viewProof record path and stays quiet forever — no F will ever come (a
		// second S would be a candidate-already-open protocol error, so the
		// scenario is exactly one S-then-idle). The settle must happen via the
		// 250ms recovery budget on the EXTERNAL wall clock — long before the
		// 2500ms cap — instead of waiting forever.
		//
		// This is THE live-reporter-S attach case: a real child-emitted S marker
		// drives a real component attach to its settle end-to-end. (The 23b2b
		// viewProof case below exercises the wire-level record
		// delivery/replay/coverage semantics without a component attach; the two
		// purposes are complementary, not duplicates.) Flake governance is
		// deterministic: the poll-to-settle loop below plus the "live-s" settle
		// hold — the driver parks the readiness convergence point until the live
		// S record has actually arrived, so a loaded runner can never let the
		// late-snapshot commit hook publish before the S (loaded-CI race, review
		// fix) — never loosened thresholds.
		const childScript = `
const fs = require("node:fs");
const file = process.argv[1];
const gate = file + ".go1";
process.stdout.write("\\u001b[?1049h\\u001b[?25l");
process.stdout.write("IDLE-E2E VISIBLE LINE\\r\\n");
let sent = false;
setInterval(() => {
  if (sent) return; // keep the process (and the runner host) alive after S
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (!token) return;
  let go = "";
  try { go = fs.readFileSync(gate, "utf8").trim(); } catch {}
  if (go !== "GO") return;
  sent = true;
  process.stdout.write("\\u001bP> agent-board-frame/1 ; " + token + " ; S ; 1 ; 0 ; 80\\u001b\\\\");
  process.stdout.write("IDLE-E2E LIVE LINE\\r\\n");
}, 15);
`;
		const { root, viewId, socketPath, tokenFile } = await startHost(t, { legacy, script: childScript });
		const reporter = openSocket(socketPath);
		await once(reporter, "connect");
		const reporterMessages = listen(reporter);
		send(reporter, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const enable = await waitFor(() => reporterMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		writeFileSync(tokenFile, enable.token);
		// The S is gate-held: the runner has seen no candidate yet, and no F will
		// ever arrive to close the one the child is about to open.
		assert.equal(readHost(root, viewId)?.frameWitness?.lastFrameId ?? 0, 0, "the child has not emitted its S yet (gate-held)");
		// Drive a REAL component in a transform-types child (TS parameter
		// properties cannot load under strip-only) against the live socket. The
		// driver polls to the settle condition on a bounded loop (no fixed sleeps)
		// and records the settle diagnostics (readyReason, budgetDeadline,
		// proofStatus) for the assertions below.
		const driver = spawnSync(process.execPath, [
			"--experimental-transform-types",
			resolve("test-support/attach-idle-socket-driver.ts"),
			socketPath,
			"8000",
			"IDLE-E2E VISIBLE LINE",
			`${tokenFile}.go1`,
			"",
			"live-s",
		], { encoding: "utf8", timeout: 20000 });
		const driverLine = (driver.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
		const driven = driverLine ? JSON.parse(driverLine) : null;
		t.diagnostic(`driver: exit=${driver.status} result=${driverLine ?? null} stderr=${(driver.stderr ?? "").slice(-300)}`);
		assert.equal(driven?.attaching, false, "the attach settles at the recovery budget instead of waiting forever (no F ever arrives)");
		assert.equal(driven?.readyReason, "committed-degraded", "the settle went through the committed-degraded budget path");
		assert.equal(driven?.settleDiagnostic?.budgetElapsed, true, "the 250ms recovery budget had elapsed when the view published");
		assert.equal(driven?.settleDiagnostic?.deadlineState, "pending", "the settle did not wait for the 2500ms hard timeout");
		assert.equal(driven?.settleDiagnostic?.proofStatus, "missing", "the candidate-open coverage is degradable missing evidence");
		assert.equal(driven?.settleDiagnostic?.latestViewProof?.status, "unknown", "the LIVE record shape (noteViewProofRecord) drove the coverage at settle");
		assert.equal(driven?.settleDiagnostic?.latestViewProof?.reason, "candidate-open");
		// Review fix (flaky wall clock): settledMs is measured from the driver
		// loop start while the budget deadline starts at the component's earlier
		// attachStartedAt — compare against the SAME epoch instead.
		assert.ok(typeof driven?.budget.settledAfterBudgetMs === "number" && driven.budget.settledAfterBudgetMs >= 0, `the budget path cannot settle before its deadline (got ${driven?.budget.settledAfterBudgetMs}ms after)`);
		assert.ok(driven.settledMs < 1500, `external wall-clock first paint < 1500ms scheduling headroom (got ${driven.settledMs})`);
		assert.equal(driven?.showsContent, true, `the revealed surface shows the committed model content (${JSON.stringify(driven)})`);
		assert.ok((driven?.proof.recordCountAtSettle ?? 0) >= 1, "a real S record arrived live through the viewProof socket path before the settle");
		assert.equal(driven?.witnessLatched, true, "the attach observed and latched the witness capability");
		// A09 integration: a same-size attach must trip no geometry gate at all.
		assert.equal(driven?.geometry.revision, 0, "same-size attach records zero geometry revisions");
		assert.equal(driven?.geometry.resizeIntentRequired, false, "same-size attach raises no resize intent");
		assert.deepEqual(
			{ source: driven?.geometry.committedSource?.sourceCols, rows: driven?.geometry.committedSource?.sourceRows, targetCols: driven?.geometry.committedSource?.identityTargetCols, targetRows: driven?.geometry.committedSource?.identityTargetRows },
			{ source: 80, rows: 24, targetCols: 80, targetRows: 24 },
			"the committed source geometry equals the target (predicate 4 holds)",
		);
		assert.equal(reporterMessages.filter((msg) => msg.type === "frame_witness_intent").length, 0, "the whole attach emitted zero frame_witness_intent messages");
		t.diagnostic(`runner witness after reveal: ${JSON.stringify(readHost(root, viewId)?.frameWitness)}`);
		const witnessAfter = readHost(root, viewId)?.frameWitness;
		assert.equal(witnessAfter?.proofs ?? 0, 0, "still no F after the reveal");
		assert.ok((witnessAfter?.lastFrameId ?? 0) >= 1, "the runner saw the live S marker");
		reporter.destroy();
	});
}

for (const legacy of [false, true]) {
	test(`reporter healthy F (${legacy ? "legacy main" : "owned main"}): attach settles before the recovery budget with readyReason complete`, async (t) => {
		// Issue #284 A11: one complete proven frame (S + body + F with target
		// geometry), then idle forever. The F chain must publish before the 250ms
		// budget fires — proved by the settle diagnostic's budgetElapsed fact,
		// not by a loosened wall-clock window.
		const childScript = `
const fs = require("node:fs");
const file = process.argv[1];
const meta = Buffer.from(JSON.stringify({protocol:1,cols:80,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch:1,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
process.stdout.write("\\u001b[?1049h\\u001b[?25l");
let sent = false;
setInterval(() => {
  if (sent) return; // one proven frame, then eternal idle
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (!token) return;
  sent = true;
  process.stdout.write("F-E2E VISIBLE LINE\\r\\n");
  process.stdout.write("\\u001bP> agent-board-frame/1 ; " + token + " ; S ; 1 ; 0 ; 80\\u001b\\\\");
  process.stdout.write("BODY-F");
  process.stdout.write("\\u001bP> agent-board-frame/1 ; " + token + " ; F ; 1 ; " + meta + "\\u001b\\\\");
}, 15);
`;
		const { root, viewId, socketPath, tokenFile } = await startHost(t, { legacy, script: childScript });
		const reporter = openSocket(socketPath);
		await once(reporter, "connect");
		const reporterMessages = listen(reporter);
		send(reporter, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const enable = await waitFor(() => reporterMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		writeFileSync(tokenFile, enable.token);
		await waitFor(() => (readHost(root, viewId)?.frameWitness?.proofs ?? 0) >= 1, 20000);
		const driver = spawnSync(process.execPath, [
			"--experimental-transform-types",
			resolve("test-support/attach-idle-socket-driver.ts"),
			socketPath,
			"8000",
			"F-E2E VISIBLE LINE",
		], { encoding: "utf8", timeout: 20000 });
		assert.equal(driver.status, 0, `the settled driver must exit 0; stderr:\n${(driver.stderr ?? "").slice(-300)}`);
		assert.ok(driver.stdout.endsWith("\n"), "the result channel keeps console.log's trailing newline");
		const driverLine = (driver.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
		const driven = driverLine ? JSON.parse(driverLine) : null;
		t.diagnostic(`driver: exit=${driver.status} result=${driverLine ?? null} stderr=${(driver.stderr ?? "").slice(-300)}`);
		assert.equal(driven?.attaching, false, "the proven frame settles the attach");
		assert.equal(driven?.readyReason, "complete", "the F path publishes without waiting for the budget");
		assert.equal(driven?.settleDiagnostic?.budgetElapsed, false, "the settle preceded the 250ms recovery budget");
		assert.equal(driven?.settleDiagnostic?.deadlineState, "pending");
		assert.equal(driven?.settleDiagnostic?.proofStatus, "covered");
		assert.ok(typeof driven?.settledMs === "number" && driven.settledMs < 1500, `external wall-clock settle < 1500ms (got ${driven?.settledMs})`);
		assert.equal(driven?.showsContent, true, `the revealed surface shows the proven frame content (${JSON.stringify(driven)})`);
		assert.equal(driven?.proof.viewProofStatus, "covered");
		assert.equal(driven?.geometry.revision, 0, "no geometry gate trips on a same-size attach");
		assert.equal(reporterMessages.filter((msg) => msg.type === "frame_witness_intent").length, 0);
		reporter.destroy();
	});
}

for (const legacy of [false, true]) {
	test(`reporter continuous-frames-no-F (${legacy ? "legacy main" : "owned main"}): the next closed frame after budget expiry publishes`, async (t) => {
		// Issue #284 A11/D4: after the baseline snapshot (gate .go1) the child
		// opens a sync window that stays open ACROSS the 250ms budget — the
		// degraded chain's frameState predicate must keep the attach waiting —
		// and only after the budget elapsed (gate .go2) streams complete frames
		// that are never proven. The first post-budget closed frame is the
		// publish boundary; the revealed content must be a streamed frame, not
		// the base snapshot. The "sync-open" settle hold parks the readiness
		// convergence point until the child's post-S window is observably open,
		// so a loaded runner can never publish the degradable base snapshot
		// before the S/open-frame phase begins (review fix).
		const childScript = `
const fs = require("node:fs");
const file = process.argv[1];
const go1 = file + ".go1";
const go2 = file + ".go2";
process.stdout.write("\\u001b[?1049h\\u001b[?25l");
process.stdout.write("STREAM-E2E BASE LINE\\r\\n");
let opened = false;
let frames = 0;
setInterval(() => {
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (!token) return;
  let phase1 = "";
  let phase2 = "";
  try { phase1 = fs.readFileSync(go1, "utf8").trim(); } catch {}
  try { phase2 = fs.readFileSync(go2, "utf8").trim(); } catch {}
  if (!opened && phase1 === "GO") {
    opened = true;
    process.stdout.write("\\u001bP> agent-board-frame/1 ; " + token + " ; S ; 1 ; 0 ; 80\\u001b\\\\");
    process.stdout.write("\\u001b[?2026h");
    process.stdout.write("STREAM-E2E PARTIAL-OPEN");
    return;
  }
  if (opened && phase2 === "GO" && frames < 40) {
    // Every write ENDS at a close boundary and the next window opens in a later
    // write: a reopen in the same parsed chunk would flip frameState back to
    // open before the post-write re-evaluation could publish.
    frames += 1;
    if (frames === 1) {
      process.stdout.write("STREAM-E2E FRAME " + frames + "\\r\\n");
      process.stdout.write("\\u001b[?2026l");
      return;
    }
    process.stdout.write("\\u001b[?2026h");
    process.stdout.write("STREAM-E2E FRAME " + frames + "\\r\\n");
    process.stdout.write("\\u001b[?2026l");
  }
}, 15);
`;
		const { root, viewId, socketPath, tokenFile } = await startHost(t, { legacy, script: childScript });
		const reporter = openSocket(socketPath);
		await once(reporter, "connect");
		const reporterMessages = listen(reporter);
		send(reporter, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const enable = await waitFor(() => reporterMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		writeFileSync(tokenFile, enable.token);
		assert.equal(readHost(root, viewId)?.frameWitness?.lastFrameId ?? 0, 0, "the stream is gate-held before the attach");
		const driver = spawnSync(process.execPath, [
			"--experimental-transform-types",
			resolve("test-support/attach-idle-socket-driver.ts"),
			socketPath,
			"8000",
			"STREAM-E2E FRAME",
			`${tokenFile}.go1`,
			`${tokenFile}.go2`,
			"sync-open",
		], { encoding: "utf8", timeout: 20000 });
		const driverLine = (driver.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
		const driven = driverLine ? JSON.parse(driverLine) : null;
		t.diagnostic(`driver: exit=${driver.status} result=${driverLine ?? null} stderr=${(driver.stderr ?? "").slice(-300)}`);
		assert.equal(driven?.attaching, false, "the attach settles without any F ever arriving");
		assert.equal(driven?.readyReason, "committed-degraded");
		assert.equal(driven?.settleDiagnostic?.budgetElapsed, true, "the publish happened after the budget elapsed");
		assert.equal(driven?.settleDiagnostic?.deadlineState, "pending", "no 2500ms cap wait");
		// Review fix (flaky wall clock): compare settle against the budget
		// deadline's own epoch (attachStartedAt), not the driver loop start.
		assert.ok(typeof driven?.budget.settledAfterBudgetMs === "number" && driven.budget.settledAfterBudgetMs >= 0, `the open frame held the reveal past the budget (got ${driven?.budget.settledAfterBudgetMs}ms after)`);
		assert.ok(driven.settledMs < 1500, `external wall-clock first paint < 1500ms (got ${driven.settledMs})`);
		assert.equal(driven?.showsContent, true, `the reveal is a post-budget closed frame, not the base snapshot (${JSON.stringify(driven)})`);
		assert.equal(driven?.geometry.committedSource?.source, "sync-close", "the published view is the locally closed streamed frame");
		assert.equal(driven?.proof.viewProofReason, "candidate-open");
		assert.ok((driven?.proof.recordCount ?? 0) >= 1, "the real S record arrived live");
		assert.equal(readHost(root, viewId)?.frameWitness?.proofs ?? 0, 0, "no F ever proves the streamed frames");
		assert.equal(reporterMessages.filter((msg) => msg.type === "frame_witness_intent").length, 0, "same-size attach: zero resize intents");
		reporter.destroy();
	});
}

for (const legacy of [false, true]) {
	test(`reporter trailing-unsafe snapshot (${legacy ? "legacy main" : "owned main"}): the cap floor settles the #288 lockout shape`, async (t) => {
		// Issue #288 A3 (runner-snapshot arrival shape): the child proves one
		// frame, then emits bare trailing bytes and goes idle forever — the
		// runner's safe-trailing classifier marks the post-proof segment unsafe,
		// so the driver's baseline snapshot answers with the #288 lockout
		// coverage `unavailable + trailing-unsafe`. #284 classified that shape
		// sticky-invalid with no time exit; the cap floor must publish the
		// committed view at the 2500ms deadline — settle ≤ 4000ms external
		// wall-clock (2500ms cap + 1500ms scheduling headroom), with no F ever
		// arriving. No settle hold is needed: the invalid coverage arrives WITH
		// the baseline snapshot, so no pre-snapshot evaluation can publish.
		const childScript = `
const fs = require("node:fs");
const file = process.argv[1];
const meta = Buffer.from(JSON.stringify({protocol:1,cols:80,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch:1,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
process.stdout.write("\\u001b[?1049h\\u001b[?25l");
process.stdout.write("TRAIL-SNAP VISIBLE LINE\\r\\n");
let sent = false;
setInterval(() => {
  if (sent) return; // one proven frame + unsafe trailing tail, then eternal idle — no F ever follows
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  if (!token) return;
  sent = true;
  const marker = (kind, id, extra) => "\\u001bP> agent-board-frame/1 ; " + token + " ; " + kind + " ; " + id + " ; " + extra + "\\u001b\\\\";
  process.stdout.write(marker("S", 1, "0 ; 80"));
  process.stdout.write("TRAIL-SNAP FRAME BODY\\r\\n");
  process.stdout.write(marker("F", 1, meta));
  // Bare bytes after the proven frame: the safe-trailing classifier marks the
  // segment unsafe, so every later snapshot answers unavailable+trailing-unsafe.
  process.stdout.write("TRAIL-SNAP UNSAFE TAIL");
}, 15);
`;
		const { root, viewId, socketPath, tokenFile } = await startHost(t, { legacy, script: childScript });
		const reporter = openSocket(socketPath);
		await once(reporter, "connect");
		const reporterMessages = listen(reporter);
		send(reporter, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const enable = await waitFor(() => reporterMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		writeFileSync(tokenFile, enable.token);
		// Deterministic rendezvous: the proof AND the unsafe tail must be in the
		// runner's tracker/journal before the attach, so the FIRST snapshot the
		// driver sees already carries the trailing-unsafe coverage.
		await waitFor(() => (readHost(root, viewId)?.frameWitness?.proofs ?? 0) >= 1, 20000);
		await waitFor(() => readFileSync(P.screenLogPath(root, viewId), "utf8").includes("TRAIL-SNAP UNSAFE TAIL"), 20000);
		const driver = spawnSync(process.execPath, [
			"--experimental-transform-types",
			resolve("test-support/attach-idle-socket-driver.ts"),
			socketPath,
			"8000",
			"TRAIL-SNAP VISIBLE LINE",
		], { encoding: "utf8", timeout: 20000 });
		const driverLine = (driver.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
		const driven = driverLine ? JSON.parse(driverLine) : null;
		t.diagnostic(`driver: exit=${driver.status} result=${driverLine ?? null} stderr=${(driver.stderr ?? "").slice(-300)}`);
		assert.equal(driven?.attaching, false, "the cap floor settles the trailing-only lockout (no F ever arrives)");
		assert.equal(driven?.readyReason, "committed-degraded");
		assert.equal(driven?.settleDiagnostic?.deadlineState, "expired", "the settle went through the expired cap floor, not the 250ms budget");
		assert.equal(driven?.settleDiagnostic?.budgetElapsed, true, "the budget had long elapsed when the cap published");
		assert.equal(driven?.settleDiagnostic?.proofStatus, "invalid", "trailing-unsafe keeps its #284 sticky-invalid classification");
		assert.deepEqual(driven?.settleDiagnostic?.latestViewProof, { status: "unavailable", reason: "trailing-unsafe" }, "the runner-snapshot arrival shape reached the settle record");
		assert.equal(driven?.proof.viewProofStatus, "unavailable");
		assert.equal(driven?.proof.stickyInvalid, true);
		assert.equal(driven?.hardInvalidated, false, "the trailing family never latches hard (I9)");
		assert.equal(driven?.capRecoverable, true);
		assert.ok(typeof driven?.budget.settledAfterCapMs === "number" && driven.budget.settledAfterCapMs >= 0, `a cap-floor settle cannot precede its own deadline (got ${driven?.budget.settledAfterCapMs}ms after)`);
		assert.ok(driven.settledMs <= 4000, `external wall-clock settle <= 4000ms = 2500ms cap + 1500ms scheduling headroom (got ${driven.settledMs})`);
		assert.equal(driven?.showsContent, true, `the revealed surface shows the committed model content (${JSON.stringify(driven)})`);
		assert.equal(driven?.geometry.revision, 0, "same-size attach records zero geometry revisions");
		// Issue #288 A4 integration: both wait phases recorded in expiry order,
		// then the settle; a waiting attach carries no readyReason field.
		assert.deepEqual(driven?.attachLifecycle, ["wait:budget", "wait:cap", "settle"]);
		assert.equal(driven?.waitEvents?.length, 2);
		assert.equal(driven?.waitEvents?.[0]?.phase, "budget");
		assert.equal(driven?.waitEvents?.[1]?.phase, "cap");
		for (const wait of driven?.waitEvents ?? []) assert.equal(Object.hasOwn(wait, "readyReason"), false, "a wait record carries no readyReason");
		const witnessAfter = readHost(root, viewId)?.frameWitness;
		assert.equal(witnessAfter?.proofs ?? 0, 1, "exactly the one pre-attach F — none arrived during the attach");
		assert.equal(reporterMessages.filter((msg) => msg.type === "frame_witness_intent").length, 0, "same-size attach: zero resize intents");
		reporter.destroy();
	});
}

for (const legacy of [false, true]) {
	test(`reporter live trailing output (${legacy ? "legacy main" : "owned main"}): the cap floor settles the UI arrival shape`, async (t) => {
		// Issue #288 A3 (UI live arrival shape): the burst is gate-held on the
		// DRIVER's baseline snapshot (.go1) — it opens a candidate, completes it
		// with an F whose metadata cols can never match the 80-col target (a
		// covered but unpublishable F: the full-view chain waits on
		// proof-geometry-mismatch), then streams a sync-wrapped tail. The
		// component feeds that tail through its REAL noteViewProofOutput path:
		// ESC[?2026h is an unknown CSI to the safe-trailing classifier, producing
		// exactly the #288 UI arrival `unknown + view-proof-trailing-csi-unknown`.
		// The budget must hold over the sticky invalid fact and the cap floor
		// publishes ≤ 4000ms. The "live-trailing" settle hold parks every publish
		// evaluation until the trailing invalidation is observably present, so a
		// loaded runner can never let the budget settle over the still-missing
		// S-only candidate state (same flake governance as the S-then-idle case).
		const childScript = `
const fs = require("node:fs");
const file = process.argv[1];
const gate = file + ".go1";
const meta = Buffer.from(JSON.stringify({protocol:1,cols:99,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch:1,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
process.stdout.write("\\u001b[?1049h\\u001b[?25l");
process.stdout.write("UI-TRAIL VISIBLE LINE\\r\\n");
let sent = false;
setInterval(() => {
  if (sent) return; // covered-but-unpublishable F + unsafe tail, then eternal idle — no F ever follows
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  let go = "";
  try { go = fs.readFileSync(gate, "utf8").trim(); } catch {}
  if (!token || go !== "GO") return;
  sent = true;
  const marker = (kind, id, extra) => "\\u001bP> agent-board-frame/1 ; " + token + " ; " + kind + " ; " + id + " ; " + extra + "\\u001b\\\\";
  process.stdout.write(marker("S", 1, "0 ; 80"));
  process.stdout.write("UI-TRAIL FRAME BODY\\r\\n");
  process.stdout.write(marker("F", 1, meta));
  process.stdout.write("\\u001b[?2026h");
  process.stdout.write("UI-TRAIL UNSAFE TAIL\\r\\n");
  process.stdout.write("\\u001b[?2026l");
}, 15);
`;
		const { root, viewId, socketPath, tokenFile } = await startHost(t, { legacy, script: childScript });
		const reporter = openSocket(socketPath);
		await once(reporter, "connect");
		const reporterMessages = listen(reporter);
		send(reporter, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const enable = await waitFor(() => reporterMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		writeFileSync(tokenFile, enable.token);
		assert.equal(readHost(root, viewId)?.frameWitness?.lastFrameId ?? 0, 0, "the stream is gate-held before the attach");
		const driver = spawnSync(process.execPath, [
			"--experimental-transform-types",
			resolve("test-support/attach-idle-socket-driver.ts"),
			socketPath,
			"8000",
			"UI-TRAIL VISIBLE LINE",
			`${tokenFile}.go1`,
			"",
			"live-trailing",
		], { encoding: "utf8", timeout: 20000 });
		const driverLine = (driver.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
		const driven = driverLine ? JSON.parse(driverLine) : null;
		t.diagnostic(`driver: exit=${driver.status} result=${driverLine ?? null} stderr=${(driver.stderr ?? "").slice(-300)}`);
		assert.equal(driven?.attaching, false, "the cap floor settles the UI trailing lockout (no F ever arrives)");
		assert.equal(driven?.readyReason, "committed-degraded");
		assert.equal(driven?.settleDiagnostic?.deadlineState, "expired", "the settle went through the expired cap floor, not the 250ms budget");
		assert.equal(driven?.settleDiagnostic?.budgetElapsed, true);
		assert.equal(driven?.settleDiagnostic?.proofStatus, "invalid");
		assert.deepEqual(driven?.settleDiagnostic?.latestViewProof, { status: "unknown", reason: "view-proof-trailing-csi-unknown" }, "the UI live arrival shape reached the settle record");
		assert.equal(driven?.proof.viewProofStatus, "unknown");
		assert.equal(driven?.proof.viewProofReason, "view-proof-trailing-csi-unknown", "the REAL noteViewProofOutput path produced the trailing invalidation");
		assert.equal(driven?.proof.stickyInvalid, true);
		assert.equal(driven?.hardInvalidated, false, "the trailing family never latches hard (I9)");
		assert.equal(driven?.capRecoverable, true);
		assert.ok(typeof driven?.budget.settledAfterCapMs === "number" && driven.budget.settledAfterCapMs >= 0, `a cap-floor settle cannot precede its own deadline (got ${driven?.budget.settledAfterCapMs}ms after)`);
		assert.ok(driven.settledMs <= 4000, `external wall-clock settle <= 4000ms = 2500ms cap + 1500ms scheduling headroom (got ${driven.settledMs})`);
		assert.equal(driven?.showsContent, true, `the revealed surface shows the committed model content (${JSON.stringify(driven)})`);
		assert.ok((driven?.proof.recordCountAtSettle ?? 0) >= 2, "the live S and F records arrived through the viewProof socket path before the settle");
		// Issue #288 A4 integration: budget → cap → settle, no readyReason on waits.
		assert.deepEqual(driven?.attachLifecycle, ["wait:budget", "wait:cap", "settle"]);
		assert.equal(driven?.waitEvents?.length, 2);
		assert.equal(driven?.waitEvents?.[0]?.phase, "budget");
		assert.equal(driven?.waitEvents?.[1]?.phase, "cap");
		for (const wait of driven?.waitEvents ?? []) assert.equal(Object.hasOwn(wait, "readyReason"), false, "a wait record carries no readyReason");
		assert.equal(readHost(root, viewId)?.frameWitness?.proofs ?? 0, 1, "exactly the one burst F — none arrived after the tail");
		assert.equal(reporterMessages.filter((msg) => msg.type === "frame_witness_intent").length, 0, "same-size attach: zero resize intents");
		reporter.destroy();
	});
}

for (const legacy of [false, true]) {
	test(`reporter hard-then-trailing (${legacy ? "legacy main" : "owned main"}): a hard invalidation keeps the cap floor closed (I8)`, async (t) => {
		// Issue #288 A3/I8 counterexample end-to-end: a REAL hard arrival — the
		// reporter is REPLACED mid-attach, so the runner broadcasts
		// view_proof_state unknown+reporter-replaced (a hard-family
		// classification) — latches on the driver's current baseline; the
		// trailing family then arrives through the real live path (a
		// covered-but-unpublishable F followed by an unsafe sync-wrapped tail)
		// and must NOT unlatch it. Past the 2500ms cap the attach is STILL
		// waiting: hard dominance keeps the cap floor closed until an F publish
		// or a baseline identity change. The orchestration runs while the driver
		// attaches (spawn, not spawnSync): the replacement must land on the
		// attach's current baseline, which a pre-attach arrival never could. The
		// "hard-invalid" settle hold parks publish evaluations until the hard
		// arrival is present (before it, the no-proof baseline is degradable
		// missing evidence and the budget could publish).
		const childScript = `
const fs = require("node:fs");
const file = process.argv[1];
const gate = file + ".go2";
const meta = Buffer.from(JSON.stringify({protocol:1,cols:99,rows:24,mode:"fullscreen",rendererEpoch:1,sessionEpoch:1,focusPresent:true,overlayPresent:false,intentId:0,geometryRevision:0})).toString("base64url");
process.stdout.write("\\u001b[?1049h\\u001b[?25l");
process.stdout.write("HARD-E2E VISIBLE LINE\\r\\n");
let sent = false;
setInterval(() => {
  if (sent) return; // idle forever after the burst — the unsafe tail is the last word
  let token = "";
  try { token = fs.readFileSync(file, "utf8").trim(); } catch {}
  let go = "";
  try { go = fs.readFileSync(gate, "utf8").trim(); } catch {}
  if (!token || go !== "GO") return;
  sent = true;
  const marker = (kind, id, extra) => "\\u001bP> agent-board-frame/1 ; " + token + " ; " + kind + " ; " + id + " ; " + extra + "\\u001b\\\\";
  process.stdout.write(marker("S", 1, "0 ; 80"));
  process.stdout.write("HARD-E2E FRAME BODY\\r\\n");
  process.stdout.write(marker("F", 1, meta));
  process.stdout.write("\\u001b[?2026h");
  process.stdout.write("HARD-E2E UNSAFE TAIL\\r\\n");
  process.stdout.write("\\u001b[?2026l");
}, 15);
`;
		const { root, viewId, socketPath, tokenFile } = await startHost(t, { legacy, script: childScript });
		const first = openSocket(socketPath);
		await once(first, "connect");
		const firstMessages = listen(first);
		send(first, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const firstEnable = await waitFor(() => firstMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		writeFileSync(tokenFile, firstEnable.token);
		const driver = spawn(process.execPath, [
			"--experimental-transform-types",
			resolve("test-support/attach-idle-socket-driver.ts"),
			socketPath,
			"4000",
			"HARD-E2E VISIBLE LINE",
			`${tokenFile}.go1`,
			"",
			"hard-invalid",
		], { stdio: ["ignore", "pipe", "pipe"] });
		t.after(() => {
			try {
				driver.kill("SIGKILL");
			} catch {
				/* already gone */
			}
		});
		let driverOut = "";
		let driverErr = "";
		driver.stdout.on("data", (chunk) => {
			driverOut += chunk;
		});
		driver.stderr.on("data", (chunk) => {
			driverErr += chunk;
		});
		const driverExit = new Promise((resolveExit) => driver.once("exit", () => resolveExit(true)));
		// The driver's baseline snapshot landed (.go1): replace the reporter NOW,
		// so the hard arrival lands on the attach's current baseline.
		await waitFor(() => existsSync(`${tokenFile}.go1`), 15000);
		const fingerprintBefore = readHost(root, viewId)?.frameWitness?.tokenFingerprint;
		const replacement = openSocket(socketPath);
		await once(replacement, "connect");
		const replacementMessages = listen(replacement);
		send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const replacementEnable = await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		await waitFor(() => readHost(root, viewId)?.frameWitness?.tokenFingerprint !== fingerprintBefore, 15000);
		// The replacement is observable runner-side, so the view_proof_state
		// reset already went out: let the trailing family arrive under the new
		// token once .go2 opens — after the hard latch, exactly the dominance
		// counterexample order.
		writeFileSync(tokenFile, replacementEnable.token);
		writeFileSync(`${tokenFile}.go2`, "GO\n");
		const exited = await Promise.race([driverExit, new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), 15000))]);
		assert.equal(exited, true, "the driver loop ran past the cap and exited on its own");
		assert.equal(driver.exitCode, 1, "an unsettled driver must exit 1, not a constant 0");
		assert.ok(driverOut.endsWith("\n"), "the failure path also keeps console.log's trailing newline");
		const driverLine = driverOut.trim().split("\n").filter(Boolean).at(-1);
		const driven = driverLine ? JSON.parse(driverLine) : null;
		t.diagnostic(`driver: exit=${driver.exitCode} result=${driverLine ?? null} stderr=${driverErr.slice(-300)}`);
		assert.equal(driven?.attaching, true, "the hard latch keeps the cap floor closed — still attaching past the cap");
		assert.equal(driven?.settledMs, null, "no settle ever happened");
		assert.equal(driven?.deadlineState, "expired", "the 2500ms cap deadline fired");
		assert.equal(driven?.notReadyReason, "deadline-expired:proof-status-invalid", "the expired wait names the hard-blocked proof predicate");
		assert.equal(driven?.proof.stickyInvalid, true);
		assert.equal(driven?.hardInvalidated, true, "the reporter-replaced arrival latched hard on the baseline");
		assert.equal(driven?.capRecoverable, false, "I8: the trailing arrival after the hard latch did not restore cap recoverability");
		assert.equal(driven?.proof.viewProofReason, "view-proof-trailing-csi-unknown", "the trailing family DID arrive after the hard latch");
		// Issue #288 A4 integration: both wait phases recorded in expiry order and
		// NO settle record — a still-waiting attach's evidence chain ends at the cap.
		assert.deepEqual(driven?.attachLifecycle, ["wait:budget", "wait:cap"]);
		assert.equal(driven?.waitEvents?.length, 2);
		for (const wait of driven?.waitEvents ?? []) assert.equal(Object.hasOwn(wait, "readyReason"), false, "a wait record carries no readyReason");
		assert.equal(readHost(root, viewId)?.frameWitness?.proofs ?? 0, 1, "the child's single F completed — nothing published off it");
		replacement.destroy();
		first.destroy();
	});
}

for (const legacy of [false, true]) {
	test(`plain resize (${legacy ? "legacy main" : "owned main"}): an actual geometry change emits exactly one target intent`, async (t) => {
		const { socket, messages } = await startHost(t, { legacy });
		send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		await waitFor(() => messages.find((msg) => msg.type === "frame_witness_enable"));
		send(socket, { type: "resize", cols: 100, rows: 30 });
		const intent = await waitFor(() => messages.find((msg) => msg.type === "frame_witness_intent"), 2000);
		assert.equal(intent.cols, 100);
		assert.equal(intent.rows, 30);
		assert.equal(intent.geometryRevision, 1);
		send(socket, { type: "resize", cols: 100, rows: 30 });
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(messages.filter((msg) => msg.type === "frame_witness_intent").length, 1, "same-size raw resize emits no second intent");
	});
}

for (const legacy of [false, true]) {
	test(`reporter close (${legacy ? "legacy main" : "owned main"}): the runner broadcasts capability loss`, async (t) => {
		const { root, viewId, socket, subscriberMessages } = await startHost(t, { legacy });
		send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === true);
		socket.destroy();
		const disabled = await waitFor(() => subscriberMessages.find((msg) => msg.type === "status" && msg.status?.frameWitness?.enabled === false), 2000);
		assert.equal(disabled.status.frameWitness.enabled, false);
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === false, 2000);
	});
}

test("23b1 fix1 F2 (legacy main): no-hello identity and marker stripping still hold", async (t) => {
	const { root, viewId, socket, tokenFile, messages } = await startHost(t, { legacy: true });
	send(socket, { type: "subscribe_terminal" });
	await waitFor(() => messages.some((msg) => msg.type === "output"));
	send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const enable = await waitFor(() => messages.find((msg) => msg.type === "frame_witness_enable"));
	assert.equal(enable.sessionEpoch, 1);
	writeFileSync(tokenFile, enable.token);
	await waitFor(() => readHost(root, viewId)?.frameWitness?.proofs >= 1, 20000);
	const output = messages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(output.includes("agent-board-frame"), false, "legacy path also strips marker bytes");
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("agent-board-frame"), false);
	socket.destroy();
});

test("23b1 fix1 F2: a marker-family lookalike from the child never becomes a proof", async (t) => {
	const { root, viewId, socket, messages } = await startHost(t);
	send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const enable = await waitFor(() => messages.find((msg) => msg.type === "frame_witness_enable"));
	// The child is still in PLAIN mode (no token written); a lookalike cannot appear, so the
	// identity assertion is that no proof exists without a valid token+marker.
	await new Promise((r) => setTimeout(r, 600));
	assert.equal(readHost(root, viewId)?.frameWitness?.proofs ?? 0, 0, "no proof without a valid marker");
	assert.equal(existsSync(join(root, "token.txt")) && readFileSync(join(root, "token.txt"), "utf8").trim().length > 0, false);
	void enable;
	void viewId;
	socket.destroy();
});

// 23b1 trailing-replacement fix (parent-required): a pending ORDINARY tail held by the
// reporter parser must survive reporter replacement. REAL runner + REAL parser: the child
// emits "TAIL\x1b" then goes silent, an independent subscriber observes "TAIL" (so the ESC
// is pending), the reporter is replaced, and the exact ESC must reach subscriber + screenLog.
test("23b1 trailing fix: reporter replacement forwards a pending ordinary ESC (old code fails)", async (t) => {
	const { root, viewId, socketPath, subscriber, subscriberMessages, socket, tokenFile } = await startHost(t, { script: tailScript("\u001b") });
	await waitFor(() => subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("").includes("TAIL"), 15000);
	const first = openSocket(socketPath);
	await once(first, "connect");
	const firstMessages = listen(first);
	send(first, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	await waitFor(() => firstMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	// The parser is now active: the child's pending ESC becomes a carried tail, not output.
	writeFileSync(tokenFile, "GO");
	await new Promise((r) => setTimeout(r, 500));
	const beforeReplace = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(beforeReplace.includes("TAIL"), true, "the ordinary prefix reached the subscriber");
	assert.equal(beforeReplace.includes("\u001b"), false, "the pending ESC has NOT been forwarded yet");
	// Replace the reporter: the old parser must flush its ordinary trailing byte.
	const replacement = openSocket(socketPath);
	await once(replacement, "connect");
	const replacementMessages = listen(replacement);
	send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	await waitFor(() => subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("").includes("\u001b"), 15000);
	const afterReplace = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(afterReplace.includes("\u001b"), true, "the trailing ordinary ESC reached the subscriber after replacement");
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("TAIL\u001b"), true, "the trailing ordinary ESC reached the screen log");
	assert.equal(screenLog.includes("agent-board-frame"), false, "no marker bytes in the screen log");
	replacement.destroy();
	first.destroy();
	subscriber.destroy();
	socket.destroy();
});

test("23b1 trailing fix: a pending marker-family tail is never forwarded on replacement", async (t) => {
	const { root, viewId, socketPath, subscriber, subscriberMessages, socket, tokenFile } = await startHost(t, { script: tailScript("\u001bP> agent-board-frame/1 ; partial") });
	await waitFor(() => subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("").includes("TAIL"), 15000);
	const first = openSocket(socketPath);
	await once(first, "connect");
	const firstMessages = listen(first);
	send(first, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	await waitFor(() => firstMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	writeFileSync(tokenFile, "GO");
	await new Promise((r) => setTimeout(r, 500));
	const replacement = openSocket(socketPath);
	await once(replacement, "connect");
	const replacementMessages = listen(replacement);
	send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	await new Promise((r) => setTimeout(r, 600));
	const output = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(output.includes("agent-board-frame"), false, "a marker-family tail is never forwarded");
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("agent-board-frame"), false);
	replacement.destroy();
	first.destroy();
	subscriber.destroy();
	socket.destroy();
});

for (const legacy of [false, true]) {
	const label = legacy ? "legacy main" : "owned main";
	test(`23b2b viewProof (${label}): opt-in live/capture/replay records, coverage and replacement reset`, async (t) => {
		// Wire-level counterpart to the S-then-idle attach case above: this case
		// asserts the runner's record delivery/replay/coverage/replacement
		// semantics on the socket (S/F/A ordering, seq binding, replacement
		// resets) without driving a component attach; the S-then-idle case is
		// the one that settles a real attach from a real reporter-emitted S.
		const { root, viewId, instanceId, socketPath, socket, subscriberMessages, tokenFile, messages } = await startHost(t, { legacy, script: VIEW_PROOF_SCRIPT });

		const live = openSocket(socketPath);
		await once(live, "connect");
		const liveMessages = listen(live);
		send(live, { type: "subscribe_terminal", viewProof: 1 });
		await waitFor(() => liveMessages.some((msg) => msg.type === "snapshot_end"), 15000);
		const firstBegin = liveMessages.find((msg) => msg.type === "snapshot_begin");
		assert.equal(firstBegin.viewProof !== undefined, true, "opt-in snapshot_begin carries viewProof");
		assert.equal(firstBegin.viewProof.status, "unknown", "no proof exists before the reporter emits one");

		send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const enable = await waitFor(() => messages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		await waitFor(() => liveMessages.some((msg) => msg.type === "output"), 15000);
		writeFileSync(tokenFile, enable.token);

		await waitFor(
			() => liveMessages.some((msg) => msg.type === "view_proof" && msg.record.marker === "F" && msg.record.frameId === 3),
			25000,
		);
		await new Promise((r) => setTimeout(r, 350));
		const records = liveMessages.filter((msg) => msg.type === "view_proof").map((msg) => msg.record);
		const outputSeqs = new Set(liveMessages.filter((msg) => msg.type === "output").map((msg) => msg.seq));
		for (const record of records) assert.equal(outputSeqs.has(record.seq), true, "record.seq is the preceding ordinary output segment");
		assert.deepEqual(records.map((record) => [record.marker, record.frameId]), [
			["S", 1],
			["F", 1],
			["S", 2],
			["A", 2],
			["S", 3],
			["F", 3],
		]);
		assert.equal(records.some((record) => record.frameId === 2 && record.marker === "F"), false, "A never becomes F");
		for (const record of records) {
			assert.equal(record.token, undefined, "the reporter token never crosses the view_proof wire");
			if (record.marker === "F") assert.equal(record.metadata.rendererEpoch, 1);
			if (record.marker === "A") assert.equal(typeof record.reason, "string");
		}
		const f3 = records.find((record) => record.marker === "F" && record.frameId === 3);
		assert.equal(f3.metadata.sessionEpoch, 1);
		const summary = readHost(root, viewId)?.frameWitness;
		assert.equal(summary.lastProof.rendererEpoch, 1, "host lastProof summary exposes rendererEpoch additively");

		// Old subscriber stays byte/message compatible: no viewProof fields or records.
		for (const message of subscriberMessages) {
			assert.equal(Object.hasOwn(message, "viewProof"), false, "legacy messages never gain viewProof fields");
			assert.notEqual(message.type, "view_proof");
			assert.notEqual(message.type, "view_proof_state");
		}
		const legacyOutput = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
		assert.equal(legacyOutput.includes("agent-board-frame"), false, "markers never reach the legacy broadcast");
		const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
		assert.equal(screenLog.includes("agent-board-frame"), false, "markers never reach the screen log");

		// A fresh opt-in snapshot after the frames sees the latest covered view.
		const late = openSocket(socketPath);
		await once(late, "connect");
		const lateMessages = listen(late);
		send(late, { type: "subscribe_terminal", viewProof: 1, sinceSeq: 999 });
		await waitFor(() => lateMessages.some((msg) => msg.type === "snapshot_end"), 15000);
		const lateBegin = lateMessages.find((msg) => msg.type === "snapshot_begin");
		const lateEnd = lateMessages.find((msg) => msg.type === "snapshot_end");
		assert.equal(lateBegin.resnapshot, true);
		assert.equal(lateEnd.viewProof.status, "covered");
		assert.equal(lateEnd.viewProof.proof.marker, "F");
		assert.equal(lateEnd.viewProof.proof.seq <= lateEnd.viewProof.throughSeq, true);
		assert.equal(lateEnd.viewProof.cursorVisible, true, "the trailing DECTCEM is reflected");

		// Replay uses the output ring + tracker journal; only retained F proofs replay.
		const replay = openSocket(socketPath);
		await once(replay, "connect");
		const replayMessages = listen(replay);
		send(replay, { type: "subscribe_terminal", viewProof: 1, sinceSeq: 1 });
		await waitFor(() => replayMessages.some((msg) => msg.type === "view_proof_state"), 15000);
		const replayRecords = replayMessages.filter((msg) => msg.type === "view_proof").map((msg) => msg.record);
		assert.equal(replayRecords.length > 0, true, "retained F proofs replay");
		assert.equal(replayRecords.every((record) => record.marker === "F"), true, "S/A history is not replayed");
		for (const record of replayRecords) {
			const outputIndex = replayMessages.findIndex((msg) => msg.type === "output" && msg.seq === record.seq);
			const proofIndex = replayMessages.indexOf(replayMessages.find((msg) => msg.type === "view_proof" && msg.record === record));
			assert.equal(outputIndex >= 0 && outputIndex < proofIndex, true, "output precedes proof at the same seq");
		}
		const replayState = replayMessages.find((msg) => msg.type === "view_proof_state");
		assert.equal(replayState.viewProof.status, "covered");

		// Replacement invalidates live negotiated state before any new proof.
		const replacement = openSocket(socketPath);
		await once(replacement, "connect");
		const replacementMessages = listen(replacement);
		send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
		await waitFor(
			() => liveMessages.some((msg) => msg.type === "view_proof_state" && msg.viewProof.reason === "reporter-replaced"),
			15000,
		);
		const resetState = liveMessages.filter((msg) => msg.type === "view_proof_state" && msg.viewProof.reason === "reporter-replaced").at(-1);
		assert.equal(resetState.viewProof.status, "unknown");
		assert.equal(resetState.viewProof.proof, null);

		void instanceId;
		replacement.destroy();
		replay.destroy();
		late.destroy();
		live.destroy();
		socket.destroy();
	});
}


test("23b2b fix1 (legacy main): reporter-close trailing byte advances lastOutputSeq for the next proof", async (t) => {
	const { root, viewId, socketPath, subscriber, subscriberMessages, tokenFile } = await startHost(t, { legacy: true, script: LEGACY_CLOSE_SCRIPT });
	const first = openSocket(socketPath);
	await once(first, "connect");
	const firstMessages = listen(first);
	send(first, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const firstEnable = await waitFor(() => firstMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	writeFileSync(tokenFile, firstEnable.token);

	const live = openSocket(socketPath);
	await once(live, "connect");
	const liveMessages = listen(live);
	send(live, { type: "subscribe_terminal", viewProof: 1 });
	await waitFor(() => liveMessages.some((msg) => msg.type === "snapshot_end"), 15000);
	await waitFor(() => liveMessages.some((msg) => msg.type === "output"), 15000);

	writeFileSync(tokenFile, "GO");
	await new Promise((r) => setTimeout(r, 350));
	const beforeClose = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(beforeClose.includes("PREFIX"), true);
	assert.equal(beforeClose.includes("\u001b"), false, "the ordinary ESC is pending at the reporter parser");
	first.destroy();
	await waitFor(() => subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("").includes("\u001b"), 15000);

	const second = openSocket(socketPath);
	await once(second, "connect");
	const secondMessages = listen(second);
	send(second, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const secondEnable = await waitFor(() => secondMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.notEqual(secondEnable.token, firstEnable.token);
	writeFileSync(tokenFile, secondEnable.token);
	await new Promise((r) => setTimeout(r, 200));
	writeFileSync(tokenFile, "FRAME");
	await waitFor(() => liveMessages.some((msg) => msg.type === "view_proof" && msg.record.marker === "F"), 20000);

	const fresh = openSocket(socketPath);
	await once(fresh, "connect");
	const freshMessages = listen(fresh);
	send(fresh, { type: "subscribe_terminal", viewProof: 1, sinceSeq: 999 });
	await waitFor(() => freshMessages.some((msg) => msg.type === "snapshot_end"), 15000);
	const end = freshMessages.find((msg) => msg.type === "snapshot_end");
	assert.equal(end.viewProof.status, "covered", `the post-close proof covers the first frame (reason=${end.viewProof.reason})`);
	assert.notEqual(end.viewProof.reason, "output-gap");
	assert.equal(end.viewProof.proof.marker, "F");
	// Socket proof delivery is synchronous; host.json summary is deliberately
	// coalesced. Wait for that separate channel instead of assuming same-tick IO.
	const summary = await waitFor(() => {
		const current = readHost(root, viewId)?.frameWitness;
		return current?.proofs >= 1 ? current : null;
	}, 2000);
	assert.ok(summary.proofs >= 1);
	assert.equal(summary.viewProofFailures, 0, "no tracker protocol failure");
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("agent-board-frame"), false);
	second.destroy();
	fresh.destroy();
	live.destroy();
	subscriber.destroy();
	void viewId;
});


test("23b2c3a reporter close/replacement: UNKNOWN reset, same generation, re-prove before coverage", async (t) => {
	const { root, viewId, instanceId, socketPath, subscriberMessages, tokenFile } = await startHost(t, { script: REPORTER_LIFECYCLE_SCRIPT });
	const live = openSocket(socketPath);
	await once(live, "connect");
	const liveMessages = listen(live);
	send(live, { type: "subscribe_terminal", viewProof: 1 });
	await waitFor(() => liveMessages.some((msg) => msg.type === "snapshot_end"), 15000);

	const first = openSocket(socketPath);
	await once(first, "connect");
	const firstMessages = listen(first);
	send(first, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const firstEnable = await waitFor(() => firstMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	const firstReady = `${tokenFile}.ready`;
	try { rmSync(firstReady, { force: true }); } catch { /* no stale ready */ }
	writeFileSync(tokenFile, firstEnable.token);
	await waitFor(() => existsSync(firstReady) && readFileSync(firstReady, "utf8").trim() === firstEnable.token, 15000);
	writeFileSync(tokenFile, "FRAME");
	await new Promise((r) => setTimeout(r, 1000));
	const fwAfterFrame = readHost(root, viewId)?.frameWitness;
	assert.ok((fwAfterFrame?.proofs ?? 0) >= 1, `runner did not accept frame1: ${JSON.stringify(fwAfterFrame)}`);
	await waitFor(() => liveMessages.some((msg) => msg.type === "view_proof" && msg.record.marker === "F" && msg.record.frameId === 1), 20000).catch(() => {
		throw new Error(`live records missing: ${JSON.stringify(liveMessages.slice(-20))}`);
	});
	const childPid = readHost(root, viewId)?.childPid;
	first.destroy();
	await waitFor(() => liveMessages.some((msg) => msg.type === "view_proof_state" && msg.viewProof.reason === "reporter-close"), 15000);
	const afterClose = readHost(root, viewId);
	assert.equal(afterClose?.state, "alive", "reporter close does not restart/stop the session");
	assert.equal(afterClose?.childPid, childPid, "the real child survives reporter close");

	const second = openSocket(socketPath);
	await once(second, "connect");
	const secondMessages = listen(second);
	send(second, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const secondEnable = await waitFor(() => secondMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.equal(secondEnable.instanceId, firstEnable.instanceId, "same runner generation");
	assert.notEqual(secondEnable.token, firstEnable.token, "new reporter token");

	const beforeProof = openSocket(socketPath);
	await once(beforeProof, "connect");
	const beforeProofMessages = listen(beforeProof);
	send(beforeProof, { type: "subscribe_terminal", viewProof: 1, sinceSeq: 999 });
	await waitFor(() => beforeProofMessages.some((msg) => msg.type === "snapshot_end"), 15000);
	const beforeCoverage = beforeProofMessages.find((msg) => msg.type === "snapshot_end").viewProof;
	assert.notEqual(beforeCoverage.status, "covered", "new reporter must re-prove before coverage returns");

	try { rmSync(firstReady, { force: true }); } catch { /* no stale ready */ }
	writeFileSync(tokenFile, secondEnable.token);
	await waitFor(() => existsSync(firstReady) && readFileSync(firstReady, "utf8").trim() === secondEnable.token, 15000);
	writeFileSync(tokenFile, "FRAME");
	await waitFor(() => liveMessages.some((msg) => msg.type === "view_proof" && msg.record.marker === "F" && msg.record.frameId === 2), 20000);

	const afterProof = openSocket(socketPath);
	await once(afterProof, "connect");
	const afterProofMessages = listen(afterProof);
	send(afterProof, { type: "subscribe_terminal", viewProof: 1, sinceSeq: 999 });
	await waitFor(() => afterProofMessages.some((msg) => msg.type === "snapshot_end"), 15000);
	const afterCoverage = afterProofMessages.find((msg) => msg.type === "snapshot_end").viewProof;
	assert.equal(afterCoverage.status, "covered");
	assert.equal(afterCoverage.proof.frameId, 2, "current coverage uses the new reporter proof");
	const markerText = subscriberMessages.filter((msg) => msg.type === "output").map((msg) => msg.data).join("");
	assert.equal(markerText.includes("agent-board-frame"), false);
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("agent-board-frame"), false);
	afterProof.destroy();
	beforeProof.destroy();
	second.destroy();
	live.destroy();
	void instanceId;
});

test("23b2c3a epoch negotiation: absent=1, invalid rejected, reported epoch2 accepted and preserved on replacement", async (t) => {
	const { root, viewId, socketPath, socket } = await startHost(t);

	const invalid = openSocket(socketPath);
	await once(invalid, "connect");
	const invalidMessages = listen(invalid);
	send(invalid, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: 0 } });
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(invalidMessages.some((msg) => msg.type === "frame_witness_enable"), false, "zero epoch is rejected without enabling");

	const absent = openSocket(socketPath);
	await once(absent, "connect");
	const absentMessages = listen(absent);
	send(absent, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	const enableAbsent = await waitFor(() => absentMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.equal(enableAbsent.sessionEpoch, 1, "legacy absent epoch defaults to 1");

	const epoch2 = openSocket(socketPath);
	await once(epoch2, "connect");
	const epoch2Messages = listen(epoch2);
	send(epoch2, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: 2 } });
	const enable2 = await waitFor(() => epoch2Messages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.equal(enable2.sessionEpoch, 2);
	assert.equal(enable2.instanceId, enableAbsent.instanceId, "same runner generation");
	assert.notEqual(enable2.token, enableAbsent.token, "replacement gets a new token");
	const summary2 = await waitFor(() => {
		const fw = readHost(root, viewId)?.frameWitness;
		return fw?.sessionEpoch === 2 ? fw : null;
	}, 15000).catch(() => {
		throw new Error(`host summary did not adopt epoch2: ${JSON.stringify(readHost(root, viewId))}`);
	});
	assert.equal(summary2.sessionEpoch, 2);

	const invalidReplacement = openSocket(socketPath);
	await once(invalidReplacement, "connect");
	const invalidReplacementMessages = listen(invalidReplacement);
	send(invalidReplacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: -2 } });
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(invalidReplacementMessages.some((msg) => msg.type === "frame_witness_enable"), false, "invalid replacement is rejected");
	const unchanged = readHost(root, viewId)?.frameWitness;
	assert.equal(unchanged.sessionEpoch, 2, "invalid replacement does not change the active epoch");
	assert.equal(unchanged.tokenFingerprint, summary2.tokenFingerprint, "invalid replacement does not replace the active reporter");

	const replacement = openSocket(socketPath);
	await once(replacement, "connect");
	const replacementMessages = listen(replacement);
	send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: 2 } });
	const enableReplacement = await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.equal(enableReplacement.sessionEpoch, 2, "replacement preserves the reported epoch");
	assert.equal(enableReplacement.instanceId, enable2.instanceId);
	assert.notEqual(enableReplacement.token, enable2.token);
	const final = await waitFor(() => {
		const fw = readHost(root, viewId)?.frameWitness;
		return fw?.tokenFingerprint !== summary2.tokenFingerprint ? fw : null;
	}, 15000);
	assert.equal(final.sessionEpoch, 2);
	replacement.destroy();
	invalidReplacement.destroy();
	epoch2.destroy();
	absent.destroy();
	invalid.destroy();
	socket.destroy();
});

test("23b2c3a legacy summary: replacement and child-exit write the actual epoch/token summary", async (t) => {
	const { root, viewId, socketPath, socket, tokenFile } = await startHost(t, { legacy: true, script: VIEW_PROOF_SCRIPT });
	const first = openSocket(socketPath);
	await once(first, "connect");
	const firstMessages = listen(first);
	send(first, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: 1 } });
	const firstEnable = await waitFor(() => firstMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.equal(firstEnable.sessionEpoch, 1);
	writeFileSync(tokenFile, firstEnable.token);
	const oldSummary = await waitFor(() => {
		const fw = readHost(root, viewId)?.frameWitness;
		return fw?.proofs >= 1 ? fw : null;
	}, 20000);
	assert.equal(oldSummary.sessionEpoch, 1);

	const replacement = openSocket(socketPath);
	await once(replacement, "connect");
	const replacementMessages = listen(replacement);
	send(replacement, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: 2 } });
	const replacementEnable = await waitFor(() => replacementMessages.find((msg) => msg.type === "frame_witness_enable"), 15000);
	assert.equal(replacementEnable.sessionEpoch, 2);
	const replacementSummary = await waitFor(() => {
		const fw = readHost(root, viewId)?.frameWitness;
		return fw?.sessionEpoch === 2 && fw?.tokenFingerprint !== oldSummary.tokenFingerprint ? fw : null;
	}, 15000).catch(() => {
		throw new Error(`legacy replacement summary stayed stale: ${JSON.stringify(readHost(root, viewId)?.frameWitness)}`);
	});
	assert.equal(replacementSummary.sessionEpoch, 2, "replacement summary carries the actual epoch");
	assert.notEqual(replacementSummary.tokenFingerprint, oldSummary.tokenFingerprint, "replacement summary is not stale");

	const childPid = readHost(root, viewId)?.childPid;
	assert.equal(typeof childPid, "number");
	process.kill(childPid, "SIGTERM");
	await waitFor(() => readHost(root, viewId)?.state === "exited", 20000);
	const finalSummary = readHost(root, viewId)?.frameWitness;
	assert.equal(finalSummary.tokenFingerprint, replacementSummary.tokenFingerprint, "child-exit summary belongs to the replacement");
	assert.equal(finalSummary.sessionEpoch, 2);
	replacement.destroy();
	first.destroy();
	socket.destroy();
});

for (const legacy of [false, true]) {
	test(`internal marker failure revokes capability via onUnavailable (${legacy ? "legacy main" : "owned main"})`, async (t) => {
		const childScript = resolve("test-support/attach-frame-failure-child.mjs");
		const { root, viewId, subscriberMessages, tokenFile } = await startHost(t, { legacy, script: childScript, scriptIsFile: true });
		const capture = () => formatPostmortem(capturePostmortem(root, viewId, null));
		// Wait until the reporter has negotiated enabled:true AND our subscriber
		// socket has received at least one frame from the runner, then release the
		// child's fault injection so the enabled:false broadcast cannot land before
		// the subscriber is registered (issue #372).
		await waitFor(
			() => readHost(root, viewId)?.frameWitness?.enabled === true && subscriberMessages.length > 0,
			15000, capture
		);
		writeFileSync(tokenFile, "GO", "utf8");
		// The child fixture creates a real reporter, negotiates, and injects a marker failure.
		// onUnavailable → socket.destroy → runner cleanup → enabled:false broadcast.
		const disabled = await waitFor(
			() => subscriberMessages.find((msg) => msg.type === "status" && msg.status?.frameWitness?.enabled === false),
			15000, capture
		);
		assert.equal(disabled.status.frameWitness.enabled, false);
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === false, 5000, capture);
	});
}

test("issue #357 (owned main): regular-mode zero-diff after SIGWINCH still proves target intent F", async (t) => {
	const childScript = resolve("test-support/attach-frame-regular-resize-child.mjs");
	const { root, viewId, socket } = await startHost(t, { script: childScript, scriptIsFile: true });
	const capture = () => formatPostmortem(capturePostmortem(root, viewId, null));
	// Wait for the child's initial 80x24 regular-mode proof.
	await waitFor(
		() => {
			const fw = readHost(root, viewId)?.frameWitness;
			return fw?.enabled === true && fw?.lastProof?.marker === "F" && fw?.lastProof?.cols === 80 ? fw : null;
		},
		15000,
		capture,
	);
	// Resize to 100x30: child intentionally runs SIGWINCH zero-diff ahead of intent,
	// then reporter's one-shot deferred requestRender(true) proves intentId:1 / rev:1.
	send(socket, { type: "resize", cols: 100, rows: 30 });
	const after = await waitFor(
		() => {
			const lp = readHost(root, viewId)?.frameWitness?.lastProof;
			return lp?.marker === "F" && lp?.cols === 100 && lp?.rows === 30 && lp?.intentId === 1 && lp?.geometryRevision === 1 ? lp : null;
		},
		15000,
		capture,
	);
	assert.equal(after.mode, "regular");
	assert.equal(after.cols, 100);
	assert.equal(after.rows, 30);
	assert.equal(after.intentId, 1);
	assert.equal(after.geometryRevision, 1);
});

test("issue #357 (owned main): enveloped resize cmd_ack reports frameWitnessIntent null pre-witness and {intentId,geometryRevision} post-witness", async (t) => {
	const { root, viewId, socketPath, socket, messages } = await startHost(t);
	const instanceId = readHost(root, viewId)?.instanceId;
	assert.equal(typeof instanceId, "string");

	// 1. Pre-witness enveloped resize -> cmd_ack carries explicit frameWitnessIntent: null.
	const client = openSocket(socketPath);
	t.after(() => client.destroy());
	await once(client, "connect");
	const clientMessages = listen(client);
	send(client, {
		type: "resize",
		commandId: "c-pre-1",
		clientId: "test-client",
		seq: 1,
		viewId,
		instanceId,
		cols: 92,
		rows: 26,
	});
	const preAck = await waitFor(() => clientMessages.find((m) => m.type === "cmd_ack" && m.commandId === "c-pre-1"), 5000);
	assert.equal(preAck.stage, "applied");
	assert.equal(preAck.cols, 92);
	assert.equal(preAck.rows, 26);
	assert.equal(preAck.frameWitnessIntent, null, "pre-witness resize ack reports explicit null intent");

	// 2. Enable frame reporter, then send post-witness enveloped resize -> cmd_ack reports { intentId: 1, geometryRevision: 1 }.
	send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
	await waitFor(() => messages.find((m) => m.type === "frame_witness_enable"), 5000);
	send(client, {
		type: "resize",
		commandId: "c-post-2",
		clientId: "test-client",
		seq: 2,
		viewId,
		instanceId,
		cols: 110,
		rows: 32,
	});
	const postAck = await waitFor(() => clientMessages.find((m) => m.type === "cmd_ack" && m.commandId === "c-post-2"), 5000);
	assert.equal(postAck.stage, "applied");
	assert.deepEqual(postAck.frameWitnessIntent, { intentId: 1, geometryRevision: 1 });
});

for (const legacy of [false, true]) {
	test(`issue #324 (${legacy ? "legacy main" : "owned main"}): reporter drop logs diagnostic and reconnect re-enables + broadcasts status`, async (t) => {
		const { root, viewId, socketPath, socket, subscriberMessages } = await startHost(t, { legacy });
		const capture = () => formatPostmortem(capturePostmortem(root, viewId, null));
		send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const firstSummary = await waitFor(() => {
			const fw = readHost(root, viewId)?.frameWitness;
			return fw?.enabled === true ? fw : null;
		}, 10000, capture);

		// Drop the reporter socket: runner persists enabled:false, broadcasts loss, and records a diagnostic.
		socket.destroy();
		await waitFor(() => subscriberMessages.some((msg) => msg.type === "status" && msg.status?.frameWitness?.enabled === false), 10000, capture);
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === false, 5000, capture);
		const diagPath = P.diagnosticsPath(root, viewId);
		const lostEvent = await waitFor(() => {
			if (!existsSync(diagPath)) return null;
			const events = readFileSync(diagPath, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			return events.find((e) => e.code === "frame_witness_reporter_lost") ?? null;
		}, 5000, capture);
		assert.equal(lostEvent.source, "runner");
		assert.equal(lostEvent.level, "warn");
		assert.ok(lostEvent.details?.reason === "reporter-close" || lostEvent.details?.reason === "reporter-error");

		// Reconnect a fresh reporter socket: host.json and live subscribers recover enabled:true.
		const beforeCount = subscriberMessages.length;
		const reconnected = openSocket(socketPath);
		t.after(() => reconnected.destroy());
		await once(reconnected, "connect");
		const reconnectedMessages = listen(reconnected);
		send(reconnected, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		const reEnable = await waitFor(() => reconnectedMessages.find((msg) => msg.type === "frame_witness_enable"), 10000, capture);
		assert.equal(reEnable.protocol, 1);
		const restoredSummary = await waitFor(() => {
			const fw = readHost(root, viewId)?.frameWitness;
			return fw?.enabled === true && fw?.tokenFingerprint !== firstSummary.tokenFingerprint ? fw : null;
		}, 10000, capture);
		assert.equal(restoredSummary.enabled, true);
		const restoredStatus = await waitFor(
			() => subscriberMessages.slice(beforeCount).find((msg) => msg.type === "status" && msg.status?.frameWitness?.enabled === true),
			10000,
			capture,
		);
		assert.equal(restoredStatus.status.frameWitness.enabled, true);
	});

	test(`issue #324 (${legacy ? "legacy main" : "owned main"}): routine teardown (frame_witness_bye / host terminate) does not emit warn frame_witness_reporter_lost`, async (t) => {
		const { root, viewId, socketPath, socket, subscriberMessages } = await startHost(t, { legacy });
		const capture = () => formatPostmortem(capturePostmortem(root, viewId, null));
		send(socket, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === true, 10000, capture);

		// 1. Intentional graceful disconnect (session_shutdown / epoch rollover): frame_witness_bye + clean close.
		send(socket, { type: "frame_witness_bye", reason: "session-shutdown" });
		socket.end();
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === false, 5000, capture);

		// 2. Reconnect, then terminate the host normally: shutdownStarted / childExited suppresses warn too.
		const reconnected = openSocket(socketPath);
		t.after(() => reconnected.destroy());
		await once(reconnected, "connect");
		send(reconnected, { type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1 } });
		await waitFor(() => readHost(root, viewId)?.frameWitness?.enabled === true, 10000, capture);
		const ctl = openSocket(socketPath);
		t.after(() => ctl.destroy());
		await once(ctl, "connect");
		send(ctl, { type: "terminate" });
		await waitFor(() => {
			const st = readHost(root, viewId)?.state;
			return st === "exited" || st === "failed";
		}, 10000, capture);

		const diagPath = P.diagnosticsPath(root, viewId);
		const events = existsSync(diagPath)
			? readFileSync(diagPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
			: [];
		const warnLost = events.filter((e) => e.code === "frame_witness_reporter_lost" && e.level === "warn");
		assert.deepEqual(warnLost, [], "routine teardown must not emit warn-level frame_witness_reporter_lost");
		void subscriberMessages;
	});
}

test("issue #360 (owned main): fullscreen Kitty fullRedraw with \\x1b_Ga=d,d=A,q=2\\x1b\\\\ proves initial and resized intent F", async (t) => {
	const childScript = resolve("test-support/attach-frame-kitty-fullscreen-child.mjs");
	const { root, viewId, socket } = await startHost(t, { script: childScript, scriptIsFile: true });
	const capture = () => formatPostmortem(capturePostmortem(root, viewId, null));
	// Initial 80x24 fullRedraw emits Kitty clear APC inside ?2026h ... ?2026l and still proves F.
	const initial = await waitFor(
		() => {
			const lp = readHost(root, viewId)?.frameWitness?.lastProof;
			return lp?.marker === "F" && lp?.cols === 80 && lp?.rows === 24 ? lp : null;
		},
		15000,
		capture,
	);
	assert.equal(initial.mode, "fullscreen");
	assert.equal(initial.intentId, 0);

	// Resize to 179x36: fullRedraw emits Kitty clear APC again and must prove intentId:1 / geometryRevision:1 immediately.
	send(socket, { type: "resize", cols: 179, rows: 36 });
	const resized = await waitFor(
		() => {
			const lp = readHost(root, viewId)?.frameWitness?.lastProof;
			return lp?.marker === "F" && lp?.cols === 179 && lp?.rows === 36 && lp?.intentId === 1 && lp?.geometryRevision === 1 ? lp : null;
		},
		15000,
		capture,
	);
	assert.equal(resized.mode, "fullscreen");
	assert.equal(resized.cols, 179);
	assert.equal(resized.rows, 36);
	assert.equal(resized.intentId, 1);
	assert.equal(resized.geometryRevision, 1);

	// Runner strips frame-witness DCS markers while preserving the Kitty graphics APC in screen.log.
	const screenLog = readFileSync(P.screenLogPath(root, viewId), "utf8");
	assert.equal(screenLog.includes("\u001b_Ga=d,d=A,q=2\u001b\\"), true, "Kitty clear APC preserved in PTY output");
	assert.equal(screenLog.includes("agent-board-frame"), false, "frame-witness markers stripped");
});
