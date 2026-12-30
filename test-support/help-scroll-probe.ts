// Help-overlay scroll probe: drives DashboardComponent through `?` help mode
// across short (24-row, 8-row, 4-row), tall (40-row), and resized terminals
// and emits JSON observations for test/dashboard-help.test.mjs (issue #246).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService } from "../src/runtime/service.mjs";
import { createView } from "../src/core/store.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";

const root = mkdtempSync(join(tmpdir(), "agentview-help-scroll-"));
createView(root, { id: "v1", name: "one", cwd: root });

const service = createService({
	root,
	runnerScript: "/no/runner.mjs",
	piCommand: "pi",
	piArgsPrefix: [],
	defaultCwd: root,
	launch: () => ({ pid: null, configPath: "/no/config.json" }),
	launchHost: () => ({ pid: null, configPath: "/no/host-config.json" }),
	launchTitle: () => ({ pid: null, configPath: "/no/title-config.json" }),
});

const tui = { terminal: { rows: 24, cols: 120, columns: 120, write: () => {} }, requestRender: () => {} };
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t };
const keybindings = { matches: () => false };
const dash = new DashboardComponent(tui as never, theme as never, keybindings as never, () => {}, {
	service,
	root,
	defaultCwd: root,
	availableModels: [],
	currentModel: null,
	currentThinkingLevel: "off",
} as never);

const d = dash as unknown as { mode: string; helpReturnMode: string; helpScrollTop: number };

function boxTopBorderWidth(lines: string[]): number {
	const topLine = lines.find((line) => line.includes("┌") && line.includes("┐")) ?? "";
	const start = topLine.indexOf("┌");
	const end = topLine.lastIndexOf("┐");
	return start >= 0 && end > start ? end - start + 1 : 0;
}

// 1) 24-row short terminal: open via `?`, verify top, mid, bottom scroll & stable width
tui.terminal.rows = 24;
dash.handleInput("?");
const open24Mode = d.mode;
const top24Lines = dash.render(120);
const top24Width = boxTopBorderWidth(top24Lines);

// Up at top stays at 0 and does not close
dash.handleInput("k");
const afterUpAtTop = { mode: d.mode, scrollTop: d.helpScrollTop };

// Scroll down by 4 via j / down arrow
dash.handleInput("j");
dash.handleInput("\x1b[B");
dash.handleInput("j");
dash.handleInput("j");
const mid24Lines = dash.render(120);
const mid24Width = boxTopBorderWidth(mid24Lines);
const mid24ScrollTop = d.helpScrollTop;

// PageDown reaches bottom; extra down stays at bottom and does not close
dash.handleInput("\x1b[6~");
const afterPgDnScrollTop = d.helpScrollTop;
dash.handleInput("j");
dash.handleInput("\x1b[B");
const afterDownAtBottom = { mode: d.mode, scrollTop: d.helpScrollTop };
const bottom24Lines = dash.render(120);
const bottom24Width = boxTopBorderWidth(bottom24Lines);

// Home returns to top, End jumps back to bottom
dash.handleInput("\x1b[H");
const afterHomeScrollTop = d.helpScrollTop;
dash.handleInput("\x1b[F");
const afterEndScrollTop = d.helpScrollTop;

// Bracketed paste with 'j' closes rather than scrolling
dash.handleInput("\x1b[200~j\x1b[201~");
const afterPaste = { mode: d.mode, scrollTop: d.helpScrollTop };

// Re-open from select mode resets scrollTop to 0 and returns to select on Esc
dash.handleInput("m");
dash.handleInput("?");
const selectOpen = { mode: d.mode, returnMode: d.helpReturnMode, scrollTop: d.helpScrollTop };
dash.handleInput("j");
const selectScrolled = d.helpScrollTop;
dash.handleInput("\x1b");
const afterSelectEsc = { mode: d.mode, scrollTop: d.helpScrollTop };
dash.handleInput("\x1b"); // exit select -> list

// 2) Dynamic resize: scroll to bottom at 24 rows, resize to 40 rows -> full layout & scrollTop clamped to 0
tui.terminal.rows = 24;
dash.handleInput("?");
dash.handleInput("\x1b[F");
const beforeResizeScrollTop = d.helpScrollTop;
tui.terminal.rows = 40;
const resized40Lines = dash.render(120);
const afterResizeScrollTop = d.helpScrollTop;
// On tall terminal (no overflow), pressing `j` closes help directly
dash.handleInput("j");
const afterTallJ = { mode: d.mode, scrollTop: d.helpScrollTop };

// 3) Compact (8 rows) & minimal (4 rows) + narrow 80 cols must render cleanly without throwing
tui.terminal.rows = 8;
dash.handleInput("?");
const compact8Lines = dash.render(80);
dash.handleInput("j");
const compact8AfterJ = { mode: d.mode, scrollTop: d.helpScrollTop };
tui.terminal.rows = 4;
const minimal4Lines = dash.render(80);
dash.handleInput("q");
const afterCompactQ = { mode: d.mode, scrollTop: d.helpScrollTop };

dash.dispose();
rmSync(root, { recursive: true, force: true });

console.log(JSON.stringify({
	open24Mode,
	top24Text: top24Lines.join("\n"),
	top24LineCount: top24Lines.length,
	top24Width,
	afterUpAtTop,
	mid24Text: mid24Lines.join("\n"),
	mid24Width,
	mid24ScrollTop,
	afterPgDnScrollTop,
	afterDownAtBottom,
	bottom24Text: bottom24Lines.join("\n"),
	bottom24LineCount: bottom24Lines.length,
	bottom24Width,
	afterHomeScrollTop,
	afterEndScrollTop,
	afterPaste,
	selectOpen,
	selectScrolled,
	afterSelectEsc,
	beforeResizeScrollTop,
	resized40Text: resized40Lines.join("\n"),
	afterResizeScrollTop,
	afterTallJ,
	compact8Text: compact8Lines.join("\n"),
	compact8LineCount: compact8Lines.length,
	compact8AfterJ,
	minimal4LineCount: minimal4Lines.length,
	afterCompactQ,
}));
