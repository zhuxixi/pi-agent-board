import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
	ATTACH_LOCAL_HARD_TIMEOUT_MS,
	ATTACH_LOCAL_NON_SYNC_SETTLE_MS,
	decideLocalSyncAttachReadiness,
	isFrameWitnessEnabled,
} from "../src/core/pty-attach-render.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCENARIO = resolve(REPO_ROOT, "test-support/pty-attach-local-sync-scenario.ts");
const INDEX_ENTRY = resolve(REPO_ROOT, "src/index.ts");

function runScenario(name) {
	const run = spawnSync(process.execPath, ["--experimental-transform-types", SCENARIO, name], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		timeout: 60_000,
	});
	const line = (run.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
	const parsed = line ? JSON.parse(line) : null;
	assert.equal(run.status, 0, `${name} failed: ${run.stderr}\n${JSON.stringify(parsed, null, 2)}`);
	assert.equal(parsed?.ok, true, `${name} returned not ok: ${JSON.stringify(parsed, null, 2)}`);
	return parsed.result;
}

// ---------------------------------------------------------------------------
// A1: Default opt-out + explicit AGENT_BOARD_ENABLE_FRAME_WITNESS=1 opt-in
// ---------------------------------------------------------------------------

test("A1: isFrameWitnessEnabled defaults to false and enables only on explicit '1'", () => {
	assert.equal(ATTACH_LOCAL_HARD_TIMEOUT_MS, 600);
	assert.equal(ATTACH_LOCAL_NON_SYNC_SETTLE_MS, 120);
	assert.equal(isFrameWitnessEnabled(undefined), false);
	assert.equal(isFrameWitnessEnabled(null), false);
	assert.equal(isFrameWitnessEnabled({}), false);
	assert.equal(isFrameWitnessEnabled({ AGENT_BOARD_ENABLE_FRAME_WITNESS: "" }), false);
	assert.equal(isFrameWitnessEnabled({ AGENT_BOARD_ENABLE_FRAME_WITNESS: "0" }), false);
	assert.equal(isFrameWitnessEnabled({ AGENT_BOARD_ENABLE_FRAME_WITNESS: "true" }), false);
	assert.equal(isFrameWitnessEnabled({ AGENT_BOARD_ENABLE_FRAME_WITNESS: "1" }), true);
});

