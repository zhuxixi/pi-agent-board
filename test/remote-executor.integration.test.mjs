import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { encodeCommand } from "../src/core/control-protocol.mjs";
import { captureStartToken } from "../src/core/pid.mjs";
import { readHost, readMeta, readRoster } from "../src/core/store.mjs";
import { runRemoteApi } from "../runner/remote-api.mjs";
import { startProgressRetention } from "../runner/remote-executor.mjs";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { createService } from "../src/runtime/service.mjs";
import { createExecutorClient, createExecutorHandoff } from "../src/remote/executor-handoff.mjs";
import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const apiEntry = fileURLToPath(new URL("../runner/remote-api.mjs", import.meta.url));
const executorEntry = fileURLToPath(new URL("../runner/remote-executor.mjs", import.meta.url));
const configName = "AGENT_BOARD_REMOTE_WORKER_CONFIG";

test("both worker entry points require config when run and remain inert on import", () => {
	const env = { ...process.env };
	delete env[configName];
	for (const entry of [apiEntry, executorEntry]) {
		const missing = spawnSync(process.execPath, [entry], { env, encoding: "utf8", timeout: 3000 });
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /invalid_worker_config/);
		const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(entry)})`], { env, encoding: "utf8", timeout: 3000 });
		assert.equal(imported.status, 0, imported.stderr);
	}
});

function fixture(t, { localExecutor = false } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ab-exec-"));
	const children = new Set();
	const wires = new Set();
	const trackedHosts = [];
	const boardRoot = join(dir, "board");
	t.after(async () => {
		for (const wire of wires) wire.destroy();
		await Promise.all([...children].map(stop));
		const hosts = [...trackedHosts, ...readRoster(boardRoot).views.map((id) => readHost(boardRoot, id))].filter(Boolean);
		const identities = new Map(hosts.flatMap(({ runnerIdentity, childIdentity }) => [runnerIdentity, childIdentity])
			.filter((id) => id?.startToken).map((id) => [id.pid, id.startToken]));
		const owned = (pid) => captureStartToken(pid) === identities.get(pid);
		for (const pid of identities.keys()) if (owned(pid)) process.kill(pid, "SIGTERM");
		for (let i = 0; i < 100 && [...identities.keys()].some(owned); i++) await sleep(20);
		for (const pid of identities.keys()) if (owned(pid)) process.kill(pid, "SIGKILL");
		await waitFor(() => ![...identities.keys()].some(owned), () => "runner/Pi teardown");
		rmSync(dir, { recursive: true, force: true });
	});
	const baseCheckout = join(dir, "repo");
	mkdirSync(baseCheckout);
	for (const args of [["init", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"]]) {
		execFileSync("git", ["-C", baseCheckout, ...args], { stdio: "ignore" });
	}
	const { tls, clients: { operator, outsider } } = remoteTlsCertificates(t, ["operator", "outsider"]);
	const tlsPaths = Object.fromEntries(Object.keys(tls).map((key) => {
		const file = join(dir, `api-${key}.pem`);
		writeFileSync(file, tls[key], { mode: 0o600 });
		return [`${key}Path`, file];
	}));
	const portFile = join(dir, "port");
	const piLog = join(dir, "pi-log");
	const settleFile = join(dir, "settle");
	writeFileSync(settleFile, "");
	if (localExecutor) {
		for (const [key, value] of Object.entries({ REMOTE_TEST_COMMAND: settleFile, REMOTE_TEST_LOG: piLog, AGENT_BOARD_COORDINATOR: "off" })) {
			const previous = process.env[key];
			process.env[key] = value;
			t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
		}
	}
	const piCommand = join(dir, "pi");
	writeFileSync(piCommand, `#!/bin/sh\nexec '${process.execPath}' --experimental-transform-types '${fileURLToPath(new URL("../test-support/remote-executor-pi.mjs", import.meta.url))}' "$@"\n`, { mode: 0o700 });
	const config = { generation: "g1", workerId: "worker-a", boardRoot, apiDatabasePath: join(dir, "api.sqlite"),
		executorDatabasePath: join(dir, "executor.sqlite"), api: { host: "127.0.0.1", port: 0 }, executorSocketPath: join(dir, "executor.sock"),
		workspaces: [{ id: "demo", baseCheckout, defaultBranch: "main", maxWriters: 1 }], tls: tlsPaths, piCommand, recoveryIntervalMs: 80,
		grants: [{ certificateFingerprint: operator.fingerprint, principalId: "operator", workspaceIds: ["demo"] }] };
	const executor = createExecutorClient({ path: config.executorSocketPath, generation: config.generation, workerId: config.workerId });
	t.after(() => executor.close());
	const clientTls = { ca: tls.ca, cert: operator.cert, key: operator.key, servername: "localhost" };
	let port;
	function child(command, args, overrides = {}) {
		const proc = spawn(command, args, { env: { ...process.env, [configName]: JSON.stringify({ ...config, ...overrides }),
			REMOTE_TEST_COMMAND: settleFile, REMOTE_TEST_LOG: piLog, AGENT_BOARD_COORDINATOR: "off" }, stdio: ["ignore", "pipe", "pipe"] });
		children.add(proc);
		proc.exited = once(proc, "exit");
		void proc.exited.catch(() => {});
		proc.output = "";
		for (const stream of [proc.stdout, proc.stderr]) stream.on("data", (chunk) => { proc.output += chunk; });
		return proc;
	}
	async function startExecutor(overrides = {}) {
		const proc = child("systemd-socket-activate", ["-E", configName, "-E", "REMOTE_TEST_COMMAND", "-E", "REMOTE_TEST_LOG", "-E", "AGENT_BOARD_COORDINATOR",
			"-l", config.executorSocketPath, process.execPath, executorEntry], overrides);
		await waitFor(() => existsSync(config.executorSocketPath) && /Listening on/.test(proc.output), () => proc.output);
		chmodSync(config.executorSocketPath, 0o600);
		return proc;
	}
	async function startApi(overrides = {}) {
		const proc = child(process.execPath, [apiEntry], overrides);
		const match = await waitFor(() => /listening on port (\d+)/.exec(proc.output), () => proc.output);
		port = Number(match[1]);
		writeFileSync(portFile, String(port));
		return proc;
	}
	function request(path, options = {}) {
		const req = https.request({ host: "127.0.0.1", port, path, agent: false, ...clientTls,
			method: options.body === undefined ? "GET" : "POST", headers: { "idempotency-key": options.requestId ?? randomUUID(),
				"board-worker-generation": config.generation, "content-type": "application/json" } });
		wires.add(req);
		req.once("close", () => wires.delete(req));
		const response = once(req, "response").then(([res]) => res);
		req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
		return response;
	}
	async function json(path, options) {
		const res = await request(path, options);
		const chunks = [];
		for await (const chunk of res) chunks.push(chunk);
		return { status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
	}
	function events() {
		return existsSync(piLog) ? readFileSync(piLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
	}
	return { dir, config, executor, child, startExecutor, startApi, request, json, events, tls, wires, settle: (prompt) => appendFileSync(settleFile, `${prompt}\n`),
		portFile, outsider, clientTls, trackedHosts };
}

async function stop(proc) {
	if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
	proc.kill("SIGTERM");
	const timer = setTimeout(() => proc.kill("SIGKILL"), 4000).unref();
	try { await proc.exited; } finally { clearTimeout(timer); }
}
async function waitFor(check, label = () => "") {
	for (let i = 0; i < 450; i++) {
		const value = await check();
		if (value) return value;
		await sleep(20);
	}
	assert.fail(`timed out waiting for ${label()}`);
}

const sse = async function* (response) {
	response.setEncoding("utf8");
	let buffer = "";
	for await (const text of response) {
		buffer += text;
		for (let end; (end = buffer.indexOf("\n\n")) >= 0;) {
			const data = buffer.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
			buffer = buffer.slice(end + 2);
			if (data) yield JSON.parse(data.slice(6));
		}
	}
};

test("systemd handoff launches once, recovers FIFO, relays real PTY attach across API restart and releases the archive", { timeout: 35_000 }, async (t) => {
	const f = fixture(t);
	const processExecutor = await f.startExecutor();
	await f.executor.checkGeneration();
	assert.equal(existsSync(f.config.apiDatabasePath), false);
	const listener = readlinkSync(`/proc/${processExecutor.pid}/fd/3`);
	assert.match(listener, /^socket:/);
	let api = await f.startApi();
	const body = { workspaceId: "demo", prompt: "first" };
	const requestId = randomUUID();
	const created = await f.json("/v1/sessions", { body, requestId });
	assert.equal(created.status, 202, JSON.stringify(created));
	const { sessionId, runId } = created.body;
	const base = `/v1/sessions/${sessionId}`;
	const host = readHost(f.config.boardRoot, sessionId);
	f.trackedHosts.push(host);
	const [boot] = f.events();
	assert.equal(boot.cwd, join(f.config.boardRoot, "remote-worktrees", "demo", sessionId));
	assert.deepEqual(boot.activationEnv, []);
	assert.ok(!boot.runner.includes(listener) && !boot.child.includes(listener));
	assert.equal(readMeta(f.config.boardRoot, sessionId).remote.workerId, f.config.workerId);
	assert.deepEqual(await f.json("/v1/sessions", { body, requestId }), created);
	assert.equal((await f.json("/v1/sessions", { body: { ...body, prompt: "conflict" }, requestId })).status, 409);
	assert.deepEqual(f.events().filter(({ kind }) => kind === "prompt").map(({ text }) => text), ["first"]);
	const catalog = await f.executor.listSessions();
	assert.deepEqual(catalog.map((session) => session.hostInstanceId), [host.instanceId]);
	assert.equal(JSON.stringify(catalog).includes(host.socketPath), false);
	await assert.rejects(f.executor.openAttachChannel(sessionId, "stale-host"), { code: "attach_unavailable" });
	assert.equal((await f.json(`${base}/transcript`)).body.entries[0].text, "first");
	const baseline = await f.executor.getSessionSnapshot(sessionId);
	assert.equal((await f.json(base)).body.cursor, baseline.cursor);
	const denied = new WebSocket(`wss://127.0.0.1:${readFileSync(f.portFile, "utf8")}${base}/attach`, { ...f.clientTls, ...f.outsider });
	t.after(() => denied.terminate());
	assert.match((await once(denied, "error"))[0].message, /403/);

	const detachSocket = new WebSocket(`wss://127.0.0.1:${readFileSync(f.portFile, "utf8")}${base}/attach`, f.clientTls);
	t.after(() => detachSocket.terminate());
	await once(detachSocket, "open");
	const detachFrames = [];
	detachSocket.on("message", (chunk) => detachFrames.push(chunk.toString("utf8")));
	const detached = once(detachSocket, "close");
	detachSocket.send(`${JSON.stringify({ type: "hello", clientId: "detach-check" })}\n`);
	detachSocket.send(`${JSON.stringify(encodeCommand("detach", null, { commandId: "detach-check", seq: 1,
		clientId: "detach-check", viewId: sessionId, instanceId: host.instanceId }))}\n`);
	assert.equal((await detached)[0], 1000);
	assert.ok(detachFrames.join("").split("\n").filter(Boolean).map(JSON.parse).some((frame) =>
		frame.type === "cmd_ack" && frame.commandId === "detach-check" && frame.value === "detach_accepted"));

	const caPath = f.config.tls.caPath;
	const certPath = join(f.dir, "operator.pem");
	const keyPath = join(f.dir, "operator.key");
	writeFileSync(certPath, f.clientTls.cert);
	writeFileSync(keyPath, f.clientTls.key, { mode: 0o600 });
	const attached = f.child(process.execPath, ["--experimental-transform-types", fileURLToPath(new URL("../test-support/remote-executor-attach-scenario.ts", import.meta.url)),
		base, f.portFile, caPath, certPath, keyPath]);
	await waitFor(() => attached.output.includes("answered"), () => attached.output);
	const first = await f.json(`${base}/follow-ups`, { body: { prompt: "second" } });
	const second = await f.json(`${base}/follow-ups`, { body: { prompt: "third" } });
	assert.equal(first.body.state, "queued");
	assert.equal(second.body.state, "queued");
	await stop(api);
	api = await f.startApi();
	await waitFor(() => /reconnected [1-9]\d*/.test(attached.output), () => attached.output);
	assert.equal(readHost(f.config.boardRoot, sessionId).instanceId, host.instanceId);

	// Both settlements happen after all mutation requests are done. The API
	// recovery timer advances the queue even without a client polling progress.
	const prompts = () => f.events().filter(({ kind }) => kind === "prompt").map(({ text }) => text);
	f.settle("first");
	await waitFor(() => prompts().includes("second"));
	assert.deepEqual(prompts(), ["first", "second"]);
	f.settle("second");
	await waitFor(() => prompts().includes("third"));
	assert.deepEqual(prompts(), ["first", "second", "third"]);
	assert.equal((await f.json(`${base}/stop`, { body: { runId } })).status, 409);
	assert.equal((await f.json(`${base}/stop`, { body: { runId: second.body.runId } })).body.code, "abort_requested");
	await waitFor(() => f.events().some(({ kind }) => kind === "abort"));
	assert.deepEqual(f.events().filter(({ kind }) => kind === "abort").map(({ text }) => text), ["third"]);
	const archive = await f.json(`${base}/archive`, { body: {} });
	assert.equal(archive.status, 202, JSON.stringify(archive));
	await waitFor(() => attached.output.includes("archived"), () => attached.output);
	assert.equal((await attached.exited)[0], 0, attached.output);
	const terminal = await waitFor(async () => {
		const snapshot = await f.executor.getSessionSnapshot(sessionId);
		return snapshot.snapshot.archive?.state === "archived" && snapshot;
	});
	assert.equal(terminal.snapshot.hostAlive, false);
	assert.equal(terminal.snapshot.activeRun, null);
	assert.equal(captureStartToken(host.runnerPid), null);
	assert.equal(captureStartToken(host.childPid), null);
	const replay = await f.executor.readEventsAfter({ sessionId, cursor: baseline.cursor });
	assert.equal(replay.resetRequired, false);
	assert.deepEqual(replay.events.filter(({ kind }) => ["archiving", "archived"].includes(kind)).map(({ kind }) => kind), ["archiving", "archived"]);
	const stream = await f.request(`${base}/events?after=${encodeURIComponent(baseline.cursor)}`);
	assert.equal(stream.statusCode, 200);
	for await (const event of sse(stream)) {
		if (event.snapshot.archive?.state === "archived") { assert.equal(event.cursor, terminal.cursor); break; }
	}
	const replacement = await f.json("/v1/sessions", { body: { ...body, prompt: "replacement" } });
	assert.equal(replacement.status, 202, JSON.stringify(replacement));
	f.trackedHosts.push(readHost(f.config.boardRoot, replacement.body.sessionId));
	assert.notEqual(replacement.body.sessionId, sessionId);
});

test("production entry points refuse missing activation, mismatched generation/identity, and unsafe socket permissions", { timeout: 18_000 }, async (t) => {
	const f = fixture(t);
	async function fails(proc, diagnostic) {
		const [exit] = await proc.exited;
		assert.equal(exit, 1, proc.output);
		assert.match(proc.output, new RegExp(diagnostic));
	}
	await fails(f.child(process.execPath, [executorEntry]), "invalid_socket_activation");
	const executorProcess = await f.startExecutor({ tls: { caPath: "/unused/ca", certPath: "/unused/cert", keyPath: "/unused/key" } });
	chmodSync(f.config.executorSocketPath, 0o660);
	await fails(f.child(process.execPath, [apiEntry]), "executor_socket_permissions");
	assert.doesNotMatch(executorProcess.output, /Executing:/);
	chmodSync(f.config.executorSocketPath, 0o600);
	const wrongOwner = createExecutorClient({ path: f.config.executorSocketPath, generation: f.config.generation, apiUid: process.geteuid() + 1 });
	t.after(() => wrongOwner.close());
	await assert.rejects(wrongOwner.checkGeneration(), { code: "executor_socket_permissions" });
	await fails(f.child(process.execPath, [apiEntry], { generation: "different" }), "worker_generation_mismatch");
	await fails(f.child(process.execPath, [apiEntry], { workerId: "different" }), "executor_identity_mismatch");
	assert.equal(existsSync(f.config.apiDatabasePath), false);
	const raw = createConnection(f.config.executorSocketPath);
	f.wires.add(raw);
	raw.write(JSON.stringify({ generation: f.config.generation, workerId: f.config.workerId, method: "resolveAttachTargetSync", args: ["test"] }) + "\n");
	const chunks = [];
	for await (const chunk of raw) chunks.push(chunk);
	assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), { ok: false, status: 400, code: "invalid_executor_request" });
	for (const [path, entry] of [[f.config.apiDatabasePath, apiEntry], [f.config.executorDatabasePath, executorEntry]]) {
		if (entry === executorEntry) {
			await stop(executorProcess);
			rmSync(f.config.executorSocketPath, { force: true });
		}
		const store = openRequestStore(path);
		store.setGeneration("different");
		store.close();
		if (entry === apiEntry) await fails(f.child(process.execPath, [entry]), "worker_generation_mismatch");
		else {
			const restarted = await f.startExecutor();
			await assert.rejects(f.executor.checkGeneration(), { code: "executor_unavailable" });
			await fails(restarted, "worker_generation_mismatch");
		}
	}
});

