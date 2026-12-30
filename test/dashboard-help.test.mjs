import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import {
	buildHelpDialogLines,
	computeHelpViewport,
	HELP_KEY_ROWS,
	resolveHelpKeyAction,
} from "../src/ui/dashboard-help.mjs";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const PROBE = join(ROOT_DIR, "test-support", "help-scroll-probe.ts");

const PLAIN_THEME = {
	fg: (_color, text) => text,
	bold: (text) => text,
};

const KEY_MAP = {
	up: "up",
	down: "down",
	pageUp: "pageUp",
	pageDown: "pageDown",
	home: "home",
	end: "end",
};

const FAKE_MATCH = (data, key) =>
	(key === "up" && data === "\x1b[A")
	|| (key === "down" && data === "\x1b[B")
	|| (key === "pageUp" && data === "\x1b[5~")
	|| (key === "pageDown" && data === "\x1b[6~")
	|| (key === "home" && data === "\x1b[H")
	|| (key === "end" && data === "\x1b[F");

test("A1: computeHelpViewport selects full/scroll/compact/minimal layouts and conserves row counts", () => {
	const total = HELP_KEY_ROWS.length;
	assert.equal(total, 27);

	// 40 and 33 rows fit all 27 rows + 6 chrome/border lines without overflow
	for (const rows of [40, 33]) {
		const vp = computeHelpViewport(total, rows, 5);
		assert.equal(vp.layout, "full");
		assert.equal(vp.overflow, false);
		assert.equal(vp.bodyCapacity, total);
		assert.equal(vp.scrollTop, 0);
		assert.equal(vp.maxScrollTop, 0);
		assert.equal(vp.hiddenAbove, 0);
		assert.equal(vp.hiddenBelow, 0);
	}

	// 32 rows overflows by exactly 1 row
	const vp32 = computeHelpViewport(total, 32, 0);
	assert.equal(vp32.layout, "scroll");
	assert.equal(vp32.overflow, true);
	assert.equal(vp32.bodyCapacity, 26);
	assert.equal(vp32.maxScrollTop, 1);
	assert.equal(vp32.hiddenBelow, 1);

	// 24 rows: 24 - 2 borders - 4 chrome = 18 visible rows, 9 hidden
	const vp24 = computeHelpViewport(total, 24, 0);
	assert.equal(vp24.layout, "scroll");
	assert.equal(vp24.overflow, true);
	assert.equal(vp24.bodyCapacity, 18);
	assert.equal(vp24.maxScrollTop, 9);
	assert.equal(vp24.hiddenAbove, 0);
	assert.equal(vp24.hiddenBelow, 9);
	assert.equal(vp24.pageStep, 17);

	// Clamping & conservation across every layout tier (12, 9, 8, 5, 4, 1)
	for (const [rows, expectedLayout, expectedCap] of [
		[12, "scroll", 6],
		[9, "scroll", 3],
		[8, "compact", 4],
		[5, "compact", 1],
		[4, "minimal", 2],
		[1, "minimal", 1],
	]) {
		const vpMid = computeHelpViewport(total, rows, 3);
		assert.equal(vpMid.layout, expectedLayout, `rows=${rows}`);
		assert.equal(vpMid.bodyCapacity, expectedCap, `rows=${rows}`);
		assert.equal(vpMid.hiddenAbove + vpMid.bodyCapacity + vpMid.hiddenBelow, total, `rows=${rows}`);

		const vpPastEnd = computeHelpViewport(total, rows, 999);
		assert.equal(vpPastEnd.scrollTop, vpPastEnd.maxScrollTop, `rows=${rows} clamps high`);
		assert.equal(vpPastEnd.hiddenBelow, 0, `rows=${rows} at end`);

		const vpNeg = computeHelpViewport(total, rows, -10);
		assert.equal(vpNeg.scrollTop, 0, `rows=${rows} clamps low`);
		assert.equal(vpNeg.hiddenAbove, 0, `rows=${rows} at start`);
	}

	// Small row list fitting in compact mode without needing scroll reports overflow=false
	const smallCompact = computeHelpViewport(2, 6, 0);
	assert.equal(smallCompact.layout, "compact");
	assert.equal(smallCompact.overflow, false);
	assert.equal(smallCompact.maxScrollTop, 0);
});

