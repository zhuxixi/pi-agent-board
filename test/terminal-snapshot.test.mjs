import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalModel, defaultParserFactory, feedOutput, whenIdle } from "../src/core/terminal-model.mjs";
import {
	DEFAULT_SCROLLBACK_SNAPSHOT_CAP,
	DEFAULT_SNAPSHOT_FRAME_WIRE_BUDGET_BYTES,
	TERMINAL_SNAPSHOT_VERSION,
	assertSnapshotEquivalence,
	captureTerminalSnapshot,
	hydrateTerminalSnapshot,
	synthesizeFullRedrawFrame,
} from "../src/core/terminal-snapshot.mjs";

/**
 * A4/A5b torture corpus. Each fixture is a chunk sequence fed verbatim (chunk
 * boundaries matter: split escape sequences), optional post-feed resize, and
 * optional per-fixture capture options.
 *
 * @type {Array<{
 *   name: string,
 *   cols?: number,
 *   rows?: number,
 *   chunks: string[],
 *   resize?: { cols: number, rows: number },
 *   scrollbackCap?: number,
 * }>}
 */
const FIXTURES = [
	{
		name: "split-csi-osc-across-chunk-boundaries",
		cols: 20,
		rows: 4,
		chunks: ["\x1b[3", "1mRED\x1b[0m plain\r\n\x1b]2;ti", "tle\x07after osc", "\x1b[4", ";m underline"],
	},
	{
		name: "relative-cursor-moves",
		cols: 20,
		rows: 6,
		chunks: ["row1\r\nrow2\r\nrow3\r\nrow4\x1b[1;1H\x1b[2B\x1b[5Cmid\x1b[4Dback\x1b[B\x1b[Cx\x1b[6;10H"],
	},
	{
		name: "scroll-up-scrollback-spillover",
		cols: 20,
		rows: 6,
		scrollbackCap: 5,
		chunks: Array.from({ length: 20 }, (_, i) => `line ${String(i).padStart(2, "0")}\r\n`),
	},
	{
		name: "sgr-attrs-palette-rgb",
		cols: 40,
		rows: 6,
		chunks: [
			"\x1b[1mbold\x1b[0m \x1b[2mdim\x1b[0m \x1b[3mital\x1b[0m \x1b[4munder\x1b[0m \x1b[5mblink\x1b[0m \x1b[7minv\x1b[0m \x1b[8mhid\x1b[0m \x1b[9mstrike\x1b[0m\r\n",
			"\x1b[31mred\x1b[93mbright-yellow\x1b[0m \x1b[38;5;200mpalette200\x1b[0m \x1b[44mon-blue\x1b[0m \x1b[105mon-bright-magenta\x1b[0m\r\n",
			"\x1b[38;2;255;0;0mrgb-red-fg\x1b[0m \x1b[48;2;0;255;136mrgb-green-bg\x1b[0m \x1b[1;38;2;10;20;30mcombo\x1b[0m default-tail",
		],
	},
	{
		name: "wide-combining-chars",
		cols: 20,
		rows: 4,
		chunks: ["中文日本語\r\ncafé e\u0301\u0327 mix"],
	},
	{
		name: "cursor-park-mid-row",
		cols: 20,
		rows: 4,
		chunks: ["hello\r\nworld\r\n\x1b[2;4H"],
	},
	{
		// F1 fix fixture (task-2 review): modes exercised in their ON forms —
		// origin (?6h), bracketed paste (?2004h), any-event mouse (?1003h),
		// synchronized output (?2026h) — plus overline (SGR 53) content and a
		// cursor parked mid-row under origin mode. headless v6 homes the cursor
		// on DECOM set AND reset, so this fixture pins the park ordering.
		name: "modes-on-origin-bracketed-mouse-sync-overline",
		cols: 20,
		rows: 6,
		chunks: ["\x1b[?6h\x1b[?2004h\x1b[?1003h\x1b[?2026h", "\x1b[53movline\x1b[0m plain\r\n\x1b[4;2Hmarked"],
	},
	{
		name: "resize-after-content",
		cols: 40,
		rows: 4,
		chunks: ["the quick brown fox jumps over the lazy dog\r\nsecond line here\r\nthird"],
		resize: { cols: 30, rows: 5 },
	},
	{
		name: "wrap-pending-mid-viewport",
		chunks: ["A".repeat(80) + "\r\n" + "B".repeat(80)],
	},
	{
		name: "wrap-pending-bottom-right-corner",
		chunks: ["\x1b[24;1H" + "C".repeat(80)],
	},
	{
		name: "wraparound-disabled",
		cols: 10,
		rows: 4,
		chunks: ["\x1b[?7labcdefghij\x1b[?7hplain"],
	},
	{
		name: "scroll-region-content",
		cols: 20,
		rows: 8,
		chunks: ["head\r\n", "\x1b[3;6r", "\x1b[3;1H", "s1\r\ns2\r\ns3\r\ns4\r\ns5\r\ns6\r\ns7\r\ns8", "\x1b[r"],
	},
	{
		name: "osc8-hyperlinks-viewport-and-scrollback",
		cols: 40,
		rows: 6,
		scrollbackCap: 5,
		chunks: [
			"sb0 \x1b]8;;https://example.com/sb\x1b\\scroll-link\x1b]8;;\x1b\\ tail\r\n",
			"sb1 plain\r\nsb2 plain\r\nsb3 plain\r\n",
			"• \x1b]8;;https://github.com/org/repo/issues/99\x1b\\#99 docs(#173): 建立 GCash 验签失败事件档案\x1b]8;;\x1b\\\r\n",
			"\x1b]8;id=ref1;https://example.com/bel\x07BEL \x1b[1;34mstyled\x1b[0m end\x1b]8;;\x07 plain\r\n",
			"\x1b]8;;https://a.example\x07A\x1b]8;;https://b.example\x07B\x1b]8;;\x07 after",
		],
	},
	{
		name: "osc8-wrap-pending-row",
		cols: 20,
		rows: 4,
		chunks: ["pre \x1b]8;;https://example.com/wrap-end\x070123456789abcdef\x1b]8;;\x07"],
	},
	{
		name: "empty-model",
		cols: 10,
		rows: 3,
		chunks: [],
	},
];

