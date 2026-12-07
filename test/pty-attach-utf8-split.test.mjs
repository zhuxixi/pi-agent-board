import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const SCENARIO = join(ROOT_DIR, "test-support", "pty-attach-utf8-split-scenario.ts");

// Issue #321: the Dashboard used to decode each socket read on its own, so a read
// boundary inside a multibyte character turned `…` into U+FFFD cells, the bottom row
// of a 36×175 frame wrapped, and the #316/#317 overflow detector rejected the snapshot
// (`hydrate_overflow` → capped → "Terminal snapshot recovery failed") while the host
// was alive. The fake runner cuts the frame line inside `…` and sends the rest only
// once the component has buffered the first half, so the split is deterministic.
test("a snapshot frame split inside a multibyte character hydrates clean over a real socket", () => {
	const out = execFileSync(process.execPath, ["--no-warnings", "--experimental-transform-types", SCENARIO], {
		encoding: "utf8",
		timeout: 60_000,
	});
	// The result channel is exactly one newline-terminated JSON line: reject blank
	// lines, multiline JSON, and a missing final newline so stray stdout noise or a
	// truncated write fails here instead of being silently skipped.
	const lines = out.split("\n");
	assert.equal(lines.length, 2, "the result channel is exactly one newline-terminated line");
	assert.equal(lines[1], "", "the result line ends with a single trailing newline");
	const parsed = JSON.parse(lines[0]);
	assert.equal(parsed.error, null, `scenario error: ${parsed.error}`);
	// The cuts really land inside the characters (U+2026 = E2 80 A6; U+1F9E0 = F0 9F A7 A0).
	assert.equal(parsed.split.headLastByte, 0xe2);
	assert.equal(parsed.split.tailFirstByte, 0x80);
	assert.equal(parsed.liveSplit.headLastByte, 0x9f);
	assert.equal(parsed.liveSplit.tailFirstByte, 0xa7);
	// A1
	const a1 = parsed.a1;
	assert.equal(a1.attachMode, "protocol");
	assert.equal(a1.receivedOutput, true);
	assert.equal(a1.baseY, 0, "the split frame must not wrap the bottom row");
	assert.equal(a1.hydrateOverflowSkip, false);
	assert.equal(a1.hydrateOverflowCapped, false);
	assert.deepEqual(a1.diagnostics.filter((code) => String(code).startsWith("hydrate_overflow")), []);
	assert.ok(a1.bottomRow.endsWith("…"), `bottom row keeps the ellipsis: ${JSON.stringify(a1.bottomRow.slice(-8))}`);
	assert.equal(a1.replacementChars, 0, "no U+FFFD anywhere in the hydrated buffer");
	assert.ok(!a1.header.includes("recovery failed"), `header: ${JSON.stringify(a1.header)}`);
	// A2
	assert.equal(parsed.a2.liveApplied, true, "the live marker rendered before the readout was collected");
	assert.ok(parsed.a2.row0.startsWith("中文🧠输出"), `row 0: ${JSON.stringify(parsed.a2.row0)}`);
	assert.equal(parsed.a2.replacementChars, 0);
	// A3
	assert.equal(parsed.a3.tornTail.reconnected, true, "a torn tail at EOF drops the socket and the component reconnects");
	assert.equal(parsed.a3.tornTail.markerSeen, false, "a torn output line never reaches the screen");
	assert.equal(parsed.a3.tornTail.replacementChars, 0, "a torn tail never reaches the screen");
	assert.deepEqual(parsed.a3.tornTail.protocolErrors, []);
	// A3 post-reconnect: the replacement split snapshot hydrates the SAME
	// reconnected component clean — the A1 readouts asserted on that component.
	const afterReconnect = parsed.a3.afterReconnect;
	assert.equal(afterReconnect.applied, true, "the replacement snapshot was installed on the reconnected component");
	assert.equal(afterReconnect.attachMode, "protocol");
	assert.equal(afterReconnect.receivedOutput, true);
	assert.equal(afterReconnect.baseY, 0, "the reconnected component's frame must not wrap the bottom row");
	assert.equal(afterReconnect.hydrateOverflowSkip, false);
	assert.equal(afterReconnect.hydrateOverflowCapped, false);
	assert.deepEqual(afterReconnect.diagnostics.filter((code) => String(code).startsWith("hydrate_overflow")), []);
	assert.ok(afterReconnect.bottomRow.endsWith("…"), `bottom row keeps the ellipsis: ${JSON.stringify(afterReconnect.bottomRow.slice(-8))}`);
	assert.equal(afterReconnect.replacementChars, 0, "no U+FFFD anywhere in the reconnected component's buffer");
	assert.ok(!afterReconnect.header.includes("recovery failed"), `header: ${JSON.stringify(afterReconnect.header)}`);
	assert.equal(parsed.a3.fresh.baseY, 0);
	assert.equal(parsed.a3.fresh.replacementChars, 0);
	assert.ok(parsed.a3.fresh.bottomRow.endsWith("…"));
});