test("an HTTPS mutation waits for the in-flight recovery pass over the inherited executor socket", { timeout: 20_000 }, async (t) => {
	const f = fixture(t);
	await f.startExecutor();
	const store = openRequestStore(f.config.apiDatabasePath);
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	let passes = 0;
	const executor = { ...f.executor, async recoverOperations(options) {
		if (++passes === 2) {
			entered.resolve();
			await release.promise;
		}
		return f.executor.recoverOperations(options);
	} };
	const api = runRemoteApi({ root: f.config.boardRoot, registry: { demo: f.config.workspaces[0] }, tls: f.tls,
		generation: f.config.generation, workerId: f.config.workerId, store, executor, recoveryIntervalMs: 50 });
	let request;
	t.after(async () => {
		release.resolve();
		request?.destroy();
		await api.close();
		store.close();
	});
	api.authorizer.grant(f.config.grants[0]);
	await api.recoveryReady;
	api.server.listen(0, "127.0.0.1");
	await once(api.server, "listening");
	await entered.promise;
	// Observe the HTTPS body arrive while the recurring pass is paused.
	const handled = once(api.server, "request");
	const requestId = randomUUID();
	request = https.request({ host: "127.0.0.1", port: api.server.address().port, ...f.clientTls,
		method: "POST", path: "/v1/sessions", headers: { "idempotency-key": requestId, "board-worker-generation": f.config.generation } });
	const response = once(request, "response");
	void response.catch(() => {});
	request.end(JSON.stringify({ workspaceId: "demo", prompt: "waited" }));
	await handled;
	await sleep(150);
	assert.equal(passes, 2);
	assert.equal(store.getOperation({ generation: f.config.generation, requestId, principalId: "operator" }), null);
	release.resolve();
	const [res] = await response;
	assert.equal(res.statusCode, 202);
	const chunks = [];
	for await (const chunk of res) chunks.push(chunk);
	const { sessionId } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	f.trackedHosts.push(readHost(f.config.boardRoot, sessionId));
	assert.equal(f.events().filter(({ kind }) => kind === "prompt").length, 1);
});

