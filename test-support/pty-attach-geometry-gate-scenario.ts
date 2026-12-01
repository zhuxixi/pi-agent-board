// Issue #312: geometry commit gate harness — the real PtyAttachComponent and
// the real attach-client message path (onSocketData JSON lines), a scripted
// socket, an injected virtual clock, and a spy on requestResync. Pattern:
// test-support/attach-recovery-scenario.ts.
//
// Usage: node --experimental-transform-types pty-attach-geometry-gate-scenario.ts '<json program>'
// The program is { terminal: { cols, rows }, steps: [...] }; the result is one
// JSON line on stdout with a readout per step. Assertions live in
// test/pty-attach-geometry-gate.test.mjs.
import { ATTACH_RECOVERY_BUDGET_MS, PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { exitAfterStdout } from "./stdout-flush.mjs";

const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
const keybindings = {} as never;

function createVirtualClock(startAt: number) {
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
		},
	};
}

type Clock = ReturnType<typeof createVirtualClock>;

function createHarness(clockStart: number, terminal: { cols: number; rows: number }) {
	const clock = createVirtualClock(clockStart);
	const diagnostics: Array<Record<string, unknown>> = [];
	const tuiTerminal = { rows: terminal.rows, cols: terminal.cols, columns: terminal.cols, write: () => {} };
	const tui = { terminal: tuiTerminal, requestRender: () => {} };
	const component = new PtyAttachComponent(tui as never, theme, keybindings, () => {}, {
		socketPath: "/no/such/geometry-gate-socket",
		title: "geometry-gate",
		clock: { now: clock.now, schedule: clock.schedule, clear: clock.clear },
		onDiagnostic: (event: unknown) => {
			diagnostics.push(event as Record<string, unknown>);
		},
	});
	const c = component as any;
	// requestResync goes through the real client (it resubscribes and moves the
	// client to "resyncing"); the spy only records the reason.
	const resyncs: string[] = [];
	const originalRequestResync = c.attachClient.requestResync.bind(c.attachClient);
	c.attachClient.requestResync = (reason?: string) => {
		resyncs.push(reason ?? "requested");
		return originalRequestResync(reason);
	};
	// Spy on commitCommittedView: record every commit that actually produced a
	// view, so a test can assert that no intermediate old-geometry commit was
	// published while a commit-on-open was pending (issue #312 C4). sourceCols
	// is the parser geometry at commit time; firstRow distinguishes a wrapped
	// (scrolled) frame from a clean one. The instance property shadows the
	// prototype method, so internal `this.commitCommittedView` calls hit it.
	const commitsWhilePending: Array<{ source: string; sourceCols: number | null; firstRow: string | null }> = [];
	const originalCommit = c.commitCommittedView.bind(c);
	c.commitCommittedView = (term: never, epoch: number, source: "snapshot" | "sync-close") => {
		const before = c.committedView;
		originalCommit(term, epoch, source);
		if (c.committedView !== null && c.committedView !== before) {
			commitsWhilePending.push({
				source,
				sourceCols: c.committedView.sourceCols ?? null,
				firstRow: c.committedView.rows.length > 0 ? c.committedView.rows[0].cells.translateToString(true).trim() : null,
			});
		}
	};
	return { clock, component, c, tuiTerminal, diagnostics, resyncs, commitsWhilePending };
}

type Harness = ReturnType<typeof createHarness>;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (predicate()) return;
		if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function settleTicks(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
}

/** The socket 'connect' handler's attach-lifecycle effects on the same
 *  component instance (see connect() in src/ui/pty-attach.ts). */
function simulateConnect(c: any): void {
	c.outputRenderScheduler.cancel();
	c.captureRecoveryView();
	c.connected = true;
	c.everConnected = true;
	c.connectionToken += 1;
	// Issue #312: mirror the connect handler — the old connection's pending
	// commit-on-open and per-intent deadline no longer apply.
	c.commitOnOpenPending = false;
	if (c.commitGateDeadlineTimer !== null) {
		c.clock.clear(c.commitGateDeadlineTimer);
		c.commitGateDeadlineTimer = null;
	}
	c.commitGateDeadlineElapsed = false;
	c.committedView = null;
	c.latestViewProof = null;
	c.viewProofIdentity = null;
	c.viewProofTrailing.reset();
	c.currentWireGeneration = null;
	c.emptyResetPending = true;
	c.disconnectedAt = null;
	c.status = "attached";
	if (c.attachMode === "protocol") c.attachClient.reconnect(c.attachClient.getLastSeq());
	c.startAttachSettle();
}

