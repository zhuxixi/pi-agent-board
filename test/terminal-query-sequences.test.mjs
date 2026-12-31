import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CELL_DIMENSIONS, extractOscQuerySequences, toCellSizeReport, toColorSchemeReport, colorSchemeForBackgroundRgb, OSC_QUERY_CARRY_MAX_BYTES, backgroundRgbFromTerminalColors, buildSettleCellSizePatch, buildSettleSchemePatch, resolveAttachCellSizeReport, resolveProbeApi } from "../src/core/terminal-query-sequences.mjs";
// Test-only imports: round-trip our produced reports through pi-tui's real
// parsers. Production code must NOT import pi-tui (see module docblock).
import { parseOscColorResponse, parseTerminalColorSchemeReport } from "@earendil-works/pi-tui/dist/terminal-colors.js";
import { StdinBuffer } from "@earendil-works/pi-tui/dist/stdin-buffer.js";
import { getCellDimensions, setCellDimensions } from "@earendil-works/pi-tui/dist/terminal-image.js";
import { TuiBase } from "@earendil-works/pi-tui/dist/tui.js";
import { normalizeDiagnostic } from "../src/core/diagnostics.mjs";

const Q_BEL = "\x1b]11;?\x07";
const Q_ST = "\x1b]11;?\x1b\\";
const SET_BEL = "\x1b]11;rgb:efef/f1f1/f5f5\x07";
const SET_ST = "\x1b]11;rgb:efef/f1f1/f5f5\x1b\\";
const NOTIFY_ON = "\x1b[?2031h";
const NOTIFY_OFF = "\x1b[?2031l";
const KITTY_DA = "\x1b[>7u\x1b[?u\x1b[c";

test("A1: OSC 11 query with BEL terminator is forwarded", () => {
	const { sequences, carry } = extractOscQuerySequences(`hello${Q_BEL}world`);
	assert.deepEqual(sequences, [Q_BEL]);
	assert.equal(carry, "");
});

test("A1: OSC 11 query with ST terminator is forwarded", () => {
	const { sequences, carry } = extractOscQuerySequences(Q_ST);
	assert.deepEqual(sequences, [Q_ST]);
	assert.equal(carry, "");
});

test("A1: OSC 11 SET form (rgb payload) is never forwarded — BEL and ST", () => {
	for (const set of [SET_BEL, SET_ST]) {
		const { sequences, carry } = extractOscQuerySequences(set);
		assert.deepEqual(sequences, [], `set form must not forward: ${JSON.stringify(set)}`);
		assert.equal(carry, "");
	}
});

test("A1: malformed OSC 11 query (junk before terminator) is not forwarded", () => {
	const { sequences } = extractOscQuerySequences("\x1b]11;?junk\x07");
	assert.deepEqual(sequences, []);
});

test("A1: 2031 notify on/off are forwarded as-is", () => {
	assert.deepEqual(extractOscQuerySequences(NOTIFY_ON).sequences, [NOTIFY_ON]);
	assert.deepEqual(extractOscQuerySequences(NOTIFY_OFF).sequences, [NOTIFY_OFF]);
});

test("A1: kitty/DA negotiation is neither forwarded nor mangled into carry", () => {
	const { sequences, carry } = extractOscQuerySequences(KITTY_DA);
	assert.deepEqual(sequences, []);
	assert.equal(carry, "");
});

test("A1: query and notify in one chunk forward in order", () => {
	const { sequences, carry } = extractOscQuerySequences(`${NOTIFY_ON}${Q_BEL}${NOTIFY_OFF}`);
	assert.deepEqual(sequences, [NOTIFY_ON, Q_BEL, NOTIFY_OFF]);
	assert.equal(carry, "");
});

test("A1: query split mid-escape is recognized after carry join", () => {
	const first = extractOscQuerySequences("x\x1b]1");
	assert.deepEqual(first.sequences, []);
	assert.equal(first.carry, "\x1b]1");
	const joined = extractOscQuerySequences(first.carry + "1;?\x07");
	assert.deepEqual(joined.sequences, [Q_BEL]);
	assert.equal(joined.carry, "");
});

test("A1: ST terminator itself split across chunks is recognized after carry join", () => {
	const first = extractOscQuerySequences("x" + Q_ST.slice(0, -1)); // ...\x1b
	assert.deepEqual(first.sequences, []);
	assert.equal(first.carry, Q_ST.slice(0, -1));
	const joined = extractOscQuerySequences(first.carry + Q_ST.slice(-1) + "tail");
	assert.deepEqual(joined.sequences, [Q_ST]);
	assert.equal(joined.carry, "");
});

