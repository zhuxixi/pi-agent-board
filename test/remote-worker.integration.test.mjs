import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Worker } from "node:worker_threads";

import * as paths from "../src/core/paths.mjs";
import { enqueueFollowUp, readFollowUpQueue } from "../src/core/follow-up-queue.mjs";
import { createView, readHost, readMeta, readRoster, readState, updateOwnedHost, writeMeta, writeState } from "../src/core/store.mjs";
import { selectIdleHostsToEvict } from "../src/core/warm-host-sweeper.mjs";
import { createService } from "../src/runtime/service.mjs";
import { createHostedControlCore } from "../src/remote/hosted-control-server.ts";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { planWorktree } from "../src/remote/workspace-registry.mjs";
import { fakePiContext } from "../test-support/remote-fakes.mjs";

const ptyRunner = fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url));
const controlModule = new URL("../src/remote/hosted-control-server.ts", import.meta.url).href;
const fakePiModule = new URL("../test-support/remote-fakes.mjs", import.meta.url).href;

function fixture(t, { ptyAvailable = true, launchHost } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "ab-rw-"));
	const root = join(directory, "board");
	const baseCheckout = join(directory, "repo");
	mkdirSync(root);
	const git = (...args) => execFileSync("git", ["-C", baseCheckout, ...args], { encoding: "utf8" }).trim();
	mkdirSync(baseCheckout);
	git("init", "-b", "main");
	writeFileSync(join(baseCheckout, "tracked.txt"), "base content\n");
	git("add", "tracked.txt");
	git("-c", "user.name=Worker Test", "-c", "user.email=worker@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "base");
	const registry = { demo: { baseCheckout, defaultBranch: "main", maxWriters: 3 } };
	const ledgerPath = join(root, "requests.sqlite");
	const receiptPath = join(root, "executor.sqlite");
	const store = openRequestStore(ledgerPath);
	const receipts = openReceiptStore(receiptPath);
	const launches = [];
	const children = [];
	const capture = join(directory, "child.json");
	const fakePi = join(directory, "fake-pi.mjs");
	writeFileSync(fakePi, `
		import { writeFileSync } from "node:fs";
		import { installHostedControl } from ${JSON.stringify(controlModule)};
		import { fakePiApi, fakePiContext } from ${JSON.stringify(fakePiModule)};
		const context = fakePiContext();
		const control = installHostedControl(fakePiApi(context), {
			viewId: process.env.AGENT_BOARD_VIEW_ID,
			instanceId: process.env.AGENT_BOARD_REMOTE_INSTANCE_ID,
			context,
			endpointPath: process.env.AGENT_BOARD_REMOTE_CONTROL_SOCKET,
		});
		writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), fallback: process.env.AGENT_BOARD_ALLOW_PIPE_FALLBACK }));
		process.on("SIGTERM", () => { control.close(); process.exit(0); });
	`);
	const service = createService({
		root, runnerScript: ptyRunner, piCommand: process.execPath, piArgsPrefix: [fakePi], defaultCwd: baseCheckout,
		ptySupport: () => ({ ok: ptyAvailable }),
		launch() { launches.push({ kind: "json" }); throw new Error("unexpected JSON launch"); },
		launchHost(_root, config) {
			launches.push({ kind: "pty", config });
			if (launchHost) return launchHost(config, children);
			return { pid: process.pid, configPath: config.configPath };
		},
	});
	t.after(async () => {
		for (const child of children) {
			if (child.exitCode != null || child.signalCode != null) continue;
			const exited = once(child, "exit");
			child.kill("SIGTERM");
			const force = setTimeout(() => child.kill("SIGKILL"), 5000);
			try { await exited; } finally { clearTimeout(force); }
		}
		receipts.close();
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	function request(sessionId, ledger = store) {
		const input = { requestId: randomUUID(), sessionId, runId: randomUUID(), workspaceId: "demo", prompt: "first prompt" };
		const plan = planWorktree({ root, registry, workspaceId: input.workspaceId, sessionId });
		const operation = {
			...input, generation: "g1", principalId: "operator", kind: "create", target: input.workspaceId,
			payload: { prompt: input.prompt }, now: 10,
			reservation: { workspaceId: input.workspaceId, worktreePath: plan.worktreePath, maxWriters: plan.maxWriters },
		};
		return { input, plan, operation, admit: () => ledger.admitOperation(operation) };
	}

	function adapter(options = {}) {
		return createExecutorAdapter({
			root, registry, workerId: "worker-a", service, store, receipts, now: () => 42,
			hostedControlFactory: async ({ viewId, instanceId }) => ({ type: "hello", viewId, instanceId, ready: true }),
			...options,
		});
	}

	function publishHost(config) {
		const { viewId, instanceId } = config;
		assert.equal(updateOwnedHost(root, viewId, instanceId, (host) => ({
			...host, state: "alive", runnerPid: process.pid, childPid: process.pid, readyAt: Date.now(),
		})).updated, true);
	}

	return { root, store, receipts, ledgerPath, receiptPath, request, git, adapter, service, launches, capture, publishHost };
}

async function waitFor(predicate, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const result = predicate();
		if (result) return result;
		await sleep(15);
	}
	assert.fail("condition did not become true before timeout");
}

test("A02: PTY preflight and spawn failures never launch JSON or retry the launch", async (t) => {
	for (const ptyAvailable of [false, true]) {
		await t.test(ptyAvailable ? "spawn failure" : "preflight failure", async (t) => {
			const f = fixture(t, { ptyAvailable, launchHost() { throw new Error("spawn failed"); } });
			const req = f.request("s1");
			req.admit();
			const adapter = f.adapter();
			await assert.rejects(adapter.ensureReservedSession(req.input), ptyAvailable ? /pty_launch_failed/ : /pty_unavailable/);
			assert.deepEqual(readMeta(f.root, "s1").remote, { workspaceId: "demo", workerId: "worker-a" });
			assert.equal(adapter.receiptFor(req.input.requestId).phase, "failed");
			assert.equal((await adapter.ensureReservedSession(req.input)).status, "failed");
			assert.deepEqual(f.launches.map(({ kind }) => kind), ptyAvailable ? ["pty"] : []);
			assert.equal(readHost(f.root, "s1")?.state ?? null, ptyAvailable ? "failed" : null);
		});
	}
});

test("A02: executor claims before bootstrap and waits for the owned record and ready hello", async (t) => {
	const f = fixture(t);
	const req = f.request("s1");
	req.admit();
	const afterClaim = Promise.withResolvers();
	const allowLaunch = Promise.withResolvers();
	const allowHello = Promise.withResolvers();
	let probes = 0;
	const adapter = f.adapter({
		hooks: { afterClaim() { afterClaim.resolve(); return allowLaunch.promise; } },
		async hostedControlFactory({ viewId, instanceId }) {
			probes++;
			const ready = probes === 1 ? false : await allowHello.promise;
			return { type: "hello", viewId, instanceId, ready };
		},
	});
	const first = adapter.ensureReservedSession(req.input);
	await afterClaim.promise;
	const journal = openReceiptStore(f.receiptPath);
	try {
		assert.equal(journal.receiptFor(req.input.requestId).claimedAt, 42);
	} finally {
		journal.close();
	}
	assert.equal(existsSync(req.plan.worktreePath), false);
	assert.equal(readMeta(f.root, "s1"), null);
	assert.equal((await f.adapter().ensureReservedSession(req.input)).status, "claimed");
	assert.deepEqual(await f.adapter().reconcileReservedViews(), []);
	assert.equal(adapter.receiptFor(req.input.requestId).phase, "claimed");
	allowLaunch.resolve();
	const { config } = await waitFor(() => f.launches[0]);
	assert.equal(config.initialPrompt, null);
	assert.equal(config.env.AGENT_BOARD_ALLOW_PIPE_FALLBACK, "0");
	assert.equal(config.env.AGENT_VIEW_ALLOW_PIPE_FALLBACK, "0");
	assert.equal(config.env.AGENT_BOARD_REMOTE_WORKER, "1");
	await sleep(40);
	assert.equal(probes, 0);
	f.publishHost(config);
	await waitFor(() => probes > 1);
	assert.equal(adapter.receiptFor(req.input.requestId).phase, "claimed");
	allowHello.resolve(true);
	const expected = { hostInstanceId: config.instanceId, worktreePath: req.plan.worktreePath, status: "ready" };
	assert.deepEqual(await first, expected);
	assert.deepEqual(await adapter.ensureReservedSession(req.input), expected);
	assert.deepEqual(readRoster(f.root).views, ["s1"]);
	assert.equal(f.launches.length, 1);
	assert.equal(f.git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 2);
});

test("A02: ledger admissions reserve three distinct detached worktrees and reject the fourth atomically", async (t) => {
	const f = fixture(t, { launchHost(config) { f.publishHost(config); return { pid: process.pid }; } });
	const other = openRequestStore(f.ledgerPath);
	t.after(() => other.close());
	const requests = [f.request("s1"), f.request("s2", other), f.request("s3"), f.request("s4", other)];
	assert.throws(() => f.store.admitOperation({ ...requests[0].operation, now: null }), /NOT NULL/);
	assert.equal(other.getCheckoutReservation("s1"), null, "operation insert failure rolls back its reservation");
	for (const req of requests.slice(0, 3)) assert.equal(req.admit().created, true);
	assert.throws(requests[3].admit, { code: "workspace_busy" });
	assert.equal(f.store.getOperation(requests[3].operation), null);
	assert.equal(f.store.getCheckoutReservation("s4"), null);
	assert.equal(requests[0].admit().created, false);
	const adapter = f.adapter();
	await assert.rejects(adapter.ensureReservedSession(requests[3].input), { code: "reservation_missing" });
	const results = await Promise.all(requests.slice(0, 3).map(({ input }) => adapter.ensureReservedSession(input)));
	assert.equal(new Set(results.map(({ worktreePath }) => worktreePath)).size, 3);
	assert.equal(new Set(requests.slice(0, 3).map(({ input }) => readMeta(f.root, input.sessionId).sessionFile)).size, 3);
	for (const { worktreePath } of results) {
		assert.equal(readFileSync(join(worktreePath, "tracked.txt"), "utf8"), "base content\n");
		assert.equal(execFileSync("git", ["-C", worktreePath, "branch", "--show-current"], { encoding: "utf8" }).trim(), "");
	}
});

test("A02: competing create operations cannot reserve the same worktree", async (t) => {
	const f = fixture(t);
	const gate = new Int32Array(new SharedArrayBuffer(4));
	const storeModule = new URL("../src/remote/request-store.mjs", import.meta.url).href;
	const contenders = [f.request("contended"), f.request("contended")];
	const workers = contenders.map(({ operation }) => {
		const worker = new Worker(`
			const { parentPort, workerData } = require("node:worker_threads");
			(async () => {
				const { openRequestStore } = await import(workerData.storeModule);
				const ledger = openRequestStore(workerData.ledgerPath);
				parentPort.postMessage("ready");
				Atomics.wait(workerData.gate, 0, 0, 5000);
				try {
					parentPort.postMessage(ledger.admitOperation(workerData.operation).created ? "created" : "duplicate");
				} catch (error) {
					parentPort.postMessage(error.code);
				} finally {
					ledger.close();
				}
			})().catch((error) => { throw error; });
		`, { eval: true, workerData: { gate, storeModule, ledgerPath: f.ledgerPath, operation } });
		return worker;
	});
	try {
		assert.deepEqual(await Promise.all(workers.map((worker) => once(worker, "message"))), [["ready"], ["ready"]]);
		const outcomes = Promise.all(workers.map((worker) => once(worker, "message")));
		Atomics.store(gate, 0, 1);
		Atomics.notify(gate, 0);
		assert.deepEqual((await outcomes).flat().sort(), ["created", "reservation_conflict"]);
		const reservation = f.store.getCheckoutReservation("contended");
		assert.equal(reservation.worktreePath, contenders[0].plan.worktreePath);
		for (const { operation } of contenders) {
			assert.equal(f.store.getOperation(operation)?.requestId ?? null, reservation.requestId === operation.requestId ? operation.requestId : null);
		}
	} finally {
		await Promise.all(workers.map((worker) => worker.terminate()));
	}
});

test("A02: reserved bootstrap preserves existing meta, state, and session history", async (t) => {
	const f = fixture(t, { launchHost(config) { f.publishHost(config); return { pid: process.pid }; } });
	const req = f.request("s1");
	req.admit();
	const sessionFile = paths.sessionFilePath(f.root, "s1");
	mkdirSync(paths.sessionsDir(f.root), { recursive: true });
	writeFileSync(sessionFile, '{"existing":"history"}\n');
	writeMeta(f.root, {
		id: "s1", name: "Existing title", cwd: req.plan.worktreePath, repoCwd: req.plan.baseCheckout,
		worktreeMode: "worktree", worktreePath: req.plan.worktreePath, sessionFile,
		remote: { workspaceId: "demo", workerId: "worker-a" },
	});
	writeState(f.root, { viewId: "s1", semanticState: "idle", summary: "Existing summary" });
	const files = [paths.metaPath(f.root, "s1"), paths.statePath(f.root, "s1"), sessionFile];
	const before = files.map((file) => readFileSync(file, "utf8"));
	assert.equal((await f.adapter().ensureReservedSession(req.input)).status, "ready");
	assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), before);
	assert.deepEqual(readRoster(f.root).views, ["s1"]);
});