for (const disconnect of [false, true]) {
	test(disconnect ? "lost recovery replies block admission and replacement API recovery waits for the old executor work"
		: "the admission FIFO waits for recovery past the RPC timeout", { timeout: 10_000 }, async (t) => {
		const f = fixture(t, { localExecutor: disconnect });
		const { executorSocketPath: path, generation, workerId } = f.config;
		const callTimeoutMs = 200;
		const executor = createExecutorClient({ path, generation, workerId, callTimeoutMs });
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		let passes = 0;
		let active = false;
		let handoffs = 0;
		const registry = { demo: f.config.workspaces[0] };
		const root = f.config.boardRoot;
		const executorStore = openRequestStore(f.config.executorDatabasePath);
		const receipts = openReceiptStore(f.config.executorDatabasePath);
		executorStore.setGeneration(generation);
		// Exercise actual prompt recovery after the disconnect. The gate below
		// lives inside the server's invocation, across the Unix socket from the API.
		const adapter = createExecutorAdapter({ root, registry, generation, workerId, executorStore, receipts,
			service: createService({ root, runnerScript: fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url)),
				piCommand: f.config.piCommand, piArgsPrefix: [] }) });
		const recoveryOrder = [];
		const handoff = createExecutorHandoff({ generation, workerId, executor: {
			getSessionSnapshot: () => null,
			readEventsAfter: () => ({ events: [] }),
			async recoverOperations(options) {
				const pass = ++passes;
				recoveryOrder.push(`start ${pass}`);
				try {
					if (pass === 2) {
						active = true;
						entered.resolve();
						await release.promise;
					}
					return disconnect ? await adapter.recoverOperations(options) : [];
				} finally {
					if (pass === 2) active = false;
					recoveryOrder.push(`finish ${pass}`);
				}
			},
			enqueueOperation() {
				handoffs++;
				assert.equal(active, false, "executor mutation overlapped recovery");
				return [];
			},
			observations: () => [],
		} });
		let recoverySocket;
		handoff.server.on("connection", (socket) => { recoverySocket = socket; });
		handoff.server.listen(path);
		await once(handoff.server, "listening");
		chmodSync(path, 0o600);
		const store = openRequestStore(f.config.apiDatabasePath);
		const apiOptions = { root, registry, tls: f.tls, generation, workerId, store, recoveryIntervalMs: 50 };
		const api = runRemoteApi({ ...apiOptions, executor });
		let replacement;
		let request;
		let replacementClient;
		t.after(async () => {
			release.resolve();
			request?.destroy();
			await replacement?.close();
			await api.close();
			replacementClient?.close();
			executor.close();
			await handoff.close();
			store.close();
			receipts.close();
			executorStore.close();
		});
		api.authorizer.grant(f.config.grants[0]);
		await api.recoveryReady;
		api.server.listen(0, "127.0.0.1");
		const pending = { generation, principalId: "operator", requestId: randomUUID(), kind: "create", target: "demo",
			payload: { prompt: "recover once" }, sessionId: randomUUID(), runId: randomUUID(), now: Date.now() };
		if (disconnect) store.admitOperation({ ...pending, reservation: { workspaceId: "demo",
			worktreePath: join(root, "remote-worktrees", "demo", pending.sessionId) } });
		const reservation = store.getCheckoutReservation(pending.sessionId);
		const recovery = api.recover();
		let recoverySettled = false;
		void recovery.then(() => { recoverySettled = true; }, () => { recoverySettled = true; });
		await once(api.server, "listening");
		await entered.promise;
		const heldSocket = recoverySocket;

		// A real HTTPS create queues behind the recovery RPC already executing on the server.
		const received = once(api.server, "request").then(([req]) => once(req, "end"));
		const requestId = randomUUID();
		const operation = () => store.getOperation({ generation, requestId, principalId: "operator" });
		request = https.request({ host: "127.0.0.1", port: api.server.address().port, ...f.clientTls,
			method: "POST", path: "/v1/sessions", headers: { "idempotency-key": requestId, "board-worker-generation": generation } });
		const response = once(request, "response");
		void response.catch(() => {});
		request.end(JSON.stringify({ workspaceId: "demo", prompt: "waited" }));
		await received;
		if (disconnect) heldSocket.destroy();
		await sleep(callTimeoutMs * 2);
		assert.equal(passes, 2, "only one recovery can be in flight");
		assert.equal(active, true);
		assert.equal(operation(), null, "API must not admit while executor recovery is unresolved");
		assert.equal(handoffs, 0);
		if (disconnect) {
			await assert.rejects(recovery, { code: "outcome_unknown" });
			const [res] = await response;
			assert.equal(res.statusCode, 503);
			const chunks = [];
			for await (const chunk of res) chunks.push(chunk);
			assert.equal(JSON.parse(Buffer.concat(chunks)).code, "outcome_unknown");
			await assert.rejects(api.recover(), { code: "outcome_unknown" });
			await api.close();
			executor.close();
			const replacementConnected = once(handoff.server, "connection");
			replacementClient = createExecutorClient({ path, generation, workerId, callTimeoutMs });
			replacement = runRemoteApi({ ...apiOptions, executor: replacementClient });
			let startupSettled = false;
			void replacement.recoveryReady.then(() => { startupSettled = true; }, () => { startupSettled = true; });
			await replacementConnected;
			await sleep(callTimeoutMs * 2);
			assert.equal(startupSettled, false, "replacement API startup still needs executor completion");
			assert.deepEqual(recoveryOrder, ["start 1", "finish 1", "start 2"]);
			assert.equal(operation(), null);
			assert.deepEqual(store.getCheckoutReservation(pending.sessionId), reservation);
			release.resolve();
			await replacement.recoveryReady;
			assert.deepEqual(recoveryOrder.slice(0, 6), ["start 1", "finish 1", "start 2", "finish 2", "start 3", "finish 3"]);
			assert.deepEqual(f.events().filter(({ kind }) => kind === "prompt").map(({ text }) => text), ["recover once"]);
			assert.deepEqual(store.getCheckoutReservation(pending.sessionId), reservation);
			assert.notEqual(store.getOperation(pending).state, "queued");
		} else {
			assert.equal(recoverySettled, false, "the RPC deadline cannot settle running recovery");
			release.resolve();
			await recovery;
			const [res] = await response;
			assert.equal(res.statusCode, 202);
			res.resume();
			assert.ok(operation());
			assert.equal(handoffs, 1);
		}
	});
}