test("A1: notify switch split across chunks is recognized after carry join", () => {
	const first = extractOscQuerySequences("a\x1b[?20");
	assert.deepEqual(first.sequences, []);
	assert.equal(first.carry, "\x1b[?20");
	const joined = extractOscQuerySequences(first.carry + "31h");
	assert.deepEqual(joined.sequences, [NOTIFY_ON]);
	assert.equal(joined.carry, "");
});

test("A1: unterminated query prefix is carried and capped under prefix flood", () => {
	const flood = Q_BEL.slice(0, -1).repeat(100); // `\x1b]11;?` × 100, no terminator
	const { sequences, carry } = extractOscQuerySequences(flood);
	assert.deepEqual(sequences, []);
	assert.ok(carry.length > 0, "partial query tail must be carried");
	assert.ok(carry.length <= OSC_QUERY_CARRY_MAX_BYTES, "carry must stay bounded");
});

test("A1: non-query content leaves an empty carry", () => {
	const { sequences, carry } = extractOscQuerySequences("plain output \x1b[2J reset");
	assert.deepEqual(sequences, []);
	assert.equal(carry, "");
});

test("A2: toColorSchemeReport round-trips through pi-tui's parser (format source: pi-tui dist/terminal-colors.js:19,57)", () => {
	assert.equal(parseTerminalColorSchemeReport(toColorSchemeReport("light")), "light");
	assert.equal(parseTerminalColorSchemeReport(toColorSchemeReport("dark")), "dark");
});

test("A2: report format matches the pi-tui grammar exactly (997 report code, 2=light 1=dark)", () => {
	assert.equal(toColorSchemeReport("light"), "\x1b[?997;2n");
	assert.equal(toColorSchemeReport("dark"), "\x1b[?997;1n");
});

test("A2: unknown/invalid scheme maps to empty string", () => {
	assert.equal(toColorSchemeReport("sepia"), "");
	assert.equal(toColorSchemeReport(""), "");
	assert.equal(toColorSchemeReport(undefined), "");
});

