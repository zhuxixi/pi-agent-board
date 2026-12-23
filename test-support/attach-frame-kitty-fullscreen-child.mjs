// Issue #360 integration child: runs a real AttachFrameReporter via
// createHostedFrameWitnessSupervisor in fullscreen mode (mirroring
// TuiAltScreen.doRender() on Kitty-graphics-capable terminals such as WezTerm,
// Ghostty, Kitty, and Warp). Every fullRedraw emits `\x1b_Ga=d,d=A,q=2\x1b\\`
// inside `?2026h ... ?2026l`, verifying that initial paint and resize prove F
// immediately instead of aborting as `unknown-control`.
import { createHostedFrameWitnessSupervisor } from "../src/core/hosted-frame-witness.mjs";

const OPEN = "\u001b[?2026h";
const CLOSE = "\u001b[?2026l";
const KITTY_CLEAR_ALL = "\u001b_Ga=d,d=A,q=2\u001b\\";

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
	const fullRedraw = previousWidth !== cols || previousHeight !== rows;
	previousWidth = cols;
	previousHeight = rows;
	const clearPrefix = fullRedraw ? `${KITTY_CLEAR_ALL}\u001b[2J` : "";
	terminal.write(`${OPEN}${clearPrefix}\u001b[1;1H\u001b[2KFULLSCREEN ${cols}x${rows}\u001b[?25l${CLOSE}`);
}

const tui = {
	mode: "fullscreen",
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
		tui.requestRender(true);
	},
};

const socketPath = process.env.AGENT_BOARD_CONTROL_SOCKET;
if (!socketPath) process.exit(1);

const supervisor = createHostedFrameWitnessSupervisor({
	socketPath,
	sessionEpoch: 1,
	ui,
});
supervisor.start();

process.stdout.on("resize", () => tui.requestRender());
process.on("SIGTERM", () => {
	supervisor.stop("sigterm");
	process.exit(0);
});
setInterval(() => {}, 1000);
