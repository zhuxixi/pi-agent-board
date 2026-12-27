// Component-level fallback-path scenarios (issue #91 phase 4, task 3 fix wave).
// Drives the REAL PtyAttachComponent against a scripted fake runner socket
// (line-delimited JSON, same wire shapes as runner/pty-runner.mjs) to pin the
// three review findings:
//   mismatch      (F1) fast frame_version_mismatch during the probe window →
//                 the legacy jiggle chain MUST still arm (a resize goes out).
//   downgrade     (F2) protocol→legacy downgrade AFTER the attach settle →
//                 the jiggle chain MUST re-arm (a resize goes out); the old
//                 `attaching &&` gate left it stopped forever post-settle.
//   restart-empty (F3) reconnect to a restarted runner answering an empty
//                 baseline → the dead session's frame MUST be wiped from the
//                 local buffer (term.reset), no banner to hide behind.
//   cold-empty-ghost (final-review F1) INITIAL attach answering an empty
//                 baseline → the constructor's screen.log warm-start (a poison
//                 marker written BEFORE construction) must be wiped too: the
//                 stale-frame reset cannot be gated on !attaching, or the dead
//                 session's tail renders in protocol mode once the banner lifts.
//   delayed-snapshot-d2 (issue #267, 20B D2 shape) delayed (>100ms)
//                 snapshot_begin with a pre-subscribe legacy-broadcast F0 →
//                 undecided phase must emit zero resizes so row 0 of the
//                 alternate-screen buffer is never truncated by a shrink pulse.
//   delayed-snapshot-witness-idle (issue #267, S-then-idle shape) delayed
//                 (>100ms) same-size witness-enabled S-then-idle attach →
//                 zero resizes, geometryRevision===0, resizeIntentRequired===false,
//                 and committed-degraded settle at the 250ms recovery budget.
//   probe-timeout-legacy (issue #267) undecided phase emits zero resizes past
//                 100ms, probe timeout (undecided→legacy) immediately arms the
//                 legacy jiggle, and reconnect in legacy mode re-arms it.
// Run via `node --experimental-transform-types`; SCENARIO_MODE selects the
// scenario; emits ONE JSON result line on stdout.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerminalModel, feedOutput, resizeTerminalModel, whenIdle } from "../src/core/terminal-model.mjs";
import { captureTerminalSnapshot, synthesizeFullRedrawFrame } from "../src/core/terminal-snapshot.mjs";
import { PtyAttachComponent } from "../src/ui/pty-attach.ts";

const mode = process.env.SCENARIO_MODE ?? "mismatch";
const root = mkdtempSync(join(tmpdir(), `agentview-fallback-${mode}-`));
const socketPath = join(root, "runner.sock");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function createVirtualClock(startAt = 0) {
	let nowMs = startAt;
	let order = 0;
	let nextId = 1;
	const queue: Array<{ id: number; order: number; due: number; fn: () => void }> = [];
	const idOf = (handle: unknown): number => (typeof handle === "number" ? handle : -1);
	return {
		now: () => nowMs,
		schedule(fn: () => void, ms: number) {
			const entry = { id: nextId++, order: order++, due: nowMs + Math.max(0, ms), fn };
			queue.push(entry);
			queue.sort((a, b) => a.due - b.due || a.order - b.order);
			return entry.id;
		},
		clear(handle: unknown) {
			const index = queue.findIndex((entry) => entry.id === idOf(handle));
			if (index >= 0) queue.splice(index, 1);
		},
		advance(ms: number): number {
			const target = nowMs + Math.max(0, ms);
			for (;;) {
				const entry = queue[0];
				if (entry === undefined || entry.due > target) break;
				queue.shift();
				nowMs = entry.due;
				entry.fn();
			}
			nowMs = target;
			return nowMs;
		},
	};
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
	const start = Date.now();
	while (Date.now() < start + timeoutMs) {
		if (predicate()) return true;
		await sleep(20);
	}
	return false;
}

function bufferText(term: any): string {
	const b = term.buffer.active;
	const lines: string[] = [];
	for (let y = 0; y < b.length; y++) {
		const line = b.getLine(y);
		if (!line) continue;
		let s = "";
		for (let x = 0; x < 200; x++) s += line.getCell(x)?.getChars() ?? "";
		lines.push(s);
	}
	return lines.join("\n");
}