test("A02: recovery adopts only a verified ready host and never repeats an ambiguous claim", async (t) => {
	const f = fixture(t, { launchHost(config) { f.publishHost(config); return { pid: process.pid }; } });
	const pending = f.request("without-host");
	const live = f.request("matching-host");
	const stale = f.request("stale-host");
	for (const req of [pending, live, stale]) req.admit();
	await assert.rejects(f.adapter({ hooks: { afterClaim() { throw new Error("lost after claim"); } } }).ensureReservedSession(pending.input), /lost after claim/);
	// Reconstruct disk state after host startup and before receipt completion.
	for (const { input, plan } of [live, stale]) {
		const hostInstanceId = randomUUID();
		f.receipts.claim({ ...input, worktreePath: plan.worktreePath, hostInstanceId, claimedAt: 42 });
		createView(f.root, {
			id: input.sessionId, name: input.sessionId, cwd: plan.worktreePath, worktreePath: plan.worktreePath,
			remote: { workspaceId: input.workspaceId, workerId: "worker-a" },
		});
		assert.equal((await f.service.launchReservedHost(input.sessionId, hostInstanceId)).ok, true);
	}
	const journal = openReceiptStore(f.receiptPath);
	try {
		const restarted = f.adapter({
			receipts: journal,
			hostedControlFactory: async ({ viewId, instanceId }) => ({
				type: "hello", viewId, instanceId: viewId === "stale-host" ? "foreign" : instanceId, ready: true,
			}),
		});
		await restarted.reconcileReservedViews();
		assert.equal(restarted.receiptFor(pending.input.requestId).phase, "unresolved");
		assert.equal(restarted.receiptFor(stale.input.requestId).phase, "unresolved");
		assert.deepEqual(await restarted.ensureReservedSession(live.input), {
			hostInstanceId: readHost(f.root, "matching-host").instanceId, worktreePath: live.plan.worktreePath, status: "ready",
		});
		assert.equal((await restarted.ensureReservedSession(pending.input)).status, "unresolved");
		assert.equal(readMeta(f.root, "without-host"), null);
		const unready = f.adapter({
			receipts: journal,
			hostedControlFactory: async ({ viewId, instanceId }) => ({ type: "hello", viewId, instanceId, ready: false }),
		});
		await unready.reconcileReservedViews();
		assert.equal((await unready.ensureReservedSession(live.input)).status, "unresolved");
		assert.equal(f.launches.length, 2);
	} finally {
		journal.close();
	}
});

