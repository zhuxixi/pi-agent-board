// Issue #376: virtual-clock component harness for the default production
// local-sync attach readiness path (useFrameWitness === false).
// Run via `node --experimental-transform-types`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTACH_LOCAL_HARD_TIMEOUT_MS,
	ATTACH_LOCAL_NON_SYNC_SETTLE_MS,
	PtyAttachComponent,
} from "../src/ui/pty-attach.ts";
import { exitAfterStdout } from "./stdout-flush.mjs";

const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
const keybindings = {} as never;

interface VirtualClock {
	now(): number;
	schedule(fn: () => void, ms: number): number;
	clear(handle: unknown): void;
	advance(ms: number): number;
	pendingCount(): number;
}

function createVirtualClock(startAt = 0): VirtualClock {
	let nowMs = startAt;
	let order = 0;
	let nextId = 1;
	const queue: Array<{ id: number; order: number; due: number; fn: () => void }> = [];
	return {
		now: () => nowMs,
		schedule(fn: () => void, ms: number) {
			const entry = { id: nextId++, order: order++, due: nowMs + Math.max(0, ms), fn };
			queue.push(entry);
			queue.sort((a, b) => a.due - b.due || a.order - b.order);
			return entry.id;
		},
		clear(handle: unknown) {
			const id = typeof handle === "number" ? handle : -1;
			const idx = queue.findIndex((entry) => entry.id === id);
			if (idx >= 0) queue.splice(idx, 1);
		},
		advance(ms: number) {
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
		pendingCount: () => queue.length,
	};
}

interface HarnessOpts {
	cols?: number;
	rows?: number;
	screenLogContent?: string;
}

interface Harness {
	component: PtyAttachComponent;
	c: any;
	clock: VirtualClock;
	tuiTerminal: { cols: number; columns: number; rows: number; write: (d: string) => void };
	sent: Array<Record<string, unknown>>;
	diagnostics: Array<{ code?: string; details?: Record<string, unknown> }>;
	resyncs: string[];
	settledAt: () => number | null;
	renderText: () => string;
	drainParser: () => Promise<void>;
	connect: () => void;
	reconnect: () => void;
	sendLine: (msg: Record<string, unknown>) => void;
	resizeWindow: (cols: number, rows: number) => void;
	cleanup: () => void;
}

function createHarness(opts: HarnessOpts = {}): Harness {
	const clock = createVirtualClock(0);
	const tempDir = opts.screenLogContent !== undefined ? mkdtempSync(join(tmpdir(), "local-sync-")) : null;
	const screenLogPath = tempDir ? join(tempDir, "screen.log") : undefined;
	if (screenLogPath && opts.screenLogContent !== undefined) {
		writeFileSync(screenLogPath, opts.screenLogContent, "utf8");
	}
	const cols = opts.cols ?? 170;
	// Outer terminal rows = work area + 2 chrome lines (header + footer).
	const rows = opts.rows ?? 34;
	const tuiTerminal = { cols, columns: cols, rows, write: () => {} };
	const tui = { terminal: tuiTerminal, requestRender: () => {} };
	const diagnostics: Array<{ code?: string; details?: Record<string, unknown> }> = [];
	let settledAtMs: number | null = null;

	const component = new PtyAttachComponent(tui as never, theme, keybindings, () => {}, {
		socketPath: "/no/such/local-sync-socket",
		screenLogPath,
		title: "local-sync-test",
		clock: { now: clock.now, schedule: clock.schedule, clear: clock.clear },
		onDiagnostic: (event: any) => {
			diagnostics.push(event);
			if (event?.code === "attach_settle_ready" && settledAtMs === null) {
				settledAtMs = clock.now();
			}
		},
	});
	const c = component as any;
	const sent: Array<Record<string, unknown>> = [];
	const resyncs: string[] = [];

	c.send = (msg: Record<string, unknown>) => {
		sent.push(msg);
	};
	const originalRequestResync = c.attachClient.requestResync.bind(c.attachClient);
	c.attachClient.requestResync = (reason?: string) => {
		resyncs.push(reason ?? "requested");
		return originalRequestResync(reason);
	};

	const triggerConnect = (isReconnect: boolean) => {
		if (isReconnect) {
			c.captureRecoveryView();
			c.connected = false;
			c.attachClient.onDisconnect();
		}
		c.connected = true;
		c.everConnected = true;
		c.connectionToken += 1;
		c.hydrateOverflowResyncs = 0;
		c.commitOnOpenPending = false;
		if (c.commitGateDeadlineTimer !== null) {
			clock.clear(c.commitGateDeadlineTimer);
			c.commitGateDeadlineTimer = null;
		}
		c.commitGateDeadlineElapsed = false;
		c.committedView = null;
		c.clearLocalNonSyncSettleTimer();
		c.localLiveNonSyncSettled = false;
		c.latestViewProof = null;
		c.viewProofIdentity = null;
		c.viewProofTrailing.reset();
		c.currentWireGeneration = null;
		c.emptyResetPending = true;
		c.disconnectedAt = null;
		c.status = "attached";
		if (c.attachMode === "undecided") c.attachClient.start();
		else if (c.attachMode === "protocol") c.attachClient.reconnect(c.attachClient.getLastSeq());
		c.startAttachSettle();
	};

	return {
		component,
		c,
		clock,
		tuiTerminal,
		sent,
		diagnostics,
		resyncs,
		settledAt: () => settledAtMs,
		renderText: () => component.render(tuiTerminal.cols).join("\n"),
		drainParser: async () => {
			for (let i = 0; i < 6; i += 1) {
				await new Promise<void>((resolve) => c.term.write("", resolve));
				if (c.parserWritesInFlight === 0) break;
			}
		},
		connect: () => triggerConnect(false),
		reconnect: () => triggerConnect(true),
		sendLine: (msg: Record<string, unknown>) => {
			c.onSocketData(`${JSON.stringify(msg)}\n`);
		},
		resizeWindow: (newCols: number, newRows: number) => {
			tuiTerminal.cols = newCols;
			tuiTerminal.columns = newCols;
			tuiTerminal.rows = newRows;
			component.render(newCols);
		},
		cleanup: () => {
			component.dispose();
			if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		},
	};
}

function sendSnapshot(
	h: Harness,
	opts: {
		cols: number;
		rows: number;
		frame?: string;
		empty?: boolean;
		resnapshot?: boolean;
		generation?: string;
		externalOutputActive?: boolean;
		snapshotSeq?: number;
		nextSeq?: number;
		viewProof?: Record<string, unknown>;
		viewProofRecords?: Array<Record<string, unknown>>;
	},
): void {
	const seq = opts.snapshotSeq ?? 1;
	const nextSeq = opts.nextSeq ?? (opts.empty ? 1 : seq + 1);
	if (opts.resnapshot) h.sendLine({ type: "resnapshot_required" });
	h.sendLine({
		type: "snapshot_begin",
		snapshotSeq: seq,
		cols: opts.cols,
		rows: opts.rows,
		frameVersion: 1,
		generation: opts.generation ?? "gen-1",
		...(opts.empty ? { empty: true } : {}),
		...(typeof opts.externalOutputActive === "boolean" ? { externalOutputActive: opts.externalOutputActive } : {}),
	});
	if (typeof opts.frame === "string") {
		h.sendLine({ type: "snapshot_frame", frameVersion: 1, data: opts.frame });
	}
	for (const record of opts.viewProofRecords ?? []) {
		h.sendLine({ type: "view_proof", record });
	}
	h.sendLine({
		type: "snapshot_end",
		nextSeq,
		...(opts.viewProof ? { viewProof: opts.viewProof } : {}),
	});
}

async function runScenario(name: string): Promise<Record<string, unknown>> {
	if (name === "same-size-instant") {
		const h = createHarness({ cols: 170, rows: 34 });
		try {
			h.connect();
			sendSnapshot(h, { cols: 170, rows: 32, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HSAME-SIZE READY\x1b[?2026l" });
			await h.drainParser();
			return {
				attaching: h.c.attaching,
				readyReason: h.c.readyReason,
				settledAt: h.settledAt(),
				rendered: h.renderText().includes("SAME-SIZE READY"),
				waitExpiredCount: h.diagnostics.filter((d) => d.code === "attach_wait_expired").length,
				pendingTimers: h.clock.pendingCount(),
			};
		} finally {
			h.cleanup();
		}
	}

	if (name === "cross-height-idle-120x36-to-170x32") {
		const h = createHarness({ cols: 170, rows: 34 });
		try {
			h.connect();
			// Old pre-#376 child still advertises frameWitness.enabled === true and
			// an F record with unavailable coverage (would trigger proof resync under witness).
			h.sendLine({ type: "hello", generation: "gen-1", status: { frameWitness: { enabled: true, geometryRevision: 4 } } });
			sendSnapshot(h, {
				cols: 120,
				rows: 36,
				frame: "\x1b[?2026h\x1b[2J\x1b[1;1HOLD 120x36 SCREEN\x1b[?2026l",
				viewProof: { status: "unavailable", reason: "trailing-unsafe", proof: null, throughSeq: null, cursorVisible: null },
				viewProofRecords: [{ marker: "F", seq: 1, frameId: 1 }],
			});
			await h.drainParser();
			const afterHydrate = {
				attaching: h.c.attaching,
				notReadyReason: h.c.notReadyReason,
				frameWitnessAvailable: h.c.frameWitnessAvailable,
				witnessLatched: h.c.witnessLatched,
				resyncs: [...h.resyncs],
				resizeSent: h.sent.filter((m) => m.type === "resize" || (m.type === "control" && m.cmd === "resize")).length,
			};
			h.clock.advance(80);
			// Child Pi redraws at 170x32 inside ?2026h...?2026l without any S/F markers.
			h.sendLine({ type: "output", seq: 2, data: "\x1b[?2026h\x1b[2J\x1b[1;1HRESIZED 170x32 SCREEN\x1b[?2026l" });
			await h.drainParser();
			return {
				afterHydrate,
				attaching: h.c.attaching,
				readyReason: h.c.readyReason,
				settledAt: h.settledAt(),
				rendered: h.renderText().includes("RESIZED 170x32 SCREEN"),
				termCols: h.c.term.cols,
				termRows: h.c.term.rows,
				waitExpiredCount: h.diagnostics.filter((d) => d.code === "attach_wait_expired").length,
				pendingTimers: h.clock.pendingCount(),
			};
		} finally {
			h.cleanup();
		}
	}

	if (name === "cross-height-silent-hard-timeout") {
		const h = createHarness({ cols: 170, rows: 34 });
		try {
			h.connect();
			sendSnapshot(h, { cols: 120, rows: 36, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HSILENT HYDRATED\x1b[?2026l" });
			await h.drainParser();
			h.clock.advance(ATTACH_LOCAL_HARD_TIMEOUT_MS - 1);
			const at599 = { attaching: h.c.attaching, notReadyReason: h.c.notReadyReason };
			h.clock.advance(1);
			return {
				at599,
				attaching: h.c.attaching,
				readyReason: h.c.readyReason,
				settledAt: h.settledAt(),
				rendered: h.renderText().includes("SILENT HYDRATED"),
				pendingTimers: h.clock.pendingCount(),
			};
		} finally {
			h.cleanup();
		}
	}

	if (name === "cross-height-unclosed-sync-hard-timeout") {
		const h = createHarness({ cols: 170, rows: 34 });
		try {
			h.connect();
			sendSnapshot(h, { cols: 120, rows: 36, frame: "\x1b[2J\x1b[1;1HBASE" });
			await h.drainParser();
			h.clock.advance(50);
			h.sendLine({ type: "output", seq: 2, data: "\x1b[?2026h\x1b[2J\x1b[1;1HUNCLOSED HALF" });
			await h.drainParser();
			h.clock.advance(ATTACH_LOCAL_HARD_TIMEOUT_MS - 51);
			const at599 = { attaching: h.c.attaching, notReadyReason: h.c.notReadyReason };
			h.clock.advance(1);
			return {
				at599,
				attaching: h.c.attaching,
				readyReason: h.c.readyReason,
				settledAt: h.settledAt(),
				rendered: h.renderText().includes("UNCLOSED HALF"),
				pendingTimers: h.clock.pendingCount(),
			};
		} finally {
			h.cleanup();
		}
	}

	if (name === "streaming-sync-and-non-sync") {
		// 1) Cross-size Pi streaming ?2026 frames every 40ms -> settles at first live ?2026l (40ms).
		const hSync = createHarness({ cols: 170, rows: 34 });
		let syncResult: Record<string, unknown>;
		try {
			hSync.connect();
			sendSnapshot(hSync, { cols: 120, rows: 36, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HSTREAM BASE\x1b[?2026l" });
			await hSync.drainParser();
			hSync.clock.advance(40);
			hSync.sendLine({ type: "output", seq: 2, data: "\x1b[?2026h\x1b[2J\x1b[1;1HSTREAM TICK 1\x1b[?2026l" });
			await hSync.drainParser();
			syncResult = { attaching: hSync.c.attaching, readyReason: hSync.c.readyReason, settledAt: hSync.settledAt() };
		} finally {
			hSync.cleanup();
		}

		// 2) Cross-size non-?2026 continuous stream every 50ms -> settles at 600ms hard cap, never 2500ms.
		const hPlain = createHarness({ cols: 170, rows: 34 });
		let plainResult: Record<string, unknown>;
		try {
			hPlain.connect();
			sendSnapshot(hPlain, { cols: 120, rows: 36, frame: "PLAIN BASE\r\n" });
			await hPlain.drainParser();
			for (let seq = 2; seq <= 14; seq += 1) {
				hPlain.clock.advance(50);
				if (hPlain.c.attaching) {
					hPlain.sendLine({ type: "output", seq, data: `steady-${seq}\r\n` });
					await hPlain.drainParser();
				}
			}
			plainResult = { attaching: hPlain.c.attaching, readyReason: hPlain.c.readyReason, settledAt: hPlain.settledAt() };
		} finally {
			hPlain.cleanup();
		}

		return { syncResult, plainResult };
	}

	if (name === "external-editor-and-quiet-settle") {
		// 1) Same-size external editor -> immediate external-output.
		const hExt = createHarness({ cols: 80, rows: 24 });
		let extSameSize: Record<string, unknown>;
		try {
			hExt.connect();
			sendSnapshot(hExt, { cols: 80, rows: 22, externalOutputActive: true, frame: "\x1b[2J\x1b[1;1HNVIM BUFFER" });
			await hExt.drainParser();
			extSameSize = { attaching: hExt.c.attaching, readyReason: hExt.c.readyReason, settledAt: hExt.settledAt(), rendered: hExt.renderText().includes("NVIM BUFFER") };
		} finally {
			hExt.cleanup();
		}

		// 2) Cross-size idle non-?2026 output -> settles after 120ms quiet window.
		const hQuiet = createHarness({ cols: 100, rows: 30 });
		let quietCross: Record<string, unknown>;
		try {
			hQuiet.connect();
			sendSnapshot(hQuiet, { cols: 80, rows: 22, frame: "SHELL OLD\r\n" });
			await hQuiet.drainParser();
			hQuiet.clock.advance(50);
			hQuiet.sendLine({ type: "output", seq: 2, data: "SHELL PROMPT$\r\n" });
			await hQuiet.drainParser();
			hQuiet.clock.advance(ATTACH_LOCAL_NON_SYNC_SETTLE_MS - 1);
			const before = hQuiet.c.attaching;
			hQuiet.clock.advance(1);
			quietCross = { before, attaching: hQuiet.c.attaching, readyReason: hQuiet.c.readyReason, settledAt: hQuiet.settledAt() };
		} finally {
			hQuiet.cleanup();
		}

		// 3) Raw boot line arms 120ms quiet timer, then ?2026h cancels it so mid-frame never reveals.
		const hPreSync = createHarness({ cols: 80, rows: 24 });
		let preSyncCancel: Record<string, unknown>;
		try {
			hPreSync.connect();
			sendSnapshot(hPreSync, { cols: 80, rows: 22, empty: true });
			hPreSync.clock.advance(50);
			hPreSync.sendLine({ type: "output", seq: 1, data: "BOOT TEXT\r\n" });
			await hPreSync.drainParser();
			hPreSync.clock.advance(50);
			hPreSync.sendLine({ type: "output", seq: 2, data: "\x1b[?2026h\x1b[2J\x1b[1;1HUPPER HALF" });
			await hPreSync.drainParser();
			hPreSync.clock.advance(100); // t=200, past 50+120=170 quiet window
			const at200 = { attaching: hPreSync.c.attaching, notReadyReason: hPreSync.c.notReadyReason };
			hPreSync.clock.advance(20); // t=220
			hPreSync.sendLine({ type: "output", seq: 3, data: "\r\nLOWER HALF\x1b[?2026l" });
			await hPreSync.drainParser();
			preSyncCancel = { at200, attaching: hPreSync.c.attaching, readyReason: hPreSync.c.readyReason, settledAt: hPreSync.settledAt() };
		} finally {
			hPreSync.cleanup();
		}

		return { extSameSize, quietCross, preSyncCancel };
	}

	if (name === "cold-empty-and-empty-string-and-late-begin") {
		// 1) Cold empty baseline with poisoned screen.log -> 600ms stays Loading, reveals on first live output.
		const hEmpty = createHarness({ cols: 80, rows: 24, screenLogContent: "POISON-TAIL-LINE\n" });
		let emptyPastCap: Record<string, unknown>;
		try {
			await hEmpty.drainParser();
			const poisonBefore = hEmpty.c.receivedOutput === true;
			hEmpty.connect();
			sendSnapshot(hEmpty, { cols: 80, rows: 22, empty: true });
			hEmpty.clock.advance(ATTACH_LOCAL_HARD_TIMEOUT_MS);
			const at600 = { attaching: hEmpty.c.attaching, notReadyReason: hEmpty.c.notReadyReason };
			hEmpty.clock.advance(900); // t=1500
			hEmpty.sendLine({ type: "output", seq: 1, data: "FIRST LIVE OUTPUT\r\n" });
			await hEmpty.drainParser();
			const text = hEmpty.renderText();
			emptyPastCap = {
				poisonBefore,
				at600,
				attaching: hEmpty.c.attaching,
				readyReason: hEmpty.c.readyReason,
				settledAt: hEmpty.settledAt(),
				hasLive: text.includes("FIRST LIVE OUTPUT"),
				hasPoison: text.includes("POISON-TAIL-LINE"),
			};
		} finally {
			hEmpty.cleanup();
		}

		// 2) Empty string snapshot frame "" does not wedge in "hydrating".
		const hEmptyStr = createHarness({ cols: 80, rows: 24 });
		let emptyStrResult: Record<string, unknown>;
		try {
			hEmptyStr.connect();
			hEmptyStr.c.handleAttachEvent("mode", "protocol");
			hEmptyStr.c.handleAttachEvent("snapshotBegin", { cols: 80, rows: 22, generation: "gen-1" });
			hEmptyStr.c.handleAttachEvent("snapshotReady", { frame: "" });
			emptyStrResult = {
				attaching: hEmptyStr.c.attaching,
				localHydrationState: hEmptyStr.c.localHydrationState,
				readyReason: hEmptyStr.c.readyReason,
			};
		} finally {
			hEmptyStr.cleanup();
		}

		// 3) Late snapshot_begin (> 600ms) immediately latches hard timeout and reveals upon hydration.
		const hLate = createHarness({ cols: 170, rows: 34 });
		let lateResult: Record<string, unknown>;
		try {
			hLate.connect();
			hLate.clock.advance(700);
			const beforeSnapshot = { attaching: hLate.c.attaching, mode: hLate.c.attachMode };
			sendSnapshot(hLate, { cols: 120, rows: 36, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HLATE WAN SNAPSHOT\x1b[?2026l" });
			await hLate.drainParser();
			lateResult = {
				beforeSnapshot,
				attaching: hLate.c.attaching,
				readyReason: hLate.c.readyReason,
				settledAt: hLate.settledAt(),
				rendered: hLate.renderText().includes("LATE WAN SNAPSHOT"),
				waitExpiredCount: hLate.diagnostics.filter((d) => d.code === "attach_wait_expired").length,
				budgetElapsed: hLate.c.budgetElapsed,
			};
		} finally {
			hLate.cleanup();
		}

		return { emptyPastCap, emptyStrResult, lateResult };
	}

	if (name === "mid-write-resize-and-reconnect-and-dispose") {
		// 1) Mid-hydration resize does not drop authoritative completion and aligns parser geometry.
		const hHydrateResize = createHarness({ cols: 80, rows: 24 });
		let hydrateResize: Record<string, unknown>;
		try {
			hHydrateResize.connect();
			sendSnapshot(hHydrateResize, { cols: 80, rows: 22, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HPRE RESIZE\x1b[?2026l" });
			// Resize synchronously BEFORE xterm's async write callback completes.
			hHydrateResize.resizeWindow(110, 30);
			await hHydrateResize.drainParser();
			const afterHydrate = {
				localHydrationState: hHydrateResize.c.localHydrationState,
				attaching: hHydrateResize.c.attaching,
				termCols: hHydrateResize.c.term.cols,
				termRows: hHydrateResize.c.term.rows,
			};
			hHydrateResize.clock.advance(60);
			hHydrateResize.sendLine({ type: "output", seq: 2, data: "\x1b[?2026h\x1b[2J\x1b[1;1HPOST RESIZE 110x28\x1b[?2026l" });
			await hHydrateResize.drainParser();
			hydrateResize = { afterHydrate, attaching: hHydrateResize.c.attaching, readyReason: hHydrateResize.c.readyReason };
		} finally {
			hHydrateResize.cleanup();
		}

		// 2) Live output on empty baseline + synchronous mid-write resize does not drop localLiveOutputParsed.
		const hLiveResize = createHarness({ cols: 80, rows: 24 });
		let liveResize: Record<string, unknown>;
		try {
			hLiveResize.connect();
			sendSnapshot(hLiveResize, { cols: 80, rows: 22, empty: true });
			hLiveResize.sendLine({ type: "output", seq: 1, data: "LIVE BEFORE RESIZE\r\n" });
			hLiveResize.resizeWindow(95, 28);
			await hLiveResize.drainParser();
			const afterWrite = { localLiveOutputParsed: hLiveResize.c.localLiveOutputParsed, receivedOutput: hLiveResize.c.receivedOutput };
			hLiveResize.clock.advance(ATTACH_LOCAL_HARD_TIMEOUT_MS);
			liveResize = { afterWrite, attaching: hLiveResize.c.attaching, readyReason: hLiveResize.c.readyReason };
		} finally {
			hLiveResize.cleanup();
		}

		// 3) Reconnect with seamless sinceSeq resume preserves valid-content baseline and monotonic 600ms cap.
		const hReconnect = createHarness({ cols: 170, rows: 34 });
		let reconnectSameGen: Record<string, unknown>;
		try {
			hReconnect.connect();
			sendSnapshot(hReconnect, { cols: 120, rows: 36, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HRECONNECT BASE\x1b[?2026l" });
			await hReconnect.drainParser();
			hReconnect.clock.advance(200);
			hReconnect.reconnect();
			// Seamless sinceSeq resume sends no new snapshot_begin; hard timeout still fires at t=600.
			hReconnect.clock.advance(ATTACH_LOCAL_HARD_TIMEOUT_MS - 200);
			reconnectSameGen = {
				attaching: hReconnect.c.attaching,
				readyReason: hReconnect.c.readyReason,
				settledAt: hReconnect.settledAt(),
			};
		} finally {
			hReconnect.cleanup();
		}

		// 3b) Reconnect mid-hydration + seamless sinceSeq resume completes hydration and settles.
		const hMidHydrateReconnect = createHarness({ cols: 170, rows: 34 });
		let midHydrateReconnect: Record<string, unknown>;
		try {
			hMidHydrateReconnect.connect();
			sendSnapshot(hMidHydrateReconnect, { cols: 120, rows: 36, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HMID HYDRATE RECONNECT\x1b[?2026l" });
			// Reconnect BEFORE xterm finishes parsing the snapshot frame.
			hMidHydrateReconnect.reconnect();
			await hMidHydrateReconnect.drainParser();
			const afterHydrate = {
				localHydrationState: hMidHydrateReconnect.c.localHydrationState,
				attaching: hMidHydrateReconnect.c.attaching,
				termCols: hMidHydrateReconnect.c.term.cols,
				termRows: hMidHydrateReconnect.c.term.rows,
			};
			hMidHydrateReconnect.clock.advance(ATTACH_LOCAL_HARD_TIMEOUT_MS);
			midHydrateReconnect = {
				afterHydrate,
				attaching: hMidHydrateReconnect.c.attaching,
				readyReason: hMidHydrateReconnect.c.readyReason,
				settledAt: hMidHydrateReconnect.settledAt(),
				rendered: hMidHydrateReconnect.renderText().includes("MID HYDRATE RECONNECT"),
			};
		} finally {
			hMidHydrateReconnect.cleanup();
		}

		// 3c) Reconnect mid-first-live-write on valid-empty baseline completes and settles.
		const hMidLiveReconnect = createHarness({ cols: 80, rows: 24 });
		let midLiveReconnect: Record<string, unknown>;
		try {
			hMidLiveReconnect.connect();
			sendSnapshot(hMidLiveReconnect, { cols: 80, rows: 22, empty: true });
			hMidLiveReconnect.sendLine({ type: "output", seq: 1, data: "FIRST LIVE MID RECONNECT\r\n" });
			hMidLiveReconnect.reconnect();
			await hMidLiveReconnect.drainParser();
			const afterWrite = {
				localLiveOutputParsed: hMidLiveReconnect.c.localLiveOutputParsed,
				receivedOutput: hMidLiveReconnect.c.receivedOutput,
			};
			hMidLiveReconnect.clock.advance(ATTACH_LOCAL_NON_SYNC_SETTLE_MS);
			midLiveReconnect = {
				afterWrite,
				attaching: hMidLiveReconnect.c.attaching,
				readyReason: hMidLiveReconnect.c.readyReason,
				rendered: hMidLiveReconnect.renderText().includes("FIRST LIVE MID RECONNECT"),
			};
		} finally {
			hMidLiveReconnect.cleanup();
		}

		// 4) Cross-generation epochReset clears stale baseline and settles cleanly on new-generation snapshot.
		const hEpoch = createHarness({ cols: 170, rows: 34 });
		let reconnectEpochReset: Record<string, unknown>;
		try {
			hEpoch.connect();
			sendSnapshot(hEpoch, { cols: 120, rows: 36, generation: "gen-1", frame: "\x1b[?2026h\x1b[2J\x1b[1;1HGEN1\x1b[?2026l" });
			await hEpoch.drainParser();
			hEpoch.clock.advance(150);
			hEpoch.c.handleAttachEvent("epochReset", {});
			const afterReset = { baselineState: hEpoch.c.protocolBaselineState, resizePending: hEpoch.c.localResizePending };
			sendSnapshot(hEpoch, { cols: 170, rows: 32, generation: "gen-2", resnapshot: true, frame: "\x1b[?2026h\x1b[2J\x1b[1;1HGEN2 READY\x1b[?2026l" });
			await hEpoch.drainParser();
			reconnectEpochReset = { afterReset, attaching: hEpoch.c.attaching, readyReason: hEpoch.c.readyReason, settledAt: hEpoch.settledAt() };
		} finally {
			hEpoch.cleanup();
		}

		// 5) dispose() clears all pending local timers cleanly.
		const hDispose = createHarness({ cols: 170, rows: 34 });
		hDispose.connect();
		sendSnapshot(hDispose, { cols: 120, rows: 36, frame: "DISPOSE BASE\r\n" });
		await hDispose.drainParser();
		hDispose.sendLine({ type: "output", seq: 2, data: "QUIET\r\n" });
		await hDispose.drainParser();
		const timersBeforeDispose = hDispose.clock.pendingCount();
		hDispose.cleanup();
		const timersAfterDispose = hDispose.clock.pendingCount();
		hDispose.clock.advance(5000);
		const disposeClean = { timersBeforeDispose, timersAfterDispose, attaching: hDispose.c.attaching };

		return { hydrateResize, liveResize, reconnectSameGen, midHydrateReconnect, midLiveReconnect, reconnectEpochReset, disposeClean };
	}

	throw new Error(`unknown scenario: ${name}`);
}

const scenarioName = process.argv[2] ?? "";
try {
	const result = await runScenario(scenarioName);
	await exitAfterStdout(`${JSON.stringify({ ok: true, scenario: scenarioName, result })}\n`, 0);
} catch (error) {
	const message = error instanceof Error ? error.stack ?? error.message : String(error);
	await exitAfterStdout(`${JSON.stringify({ ok: false, scenario: scenarioName, error: message })}\n`, 1);
}