test("A1: src/index.ts skips hosted frame-witness by default and mounts it only under AGENT_BOARD_ENABLE_FRAME_WITNESS=1", () => {
	const probeScript = `
		import { existsSync, mkdtempSync, rmSync } from "node:fs";
		import { registerHooks } from "node:module";
		import { createServer } from "node:net";
		import { tmpdir } from "node:os";
		import { join } from "node:path";
		import { fileURLToPath } from "node:url";
		registerHooks({
			resolve(specifier, context, nextResolve) {
				try {
					return nextResolve(specifier, context);
				} catch (err) {
					if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
						const tsSpec = specifier.slice(0, -3) + ".ts";
						const candidate = new URL(tsSpec, context.parentURL);
						if (existsSync(fileURLToPath(candidate))) return nextResolve(tsSpec, context);
					}
					throw err;
				}
			},
		});
		const dir = mkdtempSync(join(tmpdir(), "pi376-index-probe-"));
		const sockPath = join(dir, "control.sock");
		process.env.AGENT_BOARD_CONTROL_SOCKET = sockPath;
		const receivedHellos = [];
		const server = createServer((socket) => {
			let buf = "";
			socket.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const lines = buf.split("\\n");
				buf = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					const msg = JSON.parse(line);
					if (msg.type === "hello" && msg.clientId === "frame-reporter") {
						receivedHellos.push(msg);
						socket.write(JSON.stringify({
							type: "frame_witness_enable",
							protocol: 1,
							token: "tok376_0123456789abcdef0123",
							sessionEpoch: msg.frameWitness?.sessionEpoch ?? 1,
							intentId: 0,
							geometryRevision: 0,
						}) + "\\n");
					}
				}
			});
		});
		await new Promise((resolveListen) => server.listen(sockPath, resolveListen));
		try {
			const { default: piAgentBoard } = await import(${JSON.stringify(INDEX_ENTRY)});
			const handlers = new Map();
			const widgets = [];
			const origWrite = () => {};
			class FakeTerminal {
				get columns() { return 120; }
				get rows() { return 36; }
				start() {}
				stop() {}
				hideCursor() {}
				showCursor() {}
			}
			FakeTerminal.prototype.write = origWrite;
			const terminal = new FakeTerminal();
			const tui = {
				mode: "fullscreen",
				terminal,
				getFocusedComponent: () => ({}),
				hasOverlay: () => false,
				requestRender() {},
			};
			const pi = {
				registerCommand() {},
				registerFlag() {},
				getFlag: () => false,
				getThinkingLevel: () => "off",
				on(event, fn) {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
				},
			};
			const ctx = {
				hasUI: true,
				ui: {
					theme: { fg: (_c, t) => t, bold: (t) => t },
					setStatus() {},
					setWidget(id, factory, opts) {
						widgets.push({ id, opts });
						if (typeof factory === "function") factory(tui, {});
					},
				},
				sessionManager: { getSessionFile: () => "/tmp/s.jsonl" },
			};
			piAgentBoard(pi);
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({ reason: "startup" }, ctx);
			}
			// Give any opt-in witness socket handshake time to complete.
			const deadline = Date.now() + (process.env.AGENT_BOARD_ENABLE_FRAME_WITNESS === "1" ? 2000 : 120);
			while (Date.now() < deadline) {
				if (process.env.AGENT_BOARD_ENABLE_FRAME_WITNESS === "1" && widgets.length > 0) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			// Simulate Pi 1.11 Editor.render() reading terminal.rows alone.
			const rowsAfter = terminal.rows;
			const colsDescriptor = Object.getOwnPropertyDescriptor(terminal, "columns");
			const rowsDescriptor = Object.getOwnPropertyDescriptor(terminal, "rows");
			for (const fn of handlers.get("session_shutdown") ?? []) {
				await fn({}, ctx);
			}
			console.log(JSON.stringify({
				helloCount: receivedHellos.length,
				widgetIds: widgets.map((w) => w.id),
				rowsAfter,
				columnsPatched: typeof colsDescriptor?.get === "function",
				rowsPatched: typeof rowsDescriptor?.get === "function",
			}));
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	`;
	const runProbe = (enableFlag) => {
		const env = { ...process.env, AGENT_BOARD_CHILD: "1", AGENT_BOARD_VIEW_ID: "probe-view-376" };
		if (enableFlag === undefined) delete env.AGENT_BOARD_ENABLE_FRAME_WITNESS;
		else env.AGENT_BOARD_ENABLE_FRAME_WITNESS = enableFlag;
		const run = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", probeScript], {
			cwd: REPO_ROOT,
			env,
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(run.status, 0, `probe failed: ${run.stderr}`);
		const line = (run.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
		return JSON.parse(line);
	};

	const defaultOut = runProbe(undefined);
	assert.equal(defaultOut.helloCount, 0, "default production hosted child must not connect a frame-reporter");
	assert.deepEqual(defaultOut.widgetIds, [], "default production hosted child must register no frame-witness widget");
	assert.equal(defaultOut.columnsPatched, false, "terminal.columns must not be monkey-patched by default");
	assert.equal(defaultOut.rowsPatched, false, "terminal.rows must not be monkey-patched by default");
	assert.equal(defaultOut.rowsAfter, 36);

	const optInOut = runProbe("1");
	assert.equal(optInOut.helloCount, 1, "AGENT_BOARD_ENABLE_FRAME_WITNESS=1 still connects the opt-in frame-reporter");
	assert.equal(optInOut.widgetIds.length, 1, "AGENT_BOARD_ENABLE_FRAME_WITNESS=1 still mounts the opt-in witness widget");
	assert.equal(optInOut.columnsPatched, true, "opt-in witness patches terminal.columns");
	assert.equal(optInOut.rowsPatched, true, "opt-in witness patches terminal.rows");
});

// ---------------------------------------------------------------------------
// A2: Pure decideLocalSyncAttachReadiness priority matrix
// ---------------------------------------------------------------------------

test("A2: decideLocalSyncAttachReadiness enforces full priority contract and unconditional hard-timeout invariant", () => {
	const base = {
		closed: false,
		mode: "protocol",
		baselineState: "valid-content",
		localParseComplete: true,
		openSyncBlock: false,
		hasContent: true,
		resizePending: false,
		liveSyncClosed: false,
		liveNonSyncSettled: false,
		externalOutputActive: false,
		hardTimeoutElapsed: false,
	};

	// Priorities 1-7: invalid/closed/legacy/undecided/baseline/parse/content gates.
	assert.deepEqual(decideLocalSyncAttachReadiness(null), { action: "wait", reason: "state-missing" });
	assert.deepEqual(decideLocalSyncAttachReadiness(undefined), { action: "wait", reason: "state-missing" });
	assert.deepEqual(decideLocalSyncAttachReadiness([]), { action: "wait", reason: "state-missing" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, closed: true }), { action: "closed", reason: "closed" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, mode: "legacy" }), { action: "legacy", reason: "legacy-mode" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, mode: "undecided" }), { action: "wait", reason: "mode-undecided" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, mode: undefined }), { action: "wait", reason: "mode-unknown" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, baselineState: "unverified" }), { action: "wait", reason: "local-awaiting-baseline" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, baselineState: "hydrating" }), { action: "wait", reason: "local-hydrating" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, localParseComplete: false }), { action: "wait", reason: "local-parse-incomplete" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, baselineState: "valid-empty", hasContent: false, hardTimeoutElapsed: true }), {
		action: "wait",
		reason: "local-awaiting-first-frame",
	});

	// Priority 8 (hard invariant): overrides openSyncBlock and resizePending once content exists.
	assert.deepEqual(
		decideLocalSyncAttachReadiness({
			...base,
			openSyncBlock: true,
			resizePending: true,
			hardTimeoutElapsed: true,
		}),
		{ action: "publish", reason: "local-hard-timeout" },
	);

	// Priority 9: openSyncBlock holds before hard timeout.
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, openSyncBlock: true }), { action: "wait", reason: "local-sync-open" });

	// Priority 10: same-size non-empty baseline publishes immediately.
	assert.deepEqual(decideLocalSyncAttachReadiness(base), { action: "publish", reason: "local-snapshot-ready" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, externalOutputActive: true }), { action: "publish", reason: "external-output" });

	// Priorities 11-13: cross-size / empty baseline waits for live ?2026l or quiet settle.
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, resizePending: true }), { action: "wait", reason: "local-awaiting-resize-frame" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, baselineState: "valid-empty" }), { action: "wait", reason: "local-awaiting-first-frame" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, resizePending: true, liveSyncClosed: true }), { action: "publish", reason: "local-sync-ready" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, baselineState: "valid-empty", liveSyncClosed: true }), { action: "publish", reason: "local-sync-ready" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, resizePending: true, liveNonSyncSettled: true }), { action: "publish", reason: "local-quiet-settle" });
	assert.deepEqual(decideLocalSyncAttachReadiness({ ...base, resizePending: true, liveNonSyncSettled: true, externalOutputActive: true }), {
		action: "publish",
		reason: "external-output",
	});
});

