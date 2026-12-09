import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { createServer } from "node:net";
import WebSocket from "ws";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { runRemoteApi } from "../runner/remote-api.mjs";
import * as paths from "../src/core/paths.mjs";
import { readDiagnosticSummary } from "../src/core/diagnostics.mjs";
import { enqueueFollowUp, readFollowUpQueue } from "../src/core/follow-up-queue.mjs";
import { captureStartToken } from "../src/core/pid.mjs";
import { createView, readHost, readMeta, readRoster, readState, updateOwnedHost, writeHost, writeMeta, writeState } from "../src/core/store.mjs";
import { selectIdleHostsToEvict } from "../src/core/warm-host-sweeper.mjs";
import { createService } from "../src/runtime/service.mjs";
import { createHostedControlCore } from "../src/remote/hosted-control-server.ts";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { createAdmissionService } from "../src/remote/admission-service.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { planWorktree } from "../src/remote/workspace-registry.mjs";
import { fakePiContext } from "../test-support/remote-fakes.mjs";
import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";

const ptyRunner = fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url));
const controlModule = new URL("../src/remote/hosted-control-server.ts", import.meta.url).href;
const fakePiModule = new URL("../test-support/remote-fakes.mjs", import.meta.url).href;

function fixture(t, { ptyAvailable = true, launchHost, maxWriters = 3 } = {}) {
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
	const registry = { demo: { baseCheckout, defaultBranch: "main", maxWriters } };
	const ledgerPath = join(root, "requests.sqlite");
	const receiptPath = join(root, "executor.sqlite");
	const store = openRequestStore(ledgerPath);
	const executorPath = join(root, "executor-state.sqlite");
	const executorStore = openRequestStore(executorPath);
	store.setGeneration("g1");
	executorStore.setGeneration("g1");
	const receipts = openReceiptStore(receiptPath);
	const launches = [];
	const children = [];
	const capture = join(directory, "child.json");
	const promptCapture = join(directory, "prompts.jsonl");
	const fakePi = join(directory, "fake-pi.mjs");
	writeFileSync(fakePi, `
		import { appendFileSync, writeFileSync } from "node:fs";
		import { installHostedControl } from ${JSON.stringify(controlModule)};
		import { fakePiApi, fakePiContext } from ${JSON.stringify(fakePiModule)};
		const context = fakePiContext({ onPrompt(text) { appendFileSync(${JSON.stringify(promptCapture)}, JSON.stringify({ text }) + "\\n"); } });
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
		executorStore.close();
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
		return {
			input: { ...input, reservation: operation.reservation }, plan, operation,
			admit: () => ledger.admitOperation(operation),
			handoff() { return { ...input, reservation: ledger.getCheckoutReservation(sessionId) }; },
		};
	}

	function adapter(options = {}) {
		return createExecutorAdapter({
			root, registry, workerId: "worker-a", service, receipts, executorStore, generation: "g1", now: () => 42,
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

	return { root, registry, store, receipts, executorStore, executorPath, ledgerPath, receiptPath, request, git, adapter, service, launches, capture, promptCapture, publishHost };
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
			await assert.rejects(adapter.ensureReservedSession(req.handoff()), ptyAvailable ? /pty_launch_failed/ : /pty_unavailable/);
			assert.deepEqual(readMeta(f.root, "s1").remote, { workspaceId: "demo", workerId: "worker-a" });
			assert.equal(adapter.receiptFor(req.input.requestId).phase, "failed");
			assert.equal((await adapter.ensureReservedSession(req.handoff())).status, "failed");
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
	const first = adapter.ensureReservedSession(req.handoff());
	await afterClaim.promise;
	const journal = openReceiptStore(f.receiptPath);
	try {
		assert.equal(journal.receiptFor(req.input.requestId).claimedAt, 42);
	} finally {
		journal.close();
	}
	assert.equal(existsSync(req.plan.worktreePath), false);
	assert.equal(readMeta(f.root, "s1"), null);
	assert.equal((await f.adapter().ensureReservedSession(req.handoff())).status, "claimed");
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
	assert.deepEqual(await adapter.ensureReservedSession(req.handoff()), expected);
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
	await assert.rejects(adapter.ensureReservedSession(requests[3].handoff()), { code: "reservation_missing" });
	const results = await Promise.all(requests.slice(0, 3).map((req) => adapter.ensureReservedSession(req.handoff())));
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
	assert.equal((await f.adapter().ensureReservedSession(req.handoff())).status, "ready");
	assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), before);
	assert.deepEqual(readRoster(f.root).views, ["s1"]);
});

test("A02: recovery adopts only a verified ready host and never repeats an ambiguous claim", async (t) => {
	const f = fixture(t, { launchHost(config) { f.publishHost(config); return { pid: process.pid }; } });
	const pending = f.request("without-host");
	const live = f.request("matching-host");
	const stale = f.request("stale-host");
	for (const req of [pending, live, stale]) req.admit();
	await assert.rejects(f.adapter({ hooks: { afterClaim() { throw new Error("lost after claim"); } } }).ensureReservedSession(pending.handoff()), /lost after claim/);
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
		assert.deepEqual(await restarted.ensureReservedSession(live.handoff()), {
			hostInstanceId: readHost(f.root, "matching-host").instanceId, worktreePath: live.plan.worktreePath, status: "ready",
		});
		assert.equal((await restarted.ensureReservedSession(pending.handoff())).status, "unresolved");
		assert.equal(readMeta(f.root, "without-host"), null);
		const unready = f.adapter({
			receipts: journal,
			hostedControlFactory: async ({ viewId, instanceId }) => ({ type: "hello", viewId, instanceId, ready: false }),
		});
		await unready.reconcileReservedViews();
		assert.equal((await unready.ensureReservedSession(live.handoff())).status, "unresolved");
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
	await f.adapter().ensureReservedSession(req.handoff());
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
	const result = await f.adapter({ hostedControlFactory: undefined }).ensureReservedSession(req.handoff());
	assert.equal(result.status, "ready");
	assert.equal(readHost(f.root, sessionId).readyAt > 0, true);
	assert.equal(readHost(f.root, sessionId).instanceId, result.hostInstanceId);
	const child = JSON.parse(readFileSync(f.capture, "utf8"));
	assert.deepEqual(child, { args: ["--session", readMeta(f.root, sessionId).sessionFile], cwd: result.worktreePath, fallback: "0" });
});

function queueFixture(t, { socket = false, launchHost, maxWriters } = {}) {
	const f = fixture(t, { maxWriters, launchHost: launchHost ?? ((config) => { f.publishHost(config); return { pid: process.pid }; }) });
	const { executorStore } = f;
	const req = f.request("queue-session");
	const context = fakePiContext();
	const controls = new Map();
	const exchange = async ({ viewId, instanceId, command, onObservation }) => {
		if (!controls.has(viewId)) controls.set(viewId, createHostedControlCore(context, { viewId, instanceId }));
		const control = controls.get(viewId);
		const hello = await control.handle({ type: "hello", instanceId });
		const result = command && await control.handle(command);
		for (const observation of control.pendingObservations()) {
			if (onObservation?.(observation) === true) control.acknowledge(observation.observationId);
		}
		return { hello, result };
	};
	t.after(() => { for (const control of controls.values()) control.close(); });
	const adapter = ({ store = f.store, afterApiCommit, ...options } = {}) => {
		const executor = f.adapter({
			executorStore,
			...(socket ? { hostedExchange: undefined, hostedControlFactory: undefined } : { hostedExchange: exchange }),
			...options,
		});
		const admission = createAdmissionService({ store, executor, now: () => 42, afterApiCommit });
		const identity = (input) => ({ generation: "g1", principalId: input.principalId ?? "operator", ...input });
		return {
			executorAdapter: executor,
			create: (input) => admission.create(identity(input)),
			followUp: (input) => admission.followUp(identity(input)),
			stop: (input) => admission.stop(identity(input)),
			archive: (input) => admission.archive(identity(input)),
			listSessions: (input) => admission.listSessions(input),
			readTranscript: (sessionId, input) => admission.readTranscript(sessionId, input),
			recover: admission.recover,
		};
	};
	const follow = (prompt, extra = {}) => ({ sessionId: req.input.sessionId, requestId: randomUUID(), prompt, ...extra });
	const receipt = (input, principalId = "operator") => f.store.getOperation({ generation: "g1", principalId, requestId: input.requestId });
	const emit = (type, payload = {}) => controls.get(req.input.sessionId).emit({ type, ...payload });
	function start(text) {
		emit("input", { text, source: "extension" });
		emit("before_agent_start", { prompt: text });
		emit("agent_start");
	}
	function settle(aborted = false) {
		emit("agent_end");
		emit("agent_settled", { aborted });
	}
	async function bootstrap(worker = adapter()) {
		await worker.create(req.input);
		await worker.recover();
		return worker;
	}
	return { ...f, req, executorStore, adapter, follow, receipt, exchange, context, emit, start, settle, bootstrap, closeControl: () => {
		controls.get(req.input.sessionId)?.close();
		controls.delete(req.input.sessionId);
	} };
}

test("A03: restart after API commit delivers the same IDs once and waits for keyed settlement to drain FIFO", async (t) => {
	const f = queueFixture(t);
	await f.bootstrap();
	assert.equal(f.receipt(f.req.input).state, "submitted");
	const first = f.follow("queued first");
	const second = f.follow("queued second");
	const crashed = f.adapter({ afterApiCommit() { throw new Error("after API commit"); } });
	await assert.rejects(crashed.followUp(first), /after API commit/);
	const original = f.receipt(first);
	assert.equal(original.state, "queued");
	const recoveredApi = openRequestStore(f.ledgerPath);
	const recoveredExecutor = openRequestStore(f.executorPath);
	t.after(() => { recoveredApi.close(); recoveredExecutor.close(); });
	const worker = f.adapter({ store: recoveredApi, executorStore: recoveredExecutor });
	await worker.recover();
	assert.equal((await worker.followUp(first)).runId, original.runId);
	assert.equal((await worker.followUp(second)).state, "queued");
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt"]);
	f.start("first prompt");
	f.emit("agent_end");
	await worker.recover();
	assert.equal(f.receipt(f.req.input).state, "submitted");
	f.emit("agent_settled", { aborted: false });
	await worker.recover();
	assert.equal(f.receipt(first).runId, original.runId);
	assert.equal(f.receipt(first).state, "submitted");
	assert.equal(f.receipt(second).state, "queued");
	f.start(first.prompt);
	f.settle();
	await worker.recover();
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt", first.prompt, second.prompt]);
});

test("A03: terminal hosts with cleared PIDs require positive death evidence for both spawned roles", async (t) => {
	const launches = [];
	const f = queueFixture(t, { launchHost(config, children) {
		const runner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		children.push(runner, child);
		const runnerIdentity = { pid: runner.pid, startToken: captureStartToken(runner.pid) };
		const childIdentity = { pid: child.pid, startToken: captureStartToken(child.pid) };
		launches.push({ runner, child, runnerIdentity, childIdentity });
		assert.equal(updateOwnedHost(config.root, config.viewId, config.instanceId, (host) => ({
			...host, state: "alive", readyAt: Date.now(),
			runnerPid: runner.pid, runnerIdentity, childPid: child.pid, childIdentity,
		})).updated, true);
		return { pid: runner.pid };
	} });
	await f.bootstrap();
	f.start("first prompt");
	const first = f.follow("uncertain");
	const follower = f.follow("old follower");
	const crashed = f.adapter({ hooks: { afterClaim(receipt) {
		if (receipt.requestId === first.requestId) throw new Error("after executor claim");
	} } });
	await crashed.followUp(first);
	await crashed.followUp(follower);
	f.settle();
	await assert.rejects(crashed.recover(), /after executor claim/);
	assert.equal(f.receipt(first).state, "claimed");
	const worker = f.adapter();
	await worker.recover();
	assert.equal(f.receipt(first).state, "outcome_unknown");
	assert.equal(f.receipt(follower).state, "queued");
	await assert.rejects(worker.followUp(f.follow("blocked")), { status: 409, code: "recovery_required" });
	await worker.recover({ resolveUnknown: first.sessionId });
	assert.equal(f.receipt(follower).state, "queued", "a stop request alone cannot resolve uncertainty");
	const host = readHost(f.root, first.sessionId);
	assert.equal(host.state, "stopping");
	f.closeControl();
	const [{ runner, child, runnerIdentity, childIdentity }] = launches;
	const runnerExited = once(runner, "exit");
	runner.kill("SIGKILL");
	await runnerExited;
	updateOwnedHost(f.root, first.sessionId, host.instanceId, (current) => ({
		...current, state: "exited", runnerPid: null, runnerIdentity: null, childPid: null, childIdentity: null,
	}));
	await worker.recover({ resolveUnknown: first.sessionId });
	assert.equal(f.receipt(first).state, "outcome_unknown");
	const held = f.executorStore.getExecutorQueue(first.sessionId).queue;
	assert.equal(held.entries.find(({ requestId }) => requestId === first.requestId).resolved, undefined);
	assert.deepEqual(held.hostProcesses.find(({ hostInstanceId }) => hostInstanceId === host.instanceId), {
		hostInstanceId: host.instanceId, runner: runnerIdentity, child: childIdentity,
	});
	assert.equal(f.receipt(follower).state, "queued", "a surviving child blocks uncertainty resolution and retirement");
	const childExited = once(child, "exit");
	child.kill("SIGKILL");
	await childExited;
	await worker.recover({ resolveUnknown: first.sessionId });
	assert.equal(f.receipt(first).state, "outcome_unknown");
	assert.equal(f.receipt(follower).state, "interrupted");
	await assert.rejects(worker.followUp(f.follow("implicit")), { status: 409, code: "recovery_required" });
	const resumed = await worker.followUp(f.follow("explicit resume", { resumeInterrupted: true }));
	assert.notEqual(resumed.runId, f.receipt(first).runId);
	assert.notEqual(readHost(f.root, first.sessionId).instanceId, host.instanceId);
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt", "explicit resume"]);
});

test("A03: a lost submit receipt reconciles retained observations without resending", async (t) => {
	const f = queueFixture(t);
	const worker = await f.bootstrap();
	f.start("first prompt");
	f.settle();
	await worker.recover();
	const input = f.follow("only once");
	const crash = f.adapter({ hooks: { afterSubmit() { throw new Error("after submit"); } } });
	await assert.rejects(crash.followUp(input), /after submit/);
	assert.equal(f.receipt(input).state, "claimed");
	await worker.recover();
	assert.equal((await worker.followUp(input)).state, "submitted");
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt", input.prompt]);
	f.start(input.prompt);
	f.settle();
	await worker.recover();
	assert.equal(f.receipt(input).state, "settled");
	assert.equal(worker.executorAdapter.hostedObservations(input.sessionId).filter(({ kind, runId }) => kind === "agent_settled" && runId === f.receipt(input).runId).length, 1);
});

test("A03: live question blocks follow-up and stop request is distinct from stopped settlement", async (t) => {
	const f = queueFixture(t);
	const worker = await f.bootstrap();
	const { input } = f.req;
	f.start(input.prompt);
	f.emit("tool_execution_start", { toolName: "ask_questions", toolCallId: "question-1" });
	await assert.rejects(worker.followUp(f.follow("blocked by dialog")), { status: 409, code: "needs_answer" });
	const stop = { requestId: randomUUID(), sessionId: input.sessionId, runId: input.runId };
	assert.equal((await worker.stop(stop)).code, "abort_requested");
	assert.equal((await worker.stop(stop)).code, "abort_requested");
	assert.equal(f.context.aborts.length, 1);
	assert.equal(f.receipt(input).state, "submitted");
	f.settle(true);
	await worker.recover();
	assert.equal(f.receipt(input).state, "settled");
	assert.ok(worker.executorAdapter.hostedObservations(input.sessionId).some(({ kind, payload }) => kind === "agent_settled" && payload.aborted));
});

test("A03: committed follow-up and stop handoffs reject a changed active run", async (t) => {
	const f = queueFixture(t);
	const worker = await f.bootstrap();
	const { sessionId, runId, prompt } = f.req.input;
	f.start(prompt);
	const paused = f.adapter({ afterApiCommit: () => f.settle() });
	const follow = f.follow("eligible only before settlement");
	await assert.rejects(paused.followUp(follow), { status: 409, code: "stale_run" });
	await assert.rejects(worker.followUp(follow), { status: 409, code: "stale_run" });
	const replacement = f.follow("new active run");
	const submitted = await worker.followUp(replacement);
	f.start(replacement.prompt);
	const stop = { sessionId, requestId: randomUUID(), runId: submitted.runId };
	await assert.rejects(paused.stop(stop), { status: 409, code: "stale_run" });
	await worker.recover();
	assert.equal(f.receipt(stop).state, "settled");
	assert.equal(f.receipt(f.req.input).runId, runId);
	assert.deepEqual(f.context.aborts, []);
	assert.deepEqual(f.context.prompts.map(({ text }) => text), [prompt, replacement.prompt]);
});

test("A03: delayed stop carries the old host identity into the Pi callback", async (t) => {
	const f = queueFixture(t);
	await f.bootstrap();
	const { input } = f.req;
	f.start(input.prompt);
	const replacement = createHostedControlCore(f.context, { viewId: input.sessionId, instanceId: "replacement" });
	t.after(() => replacement.close());
	f.context.setIdle(true);
	await replacement.handle({ type: "submit", operationId: "other", runId: input.runId, text: "replacement run" });
	for (const event of [
		{ type: "input", text: "replacement run", source: "extension" },
		{ type: "before_agent_start", prompt: "replacement run" },
		{ type: "agent_start" },
	]) replacement.emit(event);
	const worker = f.adapter({ async hostedExchange(exchange) {
		if (exchange.command?.type !== "abort") return f.exchange(exchange);
		return { result: await replacement.handle(exchange.command) };
	} });
	await assert.rejects(worker.stop({ requestId: randomUUID(), sessionId: input.sessionId, runId: input.runId }), { status: 409, code: "stale_host" });
	assert.equal(f.context.aborts.length, 0);
});

test("A03: store restoration and duplicate receipts are fenced by executor generation and full identity", async (t) => {
	const f = queueFixture(t);
	const worker = await f.bootstrap();
	f.start("first prompt");
	const input = f.follow("same ID across principals");
	const left = await worker.followUp(input);
	const right = await worker.followUp({ ...input, principalId: "other" });
	assert.notEqual(left.runId, right.runId);
	await assert.rejects(worker.followUp({ ...input, prompt: "different" }), { status: 409, code: "request_conflict" });
	const recoveredApi = openRequestStore(f.ledgerPath);
	const recoveredExecutor = openRequestStore(f.executorPath);
	t.after(() => { recoveredApi.close(); recoveredExecutor.close(); });
	const recovered = f.adapter({ store: recoveredApi, executorStore: recoveredExecutor });
	const originalHost = readHost(f.root, input.sessionId).instanceId;
	recoveredExecutor.setGeneration("foreign");
	await assert.rejects(recovered.recover(), { status: 409, code: "recovery_required" });
	await assert.rejects(recovered.followUp(f.follow("blocked")), { status: 409, code: "recovery_required" });
	recoveredExecutor.setGeneration("g1");
	await recovered.recover();
	assert.equal(readHost(f.root, input.sessionId).instanceId, originalHost);
	assert.equal((await recovered.followUp(input)).runId, left.runId);
	assert.equal((await recovered.followUp({ ...input, principalId: "other" })).runId, right.runId);
});

test("A03 R1: an expected host lost before queue binding blocks further admission", async (t) => {
	const f = queueFixture(t);
	const launchReservedHost = f.service.launchReservedHost.bind(f.service);
	f.service.launchReservedHost = async (sessionId, instanceId) => {
		await launchReservedHost(sessionId, instanceId);
		updateOwnedHost(f.root, sessionId, instanceId, (host) => ({
			...host, state: "exited", runnerPid: null, runnerIdentity: null, childPid: null, childIdentity: null,
		}));
		throw new Error("crash after reserved launch");
	};
	const crashed = f.adapter();
	await assert.rejects(crashed.create(f.req.input), /crash after reserved launch/);
	const pending = f.executorStore.getExecutorQueue(f.req.input.sessionId).queue;
	assert.equal(typeof pending.expectedHostInstanceId, "string");
	assert.equal(pending.hostInstanceId, null);
	const worker = f.adapter();
	await worker.recover();
	await assert.rejects(worker.followUp(f.follow("must not queue behind an unverified launch")), {
		status: 409, code: "recovery_required",
	});
	assert.equal(f.receipt(f.req.input).state, "queued");
});

test("A03 R3: an already fenced pre-claim snapshot restarts the identical launch once", async (t) => {
	const f = queueFixture(t);
	const commitExecutorQueue = f.executorStore.commitExecutorQueue;
	f.executorStore.commitExecutorQueue = (update) => {
		const result = commitExecutorQueue(update);
		if (update.event.kind === "expect_host") throw new Error("crash before launch claim");
		return result;
	};
	const crashed = f.adapter();
	await assert.rejects(crashed.create(f.req.input), /crash before launch claim/);
	f.executorStore.commitExecutorQueue = commitExecutorQueue;
	const pending = f.executorStore.getExecutorQueue(f.req.input.sessionId).queue;
	assert.equal(typeof pending.expectedHostInstanceId, "string");
	assert.equal(pending.hostInstanceId, null);
	assert.equal(f.receipts.receiptFor(f.req.input.requestId), null);
	assert.equal(readHost(f.root, f.req.input.sessionId), null);
	assert.equal(f.launches.length, 0);
	f.executorStore.commitExecutorQueue({ generation: "g1",
		queue: { ...pending, recoveryRequired: true, recoveryCode: "host_unverified" }, observations: [],
		event: { sessionId: f.req.input.sessionId, kind: "expected_host_unverified", now: 42, payload: { generation: "g1" } },
	});
	const worker = f.adapter();
	await worker.recover();
	await worker.recover();
	assert.equal(f.receipt(f.req.input).state, "submitted");
	assert.equal(f.receipt(f.req.input).runId, f.req.input.runId);
	assert.equal(f.receipts.receiptFor(f.req.input.requestId).hostInstanceId, pending.expectedHostInstanceId);
	assert.equal(f.launches.length, 1);
	assert.equal(f.launches[0].config.instanceId, pending.expectedHostInstanceId);
	assert.equal(f.launches[0].config.cwd, f.req.plan.worktreePath);
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt"]);
});

test("A03 R3: malformed host JSON keeps pre-claim recovery fenced without writing a claim", async (t) => {
	const f = queueFixture(t);
	const commitExecutorQueue = f.executorStore.commitExecutorQueue;
	f.executorStore.commitExecutorQueue = (update) => {
		const result = commitExecutorQueue(update);
		if (update.event.kind === "expect_host") throw new Error("crash before launch claim");
		return result;
	};
	const crashed = f.adapter();
	await assert.rejects(crashed.create(f.req.input), /crash before launch claim/);
	f.executorStore.commitExecutorQueue = commitExecutorQueue;
	const pending = f.executorStore.getExecutorQueue(f.req.input.sessionId).queue;
	assert.equal(f.receipts.receiptFor(f.req.input.requestId), null);
	mkdirSync(paths.viewDir(f.root, f.req.input.sessionId), { recursive: true });
	writeFileSync(paths.hostPath(f.root, f.req.input.sessionId), "{not valid JSON");
	assert.equal(readHost(f.root, f.req.input.sessionId), null);
	const worker = f.adapter();
	await worker.recover();
	const held = f.executorStore.getExecutorQueue(f.req.input.sessionId).queue;
	assert.equal(held.expectedHostInstanceId, pending.expectedHostInstanceId);
	assert.equal(held.recoveryRequired, true);
	assert.equal(f.receipts.receiptFor(f.req.input.requestId), null);
	assert.equal(f.receipt(f.req.input).state, "queued");
	assert.equal(f.launches.length, 0);
	assert.deepEqual(f.context.prompts, []);
	await assert.rejects(worker.followUp(f.follow("malformed host remains fenced")), {
		status: 409, code: "recovery_required",
	});
});

test("A03 R1: host mismatch moves submitted work to held unknown without declaring host death", async (t) => {
	const f = queueFixture(t);
	const worker = await f.bootstrap();
	f.start("first prompt");
	const original = readHost(f.root, f.req.input.sessionId);
	writeHost(f.root, { ...original, instanceId: "different-live-host" });
	await worker.recover();
	assert.equal(f.receipt(f.req.input).state, "outcome_unknown");
	const queue = f.executorStore.getExecutorQueue(f.req.input.sessionId).queue;
	assert.equal(queue.interrupted, false);
	assert.equal(queue.entries.find(({ requestId }) => requestId === f.req.input.requestId).code, "host_unverified");
	await assert.rejects(worker.followUp(f.follow("blocked by host mismatch")), {
		status: 409, code: "recovery_required",
	});
});

test("A03 R1: late keyed submit and settlement evidence resolves adapter handoff timeout", async (t) => {
	const f = queueFixture(t);
	await f.bootstrap();
	f.start("first prompt");
	f.settle();
	await f.adapter().recover();
	const input = f.follow("timeout is not Pi outcome");
	const timedOut = f.adapter({ async hostedExchange(exchange) {
		if (exchange.command?.type !== "submit") {
			return f.exchange(exchange.command ? exchange : { ...exchange, onObservation: () => false });
		}
		const { hello } = await f.exchange({ ...exchange, onObservation: () => false });
		return { hello };
	} });
	assert.equal((await timedOut.followUp(input)).code, "handoff_unverified");
	assert.equal(f.receipt(input).state, "outcome_unknown");
	await assert.rejects(timedOut.followUp(f.follow("still fenced")), { status: 409, code: "recovery_required" });
	f.start(input.prompt);
	const worker = f.adapter();
	await worker.recover();
	assert.equal(f.receipt(input).state, "submitted");
	const confirmed = await worker.followUp(input);
	assert.equal(confirmed.state, "submitted");
	assert.equal(confirmed.code, "submitted");
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt", input.prompt]);
	f.settle();
	await worker.recover();
	assert.equal(f.receipt(input).state, "settled");
	assert.equal(worker.executorAdapter.hostedObservations(input.sessionId).filter(({ kind, runId }) => kind === "agent_settled" && runId === f.receipt(input).runId).length, 1);
});

test("A03 R1: late keyed stop acknowledgement resolves only the adapter stop timeout", async (t) => {
	const f = queueFixture(t);
	await f.bootstrap();
	f.start("first prompt");
	const stop = { requestId: randomUUID(), sessionId: f.req.input.sessionId, runId: f.req.input.runId };
	const timedOut = f.adapter({ async hostedExchange(exchange) {
		if (exchange.command?.type !== "abort") return f.exchange(exchange);
		const { hello } = await f.exchange({ ...exchange, onObservation: () => false });
		return { hello };
	} });
	assert.equal((await timedOut.stop(stop)).code, "handoff_unverified");
	assert.equal(f.receipt(stop).state, "outcome_unknown");
	const worker = f.adapter();
	await worker.recover();
	assert.equal(f.receipt(stop).state, "settled");
	assert.equal(f.receipt(f.req.input).state, "submitted");
	f.settle(true);
	await worker.recover();
	assert.equal(f.receipt(f.req.input).state, "settled");
});

test("A03 R1: same-timestamp restart imports operations in API commit order", async (t) => {
	const f = queueFixture(t);
	await f.bootstrap();
	f.start("first prompt");
	const first = { ...f.follow("committed first"), requestId: "z-lexically-last" };
	const second = { ...f.follow("committed second"), requestId: "a-lexically-first" };
	const crashed = f.adapter({ afterApiCommit() { throw new Error("crash before follow-up handoff"); } });
	for (const input of [first, second]) {
		await assert.rejects(crashed.followUp(input), /crash before follow-up handoff/);
		assert.equal(f.receipt(input).state, "queued");
		assert.deepEqual(f.receipt(input).preparedTarget, {
			runId: f.req.input.runId, hostInstanceId: readHost(f.root, input.sessionId).instanceId,
		});
	}
	assert.equal(f.receipt(first).createdAt, f.receipt(second).createdAt);
	assert.equal(f.executorStore.getExecutorQueue(first.sessionId).queue.entries.length, 1);
	const reopenedApi = openRequestStore(f.ledgerPath);
	const reopenedExecutor = openRequestStore(f.executorPath);
	t.after(() => { reopenedApi.close(); reopenedExecutor.close(); });
	const worker = f.adapter({ store: reopenedApi, executorStore: reopenedExecutor });
	await worker.recover();
	const queued = reopenedExecutor.getExecutorQueue(first.sessionId).queue.entries
		.filter(({ kind, state }) => kind === "follow_up" && state === "queued");
	assert.deepEqual(queued.map(({ requestId, runId }) => ({ requestId, runId })),
		[first, second].map((input) => ({ requestId: input.requestId, runId: f.receipt(input).runId })));
	f.settle();
	await worker.recover();
	assert.equal(f.receipt(first).state, "submitted");
	assert.equal(f.receipt(second).state, "queued");
	assert.equal(f.context.prompts.at(-1).text, first.prompt);
});

test("A03 R1: production hosted socket replays a lost submit receipt without duplicate handoff", async (t) => {
	const f = queueFixture(t, { socket: true, launchHost(config, children) {
		writeFileSync(config.configPath, JSON.stringify(config));
		const child = spawn(process.execPath, [ptyRunner, config.configPath], {
			cwd: config.cwd, stdio: "ignore", env: { ...process.env, AGENT_BOARD_COORDINATOR: "off" },
		});
		children.push(child);
		return { pid: child.pid };
	} });
	const crashed = f.adapter({ hooks: { afterSubmit() { throw new Error("socket receipt lost"); } } });
	await assert.rejects(crashed.create(f.req.input), /socket receipt lost/);
	assert.equal(f.receipt(f.req.input).state, "claimed");
	const worker = f.adapter();
	await worker.recover();
	await worker.recover();
	assert.equal(f.receipt(f.req.input).state, "submitted");
	assert.equal(worker.executorAdapter.hostedObservations(f.req.input.sessionId).filter(({ kind, runId }) => kind === "submitted" && runId === f.req.input.runId).length, 1);
	const prompts = readFileSync(f.promptCapture, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(prompts, [{ text: "first prompt" }]);
});

function archiveRequest(f, extra = {}) {
	return { requestId: randomUUID(), sessionId: f.req.input.sessionId, ...extra };
}

function archiveFixture(t) {
	const processes = [];
	const f = queueFixture(t, { maxWriters: 1, launchHost(config, children) {
		const [runner, child] = Array.from({ length: 2 }, () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
		children.push(runner, child);
		processes.push({ runner, child });
		updateOwnedHost(config.root, config.viewId, config.instanceId, (host) => ({
			...host, state: "alive", readyAt: Date.now(), runnerPid: runner.pid, childPid: child.pid,
			runnerIdentity: { pid: runner.pid, startToken: captureStartToken(runner.pid) },
			childIdentity: { pid: child.pid, startToken: captureStartToken(child.pid) },
		}));
		return { pid: runner.pid };
	} });
	return { ...f, processes };
}

async function terminateArchiveProcess(child) {
	const exited = once(child, "exit");
	child.kill("SIGKILL");
	await exited;
}

test("A09: archive checks recovery, active run and then queued follow-ups", async (t) => {
	const f = queueFixture(t);
	const worker = f.adapter();
	const archive = archiveRequest(f);
	f.req.admit();
	await assert.rejects(worker.archive(archive), { status: 409, code: "session_busy" });
	assert.equal(f.launches.length, 0);
	await worker.recover();
	const follow = f.follow("still queued");
	await worker.followUp(follow);
	await assert.rejects(worker.archive(archive), { status: 409, code: "session_busy" });
	assert.equal(f.receipt(archive), null);
	f.start("first prompt");
	f.settle();
	await assert.rejects(worker.archive(archive), { status: 409, code: "queued_follow_ups" });
	assert.equal(f.receipt(follow).state, "queued");
	const pending = f.adapter({ async hostedExchange(exchange) {
		if (exchange.command?.type === "submit") return {};
		return f.exchange(exchange);
	} });
	await pending.recover();
	assert.equal(f.receipt(follow).state, "outcome_unknown");
	await assert.rejects(worker.archive({ ...archive, discardQueued: true }), { status: 409, code: "recovery_required" });
	assert.equal(f.receipt(archive), null);
});

test("A09: archive serializes with a claimed handoff and rejects delayed work after fencing", async (t) => {
	const f = archiveFixture(t);
	const worker = await f.bootstrap();
	const { sessionId } = f.req.input;
	const archive = archiveRequest(f);
	f.start("first prompt");
	f.settle();
	const claimed = Promise.withResolvers();
	const resume = Promise.withResolvers();
	const delayed = f.follow("delayed follow-up");
	const submitter = f.adapter({ hooks: { afterClaim(entry) {
		if (entry.requestId !== delayed.requestId) return;
		claimed.resolve();
		return resume.promise;
	} } });
	const submitting = submitter.followUp(delayed);
	await claimed.promise;
	try {
		await assert.rejects(worker.archive({ ...archive, discardQueued: true }), { status: 409, code: "session_busy" });
	} finally {
		resume.resolve();
		await submitting;
	}
	f.start(delayed.prompt);
	f.settle();
	assert.equal((await worker.archive(archive)).state, "archiving");
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence.requestId, archive.requestId);
	const restart = f.adapter();
	await assert.rejects(restart.followUp(f.follow("arrives after the fence")), { status: 409, code: "session_archiving" });
	assert.equal((await restart.followUp(delayed)).state, "settled");
	await assert.rejects(restart.create({ ...f.req.input, requestId: randomUUID() }), { status: 409, code: "session_archiving" });
	await restart.recover();
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["first prompt", delayed.prompt]);
	assert.equal(f.launches.length, 1);
});

test("A09: production recovery fences cancelled queued prompts before executor dispatch", async (t) => {
	const f = archiveFixture(t);
	const worker = await f.bootstrap();
	const { sessionId } = f.req.input;
	f.start("first prompt");
	f.settle();
	const queued = f.follow("must remain cancelled");
	const crashed = f.adapter({ afterApiCommit(receipt) { throw new Error(`crash after ${receipt.kind} admission`); } });
	await assert.rejects(crashed.followUp(queued), /crash after follow_up admission/);
	assert.equal(f.receipt(queued).state, "queued");
	assert.deepEqual(f.receipt(queued).preparedTarget, {
		runId: null, hostInstanceId: readHost(f.root, sessionId).instanceId,
	});
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.entries.length, 1);
	const archive = { generation: "g1", principalId: "operator", requestId: randomUUID(), sessionId, discardQueued: true };
	await assert.rejects(crashed.archive(archive), /crash after archive admission/);
	assert.equal(f.receipt(queued).state, "cancelled");
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence, undefined);
	const promptsBeforeRecovery = f.context.prompts.map(({ text }) => text);
	const { tls } = remoteTlsCertificates(t, []);
	const api = runRemoteApi({ root: f.root, workerId: "worker-a", registry: f.registry, tls,
		store: f.store, receipts: f.receipts, service: f.service, executor: worker.executorAdapter, executorStore: f.executorStore });
	t.after(() => api.close());
	await api.recoveryReady;
	await api.recover();
	assert.deepEqual(f.context.prompts.map(({ text }) => text), promptsBeforeRecovery);
	assert.equal(f.receipt(queued).state, "cancelled");
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence.requestId, archive.requestId);
	assert.ok(f.store.getCheckoutReservation(sessionId));
});

test("A09: archive ledger transitions are atomic and missed executor publications recover once", async (t) => {
	const f = archiveFixture(t);
	const { sessionId } = f.req.input;
	const worker = await f.bootstrap();
	const follow = f.follow("never submitted");
	await worker.followUp(follow);
	f.start("first prompt");
	f.settle();
	const archive = archiveRequest(f, { discardQueued: true });
	const apiFault = new DatabaseSync(f.ledgerPath);
	t.after(() => apiFault.close());
	apiFault.exec(`CREATE TRIGGER fail_archive_admission BEFORE INSERT ON operations WHEN NEW.kind = 'archive'
		BEGIN SELECT RAISE(ABORT, 'archive admission unavailable'); END`);
	await assert.rejects(worker.archive(archive), /archive admission unavailable/);
	assert.equal(f.receipt(archive), null);
	assert.equal(f.receipt(follow).state, "queued");
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence, undefined);
	assert.equal(readHost(f.root, sessionId).state, "alive");
	apiFault.exec("DROP TRIGGER fail_archive_admission");
	const crashed = f.adapter({ afterApiCommit() { throw new Error("crash before executor fence"); } });
	await assert.rejects(crashed.archive(archive), /crash before executor fence/);
	assert.equal(f.receipt(archive).state, "archiving");
	assert.equal(f.receipt(follow).state, "cancelled");
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence, undefined);
	assert.equal(readHost(f.root, sessionId).state, "alive");
	await assert.rejects(worker.followUp(f.follow("arrives before the executor fence")), { status: 409, code: "session_archiving" });
	const executorFault = new DatabaseSync(f.executorPath);
	t.after(() => executorFault.close());
	executorFault.exec(`CREATE TRIGGER fail_executor_archive BEFORE INSERT ON events WHEN NEW.kind = 'archiving'
		BEGIN SELECT RAISE(ABORT, 'executor archive publication unavailable'); END`);
	await assert.rejects(worker.archive(archive), /executor archive publication unavailable/);
	assert.equal(f.receipt(archive).state, "archiving");
	assert.equal(f.receipt(follow).state, "cancelled");
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence.requestId, archive.requestId);
	assert.equal(readHost(f.root, sessionId).state, "alive");
	executorFault.exec("DROP TRIGGER fail_executor_archive");
	const executorAnchor = f.executorStore.getSessionSnapshot(sessionId);
	assert.equal(executorAnchor.snapshot.archive, undefined);
	assert.equal(f.store.getSessionSnapshot(sessionId), null);
	assert.deepEqual(f.store.getOperation({ generation: "g1", principalId: "operator", requestId: archive.requestId }).state, "archiving");
	assert.deepEqual(f.receipt(follow).state, "cancelled");
	assert.deepEqual(f.store.getSessionArchive(sessionId).cancelled.map(({ requestId, state }) => ({ requestId, state })), [
		{ requestId: follow.requestId, state: "cancelled" },
	]);
	await worker.recover();
	assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence.requestId, archive.requestId);
	assert.equal(f.context.prompts.length, 1);
	const [{ runner, child }] = f.processes;
	await Promise.all([terminateArchiveProcess(runner), terminateArchiveProcess(child)]);
	executorFault.exec(`CREATE TRIGGER fail_executor_archived BEFORE INSERT ON events WHEN NEW.kind = 'archived'
		BEGIN SELECT RAISE(ABORT, 'executor archive publication unavailable'); END`);
	await assert.rejects(worker.recover(), /executor archive publication unavailable/);
	assert.equal(f.receipt(archive).state, "archived");
	assert.equal(f.store.getCheckoutReservation(sessionId), null);
	assert.ok(f.executorStore.getExecutorQueue(sessionId).queue.archiveExit);
	executorFault.exec("DROP TRIGGER fail_executor_archived");
	const executorReleaseFault = new DatabaseSync(f.executorPath);
	t.after(() => executorReleaseFault.close());
	executorReleaseFault.exec(`CREATE TRIGGER fail_release_publication BEFORE INSERT ON events WHEN NEW.kind = 'archived'
		BEGIN SELECT RAISE(ABORT, 'executor release publication unavailable'); END`);
	await assert.rejects(f.adapter().recover(), /executor release publication unavailable/);
	assert.equal(f.receipt(archive).state, "archived");
	assert.equal(f.store.getCheckoutReservation(sessionId), null);
	executorReleaseFault.exec("DROP TRIGGER fail_release_publication");

	const reopened = openRequestStore(f.executorPath);
	t.after(() => reopened.close());
	const recovered = f.adapter({ executorStore: reopened });
	await recovered.recover();
	const transitions = reopened.readEventsAfter({ sessionId, cursor: executorAnchor.cursor }).events
		.filter(({ kind }) => kind === "archiving" || kind === "archived");
	assert.deepEqual(transitions.map(({ kind }) => kind), ["archiving", "archived"]);
	const terminal = reopened.getSessionSnapshot(sessionId);
	assert.equal(terminal.snapshot.archive.state, "archived");
	reopened.expireProgress({ now: 10_000, maxAgeMs: 1, maxPerSession: 1 });
	await recovered.recover();
	assert.equal((await recovered.archive(archive)).state, "archived");
	assert.deepEqual(reopened.getSessionSnapshot(sessionId), terminal);
	assert.deepEqual(f.store.getCheckoutReservation(sessionId), null);
});

test("A09: restart keeps the checkout until both retained processes exit and preserves readable archive history", async (t) => {
	const f = archiveFixture(t);
	const closed = [];
	const hooks = { closeAttach(details) { closed.push(details); } };
	const worker = await f.bootstrap(f.adapter({ hooks }));
	const { sessionId, prompt } = f.req.input;
	const host = readHost(f.root, sessionId);
	const history = paths.sessionFilePath(f.root, sessionId);
	mkdirSync(paths.sessionsDir(f.root), { recursive: true });
	writeFileSync(history, '{"history":"preserved"}\n');
	const second = f.request("second-session");
	const archive = archiveRequest(f);
	f.start(prompt);
	f.settle();
	assert.equal((await worker.archive(archive)).state, "archiving");
	assert.equal(readHost(f.root, sessionId).stopReason, "remote_archive");
	assert.deepEqual(closed, [{ sessionId, requestId: archive.requestId, destination: "workspace_list" }]);
	assert.throws(second.admit, { code: "workspace_busy" });
	const [{ runner, child }] = f.processes;
	await terminateArchiveProcess(runner);
	updateOwnedHost(f.root, sessionId, host.instanceId, (current) => ({
		...current, state: "exited", runnerPid: null, runnerIdentity: null, childPid: null, childIdentity: null,
	}));
	const api = openRequestStore(f.ledgerPath);
	const executor = openRequestStore(f.executorPath);
	t.after(() => { api.close(); executor.close(); });
	const restarted = f.adapter({ store: api, executorStore: executor, hooks });
	await restarted.recover();
	assert.equal(f.receipt(archive).state, "archiving");
	assert.equal(readDiagnosticSummary(f.root, sessionId).lastCode, "archive_shutdown_unverified");
	assert.equal(restarted.listSessions()[0].state, "archiving");
	assert.throws(second.admit, { code: "workspace_busy" });
	await terminateArchiveProcess(child);
	await restarted.recover();
	assert.equal(f.receipt(archive).state, "archived");
	assert.equal(f.store.getCheckoutReservation(sessionId), null);
	assert.deepEqual(restarted.listSessions(), []);
	const [archived] = restarted.listSessions({ includeArchived: true });
	assert.equal(archived.state, "archived");
	assert.equal(archived.sessionId, sessionId);
	assert.equal(readFileSync(archived.sessionFile, "utf8"), '{"history":"preserved"}\n');
	assert.equal(readFileSync(join(f.req.plan.worktreePath, "tracked.txt"), "utf8"), "base content\n");
	assert.throws(f.request(sessionId).admit, { code: "reservation_conflict" });
	assert.equal((await restarted.create(second.input)).state, "submitted");
	assert.equal(f.receipts.receiptFor(second.input.requestId).phase, "ready");
	const reservation = f.store.getCheckoutReservation(second.input.sessionId);
	assert.notEqual(reservation.worktreePath, f.req.plan.worktreePath);
	assert.deepEqual(await restarted.archive(archive), f.receipt(archive));
	await assert.rejects(restarted.archive({ ...archive, discardQueued: true }), { status: 409, code: "request_conflict" });
	await assert.rejects(restarted.archive({ ...archive, generation: "g0" }), { status: 409, code: "stale_worker_generation" });
	await assert.rejects(restarted.archive({ ...archive, principalId: "other" }), { status: 409, code: "session_archived" });
	assert.deepEqual(f.store.getCheckoutReservation(second.input.sessionId), reservation);
	assert.deepEqual(restarted.listSessions().map((session) => session.sessionId), [second.input.sessionId]);
	assert.equal(closed.length, 1);
});

test("A02: HTTPS duplicate create hands off the original API reservation once", async (t) => {
	const f = queueFixture(t);
	const { tls, clients: { operator } } = remoteTlsCertificates(t, ["operator"]);
	const api = runRemoteApi({ root: f.root, registry: f.registry, workerId: "worker-a", tls,
		store: f.store, executorStore: f.executorStore, receipts: f.receipts, service: f.service,
		executor: f.adapter().executorAdapter });
	t.after(() => api.close());
	api.authorizer.grant({ certificateFingerprint: operator.fingerprint, principalId: "operator", workspaceIds: ["demo"] });
	api.server.listen(0, "127.0.0.1");
	await once(api.server, "listening");

	const requestId = randomUUID();
	async function create(prompt) {
		const req = https.request({ host: "127.0.0.1", port: api.server.address().port, servername: "localhost",
			path: "/v1/sessions", method: "POST", ca: tls.ca, cert: operator.cert, key: operator.key, agent: false,
			headers: { "content-type": "application/json", "idempotency-key": requestId, "board-worker-generation": "g1" } });
		req.end(JSON.stringify({ workspaceId: "demo", prompt }));
		const [res] = await once(req, "response");
		const chunks = [];
		for await (const chunk of res) chunks.push(chunk);
		return { status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
	}
	const first = await create("HTTPS create");
	assert.equal(first.status, 202);
	assert.equal(first.body.state, "submitted");
	const original = f.store.getCheckoutReservation(first.body.sessionId);
	assert.equal(original.requestId, requestId);
	assert.equal(original.runId, first.body.runId);
	assert.equal(f.launches[0].config.cwd, original.worktreePath);
	assert.deepEqual(await create("HTTPS create"), first);
	assert.equal((await create("conflicting prompt")).status, 409);
	assert.equal(f.launches.length, 1);
	assert.deepEqual(f.context.prompts.map(({ text }) => text), ["HTTPS create"]);
});

test("A07: Dashboard Ctrl+s targets the actual queue run, Attach is direct, and archived history is rediscovered", { timeout: 10_000 }, async (t) => {
	const f = archiveFixture(t);
	const worker = await f.bootstrap();
	const { sessionId, runId, prompt } = f.req.input;
	f.start(prompt);
	await worker.recover();
	writeFileSync(readMeta(f.root, sessionId).sessionFile, [
		{ type: "session", id: sessionId },
		{ type: "message", id: "saved", parentId: null, message: { role: "assistant", content: "Saved transcript after archive" } },
	].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	const { tls, clients: { operator } } = remoteTlsCertificates(t, ["operator"]);
	const api = runRemoteApi({ root: f.root, registry: f.registry, workerId: "worker-a", tls,
		store: f.store, executorStore: f.executorStore, receipts: f.receipts, service: f.service,
		executor: worker.executorAdapter });
	t.after(() => api.close());
	api.authorizer.grant({ certificateFingerprint: operator.fingerprint, principalId: "operator", workspaceIds: ["demo"] });
	api.server.listen(0, "127.0.0.1");
	await once(api.server, "listening");
	const harness = fileURLToPath(new URL("../test-support/dashboard-remote-execution.ts", import.meta.url));
	const child = spawn(process.execPath, ["--experimental-transform-types", harness, JSON.stringify({
		root: f.root, sessionId, runId, baseUrl: `https://127.0.0.1:${api.server.address().port}`,
		certificate: { cert: operator.cert.toString(), key: operator.key.toString() }, ca: tls.ca.toString(), cacheDir: join(f.root, "laptop"),
	})], { stdio: ["ignore", "pipe", "pipe"] });
	const exited = once(child, "exit");
	let output = "";
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
	t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
	async function checkpoint(predicate) {
		await Promise.race([waitFor(predicate), exited.then(() => assert.fail(output))]);
	}
	await checkpoint(() => f.context.aborts.length === 1);
	const stop = worker.executorAdapter.observations(sessionId).find(({ kind }) => kind === "stop");
	assert.equal(stop.runId, runId);
	assert.equal(stop.code, "abort_requested");
	f.settle(true);
	await api.recover();
	await checkpoint(() => f.store.getSessionArchive(sessionId)?.receipt.state === "archiving");
	const [{ runner, child: pi }] = f.processes;
	await Promise.all([terminateArchiveProcess(runner), terminateArchiveProcess(pi)]);
	await api.recover();
	assert.deepEqual(await exited, [0, null], output);
	assert.deepEqual(worker.listSessions(), []);
	assert.equal(worker.listSessions({ includeArchived: true })[0].sessionId, sessionId);
});

