import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const PROBE = join(ROOT_DIR, "test-support", "fullscreen-links-probe.ts");

test("A2: PtyAttachComponent.handleMouse opens plain URLs and OSC-8 links without disrupting drag or double-click selection (issue #195)", () => {
	const out = JSON.parse(
		execFileSync(process.execPath, ["--experimental-transform-types", PROBE], {
			encoding: "utf8",
			timeout: 30_000,
		}),
	);

	// 1) Header and non-link body cells fall through untouched
	assert.equal(out.headerRes, null);
	assert.equal(out.plainTextRes, null);
	assert.deepEqual(out.s1Opened, []);

	// 2) Plain single click on HTTP URL returns handled and opens after DOUBLE_CLICK_MS
	assert.deepEqual(out.plainClickRes, { handled: true, render: false });
	assert.deepEqual(out.s2Immediate, []);
	assert.deepEqual(out.s2AfterDelay, ["https://example.com/docs/guide"]);

	// 3) Second press of a double-click cancels the pending link open
	assert.deepEqual(out.firstClickRes, { handled: true, render: false });
	assert.equal(out.secondPressRes, null);
	assert.equal(out.secondClickRes, null);
	assert.deepEqual(out.s3Opened, []);

	// 4) Ctrl+click and Alt+click open synchronously with zero delay
	assert.deepEqual(out.ctrlClickRes, { handled: true, render: false });
	assert.deepEqual(out.afterCtrl, ["https://example.com/docs/guide"]);
	assert.deepEqual(out.altOsc8Res, { handled: true, render: false });
	assert.deepEqual(out.afterAltOsc8, [
		"https://example.com/docs/guide",
		"https://github.com/zhuxixi/pi-agent-board/issues/195",
	]);

	// 5) Plain click on OSC-8 hyperlink opens after delay
	assert.deepEqual(out.osc8ClickRes, { handled: true, render: false });
	assert.deepEqual(out.s5Opened, ["https://github.com/zhuxixi/pi-agent-board/issues/195"]);

	// 6) Drag selection never opens links and keeps selectionSettler active
	assert.equal(out.dragPress, null);
	assert.equal(out.dragMove, null);
	assert.equal(out.dragRelease, null);
	assert.deepEqual(out.s6Opened, []);
	assert.equal(out.s6Cleared, 1);

	// 7) Disposing before 260ms cancels pending open
	assert.deepEqual(out.s7Opened, []);

	// 8) Loading screen ignores link clicks
	assert.equal(out.loadingClickRes, null);
	assert.deepEqual(out.s8Opened, []);
});