/** F metadata that matches the component's CURRENT intent, so
 *  resizeIntentEvidenceFromRecords accepts it. `stale` pins intentId 0 /
 *  geometryRevision 0 so the record can never satisfy a pending intent. */
function frameMetadata(c: any, stale = false): Record<string, unknown> {
	return {
		protocol: 1,
		cols: c.cols,
		rows: c.rows,
		mode: "fullscreen",
		rendererEpoch: 1,
		sessionEpoch: 1,
		focusPresent: true,
		overlayPresent: false,
		intentId: stale ? 0 : c.resizeIntentId,
		geometryRevision: stale ? 0 : c.geometryRevision,
	};
}

/** A full-width frame: `text` padded to `width` columns so a narrower parser
 *  would wrap every row. Rows: `rows` viewport rows, each on its own line. */
function frameFor(step: Record<string, any>): string {
	const width = typeof step.width === "number" ? step.width : 157;
	const rows = typeof step.rows === "number" ? step.rows : 38;
	const text = typeof step.text === "string" ? step.text : "Working…";
	const lines: string[] = [];
	for (let index = 0; index < rows; index += 1) {
		const label = index === rows - 3 ? text : `row${index}`;
		lines.push(`${label}${" ".repeat(Math.max(0, width - label.length))}`);
	}
	return `\x1b[2J\x1b[H\x1b[?2026h\x1b[1;1H${lines.join("\r\n")}\x1b[?2026l`;
}

async function applySnapshot(h: Harness, step: Record<string, any>, state: { lastSeq: number }): Promise<void> {
	const c = h.c;
	const begin = step.beginOmitSizes === true
		? {}
		: { cols: typeof step.beginCols === "number" ? step.beginCols : c.cols, rows: typeof step.beginRows === "number" ? step.beginRows : c.rows };
	const beginSeq = state.lastSeq + 1;
	const nextSeq = beginSeq + 1;
	c.onSocketData(`${JSON.stringify({ type: "snapshot_begin", ...begin, generation: "gen-1", snapshotSeq: beginSeq })}\n`);
	c.onSocketData(`${JSON.stringify({ type: "snapshot_frame", data: frameFor(step) })}\n`);
	for (const record of Array.isArray(step.records) ? step.records : []) {
		c.onSocketData(`${JSON.stringify({ type: "view_proof", record })}\n`);
	}
	c.onSocketData(`${JSON.stringify({ type: "snapshot_end", nextSeq, scrollbackLines: typeof step.scrollbackLines === "number" ? step.scrollbackLines : 0 })}\n`);
	// nextSeq is the NEXT seq the runner will use (terminal-attach-protocol.mjs:249);
	// the client adopts it as lastSeq = nextSeq - 1 (terminal-attach-client.mjs:610).
	state.lastSeq = nextSeq - 1;
	await waitFor(() => c.parserWritesInFlight === 0, "snapshot hydration drain");
	await settleTicks();
}

async function applyOutput(h: Harness, step: Record<string, any>, state: { lastSeq: number }): Promise<void> {
	const c = h.c;
	const data = `\x1b[?2026h${frameFor(step)}\x1b[?2026l`;
	state.lastSeq += 1;
	c.onSocketData(`${JSON.stringify({ type: "output", seq: state.lastSeq, data })}\n`);
	if (step.holdDrain !== true) {
		await waitFor(() => c.parserWritesInFlight === 0, "output parse drain", 1000);
		await settleTicks();
	}
	// holdDrain: return without any macrotask yield, so a following record step
	// is guaranteed to be processed while the frame's bytes are still queued.
}

function applyRecord(h: Harness, step: Record<string, any>, state: { lastSeq: number }): void {
	const c = h.c;
	const marker = step.marker ?? "F";
	const seq = typeof step.seq === "number" ? step.seq : state.lastSeq;
	const record = marker === "F"
		? { marker, seq, frameId: seq, metadata: step.metadata ?? frameMetadata(c, step.stale === true) }
		: { marker, seq, frameId: seq };
	c.onSocketData(`${JSON.stringify({ type: "view_proof", record })}\n`);
}

function applyGeometry(h: Harness, step: Record<string, any>): void {
	const cols = typeof step.cols === "number" ? step.cols : h.c.cols;
	const rows = typeof step.rows === "number" ? step.rows : h.c.rows;
	h.tuiTerminal.cols = cols;
	h.tuiTerminal.columns = cols;
	h.tuiTerminal.rows = rows + 2;
	h.component.render(cols);
}

