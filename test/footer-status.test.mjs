import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createReconcileThrottle, formatFooterStatus, refreshFooterStatus } from "../src/core/footer-status.mjs";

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

test("createReconcileThrottle: rate-limits rapid calls, coalesces in-flight, recovers on error, and honors force (issue #354)", async () => {
	let now = 10_000;
	let calls = 0;
	/** @type {Array<() => void>} */
	const resolvers = [];
	const throttle = createReconcileThrottle(() => {
		calls += 1;
		return new Promise((resolve) => resolvers.push(() => resolve(calls)));
	}, { minIntervalMs: 2_000, now: () => now });

	// First call starts immediately; second inside window is skipped.
	const p1 = throttle.run();
	assert.equal(calls, 1);
	now += 500;
	assert.equal(await throttle.run(), 0);
	assert.equal(calls, 1);

	// Even past minIntervalMs, a non-forced call skips while p1 is still in flight.
	now += 3_000;
	assert.equal(await throttle.run(), 0);
	assert.equal(calls, 1);

	// Forced call bypasses both interval and in-flight gates.
	const pForced = throttle.run(true);
	assert.equal(calls, 2);

	// Resolving p1 alone must not clear in-flight while pForced is still running.
	resolvers.shift()();
	await p1;
	now += 5_000;
	assert.equal(await throttle.run(), 0);
	assert.equal(calls, 2);

	// Once pForced settles, the next non-forced call past window runs.
	resolvers.shift()();
	await pForced;
	now += 2_000;
	const p3 = throttle.run();
	assert.equal(calls, 3);
	resolvers.shift()();
	await p3;

	// Rejection/throw releases the in-flight counter so subsequent calls recover.
	let failNext = true;
	let errCalls = 0;
	let t2 = 50_000;
	const errThrottle = createReconcileThrottle(() => {
		errCalls += 1;
		if (failNext) {
			failNext = false;
			throw new Error("sync reconcile boom");
		}
		return Promise.resolve(1);
	}, { minIntervalMs: 1_000, now: () => t2 });
	await assert.rejects(() => errThrottle.run(), /sync reconcile boom/);
	t2 += 1_000;
	assert.equal(await errThrottle.run(), 1);
	assert.equal(errCalls, 2);
});

test("src/index.ts delegates updateStatus through refreshFooterStatus with cached service and throttled reconcile (issue #353/#354)", () => {
	const indexPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const source = readFileSync(indexPath, "utf8");
	assert.match(source, /import\s*\{\s*createExtensionServiceCache\s*\}\s*from\s*"\.\/core\/extension-service-cache\.mjs"/);
	assert.match(source, /import\s*\{\s*createReconcileThrottle,\s*refreshFooterStatus\s*\}\s*from\s*"\.\/core\/footer-status\.mjs"/);
	const match = /const updateStatus = \(ctx: ExtensionContext, opts\?: \{ forceReconcile\?: boolean \}\) => \{([\s\S]*?)\n\t\};/.exec(source);
	assert.ok(match, "updateStatus definition must exist in src/index.ts");
	const body = match[1];
	assert.match(body, /refreshFooterStatus\(\{/);
	assert.match(body, /isHostedChild,/);
	assert.match(body, /reconcile:\s*\(\)\s*=>\s*reconcileThrottle\.run\(/);
	assert.match(body, /listRows:\s*\(\)\s*=>\s*listRows\(root\)/);
	assert.match(source, /updateStatus\(ctx,\s*\{\s*forceReconcile:\s*true\s*\}\)/);
});