test("A2: resolveHelpKeyAction routes scroll keys when overflowing and closes on any key when not", () => {
	const vpOverflow = computeHelpViewport(27, 24, 0);
	assert.deepEqual(resolveHelpKeyAction("j", vpOverflow, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 1 });
	assert.deepEqual(resolveHelpKeyAction("\x1b[B", vpOverflow, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 1 });
	assert.deepEqual(resolveHelpKeyAction("k", vpOverflow, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 0 });
	assert.deepEqual(resolveHelpKeyAction("\x1b[A", vpOverflow, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 0 });
	assert.deepEqual(resolveHelpKeyAction("\x1b[6~", vpOverflow, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 9 });
	assert.deepEqual(resolveHelpKeyAction("\x1b[F", vpOverflow, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 9 });

	const vpBottom = computeHelpViewport(27, 24, 9);
	assert.deepEqual(resolveHelpKeyAction("j", vpBottom, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 9 });
	assert.deepEqual(resolveHelpKeyAction("\x1b[5~", vpBottom, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 0 });
	assert.deepEqual(resolveHelpKeyAction("\x1b[H", vpBottom, FAKE_MATCH, KEY_MAP), { type: "scroll", nextScrollTop: 0 });

	// Non-scroll keys and bracketed pastes close even while overflowing
	for (const key of ["\x1b", "q", "?", "x", " ", "\r", "\x1b[200~j\x1b[201~"]) {
		assert.deepEqual(resolveHelpKeyAction(key, vpOverflow, FAKE_MATCH, KEY_MAP), { type: "close" }, `key=${JSON.stringify(key)}`);
	}

	// Non-overflowing viewport closes on every key including j/k/arrows
	const vpFull = computeHelpViewport(27, 40, 0);
	for (const key of ["j", "k", "\x1b[B", "\x1b[A", "\x1b[6~", "\x1b[H", "\x1b[F", "q"]) {
		assert.deepEqual(resolveHelpKeyAction(key, vpFull, FAKE_MATCH, KEY_MAP), { type: "close" }, `full key=${JSON.stringify(key)}`);
	}
});

test("buildHelpDialogLines formats indicators and footers cleanly across layouts", () => {
	const formatted = HELP_KEY_ROWS.map(([k, v]) => `  ${k.padEnd(14)} ${v}`);

	const full = buildHelpDialogLines(formatted, { terminalRows: 40, scrollTop: 0, returnMode: "list", theme: PLAIN_THEME });
	assert.equal(full.lines.length, 31);
	assert.match(full.lines.at(-1), /press any key to return to list/);

	const scrollTop = buildHelpDialogLines(formatted, { terminalRows: 24, scrollTop: 0, returnMode: "select", theme: PLAIN_THEME });
	assert.equal(scrollTop.lines.length, 22); // +2 borders = 24
	assert.equal(scrollTop.lines[1], "");
	assert.match(scrollTop.lines.at(-2), /↓ 9 more/);
	assert.match(scrollTop.lines.at(-1), /1–18\/27.*return to select/);

	const scrollMid = buildHelpDialogLines(formatted, { terminalRows: 24, scrollTop: 4, returnMode: "list", theme: PLAIN_THEME });
	assert.equal(scrollMid.lines.length, 22);
	assert.match(scrollMid.lines[1], /↑ 4 more/);
	assert.match(scrollMid.lines.at(-2), /↓ 5 more/);
	assert.match(scrollMid.lines.at(-1), /5–22\/27/);

	const compact = buildHelpDialogLines(formatted, { terminalRows: 8, scrollTop: 2, returnMode: "list", theme: PLAIN_THEME });
	assert.equal(compact.lines.length, 6); // +2 borders = 8
	assert.match(compact.lines.at(-1), /3–6\/27/);

	const minimal = buildHelpDialogLines(formatted, { terminalRows: 4, scrollTop: 0, returnMode: "list", theme: PLAIN_THEME });
	assert.equal(minimal.lines.length, 2);
});