function committedLines(c: any): string[] | null {
	const view = c.committedView;
	if (view === null || view === undefined) return null;
	return view.rows.map((row: any) => row.cells.translateToString(true).trim());
}

function readout(h: Harness, step: Record<string, any>): Record<string, unknown> {
	const c = h.c;
	const buf = c.term?.buffer?.active;
	const lines = committedLines(c);
	return {
		op: step.op,
		label: step.label ?? null,
		committed: lines === null ? null : { rows: lines.length, source: c.committedView.source, sourceCols: c.committedView.sourceCols, sourceRows: c.committedView.sourceRows, identityConnectionToken: c.committedView.identity?.connectionToken ?? null },
		connectionToken: c.connectionToken,
		workingRows: lines === null ? null : lines.filter((line) => line.includes("Working")).length,
		firstRow: lines === null ? null : lines[0],
		lastRows: lines === null ? null : lines.slice(-3),
		term: { cols: c.term?.cols ?? null, rows: c.term?.rows ?? null, baseY: buf?.baseY ?? null, length: buf?.length ?? null },
		historyFloor: c.historyFloor,
		geometryRevision: c.geometryRevision,
		resizeIntentRequired: c.resizeIntentRequired === true,
		resizeIntentSatisfied: c.resizeIntentSatisfied === true,
		commitOnOpenPending: c.commitOnOpenPending === true,
		commitGateDeadlineElapsed: c.commitGateDeadlineElapsed === true,
		budgetElapsed: c.budgetElapsed === true,
		usesCommittedProjection: c.usesCommittedProjection() === true,
		hydrateOverflowSkip: c.hydrateOverflowSkip === true,
		hydrateOverflowResyncs: c.hydrateOverflowResyncs,
		resyncs: h.resyncs.slice(),
		commitsWhilePending: h.commitsWhilePending.slice(),
		parserWritesInFlight: c.parserWritesInFlight,
		attaching: c.attaching === true,
		diagnostics: h.diagnostics.map((event) => event.code),
	};
}

async function applyStep(h: Harness, step: Record<string, any>, state: { lastSeq: number }): Promise<void> {
	switch (step.op) {
		case "connect":
			simulateConnect(h.c);
			break;
		case "hello":
		case "status":
			h.c.onSocketData(`${JSON.stringify({ type: step.op, status: { frameWitness: { enabled: step.witness !== false } }, generation: "gen-1" })}\n`);
			break;
		case "snapshot":
			await applySnapshot(h, step, state);
			break;
		case "output":
			await applyOutput(h, step, state);
			break;
		case "record":
			applyRecord(h, step, state);
			break;
		case "geometry":
			applyGeometry(h, step);
			break;
		case "advance":
			h.clock.advance(typeof step.ms === "number" ? step.ms : 0);
			break;
		case "detach":
			h.c.detach();
			break;
		case "dispose":
			h.component.dispose();
			break;
		case "noop":
			// waitDrain: deterministic alternative to settleTicks for observing a
			// drained queue (xterm parses on real timers; setImmediate ticks race
			// them).
			if (step.waitDrain === true) await waitFor(() => h.c.parserWritesInFlight === 0, "noop drain", 2000);
			break;
		case "reconnect":
			// Same connect-handler simulation as the recovery harness.
			simulateConnect(h.c);
			break;
		default:
			throw new Error(`unknown op: ${String(step.op)}`);
	}
	// settle:false (and held drains) skip the post-step settleTicks so no xterm
	// write timer can fire between this step and the next readout.
	if (step.settle !== false && !(step.op === "output" && step.holdDrain === true)) await settleTicks();
}

async function runProgram(program: Record<string, any>): Promise<Record<string, unknown>> {
	const h = createHarness(typeof program.clockStart === "number" ? program.clockStart : 0, {
		cols: program.terminal?.cols ?? 157,
		rows: program.terminal?.rows ?? 40,
	});
	const state = { lastSeq: 0 };
	const steps: Array<Record<string, unknown>> = [];
	for (const step of program.steps ?? []) {
		await applyStep(h, step, state);
		steps.push(readout(h, step));
	}
	h.component.dispose();
	return { budgetMs: ATTACH_RECOVERY_BUDGET_MS, steps };
}

const program = JSON.parse(process.argv[2] ?? "{}");
runProgram(program).then(
	(result) => exitAfterStdout(`${JSON.stringify(result)}\n`),
	(error) => {
		exitAfterStdout(`${JSON.stringify({ error: String(error?.stack ?? error) })}\n`);
		process.exitCode = 1;
	},
);
