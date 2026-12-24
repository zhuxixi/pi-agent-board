import assert from "node:assert/strict";
import { test } from "node:test";
import { attachWarmHostSweeper, canAutoDrain, createWarmHostSweeper, isAgentBusy, isExternalOutputActive, selectIdleHostsToEvict } from "../src/core/warm-host-sweeper.mjs";

// ---- rows fixture helpers（内存构造，不触盘）----
const NOW = 1_800_000_000_000;
const now = () => NOW;
/** idle 可淘汰 host：hostAlive、非 busy、无客户端、startedAt 很久以前 */
function idleRow(id, overrides = {}) {
	return {
		meta: { id, updatedAt: NOW - 3600_000 },
		alive: false,
		hostAlive: true,
		host: { state: "alive", attachedClients: 0, startedAt: NOW - 3600_000, runnerPid: 9999 },
		state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 3600_000, pendingQuestions: [] },
		...overrides,
	};
}
const opts = (overrides = {}) => ({ now: now(), maxWarm: 4, ttlMs: 600_000, graceMs: 30_000, keepViewId: null, ...overrides });

test("A1: ttl 到期的 idle host 进入 ttlEvicted", () => {
	const r = selectIdleHostsToEvict([idleRow("v1")], opts());
	assert.deepEqual(r.ttlEvicted, ["v1"]);
	assert.deepEqual(r.excessEvicted, []);
});

test("A1: ttl 未到期（lastActivity 距今 < ttl）保留", () => {
	const r = selectIdleHostsToEvict([idleRow("v1", { state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 60_000, pendingQuestions: [] } })], opts());
	assert.deepEqual(r.ttlEvicted, []);
	assert.deepEqual(r.excessEvicted, []);
});

test("A1: keepViewId 豁免", () => {
	const r = selectIdleHostsToEvict([idleRow("v1")], opts({ keepViewId: "v1" }));
	assert.deepEqual(r.ttlEvicted, []);
});

test("A2: busy host 永不淘汰（queued/working/pendingQuestions）", () => {
	for (const [label, patch] of [
		["working", { alive: true, state: { semanticState: "working", processState: "alive", pendingQuestions: [], lastActivityAt: NOW - 3600_000 } }],
		["queued", { alive: true, state: { semanticState: "queued", processState: "alive", pendingQuestions: [], lastActivityAt: NOW - 3600_000 } }],
		["pendingQuestions", { alive: true, state: { semanticState: "idle", processState: "alive", pendingQuestions: ["q"], lastActivityAt: NOW - 3600_000 } }],
	]) {
		const r = selectIdleHostsToEvict([idleRow("v1", patch)], opts());
		assert.deepEqual(r.ttlEvicted, [], label);
	}
});

test("A2: attachedClients>0 永不淘汰", () => {
	const r = selectIdleHostsToEvict([idleRow("v1", { host: { state: "alive", attachedClients: 1, startedAt: NOW - 3600_000, runnerPid: 9999 } })], opts());
	assert.deepEqual(r.ttlEvicted, []);
	assert.deepEqual(r.excessEvicted, []);
});

test("A2: hostAlive=false 不淘汰", () => {
	const r = selectIdleHostsToEvict([idleRow("v1", { hostAlive: false })], opts());
	assert.deepEqual(r.ttlEvicted, []);
});

test("A3: graceMs 豁免窗口内不淘汰；host 启动 120s 且无新活动时按 startedAt 计 idle 仍不超 TTL", () => {
	const fresh = idleRow("v1", { host: { state: "alive", attachedClients: 0, startedAt: NOW - 5_000, runnerPid: 9999 } });
	assert.deepEqual(selectIdleHostsToEvict([fresh], opts()).ttlEvicted, []);
	// startedAt 120s 前、lastActivityAt 默认 1h 前（旧 host 残留）：F2 后
	// idleSince 钳制到 startedAt → 120s < ttl 600s → 不淘汰
	const aged = idleRow("v1", { host: { state: "alive", attachedClients: 0, startedAt: NOW - 120_000, runnerPid: 9999 } });
	assert.deepEqual(selectIdleHostsToEvict([aged], opts()).ttlEvicted, []);
});