// ---------------------------------------------------------------------------
// A3-A6: Component-level virtual-clock regressions
// ---------------------------------------------------------------------------

test("A3: same-size snapshot opens immediately and cross-height 120x36->170x32 idle attach settles on first live ?2026l while ignoring stale witness", () => {
	const same = runScenario("same-size-instant");
	assert.equal(same.attaching, false);
	assert.equal(same.readyReason, "local-snapshot-ready");
	assert.equal(same.settledAt, 0);
	assert.equal(same.rendered, true);
	assert.equal(same.waitExpiredCount, 0);
	assert.equal(same.pendingTimers, 0);

	const cross = runScenario("cross-height-idle-120x36-to-170x32");
	assert.equal(cross.afterHydrate.attaching, true, "old-size snapshot wrapper ?2026l must not prematurely settle cross-height resize");
	assert.equal(cross.afterHydrate.notReadyReason, "local-awaiting-resize-frame");
	assert.equal(cross.afterHydrate.frameWitnessAvailable, false, "production client ignores stale status.frameWitness.enabled=true");
	assert.equal(cross.afterHydrate.witnessLatched, false);
	assert.deepEqual(cross.afterHydrate.resyncs, [], "production client must not trigger witness proof resyncs");
	assert.equal(cross.afterHydrate.resizeSent, 1);
	assert.equal(cross.attaching, false);
	assert.equal(cross.readyReason, "local-sync-ready");
	assert.equal(cross.settledAt, 80);
	assert.equal(cross.rendered, true);
	assert.equal(cross.termCols, 170);
	assert.equal(cross.termRows, 32);
	assert.equal(cross.waitExpiredCount, 0);
	assert.equal(cross.pendingTimers, 0);
});