test("A05/A09: the HTTPS composition replays real archive and release from the executor log", { timeout: 8000 }, async (t) => {
	const f = archiveFixture(t);
	let archiveAdmitted;
	let resumeArchive;
	const admissionPaused = new Promise((resolve) => { archiveAdmitted = resolve; });
	const resumeAdmission = new Promise((resolve) => { resumeArchive = resolve; });
	t.after(resumeArchive);
	const worker = await f.bootstrap();
	const { sessionId, prompt } = f.req.input;
	const pty = readHost(f.root, sessionId);
	const sockets = new Set();
	let hostConnections = 0;
	const hostServer = createServer((socket) => {
		hostConnections++;
		sockets.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
		socket.once("data", () => socket.write(JSON.stringify({ type: "hello", status: pty }) + "\n"));
	});
	hostServer.listen(pty.socketPath);
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => hostServer.close(resolve));
	});
	await once(hostServer, "listening");
	f.start(prompt);
	f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Done \x1b[32mnow\x1b[0m" }] } });
	await worker.recover();

	const { tls, clients: { operator } } = remoteTlsCertificates(t, ["operator"]);
	const options = { root: f.root, registry: f.registry, workerId: "worker-a", store: f.store, receipts: f.receipts, service: f.service, tls };
	assert.throws(() => runRemoteApi(options), /existing executorStore/);
	const executor = worker.executorAdapter;
	const snapshotRead = t.mock.method(executor, "getSessionSnapshot");
	const replayRead = t.mock.method(executor, "readEventsAfter");
	const api = runRemoteApi({ ...options, executor, executorStore: f.executorStore,
		afterApiCommit(admitted) {
			if (admitted.kind === "archive") {
				archiveAdmitted();
				return resumeAdmission;
			}
		},
	});
	t.after(() => api.close());
	api.authorizer.grant({ certificateFingerprint: operator.fingerprint, principalId: "operator", workspaceIds: ["demo"] });
	api.server.listen(0, "127.0.0.1");
	await once(api.server, "listening");

	async function request(path, options = {}) {
		const req = https.request({
			host: "127.0.0.1", port: api.server.address().port, servername: "localhost", path,
			ca: tls.ca, cert: operator.cert, key: operator.key, agent: false, ...options,
		});
		req.end();
		const [res] = await once(req, "response");
		return res;
	}
	async function readJson(res) {
		const chunks = [];
		for await (const chunk of res) chunks.push(chunk);
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	}
	async function* readSse(res) {
		res.setEncoding("utf8");
		let buffer = "";
		for await (const chunk of res) {
			buffer += chunk;
			for (let end; (end = buffer.indexOf("\n\n")) >= 0;) {
				const lines = buffer.slice(0, end).split("\n");
				buffer = buffer.slice(end + 2);
				const data = lines.find((line) => line.startsWith("data: "));
				if (data) yield { event: lines.find((line) => line.startsWith("event: "))?.slice(7), ...JSON.parse(data.slice(6)) };
			}
		}
	}

	for (const path of ["/v1/sessions", "/v1/workspaces/demo/sessions"]) {
		const response = await request(path);
		assert.equal(response.statusCode, 200);
		const { sessions: [session] } = await readJson(response);
		assert.equal(session.sessionId, sessionId);
		assert.equal(session.latestAssistantPreview, "Done now");
	}
	snapshotRead.mock.resetCalls();
	const path = `/v1/sessions/${sessionId}/events`;
	const response = await request(path);
	t.after(() => response.destroy());
	assert.equal(response.statusCode, 200);
	const stream = readSse(response);
	const { value: baseline } = await stream.next();
	assert.equal(baseline.event, "snapshot");
	assert.equal(baseline.cursor, f.executorStore.getSessionSnapshot(sessionId).cursor);
	assert.ok(snapshotRead.mock.calls.some(({ arguments: args }) => args[0] === sessionId),
		"HTTPS snapshot must be read through the executor interface");

	const oversized = "x".repeat(300 * 1024);
	f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: oversized }] } });
	await worker.recover();
	const largeCursor = f.executorStore.getSessionSnapshot(sessionId).cursor;
	const large = (await stream.next()).value;
	assert.equal(large?.cursor, largeCursor);
	assert.ok(large.snapshot.latestAssistantPreview.length <= 240);
	assert.equal(f.executorStore.listHostedObservations("g1", sessionId).at(-1).payload.message.content[0].text, oversized);
	const fresh = await request(path);
	t.after(() => fresh.destroy());
	const freshStream = readSse(fresh);
	const freshSnapshot = (await freshStream.next()).value;
	assert.equal(freshSnapshot?.event, "snapshot");
	assert.equal(freshSnapshot?.cursor, largeCursor);
	assert.deepEqual(freshSnapshot.snapshot, large.snapshot);
	f.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "After large observation" }] } });
	await worker.recover();
	const subsequent = (await stream.next()).value;
	assert.equal(subsequent?.snapshot.latestAssistantPreview, "After large observation");
	assert.equal((await freshStream.next()).value?.cursor, subsequent.cursor);
	const resumed = await request(`${path}?after=${encodeURIComponent(baseline.cursor)}`);
	t.after(() => resumed.destroy());
	const resumedStream = readSse(resumed);
	assert.equal((await resumedStream.next()).value?.cursor, largeCursor);
	assert.equal((await resumedStream.next()).value?.cursor, subsequent.cursor);
	await resumedStream.return();
	await freshStream.return();

	const attachUrl = `wss://127.0.0.1:${api.server.address().port}/v1/sessions/${sessionId}/attach`;
	const attachTls = { cert: operator.cert, key: operator.key, ca: tls.ca, servername: "localhost" };
	async function expectAttachRefused() {
		const [error] = await once(new WebSocket(attachUrl, attachTls), "error");
		assert.match(error.message, /403/);
	}
	const attached = new WebSocket(attachUrl, attachTls);
	t.after(() => attached.terminate());
	await once(attached, "open");
	const hello = once(attached, "message");
	attached.send('{"type":"hello","clientId":"ui-archive","wantOutput":true}\n');
	assert.equal(JSON.parse((await hello)[0]).type, "hello");
	// Attaching while the initial run is active must work. Settle only once
	// the terminal channel is open, so archive can pass its idle gate.
	f.settle();
	await worker.recover();
	const closed = once(attached, "close");
	const beforeArchive = hostConnections;
	const requestId = randomUUID();
	const archiveResponse = request(`/v1/sessions/${sessionId}/archive`, {
		method: "POST", headers: { "idempotency-key": requestId, "board-worker-generation": "g1" },
	});
	try {
		await admissionPaused;
		assert.equal(f.store.getSessionArchive(sessionId).receipt.state, "archiving");
		assert.equal(readHost(f.root, sessionId).state, "alive");
		assert.equal(f.executorStore.getExecutorQueue(sessionId).queue.archiveFence, undefined);
	} finally {
		resumeArchive();
	}
	assert.equal((await closed)[0], 4001);
	await expectAttachRefused();
	assert.equal(hostConnections, beforeArchive);
	const archived = await archiveResponse;
	assert.equal(archived.statusCode, 202);
	assert.equal((await readJson(archived)).state, "archiving");
	let admission;
	for (let next = await stream.next(); !next.done; next = await stream.next()) {
		if (next.value.snapshot.archive?.state === "archiving") {
			admission = next.value;
			break;
		}
	}
	assert.equal(admission?.event, "session_updated");
	assert.deepEqual(admission.snapshot.archive, { state: "archiving", requestId });
	assert.ok(f.store.getCheckoutReservation(sessionId));

	const [{ runner, child }] = f.processes;
	await Promise.all([terminateArchiveProcess(runner), terminateArchiveProcess(child)]);
	await api.recover();
	assert.equal(f.store.getCheckoutReservation(sessionId), null);
	await expectAttachRefused();
	assert.equal(hostConnections, beforeArchive);
	let terminal;
	for await (const event of stream) {
		if (event.snapshot.archive?.state === "archived") {
			terminal = event;
			break;
		}
	}
	assert.equal(terminal?.event, "session_updated");
	assert.deepEqual(terminal.snapshot.archive, { state: "archived", requestId });
	assert.equal(terminal.cursor, f.executorStore.getSessionSnapshot(sessionId).cursor);
	assert.notEqual(terminal.cursor, admission.cursor);

	replayRead.mock.resetCalls();
	const replay = await request(`${path}?after=${encodeURIComponent(baseline.cursor)}`);
	t.after(() => replay.destroy());
	assert.equal(replay.statusCode, 200);
	const transitions = [];
	for await (const event of readSse(replay)) {
		const state = event.snapshot.archive?.state;
		if (state && state !== transitions.at(-1)) transitions.push(state);
		if (event.cursor === terminal.cursor) break;
	}
	assert.deepEqual(transitions, ["archiving", "archived"]);
	assert.ok(replayRead.mock.calls.some(({ arguments: [input] }) => input.sessionId === sessionId && input.cursor === baseline.cursor),
		"HTTPS replay must use the executor interface with the supplied cursor");
});