test("F2: idleSince 钳制——陈旧 lastActivityAt 不压过新鲜 startedAt（prewarm 击穿防护）", () => {
	// host 5 分钟前启动；lastActivityAt 是 2 小时前旧 host 的残留
	const r = selectIdleHostsToEvict(
		[idleRow("v1", { state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 7200_000, pendingQuestions: [] }, host: { state: "alive", attachedClients: 0, startedAt: NOW - 300_000, runnerPid: 9999 } })],
		opts({ ttlMs: 600_000 }),
	);
	// idleSince = NOW-300s → 300s < ttl 600s → 不淘汰
	assert.deepEqual(r.ttlEvicted, []);
});

test("A3: startedAt 缺失时不做 grace 豁免（按 ttl 判）", () => {
	const noStarted = idleRow("v1", { host: { state: "alive", attachedClients: 0, runnerPid: 9999 } });
	assert.deepEqual(selectIdleHostsToEvict([noStarted], opts()).ttlEvicted, ["v1"]);
});

test("A4: maxWarm 超额淘汰最旧 survivors（idleSince 升序）", () => {
	const older = idleRow("old", { state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 100_000, pendingQuestions: [] } });
	const newer = idleRow("new", { state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 50_000, pendingQuestions: [] } });
	// ttl 600s 内都不触发 ttl；maxWarm=1 → 淘汰最旧的 old
	const r = selectIdleHostsToEvict([newer, older], opts({ maxWarm: 1 }));
	assert.deepEqual(r.excessEvicted, ["old"]);
});

test("A4: maxWarm=0 且 ttlMs=0 时整体禁用（函数内守卫 + 调用方早退双保险）", () => {
	// 纯函数自身守卫 both-zero：不淘汰任何 host（与模块注释自洽）
	const r = selectIdleHostsToEvict([idleRow("v1")], opts({ maxWarm: 0, ttlMs: 0 }));
	assert.deepEqual(r.ttlEvicted, []);
	assert.deepEqual(r.excessEvicted, []);
});

test("A4: maxWarm=0 且 ttlMs>0 时全部超额淘汰（ttl 分支仍按 ttl 走）", () => {
	const r = selectIdleHostsToEvict([idleRow("v1", { state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 60_000, pendingQuestions: [] } })], opts({ maxWarm: 0 }));
	assert.deepEqual(r.ttlEvicted, []);
	assert.deepEqual(r.excessEvicted, ["v1"]);
});

test("isAgentBusy 语义保持", () => {
	assert.equal(isAgentBusy(idleRow("x")), false);
	assert.equal(isAgentBusy(idleRow("x", { alive: true, state: { semanticState: "working", processState: "alive", pendingQuestions: [] } })), true);
	assert.equal(isAgentBusy(idleRow("x", { alive: true, state: { semanticState: "idle", processState: "alive", pendingQuestions: ["q"] } })), true);
	// A8 first clause: holding is never busy — it is a user verdict, not work in
	// flight, so the resume/done keys stay available on an on-hold row.
	assert.equal(isAgentBusy({ alive: true, state: { semanticState: "holding", processState: "alive", pendingQuestions: [] } }), false);
});

test("canAutoDrain is an allow-list that excludes holding (issue #145)", () => {
	const row = (semanticState, alive = false) => ({
		alive,
		state: { semanticState, processState: alive ? "alive" : "exited", pendingQuestions: [] },
	});
	assert.equal(canAutoDrain(row("holding")), false, "a user's on-hold verdict must never be woken by the queue");
	assert.equal(canAutoDrain(row("idle")), true);
	assert.equal(canAutoDrain(row("completed")), true);
	assert.equal(canAutoDrain(row("failed")), false);
	assert.equal(canAutoDrain(row("stopped")), false);
	assert.equal(canAutoDrain(row("needs_input")), false);
	assert.equal(canAutoDrain(row("working", true)), false);
});

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

test("A5: createWarmHostSweeper 周期触发 sweep；stop 后不再触发；sweepNow 立即执行", async () => {
	let calls = 0;
	const sweeper = createWarmHostSweeper({ sweep: () => { calls += 1; }, intervalMs: 20 });
	sweeper.start();
	await sleepMs(75); // ≥3 个周期
	assert.ok(calls >= 2, `expected >=2 periodic sweeps, got ${calls}`);
	sweeper.stop();
	const after = calls;
	await sleepMs(50);
	assert.equal(calls, after, "stop 后不得再触发");
	sweeper.sweepNow();
	assert.equal(calls, after + 1);
});

