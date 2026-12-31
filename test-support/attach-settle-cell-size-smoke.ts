// Attach settle cell-size delivery scenarios (issue #392). Driver: test/pty-attach-settle-cell-size.test.mjs.
import { PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { feedAttachOutput } from "./attach-output-fixture.ts";

interface ScenarioResult {
	sent: string[];
	diagnostics: Array<{ level: string; code: string; details: Record<string, unknown> }>;
	writes: string[];
}

function makeFixture(opts: {
	getCellDimensions?: () => { widthPx: number; heightPx: number } | null | undefined;
	connected?: boolean;
} = {}) {
	const sent: string[] = [];
	const diagnostics: Array<{ level: string; code: string; details: Record<string, unknown> }> = [];
	const writes: string[] = [];
	const tui = {
		terminal: {
			rows: 24,
			cols: 80,
			columns: 80,
			write: (d: string) => {
				if (d.includes("\x1b[16t")) writes.push(d);
			},
		},
		requestRender: () => {},
		onTerminalColorSchemeChange: () => () => {},
	};
	const attach = new PtyAttachComponent(tui as never, { fg: (_c, text) => text, bold: (text) => text }, {} as never, () => {}, {
		socketPath: "/nonexistent/settle-cell-size.sock",
		title: "settle-cell-size",
		getCellDimensions: opts.getCellDimensions,
		onDiagnostic: (event) => {
			if ((event as { code?: string }).code === "attach_settle_cell_size") {
				diagnostics.push(event as unknown as { level: string; code: string; details: Record<string, unknown> });
			}
		},
	});
	// SAFETY: Replace only socket delivery and connection state; readiness and
	// settle logic execute the real production methods.
	const internals = attach as unknown as {
		send: (msg: { type: string; data?: string }) => void;
		connected: boolean;
		finishAttachTransition: (source: string) => void;
		handleAttachEvent: (event: string, payload: unknown) => void;
		close: () => void;
	};
	internals.connected = opts.connected ?? true;
	internals.send = (msg) => {
		if (msg.type === "input" && msg.data) sent.push(msg.data);
	};
	return {
		attach,
		sent,
		diagnostics,
		writes,
		settle: async () => {
			internals.finishAttachTransition("legacy-settle");
			await new Promise((resolve) => setImmediate(resolve));
		},
		epochReset: () => internals.handleAttachEvent("epochReset", {}),
		setConnected: (connected: boolean) => { internals.connected = connected; },
		close: () => internals.close(),
		snapshot: (): ScenarioResult => ({
			sent: [...sent],
			diagnostics: diagnostics.map((d) => ({ ...d, details: { ...d.details } })),
			writes: [...writes],
		}),
	};
}

const out: Record<string, unknown> = {};

// 1. Resolved non-default cell size delivers once at settle without querying CSI 16 t.
{
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }) });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		await f.settle();
		out.resolvedReady = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

// 2. Default 9x18 cell size skips injection.
{
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 9, heightPx: 18 }) });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		await f.settle();
		out.defaultSkipped = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

// 3. Raw-mode readiness gate: historical 2004h does not release; split live 2004h releases once.
{
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }) });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "history");
		await f.settle();
		out.beforeLiveReady = f.snapshot();
		await feedAttachOutput(f.attach, "\x1b[?20", "live");
		out.afterPartialEnable = f.snapshot();
		await feedAttachOutput(f.attach, "04h", "live");
		out.afterLiveReady = f.snapshot();
		await feedAttachOutput(f.attach, "more output", "live");
		out.afterExtraOutput = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

// 4. Child restart (epochReset) re-queues cell size and delivers once the new child enables 2004h.
{
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }) });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		await f.settle();
		f.epochReset();
		out.afterEpochResetBeforeReady = f.snapshot();
		await feedAttachOutput(f.attach, "\x1b[?2004h", "live");
		out.afterEpochResetReady = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

// 5. Disconnected settle records dropped_disconnected, keeps the report queued,
// and delivers once the control socket reconnects and the child enters raw mode.
{
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }), connected: false });
	try {
		await f.settle();
		out.disconnectedBeforeReconnect = f.snapshot();
		f.setConnected(true);
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		out.disconnectedAfterReconnect = f.snapshot();
		await feedAttachOutput(f.attach, "more output", "live");
		out.disconnectedAfterExtraOutput = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

// 6. Close clears pending cell-size report so late 2004h never sends.
{
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }) });
	try {
		await f.settle();
		f.close();
		await feedAttachOutput(f.attach, "\x1b[?2004h", "live");
		out.closed = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

// 7. Kill switch: AGENT_BOARD_FORWARD_TERMINAL_QUERIES=0 suppresses delivery.
{
	process.env.AGENT_BOARD_FORWARD_TERMINAL_QUERIES = "0";
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }) });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		await f.settle();
		out.killQueries = f.snapshot();
	} finally {
		f.attach.dispose();
		delete process.env.AGENT_BOARD_FORWARD_TERMINAL_QUERIES;
	}
}

// 8. Kill switch: AGENT_BOARD_FORWARD_IMAGES=0 suppresses delivery.
{
	process.env.AGENT_BOARD_FORWARD_IMAGES = "0";
	const f = makeFixture({ getCellDimensions: () => ({ widthPx: 17, heightPx: 47 }) });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		await f.settle();
		out.killImages = f.snapshot();
	} finally {
		f.attach.dispose();
		delete process.env.AGENT_BOARD_FORWARD_IMAGES;
	}
}

// 9. Reader error degrades safely with warn diagnostic.
{
	const f = makeFixture({ getCellDimensions: () => { throw new Error("reader boom"); } });
	try {
		await feedAttachOutput(f.attach, "\x1b[?2004h", "snapshot");
		await f.settle();
		out.readerError = f.snapshot();
	} finally {
		f.attach.dispose();
	}
}

console.log(JSON.stringify(out));
