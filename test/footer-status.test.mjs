import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { formatFooterStatus, refreshFooterStatus } from "../src/core/footer-status.mjs";

const stubTheme = {
	fg: (color, text) => `[${color}:${text}]`,
};

test("formatFooterStatus: returns undefined for empty or all-idle rows", () => {
	assert.equal(formatFooterStatus([], stubTheme), undefined);
	assert.equal(formatFooterStatus(null, stubTheme), undefined);
	assert.equal(
		formatFooterStatus([
			{ alive: false, state: { semanticState: "idle", followUps: { queuedCount: 0 } } },
			{ alive: false, state: null },
		], stubTheme),
		undefined,
	);
});

test("formatFooterStatus: formats working, needs_input, and queued counts in order", () => {
	const rows = [
		{ alive: true, state: { semanticState: "working", followUps: { queuedCount: 2 } } },
		{ alive: true, state: { semanticState: "needs_input", followUps: { queuedCount: 1 } } },
		{ alive: false, state: { semanticState: "needs_input" } },
	];
	assert.equal(
		formatFooterStatus(rows, stubTheme),
		"[muted:agents] [accent:●2] [warning:◆2] [muted:q3]",
	);
	assert.equal(
		formatFooterStatus([{ alive: false, state: { semanticState: "needs_input" } }], stubTheme),
		"[muted:agents] [warning:◆1]",
	);
});

test("refreshFooterStatus: short-circuits hosted children before reconcile, listRows, or setStatus (issue #353)", () => {
	let reconcileCalls = 0;
	let listRowsCalls = 0;
	let setStatusCalls = 0;
	const ran = refreshFooterStatus({
		isRemoteWorkerChild: false,
		isHostedChild: true,
		reconcile: () => { reconcileCalls += 1; return Promise.resolve(0); },
		listRows: () => { listRowsCalls += 1; return []; },
		theme: stubTheme,
		setStatus: () => { setStatusCalls += 1; },
	});
	assert.equal(ran, false);
	assert.equal(reconcileCalls, 0, "hosted child must not instantiate/run reconcile");
	assert.equal(listRowsCalls, 0, "hosted child must not scan listRows");
	assert.equal(setStatusCalls, 0, "hosted child must not touch footer status");
});

test("refreshFooterStatus: short-circuits remote worker children with zero side effects", () => {
	let reconcileCalls = 0;
	let listRowsCalls = 0;
	let setStatusCalls = 0;
	const ran = refreshFooterStatus({
		isRemoteWorkerChild: true,
		isHostedChild: false,
		reconcile: () => { reconcileCalls += 1; return Promise.resolve(0); },
		listRows: () => { listRowsCalls += 1; return []; },
		theme: stubTheme,
		setStatus: () => { setStatusCalls += 1; },
	});
	assert.equal(ran, false);
	assert.equal(reconcileCalls, 0);
	assert.equal(listRowsCalls, 0);
	assert.equal(setStatusCalls, 0);
});

test("refreshFooterStatus: updates footer status for top-level sessions and swallows reconcile rejections", async () => {
	let reconcileCalls = 0;
	const updates = [];
	const ran = refreshFooterStatus({
		isRemoteWorkerChild: false,
		isHostedChild: false,
		reconcile: () => {
			reconcileCalls += 1;
			return Promise.reject(new Error("transient reconcile failure"));
		},
		listRows: () => [{ alive: true, state: { semanticState: "working" } }],
		theme: stubTheme,
		setStatus: (key, text) => updates.push([key, text]),
	});
	// Flush microtasks to verify the rejected reconcile promise was handled.
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ran, true);
	assert.equal(reconcileCalls, 1);
	assert.deepEqual(updates, [["agent-board", "[muted:agents] [accent:●1]"]]);
});

test("refreshFooterStatus: catches synchronous errors without breaking the session", () => {
	const ran = refreshFooterStatus({
		isRemoteWorkerChild: false,
		isHostedChild: false,
		reconcile: () => { throw new Error("sync boom"); },
		listRows: () => [],
		theme: stubTheme,
		setStatus: () => {},
	});
	assert.equal(ran, false);
});

test("src/index.ts delegates updateStatus through refreshFooterStatus with lazy reconcile/listRows (issue #353)", () => {
	const indexPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const source = readFileSync(indexPath, "utf8");
	assert.match(source, /import\s*\{\s*refreshFooterStatus\s*\}\s*from\s*"\.\/core\/footer-status\.mjs"/);
	const match = /const updateStatus = \(ctx: ExtensionContext\) => \{([\s\S]*?)\n\t\};/.exec(source);
	assert.ok(match, "updateStatus definition must exist in src/index.ts");
	const body = match[1];
	assert.match(body, /refreshFooterStatus\(\{/);
	assert.match(body, /isHostedChild,/);
	assert.match(body, /reconcile:\s*\(\)\s*=>\s*serviceFor\(ctx\)\.reconcile\(\)/);
	assert.match(body, /listRows:\s*\(\)\s*=>\s*listRows\(root\)/);
});
