// Issue #357 integration child: runs a real AttachFrameReporter in regular mode
// (faithful TuiMainScreen diff semantics) under runner/pty-runner.mjs.
// Intentionally reproduces the worst-case Arch Linux race where SIGWINCH paints the
// resized target geometry (intentId: 0) BEFORE frame_witness_intent arrives, then
// verifies that the reporter's one-shot deferred requestRender(true) recovery still
// proves F(intentId: 1, geometryRevision: 1, cols, rows).
import { createHostedFrameWitness } from "../src/core/hosted-frame-witness.mjs";

const OPEN = "\u001b[?2026h";
const CLOSE = "\u001b[?2026l";

class StdoutTerminal {
	get columns() {
		return process.stdout.columns || 80;
	}
	get rows() {
		return process.stdout.rows || 24;
	}
	write(text) {
		process.stdout.write(text);
	}
	hideCursor() {
		process.stdout.write("\u001b[?25l");
	}
	showCursor() {
		process.stdout.write("\u001b[?25h");
	}
	start() {}
	stop() {}
}

const terminal = new StdoutTerminal();
const widgets = new Map();
let previousWidth = 0;
let previousHeight = 0;
let renderScheduled = false;

function doRender() {
	renderScheduled = false;
	const cols = terminal.columns;
	const rows = terminal.rows;
	const sentinel = widgets.get("agent-board-frame-witness");
	sentinel?.render(cols);
	const sizeChanged = previousWidth !== cols || previousHeight !== rows;
	if (!sizeChanged) {
		// Mirror TuiMainScreen firstChanged === -1: cursor positioning only, no ?2026 sync block.
		terminal.write("\u001b[5G");
		terminal.hideCursor();
		return;
	}
	previousWidth = cols;
	previousHeight = rows;
	terminal.write(`${OPEN}FRAME ${cols}x${rows}${CLOSE}`);
	terminal.write("\u001b[1G");
	terminal.hideCursor();
}

const tui = {
	mode: "regular",
	terminal,
	focus: { id: "editor" },
	getFocusedComponent() {
		return this.focus;
	},
	hasOverlay: () => false,
	requestRender(force = false) {
		if (force) {
			previousWidth = -1;
			previousHeight = -1;
		}
		if (renderScheduled) return;
		renderScheduled = true;
		process.nextTick(doRender);
	},
};

const ui = {
	setWidget(key, factory) {
		widgets.set(key, factory(tui));
	},
};

const socketPath = process.env.AGENT_BOARD_CONTROL_SOCKET;
if (!socketPath) process.exit(1);

const { reporter, socket, cleanup } = createHostedFrameWitness({
	socketPath,
	sessionEpoch: 1,
	ui,
	onUnavailable: (reason) => cleanup(`reporter-unavailable:${reason}`),
});

let buffer = "";
let pendingIntent = null;
let sawResize = false;

function flushDelayedIntent() {
	if (pendingIntent === null) return;
	const msg = pendingIntent;
	pendingIntent = null;
	reporter.applyIntent(msg);
}

process.stdout.on("resize", () => {
	sawResize = true;
	// Paint the resized geometry immediately BEFORE applying the held intent so
	// previousWidth/previousHeight already match target dims (reproducing the
	// worst-case SIGWINCH-ahead-of-socket race).
	doRender();
	flushDelayedIntent();
});

socket.on("connect", () => reporter.announce());
socket.on("data", (chunk) => {
	buffer += chunk.toString("utf8");
	let idx = buffer.indexOf("\n");
	while (idx >= 0) {
		const line = buffer.slice(0, idx);
		buffer = buffer.slice(idx + 1);
		try {
			const msg = JSON.parse(line);
			if (msg.type === "frame_witness_enable") {
				const res = reporter.handleMessage(msg);
				if (res.status === "enabled") {
					reporter.install();
					tui.requestRender(true);
				}
			} else if (msg.type === "frame_witness_intent") {
				// If SIGWINCH has not fired yet, hold the intent until right after the
				// SIGWINCH render so this test deterministically exercises the zero-diff
				// recovery path even though runner now sends intent ahead of SIGWINCH.
				if (!sawResize) pendingIntent = msg;
				else reporter.applyIntent(msg);
			}
		} catch {
			/* ignore */
		}
		idx = buffer.indexOf("\n");
	}
});

socket.on("close", () => process.exit(0));
setInterval(() => {}, 1000);
