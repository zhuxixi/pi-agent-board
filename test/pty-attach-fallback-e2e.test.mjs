import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const SCENARIO = join(ROOT_DIR, "test-support", "pty-attach-fallback-scenario.ts");

function runScenario(mode) {
	const out = execFileSync(
		process.execPath,
		["--experimental-transform-types", SCENARIO],
		{ encoding: "utf8", timeout: 60_000, env: { ...process.env, SCENARIO_MODE: mode } },
	);
	return JSON.parse(out.trim().split("\n").filter(Boolean).pop());
}

// Task 3 fix wave (issue #91 phase 4 review): the three fallback-path findings,
// each pinned at the component level against a scripted fake runner socket.

test("F1: fast frame_version_mismatch fallback still arms the legacy jiggle (resize goes out)", () => {
	const r = runScenario("mismatch");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.subscribeCount, 1, "exactly one subscribe (mismatch consumes the probe)");
	assert.ok(r.resizes > 0, "legacy jiggle must arm after the early-decided fallback (resize observed)");
	assert.equal(r.ok, true);
});

test("F2: post-settle protocol→legacy downgrade re-arms the jiggle chain", () => {
	const r = runScenario("downgrade");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.settled, true, "precondition: attach settle finished before the recovery storm");
	assert.equal(r.resizesBeforeStorm, 0, "protocol phase sends zero resizes (mode discriminator)");
	assert.ok(r.resizes > r.resizesBeforeStorm, "downgrade after settle must re-arm the jiggle (resize observed)");
	assert.ok((r.subscribeCount ?? 0) > 1, "recovery storm drove at least one resubscribe");
	assert.equal(r.ok, true);
});

test("F3: reconnect to a restarted runner (empty baseline) wipes the dead session's frame", () => {
	const r = runScenario("restart-empty");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.sawMarker, true, "precondition: dead session frame hydrated into the local buffer");
	assert.equal(r.reconnected, true, "component must reconnect and resubscribe after the disconnect");
	assert.ok(Number.isInteger(r.reconnectSinceSeq), "protocol reconnect resumes via sinceSeq (no probe)");
	assert.equal(r.wiped, true, "empty baseline after reconnect must wipe the stale frame (term.reset)");
	assert.equal(r.ok, true);
});

test("F1 final review: initial attach + empty baseline wipes the screen.log warm-start (no cold-start ghost)", () => {
	const r = runScenario("cold-empty-ghost");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.poisonInBuffer, true, "precondition: constructor warm-start loaded the screen.log poison into the buffer");
	assert.equal(r.settled, true, "precondition: attach settled (banner lifted) after the first live output");
	assert.equal(r.resizes, 0, "protocol-mode discriminator: zero resizes");
	assert.equal(r.ghostRendered, false, "empty baseline during INITIAL attach must wipe the poison — the dead session's tail must never render after settle");
	assert.equal(r.ok, true);
});

// Issue #267 regression tests: the undecided phase must never emit a
// shrink-and-hold resize before the protocol probe resolves.

test("#267 (20B D2 shape): delayed (>100ms) snapshot_begin with pre-subscribe legacy-broadcast F0 sends zero resizes and preserves row 0", () => {
	const r = runScenario("delayed-snapshot-d2");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.attachMode, "protocol", "delayed snapshot_begin still resolves to protocol mode");
	assert.equal(r.hydrated, true, "snapshot hydrated");
	assert.equal(r.settled, true, "attach settled");
	assert.equal(r.resizes, 0, `undecided phase must emit zero resizes (got ${JSON.stringify(r.resizeSizes)})`);
	assert.deepEqual(r.resizeSizes, []);
	assert.equal(r.row0Preserved, true, `row 0 seed header must survive snapshot replace (bufferRow0=${JSON.stringify(r.bufferRow0)}, renderedRow0=${JSON.stringify(r.renderedRow0)})`);
	assert.equal(r.ok, true);
});

test("#267 (S-then-idle shape): delayed (>100ms) same-size witness-enabled attach keeps geometryRevision 0 and settles committed-degraded at 250ms budget", () => {
	const r = runScenario("delayed-snapshot-witness-idle");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.attachMode, "protocol");
	assert.equal(r.hydrated, true, "snapshot and live S record arrived");
	assert.equal(r.resizes, 0, `same-size attach must emit zero resizes (got ${JSON.stringify(r.resizeSizes)})`);
	assert.deepEqual(r.resizeSizes, []);
	assert.equal(r.geometryRevision, 0, "no spurious geometry revision from an undecided-phase jiggle");
	assert.equal(r.resizeIntentRequired, false, "no spurious resize intent");
	assert.equal(r.at249Attaching, true, "still attaching at 249ms before the recovery budget");
	assert.equal(r.at249BudgetElapsed, false);
	assert.equal(r.attaching, false, `must settle at the 250ms recovery budget (notReadyReason=${JSON.stringify(r.notReadyReason)})`);
	assert.equal(r.settledAt, 250, "settles at the exact 250ms recovery budget boundary");
	assert.equal(r.readyReason, "committed-degraded");
	assert.equal(r.budgetElapsed, true);
	assert.equal(r.deadlineState, "pending", "settled via 250ms budget, not the 2500ms hard cap");
	assert.deepEqual(r.latestViewProof, { status: "unknown", reason: "candidate-open" });
	assert.equal(r.showsContent, true, "revealed view renders the committed snapshot content");
	assert.equal(r.ok, true);
});

test("#267 (undecided→legacy & legacy reconnect): undecided emits zero resizes past 100ms, probe timeout arms jiggle immediately, and legacy reconnect re-arms", () => {
	const r = runScenario("probe-timeout-legacy");
	assert.equal(r.error, null, `scenario error: ${r.error}`);
	assert.equal(r.modeBeforeTimeout, "undecided");
	assert.equal(r.resizesWhileUndecided, 0, "must not emit jiggle resizes while attachMode is undecided");
	assert.equal(r.fellBack, true, "probe timeout transitions undecided→legacy and arms legacy jiggle");
	assert.equal(r.attachMode, "legacy");
	assert.deepEqual(r.resizeSizesAfterFallback.slice(0, 2), [{ cols: 80, rows: 22 }, { cols: 79, rows: 21 }]);
	assert.equal(r.reconnectedInLegacy, true, "connecting when already in legacy mode arms legacy jiggle");
	assert.equal(r.ok, true);
});