/**
 * @param {(typeof FIXTURES)[number]} fixture
 */
async function buildSourceModel(fixture) {
	const model = createTerminalModel({
		cols: fixture.cols ?? 80,
		rows: fixture.rows ?? 24,
		scrollback: 2000,
		parserFactory: defaultParserFactory,
	});
	for (const chunk of fixture.chunks) feedOutput(model, chunk);
	if (fixture.resize) {
		const { resizeTerminalModel } = await import("../src/core/terminal-model.mjs");
		resizeTerminalModel(model, fixture.resize.cols, fixture.resize.rows);
	}
	await whenIdle(model);
	return model;
}

for (const fixture of FIXTURES) {
	test(`snapshot round-trip: ${fixture.name}`, async () => {
		const source = await buildSourceModel(fixture);
		const dto = await captureTerminalSnapshot(source, { scrollbackCap: fixture.scrollbackCap });
		assert.equal(dto.version, TERMINAL_SNAPSHOT_VERSION);
		assert.equal(dto.snapshotSeq, source.lastSeq);
		const hydrated = await hydrateTerminalSnapshot(dto);
		assertSnapshotEquivalence(source, hydrated, {
			scrollbackCap: fixture.scrollbackCap ?? DEFAULT_SCROLLBACK_SNAPSHOT_CAP,
		});
	});
}

test("modes-on fixture: DECOM homing + overline round-trip (task-2 review F1/F2)", async () => {
	const fixture = FIXTURES.find((f) => f.name === "modes-on-origin-bracketed-mouse-sync-overline");
	const source = await buildSourceModel(fixture);
	assert.equal(source.parser.modes.originMode, true, "precondition: origin on");
	assert.equal(source.parser.modes.bracketedPasteMode, true, "precondition: bracketed paste on");
	assert.equal(source.parser.modes.mouseTrackingMode, "any", "precondition: any-event mouse tracking");
	assert.equal(source.parser.modes.synchronizedOutputMode, true, "precondition: synchronized output on");
	const dto = await captureTerminalSnapshot(source);
	const hydrated = await hydrateTerminalSnapshot(dto);
	assertSnapshotEquivalence(source, hydrated);
	// Named regression pin: the parked cursor must survive the origin-mode
	// restore (DECOM homing would otherwise leave the hydrated cursor home).
	const bufS = source.parser.buffer.active;
	const bufH = hydrated.parser.buffer.active;
	assert.equal(bufH.cursorX, bufS.cursorX, "cursor.x lost to DECOM homing");
	assert.equal(bufH.cursorY, bufS.cursorY, "cursor.y lost to DECOM homing");
});

