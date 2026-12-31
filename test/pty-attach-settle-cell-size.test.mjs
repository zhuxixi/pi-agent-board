import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../test-support/attach-settle-cell-size-smoke.ts", import.meta.url));

test("attach settle cell-size delivery: readiness gate, default skip, epochReset, disconnect, close, kill switches", () => {
	const out = JSON.parse(execFileSync(process.execPath, ["--experimental-transform-types", script], {
		encoding: "utf-8",
		timeout: 20000,
	}));

	// 1. Non-default cell size delivers once and emits no raw CSI 16 t query.
	assert.deepEqual(out.resolvedReady.sent, ["\x1b[6;47;17t"]);
	assert.deepEqual(out.resolvedReady.writes, []);
	assert.equal(out.resolvedReady.diagnostics[0].level, "info");
	assert.equal(out.resolvedReady.diagnostics[0].details.outcome, "reported");
	assert.equal(out.resolvedReady.diagnostics[0].details.widthPx, 17);
	assert.equal(out.resolvedReady.diagnostics[0].details.heightPx, 47);
	assert.equal(out.resolvedReady.diagnostics[0].details.report, "47;17");

	// 2. Hardcoded fallback 9x18 skips injection.
	assert.deepEqual(out.defaultSkipped.sent, []);
	assert.equal(out.defaultSkipped.diagnostics[0].level, "info");
	assert.equal(out.defaultSkipped.diagnostics[0].details.outcome, "default_skipped");

	// 3. Raw-mode readiness gate holds until a complete live 2004h arrives.
	assert.deepEqual(out.beforeLiveReady.sent, []);
	assert.deepEqual(out.beforeLiveReady.diagnostics, [], "deferred report must not claim delivery early");
	assert.deepEqual(out.afterPartialEnable.sent, []);
	assert.deepEqual(out.afterLiveReady.sent, ["\x1b[6;47;17t"]);
	assert.equal(out.afterLiveReady.diagnostics[0].details.outcome, "reported");
	assert.deepEqual(out.afterExtraOutput.sent, ["\x1b[6;47;17t"], "pending cell-size report flushes once only");

	// 4. Child restart (epochReset) re-queues and delivers once restarted child enters raw mode.
	assert.deepEqual(out.afterEpochResetBeforeReady.sent, ["\x1b[6;47;17t"]);
	assert.deepEqual(out.afterEpochResetReady.sent, ["\x1b[6;47;17t", "\x1b[6;47;17t"]);
	assert.equal(out.afterEpochResetReady.diagnostics.length, 2);

	// 5. Disconnected settle logs warn diagnostic, retains report, and delivers once reconnected + ready.
	assert.deepEqual(out.disconnectedBeforeReconnect.sent, []);
	assert.equal(out.disconnectedBeforeReconnect.diagnostics[0].level, "warn");
	assert.equal(out.disconnectedBeforeReconnect.diagnostics[0].details.outcome, "dropped_disconnected");
	assert.deepEqual(out.disconnectedAfterReconnect.sent, ["\x1b[6;47;17t"]);
	assert.equal(out.disconnectedAfterReconnect.diagnostics.at(-1).level, "info");
	assert.equal(out.disconnectedAfterReconnect.diagnostics.at(-1).details.outcome, "reported");
	assert.deepEqual(out.disconnectedAfterExtraOutput.sent, ["\x1b[6;47;17t"], "reconnected delivery flushes once only");

	// 6. Teardown discards pending report.
	assert.deepEqual(out.closed.sent, []);

	// 7 & 8. Kill switches suppress injection.
	assert.deepEqual(out.killQueries.sent, []);
	assert.equal(out.killQueries.diagnostics[0].level, "info");
	assert.equal(out.killQueries.diagnostics[0].details.outcome, "suppressed");
	assert.deepEqual(out.killImages.sent, []);
	assert.equal(out.killImages.diagnostics[0].level, "info");
	assert.equal(out.killImages.diagnostics[0].details.outcome, "suppressed");

	// 9. Reader exception degrades safely.
	assert.deepEqual(out.readerError.sent, []);
	assert.equal(out.readerError.diagnostics[0].level, "warn");
	assert.equal(out.readerError.diagnostics[0].details.outcome, "error");
});