// Issue #148 A3: the client answers the scheme question itself from a real OSC 11
// reply. The threshold mirrors Pi's own detection (relative luminance >= 0.5).
test("A3: parsed OSC 11 replies map to the scheme Pi would have derived", () => {
	assert.equal(colorSchemeForBackgroundRgb(parseOscColorResponse(SET_BEL)?.rgb), "light");
	assert.equal(colorSchemeForBackgroundRgb(parseOscColorResponse("\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\")?.rgb), "dark");
});

test("A3: luminance threshold sits between gray 187 (dark) and 188 (light)", () => {
	assert.equal(colorSchemeForBackgroundRgb({ r: 187, g: 187, b: 187 }), "dark");
	assert.equal(colorSchemeForBackgroundRgb({ r: 188, g: 188, b: 188 }), "light");
	assert.equal(colorSchemeForBackgroundRgb({ r: 255, g: 255, b: 255 }), "light");
	assert.equal(colorSchemeForBackgroundRgb({ r: 0, g: 0, b: 0 }), "dark");
});

test("A3: unusable rgb input maps to undefined (probe keeps pre-#148 behavior)", () => {
	assert.equal(colorSchemeForBackgroundRgb(undefined), undefined);
	assert.equal(colorSchemeForBackgroundRgb(null), undefined);
	assert.equal(colorSchemeForBackgroundRgb({}), undefined);
	assert.equal(colorSchemeForBackgroundRgb({ r: 200, g: Number.NaN, b: 200 }), undefined);
});

// Review F1a: a stale carry that fails to join a target is dropped, not kept.
test("stale carry is discarded when the next chunk fails to complete a target", () => {
	const first = extractOscQuerySequences("\x1b]1");
	assert.deepEqual(first, { sequences: [], carry: "\x1b]1" });
	// "\x1b]1" + "9xyz" never forms a target prefix chain ("9" cannot follow "]1")
	const second = extractOscQuerySequences("9xyz");
	assert.deepEqual(second, { sequences: [], carry: "" });
});

// Review F1b: the carry cap actually truncates (flood beyond OSC_QUERY_CARRY_MAX_BYTES).
test("unterminated tail is truncated to OSC_QUERY_CARRY_MAX_BYTES", () => {
	const flood = "\x1b]11;?" + "x".repeat(OSC_QUERY_CARRY_MAX_BYTES + 100);
	const { sequences, carry } = extractOscQuerySequences(flood);
	assert.deepEqual(sequences, []);
	assert.equal(carry.length, OSC_QUERY_CARRY_MAX_BYTES);
});

// Review F3a: nearest terminator wins when both BEL and ST follow the query.
test("nearest terminator wins when both BEL and ST are present", () => {
	const { sequences } = extractOscQuerySequences("\x1b]11;?\x07junk\x1b\\");
	assert.deepEqual(sequences, ["\x1b]11;?\x07"]);
});

// Review F3b: scan resumes correctly after a rejected junk OSC in the same chunk.
test("valid query after a rejected junk-form OSC is still forwarded", () => {
	const { sequences } = extractOscQuerySequences("\x1b]11;?junk\x07\x1b]11;?\x07");
	assert.deepEqual(sequences, ["\x1b]11;?\x07"]);
});

// Issue #161: the attach settle-scheme probe feature-detects the host pi-tui
// color query API at runtime (0.99 renamed queryTerminalBackgroundColor ->
// queryTerminalColors; this repo compiles against 1.1.0).
test("resolveProbeApi detects colors-only / background-only / neither surfaces", async () => {
	const light = { r: 0.94, g: 0.94, b: 0.94 };
	const colorsOnly = { queryTerminalColors: async () => ({ background: light }) };
	const backgroundOnly = { queryTerminalBackgroundColor: async () => light };
	const neither = {};

	const a = resolveProbeApi(colorsOnly);
	assert.equal(a.api, "colors");
	assert.deepEqual(await a.invoke(colorsOnly, 500), { rgb: light, anyColors: true });

	const b = resolveProbeApi(backgroundOnly);
	assert.equal(b.api, "background");
	assert.deepEqual(await b.invoke(backgroundOnly, 500), { rgb: light, anyColors: true });

	const c = resolveProbeApi(neither);
	assert.equal(c.api, "none");
	assert.deepEqual(await c.invoke(neither, 500), { rgb: undefined, anyColors: false });
});

test("resolveProbeApi colors adapter distinguishes empty from answered-but-no-background", async () => {
	const empty = { queryTerminalColors: async () => ({}) };
	const answered = { queryTerminalColors: async () => ({ foreground: { r: 0.1, g: 0.1, b: 0.1 } }) };
	const probe = resolveProbeApi(empty);
	assert.deepEqual(await probe.invoke(empty, 500), { rgb: undefined, anyColors: false });
	const probe2 = resolveProbeApi(answered);
	assert.deepEqual(await probe2.invoke(answered, 500), { rgb: undefined, anyColors: true });
});

test("resolveProbeApi forwards onLateReply through the colors adapter", async () => {
	let captured;
	const tui = { queryTerminalColors: async (opts) => { captured = opts; return {}; } };
	const probe = resolveProbeApi(tui);
	const onLate = () => {};
	await probe.invoke(tui, 500, onLate);
	assert.equal(captured.onLateReply, onLate);
});

test("backgroundRgbFromTerminalColors maps defensively", () => {
	assert.equal(backgroundRgbFromTerminalColors(undefined), undefined);
	assert.equal(backgroundRgbFromTerminalColors({}), undefined);
	assert.deepEqual(backgroundRgbFromTerminalColors({ background: { r: 1, g: 2, b: 3 } }), { r: 1, g: 2, b: 3 });
});

test("buildSettleSchemePatch maps levels and survives normalizeDiagnostic", () => {
	const failure = buildSettleSchemePatch({ probeApi: "colors", outcome: "timeout" });
	assert.equal(failure.level, "warn");
	const routine = buildSettleSchemePatch({ probeApi: "colors", outcome: "duplicate_skipped" });
	assert.equal(routine.level, "info");
	const reported = buildSettleSchemePatch({ probeApi: "colors", outcome: "reported", report: "997;2", late: true });
	assert.equal(reported.level, "info");
	const suppressed = buildSettleSchemePatch({ outcome: "suppressed" });
	assert.equal(suppressed.details.probeApi, undefined);

	for (const patch of [failure, routine, reported, suppressed]) {
		const normalized = normalizeDiagnostic("view-test", patch);
		assert.equal(normalized.code, "attach_settle_scheme");
		assert.equal(normalized.source, "attach");
		assert.equal(normalized.details.outcome, patch.details.outcome);
		assert.deepEqual(normalized.details, patch.details);
	}
});

// Issue #392: attach settle cell-size report encoding, planner, diagnostics,
// and round-trip against pi-tui's real StdinBuffer + TUI.consumeCellSizeResponse.
test("issue #392 A1: toCellSizeReport formats height-then-width CSI 6 reports and rejects invalid inputs", () => {
	assert.equal(toCellSizeReport({ widthPx: 17, heightPx: 47 }), "\x1b[6;47;17t");
	assert.equal(toCellSizeReport({ widthPx: 9, heightPx: 18 }), "\x1b[6;18;9t");
	for (const bad of [
		undefined,
		null,
		{},
		{ widthPx: 0, heightPx: 18 },
		{ widthPx: 17, heightPx: 0 },
		{ widthPx: -9, heightPx: 18 },
		{ widthPx: 17.5, heightPx: 47 },
		{ widthPx: 17, heightPx: Number.NaN },
		{ widthPx: Number.POSITIVE_INFINITY, heightPx: 47 },
		{ widthPx: "17", heightPx: "47" },
	]) {
		assert.equal(toCellSizeReport(bad), "", `expected empty report for ${JSON.stringify(bad)}`);
	}
});

test("issue #392 A2: synthesized cell-size report round-trips through pi-tui StdinBuffer and TUI.consumeCellSizeResponse", () => {
	const prior = getCellDimensions();
	const report = toCellSizeReport({ widthPx: 17, heightPx: 47 });
	const scheme = toColorSchemeReport("dark");
	const emitted = [];
	const stdin = new StdinBuffer();
	stdin.on("data", (seq) => emitted.push(seq));
	try {
		// Feed back-to-back in a single chunk as a PTY read can coalesce them.
		stdin.process(scheme + report);
		assert.deepEqual(emitted, [scheme, report]);

		setCellDimensions({ ...DEFAULT_CELL_DIMENSIONS });
		let invalidated = 0;
		let rendered = 0;
		const fakeTui = {
			invalidate() { invalidated += 1; },
			requestRender() { rendered += 1; },
		};
		const consumed = TuiBase.prototype.consumeCellSizeResponse.call(fakeTui, emitted[1]);
		assert.equal(consumed, true);
		assert.deepEqual(getCellDimensions(), { widthPx: 17, heightPx: 47 });
		assert.equal(invalidated, 1);
		assert.equal(rendered, 1);
	} finally {
		stdin.destroy();
		setCellDimensions(prior);
	}
});

test("issue #392 A3: resolveAttachCellSizeReport classifies ready/default/unavailable/invalid and patch survives normalizeDiagnostic", () => {
	assert.deepEqual(resolveAttachCellSizeReport({ widthPx: 17, heightPx: 47 }), {
		outcome: "ready",
		widthPx: 17,
		heightPx: 47,
		report: "\x1b[6;47;17t",
	});
	assert.deepEqual(resolveAttachCellSizeReport({ widthPx: 10, heightPx: 20 }), {
		outcome: "ready",
		widthPx: 10,
		heightPx: 20,
		report: "\x1b[6;20;10t",
	});
	assert.deepEqual(resolveAttachCellSizeReport({ ...DEFAULT_CELL_DIMENSIONS }), { outcome: "default_skipped" });
	assert.deepEqual(resolveAttachCellSizeReport(undefined), { outcome: "unavailable" });
	assert.deepEqual(resolveAttachCellSizeReport(null), { outcome: "unavailable" });
	assert.deepEqual(resolveAttachCellSizeReport({ widthPx: 0, heightPx: 47 }), { outcome: "invalid" });

	const patches = [
		buildSettleCellSizePatch({ outcome: "reported", widthPx: 17, heightPx: 47, report: "47;17" }),
		buildSettleCellSizePatch({ outcome: "default_skipped" }),
		buildSettleCellSizePatch({ outcome: "unavailable" }),
		buildSettleCellSizePatch({ outcome: "suppressed" }),
		buildSettleCellSizePatch({ outcome: "invalid" }),
		buildSettleCellSizePatch({ outcome: "error" }),
		buildSettleCellSizePatch({ outcome: "dropped_disconnected", widthPx: 17, heightPx: 47 }),
	];
	assert.equal(patches[0].level, "info");
	assert.equal(patches[1].level, "info");
	assert.equal(patches[2].level, "info");
	assert.equal(patches[3].level, "info");
	assert.equal(patches[4].level, "warn");
	assert.equal(patches[5].level, "warn");
	assert.equal(patches[6].level, "warn");

	for (const patch of patches) {
		const normalized = normalizeDiagnostic("view-test", patch);
		assert.equal(normalized.code, "attach_settle_cell_size");
		assert.equal(normalized.source, "attach");
		assert.deepEqual(normalized.details, patch.details);
	}
});