test("wrap-pending cursor is captured faithfully, never clamped", async () => {
	const model = createTerminalModel({ cols: 10, rows: 3, scrollback: 50, parserFactory: defaultParserFactory });
	feedOutput(model, "abcdefghij");
	await whenIdle(model);
	const dto = await captureTerminalSnapshot(model);
	// The parser is wrap-pending: cursorX equals cols (Task-1 review ruling).
	assert.equal(dto.cursor.x, 10);
	assert.equal(dto.cursor.x, model.cols);
	// The synthesized frame reproduces wrap-pending in an independent parser.
	const frame = await synthesizeFullRedrawFrame(dto);
	const fresh = createTerminalModel({ cols: 10, rows: 3, scrollback: 50, parserFactory: defaultParserFactory });
	feedOutput(fresh, frame);
	await whenIdle(fresh);
	const buf = /** @type {any} */ (fresh.parser).buffer.active;
	assert.equal(buf.cursorX, 10);
	assert.equal(buf.cursorY, 0);
	assertSnapshotEquivalence(model, fresh);
});

test("scrollbackTruncated flags capped scrollback; uncapped capture carries all of it", async () => {
	const model = createTerminalModel({ cols: 20, rows: 6, scrollback: 50, parserFactory: defaultParserFactory });
	for (let i = 0; i < 20; i++) feedOutput(model, `line ${String(i).padStart(2, "0")}\r\n`);
	await whenIdle(model);
	const capped = await captureTerminalSnapshot(model, { scrollbackCap: 5 });
	assert.equal(capped.scrollbackTruncated, true);
	assert.equal(capped.scrollback.length, 5);
	// Closest-to-viewport lines are the ones kept (lines 15..19 + the trailing
	// blank row are the viewport; line 19's own CRLF parked the cursor below it).
	assert.match(cellsText(capped.scrollback.at(-1)), /line 14/);
	const full = await captureTerminalSnapshot(model, { scrollbackCap: 256 });
	assert.equal(full.scrollbackTruncated, false);
	assert.equal(full.scrollback.length, 15);
	assert.match(cellsText(full.scrollback[0]), /line 00/);
});

test("hydrate rejects unknown snapshot versions and malformed DTOs", async () => {
	const wrongVersion = /** @type {any} */ ({ version: 999, kind: "terminal_snapshot" });
	await assert.rejects(() => hydrateTerminalSnapshot(wrongVersion), /unsupported terminal snapshot/);
	await assert.rejects(() => hydrateTerminalSnapshot(/** @type {any} */ ({ version: 1, kind: "terminal_snapshot" })), TypeError);
	await assert.rejects(
		() => hydrateTerminalSnapshot(/** @type {any} */ ({ version: 1, kind: "terminal_snapshot", cols: 0, rows: 24 })),
		TypeError,
	);
	await assert.rejects(
		() => hydrateTerminalSnapshot(/** @type {any} */ ({ version: 1, kind: "terminal_snapshot", cols: 10, rows: 3, links: "bad" })),
		TypeError,
	);
	await assert.rejects(
		() => hydrateTerminalSnapshot(/** @type {any} */ ({ version: 1, kind: "terminal_snapshot", cols: 10, rows: 3, links: [123] })),
		TypeError,
	);
});