test("A3/A4/A5: DashboardComponent help overlay scrolls cleanly at 24 rows, keeps stable width, and adapts on resize (issue #246)", () => {
	const out = JSON.parse(execFileSync(process.execPath, ["--experimental-transform-types", PROBE], { encoding: "utf8", timeout: 30_000 }));

	// A3: 24-row viewport keeps intact borders, footer, scroll markers, and reaches bottom In-* rows
	assert.equal(out.open24Mode, "help");
	assert.equal(out.top24LineCount, 24);
	assert.match(out.top24Text, /┌─+┐/);
	assert.match(out.top24Text, /└─+┘/);
	assert.match(out.top24Text, /↓ 9 more/);
	assert.match(out.top24Text, /1–18\/27/);
	assert.doesNotMatch(out.top24Text, /In evidence/);

	assert.deepEqual(out.afterUpAtTop, { mode: "help", scrollTop: 0 });
	assert.equal(out.mid24ScrollTop, 4);
	assert.match(out.mid24Text, /↑ 4 more/);
	assert.match(out.mid24Text, /↓ 5 more/);

	assert.equal(out.afterPgDnScrollTop, 9);
	assert.deepEqual(out.afterDownAtBottom, { mode: "help", scrollTop: 9 });
	assert.equal(out.bottom24LineCount, 24);
	assert.match(out.bottom24Text, /┌─+┐/);
	assert.match(out.bottom24Text, /└─+┘/);
	assert.match(out.bottom24Text, /↑ 9 more/);
	assert.match(out.bottom24Text, /In select/);
	assert.match(out.bottom24Text, /In peek/);
	assert.match(out.bottom24Text, /In session/);
	assert.match(out.bottom24Text, /In evidence/);

	assert.equal(out.afterHomeScrollTop, 0);
	assert.equal(out.afterEndScrollTop, 9);
	assert.deepEqual(out.afterPaste, { mode: "list", scrollTop: 0 });

	// A4: box border width stays identical across top, mid, and bottom scroll positions
	assert.ok(out.top24Width > 40, `expected valid box width, got ${out.top24Width}`);
	assert.equal(out.mid24Width, out.top24Width);
	assert.equal(out.bottom24Width, out.top24Width);

	// Reopen from select resets scrollTop and returns to select
	assert.deepEqual(out.selectOpen, { mode: "help", returnMode: "select", scrollTop: 0 });
	assert.equal(out.selectScrolled, 1);
	assert.deepEqual(out.afterSelectEsc, { mode: "select", scrollTop: 0 });

	// A5: dynamic resize 24 -> 40 clamps scrollTop to 0 and restores non-overflowing behavior
	assert.equal(out.beforeResizeScrollTop, 9);
	assert.equal(out.afterResizeScrollTop, 0);
	assert.match(out.resized40Text, /press any key to return to list/);
	assert.match(out.resized40Text, /In evidence/);
	assert.deepEqual(out.afterTallJ, { mode: "list", scrollTop: 0 });

	// Compact (8 rows) & minimal (4 rows) at 80 cols stay bounded and interactive
	assert.equal(out.compact8LineCount, 8);
	assert.match(out.compact8Text, /┌─+┐/);
	assert.match(out.compact8Text, /└─+┘/);
	assert.deepEqual(out.compact8AfterJ, { mode: "help", scrollTop: 1 });
	assert.equal(out.minimal4LineCount, 4);
	assert.deepEqual(out.afterCompactQ, { mode: "list", scrollTop: 0 });
});