test("A5: stop 后 start 可恢复周期触发（模块注释声明的重启语义）", async () => {
	let calls = 0;
	const sweeper = createWarmHostSweeper({ sweep: () => { calls += 1; }, intervalMs: 20 });
	sweeper.start();
	await sleepMs(50);
	assert.ok(calls >= 1, "start 后应有周期触发");
	sweeper.stop();
	const afterStop = calls;
	await sleepMs(40);
	assert.equal(calls, afterStop, "stop 后停");
	sweeper.start();
	await sleepMs(50);
	assert.ok(calls > afterStop, "再次 start 后恢复周期触发");
	sweeper.stop();
});

test("A5: intervalMs<=0 时 start 不启周期，sweepNow 仍可用", async () => {
	let calls = 0;
	const sweeper = createWarmHostSweeper({ sweep: () => { calls += 1; }, intervalMs: 0 });
	sweeper.start();
	await sleepMs(40);
	assert.equal(calls, 0);
	sweeper.sweepNow();
	assert.equal(calls, 1);
});

test("A5: start 幂等（重复 start 不叠加定时器）", async () => {
	let calls = 0;
	const sweeper = createWarmHostSweeper({ sweep: () => { calls += 1; }, intervalMs: 20 });
	sweeper.start();
	sweeper.start();
	await sleepMs(60);
	assert.ok(calls >= 1);
	sweeper.stop();
});

test("A6(接线): 非 child：启动即 sweep 一次 + 注册 session_shutdown；shutdown 触发 sweepNow+stop", async () => {
	const events = {};
	const fakePi = { on: (ev, fn) => { events[ev] = fn; } };
	let sweeps = 0;
	const attached = attachWarmHostSweeper(fakePi, {
		isHostedChild: false,
		sweep: () => { sweeps += 1; },
		intervalMs: 0, // 关周期，只验启动与 shutdown 语义
	});
	assert.equal(sweeps, 1, "启动即 sweep 一次");
	assert.equal(typeof events.session_shutdown, "function", "注册了 session_shutdown");
	events.session_shutdown();
	assert.equal(sweeps, 2, "shutdown 时 sweepNow");
	attached.dispose();
});

test("A6(接线): child：完全 no-op（不 sweep、不注册、active=false）", () => {
	const events = {};
	const fakePi = { on: (ev, fn) => { events[ev] = fn; } };
	let sweeps = 0;
	const attached = attachWarmHostSweeper(fakePi, {
		isHostedChild: true,
		sweep: () => { sweeps += 1; },
		intervalMs: 1000,
	});
	assert.equal(attached.active, false);
	assert.equal(sweeps, 0);
	assert.equal(events.session_shutdown, undefined);
	attached.dispose();
});

test("F5: AGENT_BOARD_NO_SWEEP=1 时 no-op（board worker 不 sweep）", () => {
	const events = {};
	const fakePi = { on: (ev, fn) => { events[ev] = fn; } };
	let sweeps = 0;
	const prev = process.env.AGENT_BOARD_NO_SWEEP;
	process.env.AGENT_BOARD_NO_SWEEP = "1";
	try {
		const attached = attachWarmHostSweeper(fakePi, { isHostedChild: false, sweep: () => { sweeps += 1; }, intervalMs: 1000 });
		assert.equal(attached.active, false);
		assert.equal(sweeps, 0);
		assert.equal(events.session_shutdown, undefined);
		attached.dispose();
	} finally {
		if (prev === undefined) delete process.env.AGENT_BOARD_NO_SWEEP;
		else process.env.AGENT_BOARD_NO_SWEEP = prev;
	}
});