test("OSC 8 hyperlinks survive snapshot DTO JSON round-trip, hydration, and dirty-terminal redraw (issue #338)", async () => {
	const model = createTerminalModel({ cols: 50, rows: 4, scrollback: 50, parserFactory: defaultParserFactory });
	// Push an older link past scrollbackCap=2 (baseY=3 with 4 viewport rows) so it must not leak into dto.links.
	feedOutput(model, "\x1b]8;;https://example.com/evicted\x07evicted\x1b]8;;\x07\r\n");
	feedOutput(model, "pad-1\r\npad-2\r\npad-3\r\npad-4\r\n");
	feedOutput(
		model,
		"• \x1b]8;;https://github.com/zhuxixi/pi-agent-board/issues/99\x1b\\#99 建立档案\x1b]8;;\x1b\\ plain " +
			"\x1b]8;;https://github.com/zhuxixi/pi-agent-board/issues/99\x07again\x1b]8;;\x07\r\n" +
			"no-link-row",
	);
	await whenIdle(model);

	const dto = await captureTerminalSnapshot(model, { scrollbackCap: 2 });
	assert.deepEqual(dto.links, ["https://github.com/zhuxixi/pi-agent-board/issues/99"], "links table deduplicates and excludes scrolled-out URIs");
	const wireDto = JSON.parse(JSON.stringify(dto));

	// Hydrate into a fresh parser.
	const hydrated = await hydrateTerminalSnapshot(wireDto);
	assertSnapshotEquivalence(model, hydrated, { scrollbackCap: 2 });

	// Redraw onto a dirty terminal that currently has an unclosed OSC 8 link.
	const dirty = createTerminalModel({ cols: 50, rows: 4, scrollback: 50, parserFactory: defaultParserFactory });
	feedOutput(dirty, "\x1b]8;;https://stale.example/leak\x07STALE OPEN LINK");
	await whenIdle(dirty);
	const frame = await synthesizeFullRedrawFrame(wireDto);
	feedOutput(dirty, frame);
	await whenIdle(dirty);
	assertSnapshotEquivalence(model, dirty, { scrollbackCap: 2 });

	// Verify exact cell link boundaries and that subsequent live output inherits no link.
	feedOutput(dirty, " post-snapshot");
	await whenIdle(dirty);
	const buf = /** @type {any} */ (dirty.parser).buffer.active;
	const svc = /** @type {any} */ (dirty.parser)._core._oscLinkService;
	const cellUri = (row, col) => {
		const cell = buf.getLine(buf.baseY + row).getCell(col);
		if (!cell?.hasExtendedAttrs?.()) return null;
		const id = cell.extended?.urlId ?? 0;
		return id ? (svc.getLinkData(id)?.uri ?? null) : null;
	};
	// Viewport rows (4): [0]=pad-3, [1]=pad-4, [2]=• #99..., [3]=no-link-row post-snapshot
	assert.equal(cellUri(2, 0), null, "bullet before link has no URI");
	assert.equal(cellUri(2, 2), "https://github.com/zhuxixi/pi-agent-board/issues/99", "link start keeps URI");
	assert.equal(cellUri(2, 6), "https://github.com/zhuxixi/pi-agent-board/issues/99", "CJK wide char inside link keeps URI");
	assert.equal(cellUri(2, 15), null, "plain text between repeated links has no URI");
	assert.equal(cellUri(2, 21), "https://github.com/zhuxixi/pi-agent-board/issues/99", "second span of deduplicated URI keeps URI");
	assert.equal(cellUri(2, 26), null, "trailing cells after link have no URI");
	assert.equal(cellUri(3, 0), null, "following plain row has no URI");
	assert.equal(cellUri(3, 12), null, "live text after snapshot redraw inherits no URI");

	// Link-free snapshots must omit dto.links entirely.
	const plain = createTerminalModel({ cols: 20, rows: 3, parserFactory: defaultParserFactory });
	feedOutput(plain, "plain text only");
	await whenIdle(plain);
	const plainDto = await captureTerminalSnapshot(plain);
	assert.equal(plainDto.links, undefined);
});

