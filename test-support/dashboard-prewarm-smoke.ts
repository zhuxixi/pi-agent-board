// Prewarm/attach prelude smoke: construct a dashboard with a FAKE service,
// drive prewarmSelected()/requestAttach() white-box, report counts as JSON.
// Run via `node --experimental-transform-types` (dashboard.ts uses TS
// parameter properties). Not typechecked (tsconfig excludes test-support).
import { DashboardComponent } from "../src/ui/dashboard.ts";

const now = Date.now();

function fakeRow(id: string, { hostActive = false, alive = false, semanticState = null, foregroundPid = null }: { hostActive?: boolean; alive?: boolean; semanticState?: string | null; foregroundPid?: number | null } = {}) {
	return {
		meta: { id, name: id, cwd: "/r", updatedAt: now },
		state: semanticState
			? { viewId: id, semanticState, processState: alive ? "alive" : "exited", pendingQuestions: [], updatedAt: now, ...(foregroundPid != null ? { foregroundPid } : {}) }
			: null,
		alive,
		hostAlive: false,
		hostActive,
		hostReady: false,
		host: null,
	};
}

const results: Record<string, unknown> = {};
const tui = { terminal: { rows: 24, cols: 80, columns: 80, write: () => {} }, requestRender: () => {} };
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t };

function makeDashboard(rows: any[], { prewarmResult = { ok: true }, doneCapture }: { prewarmResult?: { ok: boolean; error?: string } | null; doneCapture?: any[] } = {}) {
	const service: any = {
		rows: () => rows,
		row: (id: string) => rows.find((r) => r.meta.id === id) ?? null,
		prewarmHost: undefined,
		reply: async () => ({ ok: true, sent: true }),
	};
	let prewarmCalls = 0;
	if (prewarmResult !== null) {
		service.prewarmHost = () => {
			prewarmCalls += 1;
			return prewarmResult;
		};
	}
	const dash: any = new DashboardComponent(tui as never, theme as never, {} as never, (r) => doneCapture?.push(r), {
		service: service as never,
		root: "/r",
		defaultCwd: "/r",
		availableModels: [],
		currentModel: null,
		currentThinkingLevel: "off",
	});
	return { dash, getPrewarmCalls: () => prewarmCalls };
}

async function main(): Promise<void> {
	// S1: starting host claim — prewarm is a no-op service-wise but marks prewarmedId.
	{
		const { dash, getPrewarmCalls } = makeDashboard([fakeRow("starting1", { hostActive: true })]);
		dash.selectedId = "starting1";
		dash.mode = "list";
		dash.prewarmSelected();
		dash.prewarmSelected();
		results.startingHostPrewarmCalls = getPrewarmCalls();
		results.startingHostMarked = dash.prewarmedId === "starting1";
	}

	// S2: idle row — one ok prewarm marks; re-entry is idempotent; ok:false never marks.
	{
		const { dash, getPrewarmCalls } = makeDashboard([fakeRow("idle1")], { prewarmResult: { ok: true } });
		dash.selectedId = "idle1";
		dash.mode = "list";
		dash.prewarmSelected();
		dash.prewarmSelected();
		results.idlePrewarmCalls = getPrewarmCalls();
		// The service call is async (issue #301): let the promise settle before
		// reading the mark. The in-flight guard is what keeps the count at 1.
		await new Promise((resolve) => setImmediate(resolve));
		results.idleMarked = dash.prewarmedId === "idle1";
	}
	{
		const { dash, getPrewarmCalls } = makeDashboard([fakeRow("idle2")], { prewarmResult: { ok: false, error: "PTY unavailable" } });
		dash.selectedId = "idle2";
		dash.mode = "list";
		dash.prewarmSelected();
		results.idleFailPrewarmCalls = getPrewarmCalls();
		await new Promise((resolve) => setImmediate(resolve));
		results.idleFailMarked = dash.prewarmedId === "idle2";
	}

	// S3: hostActive busy row attaches directly — no confirm prompt, stopFirst:false.
	{
		const done: any[] = [];
		const { dash } = makeDashboard(
			[fakeRow("hosted1", { hostActive: true, alive: true, semanticState: "working" })],
			{ doneCapture: done },
		);
		dash.selectedId = "hosted1";
		dash.mode = "list";
		dash.requestAttach(dash.selectedRow());
		results.hostActiveAttachDirect = done.length === 1 && done[0].stopFirst === false;
		results.hostActiveAttachModeConfirm = dash.mode === "confirm";
	}

	// S4: busy non-host row goes through the stopFirst confirm; done not called yet.
	{
		const done: any[] = [];
		const { dash } = makeDashboard(
			[fakeRow("busy1", { alive: true, semanticState: "working" })],
			{ doneCapture: done },
		);
		dash.selectedId = "busy1";
		dash.mode = "list";
		dash.requestAttach(dash.selectedRow());
		results.busyAttachDoneCalled = done.length > 0;
		results.busyAttachModeConfirm = dash.mode === "confirm";
	}

	// S5 (issue #362): foreground-running row skips prewarm and opens read-only transcript on attach.
	{
		const done: any[] = [];
		const { dash, getPrewarmCalls } = makeDashboard(
			[fakeRow("fg1", { alive: true, semanticState: "working", foregroundPid: process.pid })],
			{ doneCapture: done },
		);
		dash.selectedId = "fg1";
		dash.mode = "list";
		dash.prewarmSelected();
		dash.requestAttach(dash.selectedRow());
		results.fgPrewarmCalls = getPrewarmCalls();
		results.fgAttachDoneCalled = done.length > 0;
		results.fgAttachMode = dash.mode;
		results.fgFlashText = dash.flash?.text ?? null;
	}
	// Issue #301: prewarmHost is async now; flush until the pending promise
	// settles (one microtask turn is not enough) before serializing.
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
	process.stdout.write(JSON.stringify({ ok: true, ...results }));
}

void main();