test("A02: hosted hello uses the same idle, pending-message, and binding gates as submit", async () => {
	const ctx = fakePiContext();
	const control = createHostedControlCore(ctx, { instanceId: "host", viewId: "session" });
	try {
		const hello = () => control.handle({ type: "hello", instanceId: "host" });
		assert.equal((await hello()).ready, true);
		ctx.setIdle(false);
		assert.equal((await hello()).ready, false);
		ctx.setIdle(true);
		ctx.setPendingMessages(true);
		assert.equal((await hello()).ready, false);
		ctx.setPendingMessages(false);
		await control.handle({ type: "submit", operationId: "create", runId: "run", text: "later" });
		ctx.setIdle(true);
		assert.equal((await hello()).ready, false);
	} finally {
		control.close();
	}
});

test("A02: remote metadata excludes legacy classification, follow-up draining, and warm sweeps", async (t) => {
	const f = fixture(t, { launchHost(config) { f.publishHost(config); return { pid: process.pid }; } });
	const req = f.request("s1");
	req.admit();
	await f.adapter().ensureReservedSession(req.input);
	const state = { ...readState(f.root, "s1"), semanticState: "idle", summary: "Remote", lastActivityAt: 1 };
	writeState(f.root, state);
	enqueueFollowUp(f.root, "s1", "legacy follow-up", { kind: "reply", source: "user" });
	assert.equal(await f.service.syncHostedEvent("s1", { type: "agent_end", messages: [] }), false);
	assert.deepEqual(readState(f.root, "s1"), state);
	assert.equal((await f.service.drainNextFollowUp("s1")).ok, false);
	assert.equal(await f.service.reconcile(), 0);
	assert.equal(readFollowUpQueue(f.root, "s1").items[0].status, "queued");
	const rows = f.service.rows();
	const local = { ...rows[0], meta: { ...rows[0].meta, id: "local", remote: undefined } };
	assert.deepEqual(selectIdleHostsToEvict([local, ...rows], { now: Date.now() + 10000, maxWarm: 1, ttlMs: 1 }), { ttlEvicted: ["local"], excessEvicted: [] });
	assert.deepEqual(selectIdleHostsToEvict([local, ...rows], { now: Date.now(), maxWarm: 1, ttlMs: 0 }), { ttlEvicted: [], excessEvicted: [] });
	f.service.pruneWarmHosts();
	assert.equal(readHost(f.root, "s1").state, "alive");
});

test("A02: real PTY runner reaches hosted control with no initial prompt", async (t) => {
	const f = fixture(t, {
		launchHost(config, children) {
			writeFileSync(config.configPath, JSON.stringify(config));
			const child = spawn(process.execPath, [ptyRunner, config.configPath], {
				cwd: config.cwd, stdio: "ignore", env: { ...process.env, AGENT_BOARD_COORDINATOR: "off" },
			});
			children.push(child);
			return { pid: child.pid };
		},
	});
	const sessionId = randomUUID();
	const req = f.request(sessionId);
	req.admit();
	const result = await f.adapter({ hostedControlFactory: undefined }).ensureReservedSession(req.input);
	assert.equal(result.status, "ready");
	assert.equal(readHost(f.root, sessionId).readyAt > 0, true);
	assert.equal(readHost(f.root, sessionId).instanceId, result.hostInstanceId);
	const child = JSON.parse(readFileSync(f.capture, "utf8"));
	assert.deepEqual(child, { args: ["--session", readMeta(f.root, sessionId).sessionFile], cwd: result.worktreePath, fallback: "0" });
});