test("assertSnapshotEquivalence detects dropped or altered OSC 8 links and ignores registration order", async () => {
	const linked = createTerminalModel({ cols: 30, rows: 3, parserFactory: defaultParserFactory });
	const plain = createTerminalModel({ cols: 30, rows: 3, parserFactory: defaultParserFactory });
	const other = createTerminalModel({ cols: 30, rows: 3, parserFactory: defaultParserFactory });
	feedOutput(linked, "\x1b]8;;https://example.com/check\x07click\x1b]8;;\x07");
	feedOutput(plain, "click");
	feedOutput(other, "\x1b]8;;https://example.com/other\x07click\x1b]8;;\x07");
	await Promise.all([whenIdle(linked), whenIdle(plain), whenIdle(other)]);
	assert.throws(() => assertSnapshotEquivalence(linked, plain), /https:\/\/example\.com\/check/);
	assert.throws(() => assertSnapshotEquivalence(linked, other), /https:\/\/example\.com\/check/);

	// Registration order independence: modelA registers B first (then clears it), then A and B;
	// modelB only registers A then B — cell URIs match even though internal urlIds differ.
	const modelA = createTerminalModel({ cols: 30, rows: 3, parserFactory: defaultParserFactory });
	const modelB = createTerminalModel({ cols: 30, rows: 3, parserFactory: defaultParserFactory });
	feedOutput(modelA, "\x1b]8;;https://b.example\x07tmp\x1b]8;;\x07\x1b[2J\x1b[H\x1b]8;;https://a.example\x07A\x1b]8;;\x07 \x1b]8;;https://b.example\x07B\x1b]8;;\x07");
	feedOutput(modelB, "\x1b]8;;https://a.example\x07A\x1b]8;;\x07 \x1b]8;;https://b.example\x07B\x1b]8;;\x07");
	await Promise.all([whenIdle(modelA), whenIdle(modelB)]);
	assertSnapshotEquivalence(modelA, modelB);
});

test("frame synthesis sanitizes control bytes in DTO links and tolerates invalid link indices", async () => {
	const base = createTerminalModel({ cols: 20, rows: 2, parserFactory: defaultParserFactory });
	feedOutput(base, "abc");
	await whenIdle(base);
	const dto = await captureTerminalSnapshot(base);
	dto.links = ["https://example.com/\x07\x1b[31mINJECT\x9c\npath", "\x07\x1b"];
	dto.viewport[0][0] = ["a", -1, -1, 0, 0];
	dto.viewport[0][1] = ["b", -1, -1, 0, 1]; // sanitizes to empty → no link
	dto.viewport[0][2] = ["c", -1, -1, 0, 99]; // out-of-range → no link

	const frame = await synthesizeFullRedrawFrame(dto);
	assert.ok(frame.includes("\x1b]8;;https://example.com/[31mINJECTpath\x07"), "control bytes stripped from OSC 8 URI");
	assert.ok(!frame.includes("\x1b[31m"), "injected SGR escape sequence cannot survive sanitization");

	const hydrated = await hydrateTerminalSnapshot(dto);
	const buf = /** @type {any} */ (hydrated.parser).buffer.active;
	const svc = /** @type {any} */ (hydrated.parser)._core._oscLinkService;
	const line = buf.getLine(buf.baseY);
	const c0 = line.getCell(0);
	const c1 = line.getCell(1);
	const c2 = line.getCell(2);
	assert.equal(c0.isFgDefault(), true, "sanitized URI did not leak color SGR onto cell");
	assert.equal(svc.getLinkData(c0.extended.urlId)?.uri, "https://example.com/[31mINJECTpath");
	assert.equal(c1.hasExtendedAttrs() ? c1.extended?.urlId ?? 0 : 0, 0, "control-only URI attaches no link");
	assert.equal(c2.hasExtendedAttrs() ? c2.extended?.urlId ?? 0 : 0, 0, "out-of-range linkIndex attaches no link");
});