const result: Record<string, unknown> = { ok: false, mode, error: null };
const openConns: any[] = [];
const resizeSizes: Array<{ cols: number; rows: number }> = [];
// Scenario-scope subscribe counter: reconnects arrive on a NEW connection, so
// per-connection state would misread the second subscribe as another first.
let subscribeCount = 0;
// cold-empty-ghost determinism gate: the fake runner holds the empty-baseline
// answer until the scenario body has OBSERVED the constructor's screen.log
// warm-start in the buffer, so both variants (gated reset = bug, unconditional
// reset = fix) run the identical ordering: poison lands → snapshot answer →
// settle. No reliance on replay/parse timing.
let allowGhostAnswer = false;
// Issue #267 D2 shape: canonical runner terminal model holding an alternate-screen
// F0 frame with the seed header on row 0 and cursor parked on the bottom row (21).
const D2_ROW0_HEADER = "gen-1 F0 HEADER controlled generation surface";
const D2_F0_FRAME = `\x1b[?1049h\x1b[?2026h\x1b[2J\x1b[1;1H${D2_ROW0_HEADER}\x1b[22;1Hgen-1 F0 INPUT > \x1b[?2026l`;
const d2Model = mode === "delayed-snapshot-d2" ? createTerminalModel({ cols: 80, rows: 22 }) : null;
if (d2Model) {
	feedOutput(d2Model, D2_F0_FRAME);
	await whenIdle(d2Model);
}
// Issue #267 S-then-idle shape: tracks runner PTY geometry mutated by incoming resizes.
const witnessModelSize = { cols: 80, rows: 24 };
const server = createServer((socket) => {
	openConns.push(socket);
	let buffer = "";
	const send = (msg: Record<string, unknown>) => {
		try { socket.write(JSON.stringify(msg) + "\n"); } catch { /* client went away */ }
	};
	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			let msg: any;
			try { msg = JSON.parse(line); } catch { continue; }
			result.lastReceived = msg.type;
			if (msg.type === "resize") {
				result.resizes = ((result.resizes as number) ?? 0) + 1;
				if (typeof msg.cols === "number" && typeof msg.rows === "number") {
					resizeSizes.push({ cols: msg.cols, rows: msg.rows });
					if (d2Model) resizeTerminalModel(d2Model, msg.cols, msg.rows);
					if (mode === "delayed-snapshot-witness-idle") {
						witnessModelSize.cols = msg.cols;
						witnessModelSize.rows = msg.rows;
					}
				}
			}
			if (msg.type === "hello") {
				if (mode === "delayed-snapshot-d2" || mode === "probe-timeout-legacy") {
					send({ type: "hello", generation: "gen-1" });
				} else if (mode === "delayed-snapshot-witness-idle") {
					send({ type: "hello", generation: "gen-1", status: { frameWitness: { enabled: true } } });
				}
			}
			if (msg.type === "subscribe_terminal") {
				subscribeCount += 1;
				result.subscribeCount = subscribeCount;
				result.reconnectSinceSeq = typeof msg.sinceSeq === "number" ? msg.sinceSeq : undefined;
				if (mode === "mismatch") {
					send({ type: "error", code: "frame_version_mismatch", message: "frame version unsupported" });
				} else if (mode === "downgrade") {
					if (subscribeCount === 1) {
						// Valid empty baseline → live at lastSeq 0.
						send({ type: "snapshot_begin", snapshotSeq: 0, cols: 80, rows: 22, frameVersion: 1, empty: true });
						send({ type: "snapshot_end", nextSeq: 1 });
						send({ type: "output", seq: 1, data: "boot line\n" });
						send({ type: "output", seq: 2, data: "live line\n" });
					} else {
						// Answer every recovery subscribe with a deterministic failure:
						// snapshot_failed routes straight into resyncOrFail, so each
						// cycle burns one recovery attempt until the client exhausts
						// the budget and downgrades to legacy. (Stray seq outputs are
						// ignored while resyncing — they cannot drive the chain.)
						setTimeout(() => send({ type: "error", code: "snapshot_failed", message: "injected" }), 20);
					}
				} else if (mode === "restart-empty") {
					if (subscribeCount === 1) {
						send({ type: "snapshot_begin", snapshotSeq: 0, cols: 80, rows: 22, frameVersion: 1 });
						send({ type: "snapshot_frame", frameVersion: 1, data: "OLD-MARKER-XYZ dead frame\n" });
						send({ type: "snapshot_end", nextSeq: 1 });
						send({ type: "output", seq: 1, data: "live-one\n" });
					} else {
						// Reconnect to the "restarted" runner: fresh empty baseline
						// (no frame — the old child is gone).
						send({ type: "snapshot_begin", snapshotSeq: 0, cols: 80, rows: 22, frameVersion: 1, empty: true, resnapshot: true });
						send({ type: "snapshot_end", nextSeq: 1 });
					}
				} else if (mode === "cold-empty-ghost") {
					if (subscribeCount === 1) {
						// The common post-crash recovery attach: the runner is up but
						// the new child has not produced output yet → empty baseline,
						// no frame. Hold the answer until the warm-start poison has
						// landed (gate above), then answer; first live output follows
						// so the attach settle can finish and the banner lifts.
						void waitFor(() => allowGhostAnswer, 8000).then((armed) => {
							if (!armed) return;
							send({ type: "snapshot_begin", snapshotSeq: 0, cols: 80, rows: 22, frameVersion: 1, empty: true });
							send({ type: "snapshot_end", nextSeq: 1 });
							setTimeout(() => send({ type: "output", seq: 1, data: "fresh child line\n" }), 150);
						});
					}
				} else if (mode === "delayed-snapshot-d2" && subscribeCount === 1 && d2Model) {
					// Pre-subscribe legacy broadcast F0 arrives while the probe is
					// still undecided (>100ms), then snapshot_begin lands after it.
					// On the buggy 100ms undecided timer, resize(79,21) already
					// truncated row 0 on the alternate-screen model and F0's feed
					// restored 80x22 without row 0 before snapshot capture.
					setTimeout(() => {
						send({ type: "output", data: D2_F0_FRAME });
					}, 180);
					setTimeout(() => {
						void (async () => {
							const dto = await captureTerminalSnapshot(d2Model);
							const frame = await synthesizeFullRedrawFrame(dto);
							send({
								type: "snapshot_begin",
								snapshotSeq: dto.snapshotSeq,
								cols: dto.cols,
								rows: dto.rows,
								frameVersion: 1,
								generation: "gen-1",
							});
							send({ type: "snapshot_frame", frameVersion: 1, data: frame });
							send({
								type: "snapshot_end",
								nextSeq: dto.snapshotSeq + 1,
								scrollbackLines: dto.scrollback.length,
							});
						})();
					}, 260);
				} else if (mode === "delayed-snapshot-witness-idle" && subscribeCount === 1) {
					// Delayed (>100ms) snapshot_begin on a same-size witness-enabled
					// attach, followed immediately by a live S record and silence
					// (no F ever arrives). Sends snapshot + live S in one flush so
					// the S record is always present before the hydration write commits.
					setTimeout(() => {
						const payload = [
							{
								type: "snapshot_begin",
								snapshotSeq: 1,
								cols: witnessModelSize.cols,
								rows: witnessModelSize.rows,
								frameVersion: 1,
								generation: "gen-1",
							},
							{
								type: "snapshot_frame",
								frameVersion: 1,
								data: "\x1b[?1049h\x1b[?2026h\x1b[2J\x1b[1;1HIDLE-E2E VISIBLE LINE\x1b[?2026l",
							},
							{ type: "snapshot_end", nextSeq: 2 },
							{ type: "view_proof", record: { marker: "S", seq: 1, frameId: 1 } },
						]
							.map((entry) => JSON.stringify(entry))
							.join("\n") + "\n";
						try { socket.write(payload); } catch { /* client went away */ }
					}, 200);
				}
			}
		}
	});
});