test("remote-api process drains 503 outcome_unknown and exits non-zero on RecoveryOutcomeUnknown so systemd restarts it", { timeout: 15_000 }, async (t) => {
	const f = fixture(t);
	const { executorSocketPath: path, generation, workerId } = f.config;
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	let passes = 0;
	let recoverySocket;
	const handoff = createExecutorHandoff({
		generation,
		workerId,
		executor: {
			getSessionSnapshot: () => null,
			readEventsAfter: () => ({ events: [] }),
			async recoverOperations() {
				if (++passes === 2) {
					entered.resolve();
					await release.promise;
				}
				return [];
			},
			observations: () => [],
		},
	});
	handoff.server.on("connection", (socket) => { recoverySocket = socket; });
	handoff.server.listen(path);
	await once(handoff.server, "listening");
	chmodSync(path, 0o600);
	t.after(async () => {
		release.resolve();
		await handoff.close();
	});

	const apiProc = await f.startApi({ recoveryIntervalMs: 50 });
	await entered.promise;
	// Queue a real HTTPS write while the recurring recovery pass is stalled, then sever the socket.
	const response = f.json("/v1/sessions", { body: { workspaceId: "demo", prompt: "while-recovering" } });
	await sleep(40);
	recoverySocket.destroy();

	const res = await response;
	assert.equal(res.status, 503);
	assert.equal(res.body.code, "outcome_unknown");
	const [exitCode] = await apiProc.exited;
	assert.equal(exitCode, 1, apiProc.output);
	assert.match(apiProc.output, /remote-api: outcome_unknown/);
});

test("startProgressRetention runs an immediate sweep, repeats on interval, and tolerates transient store failures", async () => {
	let clock = 1_000;
	const calls = [];
	let failNext = true;
	const retention = startProgressRetention({
		expireProgress(args) {
			calls.push(args);
			if (failNext) {
				failNext = false;
				throw new Error("SQLITE_BUSY");
			}
		},
	}, { intervalMs: 25, maxAgeMs: 500, maxPerSession: 10, now: () => (clock += 100) });
	try {
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0], { now: 1_100, maxAgeMs: 500, maxPerSession: 10 });
		await waitFor(() => calls.length >= 3, () => `retention calls=${calls.length}`);
	} finally {
		retention.stop();
	}
	const afterStop = calls.length;
	await sleep(70);
	assert.equal(calls.length, afterStop);
});