test("link-dense 200x50 + 256sb frame stays under 128 KiB wire cap and prioritizes viewport links (PR #339 CR issue-1)", async (t) => {
	const cols = 200;
	const rows = 50;
	const model = createTerminalModel({ cols, rows, scrollback: 2000, parserFactory: defaultParserFactory });
	t.after(() => model.parser.dispose());
	const totalLines = rows + DEFAULT_SCROLLBACK_SNAPSHOT_CAP;
	for (let i = 0; i < totalLines; i++) {
		let line = `\x1b[32m#${String(i).padStart(3, "0")}\x1b[0m `;
		for (let j = 0; j < 4; j++) {
			const uri = `https://github.com/zhuxixi/pi-agent-board/blob/main/src/core/module-${j}.mjs#L${i}`;
			line += `\x1b]8;;${uri}\x07mod-${j}:${i}\x1b]8;;\x07 `;
		}
		feedOutput(model, line + (i + 1 < totalLines ? "\r\n" : ""));
	}
	await whenIdle(model);

	const dto = await captureTerminalSnapshot(model);
	const unboundedFrame = await synthesizeFullRedrawFrame(dto, { maxWireBytes: Infinity });
	const unboundedWireBytes = Buffer.byteLength(JSON.stringify({ type: "snapshot_frame", frameVersion: 1, data: unboundedFrame }) + "\n");
	assert.ok(unboundedWireBytes > 128 * 1024, `precondition: unbounded wire size (${unboundedWireBytes}) exceeds 128 KiB`);

	const frame = await synthesizeFullRedrawFrame(dto);
	const wireBytes = Buffer.byteLength(JSON.stringify({ type: "snapshot_frame", frameVersion: 1, data: frame }) + "\n");
	assert.ok(
		wireBytes <= DEFAULT_SNAPSHOT_FRAME_WIRE_BUDGET_BYTES,
		`budgeted wire size ${wireBytes} must fit within ${DEFAULT_SNAPSHOT_FRAME_WIRE_BUDGET_BYTES}`,
	);
	assert.ok(wireBytes < 128 * 1024, `budgeted wire size ${wireBytes} must stay below 128 KiB WS maxPayload`);

	// Hydrate and verify bottom viewport links survived while degraded scrollback kept text & styling cleanly.
	const hydrated = createTerminalModel({ cols, rows, scrollback: 2000, parserFactory: defaultParserFactory });
	t.after(() => hydrated.parser.dispose());
	feedOutput(hydrated, frame);
	await whenIdle(hydrated);
	const buf = /** @type {any} */ (hydrated.parser).buffer.active;
	const svc = /** @type {any} */ (hydrated.parser)._core._oscLinkService;
	const cellUriAt = (absRow, col) => {
		const cell = buf.getLine(absRow)?.getCell(col);
		if (!cell?.hasExtendedAttrs?.()) return null;
		const id = cell.extended?.urlId ?? 0;
		return id ? (svc.getLinkData(id)?.uri ?? null) : null;
	};
	// Last viewport row (i = totalLines - 1) must keep its OSC 8 links.
	const lastLineIdx = totalLines - 1;
	assert.equal(
		cellUriAt(buf.baseY + rows - 1, 5),
		`https://github.com/zhuxixi/pi-agent-board/blob/main/src/core/module-0.mjs#L${lastLineIdx}`,
		"visible bottom viewport row retains its hyperlinks",
	);
	// Oldest scrollback row (i = 0) degraded to link-free but kept exact text and green SGR prefix.
	const oldestLine = buf.getLine(0);
	assert.match(oldestLine.translateToString(true), /^#000 mod-0:0 mod-1:0 mod-2:0 mod-3:0/);
	assert.equal(oldestLine.getCell(0).getFgColor(), 2, "degraded scrollback row preserves SGR foreground color");
	assert.equal(cellUriAt(0, 5), null, "oldest scrollback row degraded to link-free under budget");
	// Post-snapshot live output must never inherit an open hyperlink.
	feedOutput(hydrated, " live-tail");
	await whenIdle(hydrated);
	assert.equal(cellUriAt(buf.baseY + rows - 1, cols - 1), null);
});

test("OSC 8 wire budget handles over-budget base frames, wrap-pending 2x cost, and oversized URIs", async (t) => {
	// 1) Base frame already exceeds maxWireBytes → OSC 8 adds zero bytes.
	const overModel = createTerminalModel({ cols: 30, rows: 3, parserFactory: defaultParserFactory });
	t.after(() => overModel.parser.dispose());
	feedOutput(overModel, "\x1b]8;;https://example.com/a\x07hello\x1b]8;;\x07 world");
	await whenIdle(overModel);
	const overDto = await captureTerminalSnapshot(overModel);
	const linkFreeDto = { ...overDto, links: undefined };
	const zeroBudgetFrame = await synthesizeFullRedrawFrame(overDto, { maxWireBytes: 100 });
	const plainFrame = await synthesizeFullRedrawFrame(linkFreeDto);
	assert.equal(zeroBudgetFrame, plainFrame, "when base frame already exceeds budget, OSC 8 adds zero bytes");

	// 2) Wrap-pending cursor row re-emits via parkCursor (2x OSC 8 cost): exact wire cap still holds.
	const wrapModel = createTerminalModel({ cols: 20, rows: 2, parserFactory: defaultParserFactory });
	t.after(() => wrapModel.parser.dispose());
	feedOutput(
		wrapModel,
		"\x1b]8;;https://example.com/first\x070123456789\x1b]8;;\x07" +
			"\x1b]8;;https://example.com/second\x07abcdefghij\x1b]8;;\x07",
	);
	await whenIdle(wrapModel);
	const wrapDto = await captureTerminalSnapshot(wrapModel);
	assert.equal(wrapDto.cursor.x, 20, "precondition: wrap-pending cursor");
	const wrapBaseFrame = await synthesizeFullRedrawFrame({ ...wrapDto, links: undefined });
	const wrapBaseWire = Buffer.byteLength(JSON.stringify({ type: "snapshot_frame", frameVersion: 1, data: wrapBaseFrame }) + "\n");
	// One span emitted twice costs 2 * (32 + "https://example.com/first".length) = 2 * 57 = 114 bytes.
	// Allow enough for span 0 twice (114), but NOT span 0 + span 1 twice (230).
	const tightWrapBudget = wrapBaseWire + 130;
	const wrapFrame = await synthesizeFullRedrawFrame(wrapDto, { maxWireBytes: tightWrapBudget });
	const wrapWire = Buffer.byteLength(JSON.stringify({ type: "snapshot_frame", frameVersion: 1, data: wrapFrame }) + "\n");
	assert.ok(wrapWire <= tightWrapBudget, `wrap-pending wire size ${wrapWire} must respect 2x budget ${tightWrapBudget}`);
	const wrapHydrated = createTerminalModel({ cols: 20, rows: 2, parserFactory: defaultParserFactory });
	t.after(() => wrapHydrated.parser.dispose());
	feedOutput(wrapHydrated, wrapFrame);
	await whenIdle(wrapHydrated);
	const wBuf = /** @type {any} */ (wrapHydrated.parser).buffer.active;
	const wSvc = /** @type {any} */ (wrapHydrated.parser)._core._oscLinkService;
	assert.equal(wBuf.cursorX, 20, "wrap-pending cursor survives budgeted re-emission");
	const wLine = wBuf.getLine(wBuf.baseY);
	assert.equal(wSvc.getLinkData(wLine.getCell(0).extended.urlId)?.uri, "https://example.com/first", "first span kept on wrap-pending row");
	assert.equal(wLine.getCell(10).hasExtendedAttrs() ? wLine.getCell(10).extended?.urlId ?? 0 : 0, 0, "second span dropped to honor 2x budget");

	// 3) Single oversized URI on bottom row does not starve normal link on the row above.
	const giantModel = createTerminalModel({ cols: 30, rows: 2, parserFactory: defaultParserFactory });
	t.after(() => giantModel.parser.dispose());
	const giantUri = `https://example.com/${"x".repeat(400)}`;
	feedOutput(
		giantModel,
		"\x1b]8;;https://example.com/ok\x07normal\x1b]8;;\x07\r\n" +
			`\x1b]8;;${giantUri}\x07giant\x1b]8;;\x07`,
	);
	await whenIdle(giantModel);
	const giantDto = await captureTerminalSnapshot(giantModel);
	const giantBaseFrame = await synthesizeFullRedrawFrame({ ...giantDto, links: undefined });
	const giantBaseWire = Buffer.byteLength(JSON.stringify({ type: "snapshot_frame", frameVersion: 1, data: giantBaseFrame }) + "\n");
	const giantBudget = giantBaseWire + 100; // fits normal (32+22=54) but not giant (32+420=452)
	const giantFrame = await synthesizeFullRedrawFrame(giantDto, { maxWireBytes: giantBudget });
	const giantWire = Buffer.byteLength(JSON.stringify({ type: "snapshot_frame", frameVersion: 1, data: giantFrame }) + "\n");
	assert.ok(giantWire <= giantBudget, `wire size ${giantWire} stays within ${giantBudget}`);
	assert.ok(giantFrame.includes("https://example.com/ok"), "normal link survives when giant URI is skipped");
	assert.ok(!giantFrame.includes(giantUri), "oversized URI is skipped");
});

test("frame is self-contained on a dirty terminal (wire route B precondition)", async () => {
	const source = createTerminalModel({ cols: 20, rows: 4, scrollback: 50, parserFactory: defaultParserFactory });
	feedOutput(source, "clean source content\r\nsecond line\x1b[2;5H");
	await whenIdle(source);
	const dto = await captureTerminalSnapshot(source);
	// Dirty target: pre-existing content, scroll region set, SGR left active,
	// cursor mid-screen.
	const target = createTerminalModel({ cols: 20, rows: 4, scrollback: 50, parserFactory: defaultParserFactory });
	feedOutput(target, "STALE GARBAGE LINES\r\nMORE STALE\r\nEVEN MORE\r\nSTUFF\x1b[2;10r\x1b[4;4H\x1b[1;31m");
	await whenIdle(target);
	const frame = await synthesizeFullRedrawFrame(dto);
	feedOutput(target, frame);
	await whenIdle(target);
	assertSnapshotEquivalence(source, target);
});

test("route decision evidence: equivalence, payload sizes, latency on a realistic 80x24+256sb state", async () => {
	const model = createTerminalModel({ parserFactory: defaultParserFactory });
	// Deterministic pseudo-random SGR mix: 300 lines in 30 chunks → 276
	// scrollback lines (just past the default cap, exercising truncation).
	let seed = 42;
	const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
	for (let c = 0; c < 30; c++) {
		let chunk = "";
		for (let i = 0; i < 10; i++) {
			const n = c * 10 + i;
			const fg = 30 + Math.floor(rnd() * 8);
			const bg = 40 + Math.floor(rnd() * 8);
			const bold = rnd() < 0.3 ? "1;" : "";
			chunk += `\x1b[${bold}${fg};${bg}mline ${String(n).padStart(4, "0")} ${"x".repeat(40)}\x1b[0m\r\n`;
		}
		feedOutput(model, chunk);
	}
	await whenIdle(model);

	let t0 = performance.now();
	const dto = await captureTerminalSnapshot(model);
	const captureMs = performance.now() - t0;
	const dtoJson = JSON.stringify(dto);
	t0 = performance.now();
	const frame = await synthesizeFullRedrawFrame(dto);
	const synthMs = performance.now() - t0;
	t0 = performance.now();
	const hydrated = await hydrateTerminalSnapshot(dto);
	const hydrateMs = performance.now() - t0;
	assertSnapshotEquivalence(model, hydrated);

	/** @type {Record<string, boolean>} */
	const corpus = {};
	for (const fixture of FIXTURES) {
		const src = await buildSourceModel(fixture);
		const d = await captureTerminalSnapshot(src, { scrollbackCap: fixture.scrollbackCap });
		const h = await hydrateTerminalSnapshot(d);
		try {
			assertSnapshotEquivalence(src, h, { scrollbackCap: fixture.scrollbackCap ?? DEFAULT_SCROLLBACK_SNAPSHOT_CAP });
			corpus[fixture.name] = true;
		} catch (err) {
			corpus[fixture.name] = false;
			console.log(`EVIDENCE corpus failure in ${fixture.name}:`, /** @type {Error} */ (err).message);
		}
	}
	const passCount = Object.values(corpus).filter(Boolean).length;

	const evidence = {
		corpusTotal: FIXTURES.length,
		corpusPass: passCount,
		dtoBytes: Buffer.byteLength(dtoJson),
		frameBytes: Buffer.byteLength(frame),
		captureMs: Number(captureMs.toFixed(2)),
		synthMs: Number(synthMs.toFixed(2)),
		hydrateMs: Number(hydrateMs.toFixed(2)),
		scrollbackLines: dto.scrollback.length,
		scrollbackTruncated: dto.scrollbackTruncated,
	};
	console.log("EVIDENCE " + JSON.stringify(evidence));
	// Loose sanity guards here; hard thresholds are Task 4's (A11) job.
	assert.equal(evidence.corpusPass, evidence.corpusTotal, "every corpus fixture must round-trip");
	assert.ok(evidence.captureMs < 500, `capture latency ${evidence.captureMs}ms`);
	assert.ok(evidence.synthMs < 500, `frame synthesis latency ${evidence.synthMs}ms`);
	assert.ok(evidence.hydrateMs < 1000, `hydrate latency ${evidence.hydrateMs}ms`);
});

/**
 * @param {import("../src/core/terminal-snapshot.mjs").SnapshotCell[]} cells
 */
function cellsText(cells) {
	return cells.map((c) => (Array.isArray(c) ? c[0] : c)).join("");
}