try {
	await new Promise<void>((resolveWait, rejectWait) => {
		server.once("error", rejectWait);
		server.listen(socketPath, () => resolveWait());
	});

	const sent: string[] = [];
	const socketProto = Socket.prototype as any;
	const origWrite = socketProto.write;
	socketProto.write = function (data: any, ...rest: any[]) {
		if (typeof data === "string") sent.push(data);
		return origWrite.call(this, data, ...rest);
	};

	// cold-empty-ghost precondition: poison the screen.log BEFORE construction so
	// the constructor's warm-start replay loads the dead session's tail into the
	// local buffer — exactly what a real post-crash attach sees.
	const screenLogPath = join(root, "screen.log");
	if (mode === "cold-empty-ghost") {
		writeFileSync(screenLogPath, "POISON-GHOST-XYZ dead session tail\n");
	}

	const tuiRows = mode === "delayed-snapshot-witness-idle" ? 26 : 24;
	const tui = {
		terminal: { rows: tuiRows, cols: 80, columns: 80, write: () => {} },
		requestRender: () => {},
	};
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const virtualClock = mode === "delayed-snapshot-witness-idle" ? createVirtualClock(0) : null;
	const diagnostics: Array<{ code?: string; details?: Record<string, unknown> }> = [];
	const component = new PtyAttachComponent(
		tui as never,
		theme,
		{} as never,
		() => {},
		{
			socketPath,
			screenLogPath: join(root, "screen.log"),
			title: `fallback ${mode}`,
			...(mode === "delayed-snapshot-witness-idle" ? { useFrameWitness: true } : {}),
			...(virtualClock ? { clock: { now: virtualClock.now, schedule: virtualClock.schedule, clear: virtualClock.clear } } : {}),
			onDiagnostic: (event: any) => diagnostics.push(event),
		} as never,
	);

	// Pump renders so scheduleRender-driven paths progress like a real TUI.
	const pump = setInterval(() => { try { component.render(80); } catch { /* scenario teardown */ } }, 40);

	try {
		if (mode === "mismatch") {
			// F1: the mismatch lands ~instantly; without the fix the 100ms race
			// guard skips arming (mode already legacy) → no resize ever.
			await waitFor(() => (result.resizes as number) > 0, 3000);
			result.ok = (result.resizes as number) > 0;
		} else if (mode === "downgrade") {
			// Settle must finish FIRST (attaching=false) so the downgrade branch's
			// old `attaching &&` gate is provably the blocker under test.
			const settled = await waitFor(() => (component as any).attaching === false, 5000);
			const resizesBeforeStorm = (result.resizes as number) ?? 0;
			result.settled = settled;
			result.resizesBeforeStorm = resizesBeforeStorm;
			// Initiate the storm: the first seq gap (expected 3) starts the
			// recovery chain; every recovery subscribe is answered with another
			// gap (server-side) until the budget is exhausted.
			if (openConns[0]) { try { openConns[0].write(JSON.stringify({ type: "output", seq: 9, data: "gap-init\n" }) + "\n"); } catch {} }
			await waitFor(() => (result.resizes as number) > resizesBeforeStorm, 5000);
			result.ok = settled && (result.resizes as number) > resizesBeforeStorm;
		} else if (mode === "restart-empty") {
			// F3: dead session frame hydrates, settle finishes, runner "restarts",
			// reconnect answers an empty baseline → buffer must be wiped.
			const sawMarker = await waitFor(() => bufferText((component as any).term).includes("OLD-MARKER-XYZ"), 4000);
			const settled = await waitFor(() => (component as any).attaching === false, 5000);
			result.sawMarker = sawMarker;
			result.settled = settled;
			if (!sawMarker || !settled) throw new Error("preconditions failed: marker/settle");
			// Kill connection 1: the component must treat it as a disconnect,
			// schedule reconnect, and resume the SAME client instance.
			if (openConns[0]) { try { openConns[0].destroy(); } catch {} }
			const reconnected = await waitFor(() => (result.subscribeCount as number) >= 2, 4000);
			result.reconnected = reconnected;
			result.reconnectSinceSeq = (result as any).reconnectSinceSeq;
			const wiped = await waitFor(() => !bufferText((component as any).term).includes("OLD-MARKER-XYZ"), 3000);
			result.wiped = wiped;
			result.ok = reconnected && wiped;
		} else if (mode === "cold-empty-ghost") {
			// Final-review F1: initial attach + empty baseline must wipe the
			// screen.log warm-start, not just post-attach reconnects. Precondition
			// proves the poison actually entered the buffer via the constructor
			// replay; the assertion runs AFTER settle (banner lifted), where the
			// gated `&& !this.attaching` variant leaves the ghost rendering.
			const poisonInBuffer = await waitFor(() => bufferText((component as any).term).includes("POISON-GHOST-XYZ"), 4000);
			result.poisonInBuffer = poisonInBuffer;
			if (!poisonInBuffer) throw new Error("precondition failed: warm-start poison never entered the buffer");
			// Poison confirmed in the buffer → only now may the runner answer the
			// subscribe with the empty baseline and let the scenario play out.
			allowGhostAnswer = true;
			const settled = await waitFor(() => (component as any).attaching === false, 8000);
			result.settled = settled;
			// Protocol-mode discriminator: attach must have sent zero resizes.
			result.resizes = (result.resizes as number) ?? 0;
			const ghostRendered = bufferText((component as any).term).includes("POISON-GHOST-XYZ");
			result.ghostRendered = ghostRendered;
			result.ok = poisonInBuffer && settled && !ghostRendered && result.resizes === 0;
		} else if (mode === "delayed-snapshot-d2") {
			const c = component as any;
			const hydrated = await waitFor(
				() => c.attachMode === "protocol" && c.localHydrationState === "complete" && c.parserWritesInFlight === 0,
				5000,
			);
			const settled = await waitFor(() => c.attaching === false, 5000);
			const rendered = component.render(80);
			const renderedRow0 = stripAnsi(rendered[1] ?? "").trim();
			const bufferRow0 = (c.term.buffer.active.getLine(0)?.translateToString(true) ?? "").trim();
			result.hydrated = hydrated;
			result.settled = settled;
			result.attachMode = c.attachMode;
			result.resizes = (result.resizes as number) ?? 0;
			result.resizeSizes = resizeSizes;
			result.bufferRow0 = bufferRow0;
			result.renderedRow0 = renderedRow0;
			result.row0Preserved = bufferRow0.includes(D2_ROW0_HEADER) && renderedRow0.includes(D2_ROW0_HEADER);
			result.ok = hydrated && settled && result.resizes === 0 && result.row0Preserved === true;
		} else if (mode === "delayed-snapshot-witness-idle") {
			const c = component as any;
			const hydrated = await waitFor(
				() => c.attachMode === "protocol" && c.localHydrationState === "complete" && c.parserWritesInFlight === 0 && c.viewProofRecordCount >= 1,
				5000,
			);
			await sleep(20);
			virtualClock!.advance(249);
			const at249Attaching = c.attaching === true;
			const at249BudgetElapsed = c.budgetElapsed === true;
			virtualClock!.advance(1);
			const settledAt = c.attaching === false ? virtualClock!.now() : null;
			const rendered = component.render(80).join("\n");
			const settleDiag = diagnostics.filter((entry) => entry.code === "attach_settle_ready").at(-1)?.details ?? null;
			result.hydrated = hydrated;
			result.attachMode = c.attachMode;
			result.resizes = (result.resizes as number) ?? 0;
			result.resizeSizes = resizeSizes;
			result.geometryRevision = c.geometryRevision;
			result.resizeIntentRequired = c.resizeIntentRequired === true;
			result.at249Attaching = at249Attaching;
			result.at249BudgetElapsed = at249BudgetElapsed;
			result.attaching = c.attaching === true;
			result.settledAt = settledAt;
			result.readyReason = c.readyReason ?? null;
			result.notReadyReason = c.notReadyReason ?? null;
			result.budgetElapsed = c.budgetElapsed === true;
			result.deadlineState = c.deadlineState;
			result.latestViewProof = c.latestViewProof ? { status: c.latestViewProof.status, reason: c.latestViewProof.reason } : null;
			result.settleDiagnostic = settleDiag;
			result.showsContent = stripAnsi(rendered).includes("IDLE-E2E VISIBLE LINE");
			result.ok =
				hydrated &&
				result.resizes === 0 &&
				result.geometryRevision === 0 &&
				result.resizeIntentRequired === false &&
				at249Attaching &&
				!at249BudgetElapsed &&
				result.attaching === false &&
				settledAt === 250 &&
				result.readyReason === "committed-degraded" &&
				result.deadlineState === "pending" &&
				result.showsContent === true;
		} else if (mode === "probe-timeout-legacy") {
			const c = component as any;
			await waitFor(() => subscribeCount >= 1, 3000);
			await sleep(200);
			const modeBeforeTimeout = c.attachMode;
			const resizesWhileUndecided = (result.resizes as number) ?? 0;
			const fellBack = await waitFor(() => c.attachMode === "legacy" && ((result.resizes as number) ?? 0) >= 2, 5000);
			const resizesAfterFallback = (result.resizes as number) ?? 0;
			const resizeSizesAfterFallback = [...resizeSizes];
			// Disconnect after entering legacy mode and verify reconnecting while
			// already in legacy mode arms the jiggle on the replacement socket.
			if (openConns[0]) { try { openConns[0].destroy(); } catch {} }
			const reconnectedInLegacy = await waitFor(
				() => openConns.length >= 2 && ((result.resizes as number) ?? 0) >= resizesAfterFallback + 2,
				5000,
			);
			result.modeBeforeTimeout = modeBeforeTimeout;
			result.resizesWhileUndecided = resizesWhileUndecided;
			result.attachMode = c.attachMode;
			result.fellBack = fellBack;
			result.resizesAfterFallback = resizesAfterFallback;
			result.resizeSizesAfterFallback = resizeSizesAfterFallback;
			result.reconnectedInLegacy = reconnectedInLegacy;
			result.resizes = (result.resizes as number) ?? 0;
			result.ok =
				modeBeforeTimeout === "undecided" &&
				resizesWhileUndecided === 0 &&
				fellBack &&
				reconnectedInLegacy;
		}
	} finally {
		clearInterval(pump);
		try { component.dispose(); } catch {}
		socketProto.write = origWrite;
	}
} catch (err) {
	result.error = err instanceof Error ? err.message : String(err);
}

server.close();
await sleep(30);
try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); } catch {}
console.log(JSON.stringify(result));
