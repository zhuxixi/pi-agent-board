// Issue #362: /bg adoption while a foreground turn is still active must not
// spawn a duplicate PTY Pi instance; provide live read-only transcript until
// the foreground turn finishes (or exits), then allow clean single-host attach.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { planAttachPrelude } from "../src/commands/attach-decision.mjs";
import { BG_FOREGROUND_ACTIVE_NOTICE, BG_FOREGROUND_ACTIVE_QUEUED_NOTICE, planBgAdoption } from "../src/commands/bg-decision.mjs";
import { foregroundPreviewCache } from "../src/core/foreground-preview-cache.mjs";
import { foregroundProjectionCache } from "../src/core/foreground-projection-cache.mjs";
import { decideStateTransition } from "../src/core/state-commands.mjs";
import { loadRow, readHost, readState, writeHost } from "../src/core/store.mjs";
import { isAgentBusy, isForegroundBusy } from "../src/core/warm-host-sweeper.mjs";
import { createService } from "../src/runtime/service.mjs";
import { planDashboardAttach, planPrewarm } from "../src/ui/dashboard-decisions.mjs";

function resetCaches() {
	foregroundPreviewCache.clear();
	foregroundProjectionCache.clear();
}

function makeTempRoot() {
	const dir = mkdtempSync(join(tmpdir(), "pi-bg-fg-362-"));
	return {
		dir,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function makeService(root, overrides = {}) {
	return createService({
		root,
		runnerScript: "/nonexistent/job-runner.mjs",
		ptyRunnerScript: "/nonexistent/pty-runner.mjs",
		piCommand: "pi",
		piArgsPrefix: [],
		defaultCwd: root,
		scheduleScreenLogGc: false,
		ptySupport: () => ({ ok: true }),
		...overrides,
	});
}

test("issue #362: planBgAdoption detects active foreground turns and skips hosted/idle contexts", () => {
	assert.deepEqual(planBgAdoption({ isHostedChild: false, isIdle: false, hasPendingMessages: false, prompt: "" }), {
		foregroundActive: true,
		initialNotice: BG_FOREGROUND_ACTIVE_NOTICE,
	});
	assert.deepEqual(planBgAdoption({ isHostedChild: false, isIdle: false, hasPendingMessages: false, prompt: "next step" }), {
		foregroundActive: true,
		initialNotice: BG_FOREGROUND_ACTIVE_QUEUED_NOTICE,
	});
	assert.deepEqual(planBgAdoption({ isHostedChild: false, isIdle: true, hasPendingMessages: true, prompt: "" }), {
		foregroundActive: true,
		initialNotice: BG_FOREGROUND_ACTIVE_NOTICE,
	});
	assert.deepEqual(planBgAdoption({ isHostedChild: false, isIdle: true, hasPendingMessages: false, prompt: "" }), {
		foregroundActive: false,
		initialNotice: undefined,
	});
	assert.deepEqual(planBgAdoption({ isHostedChild: true, isIdle: false, hasPendingMessages: true, prompt: "" }), {
		foregroundActive: false,
		initialNotice: undefined,
	});
	assert.deepEqual(planBgAdoption({ isHostedChild: false, isIdle: undefined, hasPendingMessages: false, prompt: "" }), {
		foregroundActive: false,
		initialNotice: undefined,
	});
});

test("issue #362: isForegroundBusy distinguishes foreground turns from hosted PTY, JSON runner, idle, and remote rows", () => {
	assert.equal(isForegroundBusy({ meta: {}, hostActive: false, alive: true, state: { currentRunId: null, foregroundPid: 1234, semanticState: "working" } }), true);
	assert.equal(isForegroundBusy({ meta: {}, hostActive: false, alive: true, state: { currentRunId: null, foregroundPid: null, semanticState: "working" } }), false);
	assert.equal(isForegroundBusy({ meta: {}, hostActive: true, alive: true, state: { currentRunId: null, foregroundPid: 1234, semanticState: "working" } }), false);
	assert.equal(isForegroundBusy({ meta: {}, hostActive: false, alive: true, state: { currentRunId: "run_1", foregroundPid: 1234, semanticState: "working" } }), false);
	assert.equal(isForegroundBusy({ meta: {}, hostActive: false, alive: false, state: { currentRunId: null, foregroundPid: 1234, semanticState: "idle" } }), false);
	assert.equal(isForegroundBusy({ meta: { remote: { workerId: "w1" } }, hostActive: false, alive: true, state: { currentRunId: null, foregroundPid: 1234, semanticState: "working" } }), false);
});

test("issue #362: dashboard and attach prelude decisions open read-only transcript / warn without stopFirst bypass", () => {
	assert.deepEqual(planDashboardAttach({ hostActive: false, agentBusy: true, foregroundBusy: true }), {
		plan: "open-readonly-transcript",
	});
	assert.deepEqual(planDashboardAttach({ hostActive: false, agentBusy: true, foregroundBusy: false }), {
		plan: "confirm-stop-first",
	});
	assert.deepEqual(planDashboardAttach({ hostActive: true, agentBusy: true, foregroundBusy: false }), {
		plan: "attach",
	});
	assert.deepEqual(planAttachPrelude({ rowAlive: true, rowHostActive: false, stopFirst: false, foregroundBusy: true }), {
		plan: "warn-foreground-running",
	});
	assert.deepEqual(planAttachPrelude({ rowAlive: true, rowHostActive: false, stopFirst: true, foregroundBusy: true }), {
		plan: "warn-foreground-running",
	});
	assert.deepEqual(planAttachPrelude({ rowAlive: true, rowHostActive: false, stopFirst: true, foregroundBusy: false }), {
		plan: "stop-first",
	});
});

test("issue #362: mid-turn /bg blocks duplicate PTY launch until foreground agent_end hands off cleanly", async (t) => {
	resetCaches();
	const prevCoord = process.env.AGENT_BOARD_COORDINATOR;
	process.env.AGENT_BOARD_COORDINATOR = "off";
	const { dir, cleanup } = makeTempRoot();
	t.after(() => {
		if (prevCoord === undefined) delete process.env.AGENT_BOARD_COORDINATOR;
		else process.env.AGENT_BOARD_COORDINATOR = prevCoord;
		resetCaches();
		cleanup();
	});

	const sessionFile = join(dir, "foreground-session.jsonl");
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s1", cwd: dir })}\n`);

	let hostLaunches = 0;
	const svc = makeService(dir, {
		launchHost: () => {
			hostLaunches += 1;
			return { pid: 42424 };
		},
	});

	// 1. Mid-turn /bg adopts the active foreground turn without marking it idle.
	const adopted = await svc.adoptSession({
		sessionFile,
		cwd: dir,
		name: "background-session",
		foregroundActive: true,
		foregroundPid: process.pid,
	});
	assert.equal(adopted.ok, true);
	assert.equal(adopted.foregroundActive, true);

	const rowDuringTurn = loadRow(dir, adopted.viewId);
	assert.ok(rowDuringTurn);
	assert.equal(rowDuringTurn.alive, true);
	assert.equal(rowDuringTurn.hostActive, false);
	assert.equal(rowDuringTurn.state?.semanticState, "working");
	assert.equal(rowDuringTurn.state?.processState, "alive");
	assert.equal(rowDuringTurn.state?.foregroundPid, process.pid);
	assert.equal(isAgentBusy(rowDuringTurn), true);
	assert.equal(isForegroundBusy(rowDuringTurn), true);

	// 2. Dashboard prewarm, direct ensureHost, and resolveAttachTarget must NOT spawn Pi B.
	assert.deepEqual(planPrewarm({ hostActive: rowDuringTurn.hostActive, agentBusy: isAgentBusy(rowDuringTurn) }), { action: "skip" });
	assert.deepEqual(planDashboardAttach({ hostActive: rowDuringTurn.hostActive, agentBusy: isAgentBusy(rowDuringTurn), foregroundBusy: isForegroundBusy(rowDuringTurn) }), {
		plan: "open-readonly-transcript",
	});
	const ensureRes = await svc.ensureHost(adopted.viewId);
	assert.equal(ensureRes.ok, false);
	assert.match(ensureRes.error ?? "", /foreground/i);
	const resolvedWhileBusy = await svc.resolveAttachTarget(adopted.viewId, { timeoutMs: 100 });
	assert.equal(resolvedWhileBusy.kind, "pending");
	assert.match(resolvedWhileBusy.reason ?? "", /foreground/i);
	assert.equal(hostLaunches, 0, "no second PTY Pi may launch while the foreground turn is still running");

	// 3. Ongoing foreground tool events keep the foreground ownership alive and reconcile does not clobber it.
	await svc.syncForegroundEvent(sessionFile, { type: "tool_execution_start", toolName: "bash", args: { command: "echo hi" } });
	assert.equal(await svc.reconcile(), 0);
	const afterTool = loadRow(dir, adopted.viewId);
	assert.equal(afterTool?.alive, true);
	assert.equal(afterTool?.state?.foregroundPid, process.pid);
	assert.equal(isForegroundBusy(afterTool), true);

	// 4. Once the foreground turn finishes (agent_end), ownership clears and a single PTY host can launch.
	await svc.syncForegroundEvent(sessionFile, { type: "agent_end", messages: [] });
	const afterEnd = loadRow(dir, adopted.viewId);
	assert.equal(afterEnd?.alive, false);
	assert.equal(afterEnd?.state?.processState, "exited");
	assert.equal(afterEnd?.state?.foregroundPid, null);
	assert.equal(isForegroundBusy(afterEnd), false);
	assert.deepEqual(planDashboardAttach({ hostActive: afterEnd.hostActive, agentBusy: isAgentBusy(afterEnd), foregroundBusy: isForegroundBusy(afterEnd) }), {
		plan: "attach",
	});

	const afterEndEnsure = await svc.ensureHost(adopted.viewId);
	assert.equal(afterEndEnsure.ok, true);
	assert.equal(hostLaunches, 1, "exactly one PTY host launches once the foreground turn finishes");
});

test("issue #362: reusing a row with an old exited host or idle warm host protects active foreground turns", async (t) => {
	resetCaches();
	const prevCoord = process.env.AGENT_BOARD_COORDINATOR;
	process.env.AGENT_BOARD_COORDINATOR = "off";
	const { dir, cleanup } = makeTempRoot();
	t.after(() => {
		if (prevCoord === undefined) delete process.env.AGENT_BOARD_COORDINATOR;
		else process.env.AGENT_BOARD_COORDINATOR = prevCoord;
		resetCaches();
		cleanup();
	});

	const sessionFile = join(dir, "reused-fg.jsonl");
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s2", cwd: dir })}\n`);
	const svc = makeService(dir);

	const first = await svc.adoptSession({ sessionFile, cwd: dir, name: "bg-reuse" });
	assert.equal(first.ok, true);

	// Seed an idle warm host on the row, then re-adopt mid-turn from foreground.
	writeHost(dir, {
		version: 1,
		viewId: first.viewId,
		mode: "pty",
		instanceId: "inst-idle-warm",
		runnerPid: process.pid,
		childPid: process.pid,
		socketPath: join(dir, "fake.sock"),
		state: "alive",
		startedAt: Date.now() - 5000,
		lastSeenAt: Date.now(),
		endedAt: null,
		exitCode: null,
		error: null,
		cols: 80,
		rows: 24,
		attachedClients: 0,
	});
	const reused = await svc.adoptSession({ sessionFile, cwd: dir, foregroundActive: true, foregroundPid: process.pid });
	assert.equal(reused.ok, true);
	assert.equal(reused.reused, true);
	const hostAfterReuse = readHost(dir, first.viewId);
	assert.equal(hostAfterReuse?.state, "stopping", "idle warm host is revoked when foreground turn becomes active");
	assert.equal(hostAfterReuse?.stopReason, "foreground_active");

	// Once that old host finishes exiting, reconcile must NOT finalize the live foreground turn.
	writeHost(dir, { ...hostAfterReuse, state: "exited", endedAt: Date.now(), exitCode: 0 });
	assert.equal(await svc.reconcile(), 0);
	const liveRow = loadRow(dir, first.viewId);
	assert.equal(liveRow?.alive, true);
	assert.equal(liveRow?.state?.semanticState, "working");
	assert.equal(liveRow?.state?.foregroundPid, process.pid);
	assert.equal(isForegroundBusy(liveRow), true);
});

test("issue #362: a dead foregroundPid self-heals via loadRow and reconcile", async (t) => {
	resetCaches();
	const prevCoord = process.env.AGENT_BOARD_COORDINATOR;
	process.env.AGENT_BOARD_COORDINATOR = "off";
	const { dir, cleanup } = makeTempRoot();
	t.after(() => {
		if (prevCoord === undefined) delete process.env.AGENT_BOARD_COORDINATOR;
		else process.env.AGENT_BOARD_COORDINATOR = prevCoord;
		resetCaches();
		cleanup();
	});

	const sessionFile = join(dir, "crashed-fg.jsonl");
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s3", cwd: dir })}\n`);
	const svc = makeService(dir);

	// 999999999 is not a live process PID; simulates a SIGKILL'd foreground Pi.
	const adopted = await svc.adoptSession({ sessionFile, cwd: dir, foregroundActive: true, foregroundPid: 999_999_999 });
	assert.equal(adopted.ok, true);

	const crashedRow = loadRow(dir, adopted.viewId);
	assert.equal(crashedRow?.alive, false, "loadRow checks foregroundPid liveness");
	assert.equal(isForegroundBusy(crashedRow), false);

	const fixed = await svc.reconcile();
	assert.equal(fixed, 1);
	const finalized = readState(dir, adopted.viewId);
	assert.equal(finalized?.semanticState, "idle");
	assert.equal(finalized?.processState, "exited");
	assert.equal(finalized?.foregroundPid, null);

	// Pure coordinator reducer parity: reconcile_finalize and adopt_session clear foregroundPid when present.
	const decision = decideStateTransition(
		{ type: "state_command", commandId: "c1", viewId: "v1", runId: null, source: "service", kind: "reconcile_finalize", expectedRevision: null, payload: { semanticState: "idle", summary: "Foreground session exited", reason: null } },
		{ version: 1, viewId: "v1", currentRunId: null, semanticState: "working", processState: "alive", foregroundPid: 999_999_999, summary: "Running in foreground…" },
		null,
		1000,
	);
	assert.equal(decision.action, "apply");
	assert.equal(decision.mutate.state.foregroundPid, null);

	const adoptClear = decideStateTransition(
		{ type: "state_command", commandId: "c2", viewId: "v1", runId: null, source: "dashboard-user", kind: "adopt_session", expectedRevision: null, payload: {} },
		{ version: 1, viewId: "v1", currentRunId: null, semanticState: "completed", processState: "exited", foregroundPid: 999_999_999, summary: "Done" },
		null,
		1000,
	);
	assert.equal(adoptClear.action, "apply");
	assert.equal(adoptClear.mutate.state.foregroundPid, null);

	const adoptClean = decideStateTransition(
		{ type: "state_command", commandId: "c3", viewId: "v1", runId: null, source: "dashboard-user", kind: "adopt_session", expectedRevision: null, payload: {} },
		{ version: 1, viewId: "v1", currentRunId: null, semanticState: "completed", processState: "exited", summary: "Done" },
		null,
		1000,
	);
	assert.equal(adoptClean.action, "apply");
	assert.equal(Object.hasOwn(adoptClean.mutate.state, "foregroundPid"), false);
});

test("issue #362 (CR advisory #1): reconcile does not finalize a dead foregroundPid when a fresh PTY host is already active", async (t) => {
	resetCaches();
	const prevCoord = process.env.AGENT_BOARD_COORDINATOR;
	process.env.AGENT_BOARD_COORDINATOR = "off";
	const { dir, cleanup } = makeTempRoot();
	t.after(() => {
		if (prevCoord === undefined) delete process.env.AGENT_BOARD_COORDINATOR;
		else process.env.AGENT_BOARD_COORDINATOR = prevCoord;
		resetCaches();
		cleanup();
	});

	const sessionFile = join(dir, "race-fg-host.jsonl");
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s4", cwd: dir })}\n`);
	const svc = makeService(dir);

	const adopted = await svc.adoptSession({ sessionFile, cwd: dir, foregroundActive: true, foregroundPid: 999_999_999 });
	assert.equal(adopted.ok, true);

	// Simulate another board process claiming/starting a replacement PTY host before reconcile runs.
	writeHost(dir, {
		version: 1,
		viewId: adopted.viewId,
		mode: "pty",
		instanceId: "inst-fresh-host",
		runnerPid: process.pid,
		childPid: process.pid,
		socketPath: join(dir, "fresh.sock"),
		state: "alive",
		startedAt: Date.now(),
		lastSeenAt: Date.now(),
		endedAt: null,
		exitCode: null,
		error: null,
		cols: 80,
		rows: 24,
		attachedClients: 1,
	});

	assert.equal(await svc.reconcile(), 0, "reconcile must skip dead foregroundPid when a live/active PTY host already owns the row");
	const stateAfter = readState(dir, adopted.viewId);
	assert.equal(stateAfter?.semanticState, "working");
	assert.equal(stateAfter?.summary, "Running in foreground…");
});