test("A7: isProtected 跳过 ttl 与 maxWarm 两个分支", () => {
	const now = 1_000_000;
	const mk = (id, startedAt) => ({
		meta: { id, updatedAt: now - 10_000 },
		state: { semanticState: "idle", lastActivityAt: startedAt },
		alive: true,
		hostAlive: true,
		host: { attachedClients: 0, startedAt },
	});
	const rows = [
		mk("a", now - 500_000),
		mk("b", now - 500_000),
		mk("c", now - 500_000),
		mk("d", now - 500_000),
		mk("e", now - 500_000),
		mk("f", now - 400_000),
	];
	const base = { now, maxWarm: 1, ttlMs: 100_000 };

	assert.deepEqual(selectIdleHostsToEvict(rows, base).ttlEvicted, ["a", "b", "c", "d", "e", "f"]);

	const protectedIds = new Set(["a", "b", "c", "d"]);
	const withGuard = { ...base, isProtected: (row) => protectedIds.has(row.meta.id) };
	assert.deepEqual(selectIdleHostsToEvict(rows, withGuard).ttlEvicted, ["e", "f"]);

	// cap-only 分支：受保护行不进 survivors，也不占 maxWarm 名额
	const capOnly = selectIdleHostsToEvict(rows, { now, maxWarm: 1, ttlMs: 0, isProtected: (row) => protectedIds.has(row.meta.id) });
	assert.deepEqual(capOnly.ttlEvicted, []);
	assert.deepEqual(capOnly.excessEvicted, ["e"]);
});

test("A7: isProtected 默认不生效（null / undefined 与既有行为一致）", () => {
	const now = 1_000_000;
	const rows = [{ meta: { id: "a", updatedAt: now }, state: { semanticState: "idle", lastActivityAt: now - 500_000 }, alive: true, hostAlive: true, host: { attachedClients: 0, startedAt: now - 500_000 } }];
	assert.deepEqual(selectIdleHostsToEvict(rows, { now, maxWarm: 4, ttlMs: 100_000, isProtected: undefined }), { ttlEvicted: ["a"], excessEvicted: [] });
});

test("issue #367: isExternalOutputActive matches strict host.externalOutputActive === true only", () => {
	assert.equal(isExternalOutputActive(idleRow("v1")), false);
	assert.equal(isExternalOutputActive(idleRow("v1", { host: { state: "alive", attachedClients: 0, externalOutputActive: false } })), false);
	assert.equal(isExternalOutputActive(idleRow("v1", { host: { state: "alive", attachedClients: 0, externalOutputActive: "true" } })), false);
	assert.equal(isExternalOutputActive(idleRow("v1", { host: { state: "alive", attachedClients: 0, externalOutputActive: 1 } })), false);
	assert.equal(isExternalOutputActive(null), false);
	assert.equal(isExternalOutputActive(idleRow("v1", { host: { state: "alive", attachedClients: 0, externalOutputActive: true } })), true);
});

test("issue #367: externalOutputActive exempts detached hosts from both TTL and maxWarm eviction without consuming idle slots", () => {
	const editorHost = idleRow("editor", {
		host: { state: "alive", attachedClients: 0, startedAt: NOW - 3600_000, runnerPid: 9999, externalOutputActive: true },
	});
	const expiredPlain = idleRow("plain-old", {
		host: { state: "alive", attachedClients: 0, startedAt: NOW - 3600_000, runnerPid: 9998, externalOutputActive: false },
	});
	// TTL branch: editor host is exempted; plain expired host is still evicted.
	const ttlRes = selectIdleHostsToEvict([editorHost, expiredPlain], opts());
	assert.deepEqual(ttlRes.ttlEvicted, ["plain-old"]);
	assert.deepEqual(ttlRes.excessEvicted, []);

	// maxWarm branch: editor host is exempted AND does not consume the 1 idle slot.
	const freshIdle = idleRow("fresh-idle", {
		state: { semanticState: "completed", processState: "exited", lastActivityAt: NOW - 60_000, pendingQuestions: [] },
		host: { state: "alive", attachedClients: 0, startedAt: NOW - 60_000, runnerPid: 9997, externalOutputActive: false },
	});
	const capRes = selectIdleHostsToEvict([editorHost, freshIdle], opts({ maxWarm: 1, ttlMs: 0 }));
	assert.deepEqual(capRes.ttlEvicted, []);
	assert.deepEqual(capRes.excessEvicted, []);

	// Once the external editor exits (externalOutputActive -> false), eviction resumes normally.
	const editorExited = idleRow("editor", {
		host: { state: "alive", attachedClients: 0, startedAt: NOW - 3600_000, runnerPid: 9999, externalOutputActive: false },
	});
	const afterExit = selectIdleHostsToEvict([editorExited], opts());
	assert.deepEqual(afterExit.ttlEvicted, ["editor"]);
});