test("A4: streaming sessions settle on first live ?2026l or 600ms hard cap instead of 2500ms", () => {
	const r = runScenario("streaming-sync-and-non-sync");
	assert.equal(r.syncResult.attaching, false);
	assert.equal(r.syncResult.readyReason, "local-sync-ready");
	assert.equal(r.syncResult.settledAt, 40);
	assert.equal(r.plainResult.attaching, false);
	assert.equal(r.plainResult.readyReason, "local-hard-timeout");
	assert.equal(r.plainResult.settledAt, ATTACH_LOCAL_HARD_TIMEOUT_MS);
});

test("A5: silent resize, unclosed ?2026h, external editors, quiet non-sync settle, and pre-sync timer cancel", () => {
	const silent = runScenario("cross-height-silent-hard-timeout");
	assert.equal(silent.at599.attaching, true);
	assert.equal(silent.at599.notReadyReason, "local-awaiting-resize-frame");
	assert.equal(silent.attaching, false);
	assert.equal(silent.readyReason, "local-hard-timeout");
	assert.equal(silent.settledAt, ATTACH_LOCAL_HARD_TIMEOUT_MS);
	assert.equal(silent.rendered, true);
	assert.equal(silent.pendingTimers, 0);

	const unclosed = runScenario("cross-height-unclosed-sync-hard-timeout");
	assert.equal(unclosed.at599.attaching, true);
	assert.equal(unclosed.at599.notReadyReason, "local-sync-open");
	assert.equal(unclosed.attaching, false);
	assert.equal(unclosed.readyReason, "local-hard-timeout");
	assert.equal(unclosed.settledAt, ATTACH_LOCAL_HARD_TIMEOUT_MS);
	assert.equal(unclosed.rendered, true);
	assert.equal(unclosed.pendingTimers, 0);

	const ext = runScenario("external-editor-and-quiet-settle");
	assert.equal(ext.extSameSize.attaching, false);
	assert.equal(ext.extSameSize.readyReason, "external-output");
	assert.equal(ext.extSameSize.settledAt, 0);
	assert.equal(ext.extSameSize.rendered, true);

	assert.equal(ext.quietCross.before, true);
	assert.equal(ext.quietCross.attaching, false);
	assert.equal(ext.quietCross.readyReason, "local-quiet-settle");
	assert.equal(ext.quietCross.settledAt, 50 + ATTACH_LOCAL_NON_SYNC_SETTLE_MS);

	assert.equal(ext.preSyncCancel.at200.attaching, true, "?2026h cancels prior non-sync quiet timer so mid-frame never reveals");
	assert.equal(ext.preSyncCancel.at200.notReadyReason, "local-sync-open");
	assert.equal(ext.preSyncCancel.attaching, false);
	assert.equal(ext.preSyncCancel.readyReason, "local-sync-ready");
	assert.equal(ext.preSyncCancel.settledAt, 220);
});

test("A6: empty cold-start past cap, empty-string frame, late snapshot_begin, mid-write resize, reconnect, and dispose cleanup", () => {
	const cold = runScenario("cold-empty-and-empty-string-and-late-begin");
	assert.equal(cold.emptyPastCap.poisonBefore, true);
	assert.equal(cold.emptyPastCap.at600.attaching, true, "empty baseline with zero live output stays on Loading past 600ms");
	assert.equal(cold.emptyPastCap.attaching, false);
	assert.equal(cold.emptyPastCap.readyReason, "local-hard-timeout");
	assert.equal(cold.emptyPastCap.settledAt, 1500);
	assert.equal(cold.emptyPastCap.hasLive, true);
	assert.equal(cold.emptyPastCap.hasPoison, false);

	assert.equal(cold.emptyStrResult.attaching, false);
	assert.equal(cold.emptyStrResult.localHydrationState, "complete");
	assert.equal(cold.emptyStrResult.readyReason, "local-snapshot-ready");

	assert.equal(cold.lateResult.beforeSnapshot.attaching, true);
	assert.equal(cold.lateResult.beforeSnapshot.mode, "undecided");
	assert.equal(cold.lateResult.attaching, false);
	assert.equal(cold.lateResult.readyReason, "local-hard-timeout");
	assert.equal(cold.lateResult.settledAt, 700);
	assert.equal(cold.lateResult.rendered, true);
	assert.equal(cold.lateResult.waitExpiredCount, 0, "default local-sync path must not emit spurious attach_wait_expired while undecided");
	assert.equal(cold.lateResult.budgetElapsed, false);

	const edge = runScenario("mid-write-resize-and-reconnect-and-dispose");
	assert.equal(edge.hydrateResize.afterHydrate.localHydrationState, "complete");
	assert.equal(edge.hydrateResize.afterHydrate.attaching, true);
	assert.equal(edge.hydrateResize.afterHydrate.termCols, 110);
	assert.equal(edge.hydrateResize.afterHydrate.termRows, 28);
	assert.equal(edge.hydrateResize.attaching, false);
	assert.equal(edge.hydrateResize.readyReason, "local-sync-ready");

	assert.equal(edge.liveResize.afterWrite.localLiveOutputParsed, true);
	assert.equal(edge.liveResize.afterWrite.receivedOutput, true);
	assert.equal(edge.liveResize.attaching, false);
	assert.equal(edge.liveResize.readyReason, "local-quiet-settle");

	assert.equal(edge.reconnectSameGen.attaching, false);
	assert.equal(edge.reconnectSameGen.readyReason, "local-hard-timeout");
	assert.equal(edge.reconnectSameGen.settledAt, ATTACH_LOCAL_HARD_TIMEOUT_MS);

	assert.equal(edge.midHydrateReconnect.afterHydrate.localHydrationState, "complete");
	assert.equal(edge.midHydrateReconnect.afterHydrate.attaching, true, "snapshot wrapper ?2026l stays suppressed across mid-hydration reconnect");
	assert.equal(edge.midHydrateReconnect.afterHydrate.termCols, 170);
	assert.equal(edge.midHydrateReconnect.afterHydrate.termRows, 32);
	assert.equal(edge.midHydrateReconnect.attaching, false);
	assert.equal(edge.midHydrateReconnect.readyReason, "local-hard-timeout");
	assert.equal(edge.midHydrateReconnect.settledAt, ATTACH_LOCAL_HARD_TIMEOUT_MS);
	assert.equal(edge.midHydrateReconnect.rendered, true);

	assert.equal(edge.midLiveReconnect.afterWrite.localLiveOutputParsed, true);
	assert.equal(edge.midLiveReconnect.afterWrite.receivedOutput, true);
	assert.equal(edge.midLiveReconnect.attaching, false);
	assert.equal(edge.midLiveReconnect.readyReason, "local-quiet-settle");
	assert.equal(edge.midLiveReconnect.rendered, true);

	assert.equal(edge.reconnectEpochReset.afterReset.baselineState, "unverified");
	assert.equal(edge.reconnectEpochReset.afterReset.resizePending, false);
	assert.equal(edge.reconnectEpochReset.attaching, false);
	assert.equal(edge.reconnectEpochReset.readyReason, "local-snapshot-ready");

	assert.ok(edge.disposeClean.timersBeforeDispose >= 1);
	assert.equal(edge.disposeClean.timersAfterDispose, 0);
	assert.equal(edge.disposeClean.attaching, true);
});
