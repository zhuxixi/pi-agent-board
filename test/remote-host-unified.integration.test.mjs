import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { encodeCommand } from "../src/core/control-protocol.mjs";
import { enqueueFollowUp } from "../src/core/follow-up-queue.mjs";
import { captureStartToken } from "../src/core/pid.mjs";
import { createView, readHost, readMeta, readRoster, writeMeta, writeState } from "../src/core/store.mjs";
import { runRemoteApi } from "../runner/remote-api.mjs";
import { createAuthorizer } from "../src/remote/authz.mjs";
import { createRemoteBackend } from "../src/remote/client-backend.mjs";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { createExecutorClient, createExecutorHandoff } from "../src/remote/executor-handoff.mjs";
import { HOST_LOCAL_WORKSPACE_ID } from "../src/remote/host-projection.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { createWorkspaceRegistry } from "../src/remote/workspace-registry.mjs";
import { createService } from "../src/runtime/service.mjs";
import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";

const ptyRunnerScript = fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url));
const jobRunnerScript = fileURLToPath(new URL("../runner/job-runner.mjs", import.meta.url));
const fakeIdlePiScript = fileURLToPath(new URL("../test-support/fake-idle-tui-pi.mjs", import.meta.url));

async function createHostUnifiedFixture(t, { serviceOverrides = null, attachWakeTimeoutMs = 15_000 } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-unified-"));
	const boardRoot = join(dir, "host-board");
	const apiIsolatedRoot = join(dir, "api-blind-root");
	const repoA = join(dir, "repos", "repo-a");
	const unregisteredRepo = join(dir, "work", "my-unregistered-app");
	mkdirSync(boardRoot, { recursive: true });
	mkdirSync(apiIsolatedRoot, { recursive: true });
	mkdirSync(repoA, { recursive: true });
	mkdirSync(unregisteredRepo, { recursive: true });

	const previousCoordinator = process.env.AGENT_BOARD_COORDINATOR;
	process.env.AGENT_BOARD_COORDINATOR = "off";
	t.after(() => {
		if (previousCoordinator === undefined) delete process.env.AGENT_BOARD_COORDINATOR;
		else process.env.AGENT_BOARD_COORDINATOR = previousCoordinator;
	});

	const piCommand = join(dir, "fake-pi");
	writeFileSync(
		piCommand,
		`#!/bin/sh\nexec '${process.execPath}' '${fakeIdlePiScript}' "$@"\n`,
		{ mode: 0o700 },
	);

	const baseService = createService({
		root: boardRoot,
		defaultCwd: repoA,
		piCommand,
		piArgsPrefix: [],
		ptyRunnerScript,
		runnerScript: jobRunnerScript,
	});
	const service = serviceOverrides ? { ...baseService, ...serviceOverrides(baseService) } : baseService;

	const registry = createWorkspaceRegistry([
		{ id: "repo-a", baseCheckout: repoA, defaultBranch: "main", displayName: "Repo A", maxWriters: 8 },
	], { maxWritersLimit: 16 });
	const generation = "gen-host-1";
	const workerId = "workstation-7700k";

	const executorDbPath = join(dir, "executor.sqlite");
	const executorStore = openRequestStore(executorDbPath, { mode: "host-unified", maxWritersLimit: 16 });
	executorStore.setGeneration(generation);
	const receipts = openReceiptStore(executorDbPath);
	const executorAdapter = createExecutorAdapter({
		root: boardRoot,
		service,
		receipts,
		registry,
		workerId,
		executorStore,
		generation,
		mode: "host-unified",
		attachWakeTimeoutMs,
		hostSyncIntervalMs: 50,
	});

	const socketPath = join(dir, "executor.sock");
	const handoff = createExecutorHandoff({ executor: executorAdapter, generation, workerId, mode: "host-unified" });
	await new Promise((resolve, reject) => {
		handoff.server.once("error", reject);
		handoff.server.listen(socketPath, resolve);
	});
	chmodSync(socketPath, 0o600);

	const apiStore = openRequestStore(join(dir, "api.sqlite"), { mode: "host-unified", maxWritersLimit: 16 });
	apiStore.setGeneration(generation);
	const authorizer = createAuthorizer({ store: apiStore });
	const certs = remoteTlsCertificates(t, ["laptop", "scoped", "outsider"]);
	authorizer.grant({
		certificateFingerprint: certs.clients.laptop.fingerprint,
		principalId: "laptop-owner",
		workspaceIds: ["repo-a"],
		hostAccess: true,
	});
	authorizer.grant({
		certificateFingerprint: certs.clients.scoped.fingerprint,
		principalId: "scoped-ci",
		workspaceIds: ["repo-a"],
		hostAccess: false,
	});

	const executorClient = createExecutorClient({ path: socketPath, generation, workerId });
	const api = runRemoteApi({
		root: apiIsolatedRoot,
		workerId,
		registry,
		tls: certs.tls,
		generation,
		store: apiStore,
		executor: executorClient,
		authorizer,
		mode: "host-unified",
		maxWritersLimit: 16,
	});
	await api.recoveryReady;
	await new Promise((resolve, reject) => {
		api.server.once("error", reject);
		api.server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = api.server.address();
	const baseUrl = `https://127.0.0.1:${port}`;

	t.after(async () => {
		await api.close();
		executorClient.close();
		await handoff.close();
		receipts.close();
		executorStore.close();
		apiStore.close();
		// Stop any spawned PTY hosts and wait for process exit so nothing leaks.
		const hosts = readRoster(boardRoot).views.map((id) => readHost(boardRoot, id)).filter(Boolean);
		const identities = new Map(
			hosts.flatMap(({ runnerIdentity, childIdentity }) => [runnerIdentity, childIdentity])
				.filter((ident) => ident?.startToken)
				.map((ident) => [ident.pid, ident.startToken]),
		);
		const owned = (pid) => captureStartToken(pid) === identities.get(pid);
		for (const pid of identities.keys()) {
			if (owned(pid)) {
				try { process.kill(pid, "SIGTERM"); } catch {}
			}
		}
		for (let i = 0; i < 100 && [...identities.keys()].some(owned); i++) await sleep(20);
		for (const pid of identities.keys()) {
			if (owned(pid)) {
				try { process.kill(pid, "SIGKILL"); } catch {}
			}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	function requestJson(clientName, path) {
		const client = certs.clients[clientName];
		return new Promise((resolve, reject) => {
			const req = https.request(new URL(path, baseUrl), {
				method: "GET",
				ca: certs.tls.ca,
				cert: client.cert,
				key: client.key,
				rejectUnauthorized: true,
				minVersion: "TLSv1.3",
				maxVersion: "TLSv1.3",
			}, (res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					let body = {};
					try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
					resolve({ status: res.statusCode, body });
				});
			});
			req.on("error", reject);
			req.end();
		});
	}

	function clientTls(clientName) {
		const client = certs.clients[clientName];
		return {
			ca: certs.tls.ca,
			cert: client.cert,
			key: client.key,
			rejectUnauthorized: true,
			minVersion: "TLSv1.3",
			maxVersion: "TLSv1.3",
		};
	}

	return {
		dir,
		boardRoot,
		apiIsolatedRoot,
		repoA,
		unregisteredRepo,
		service,
		api,
		authorizer,
		certs,
		socketPath,
		baseUrl,
		port,
		requestJson,
		clientTls,
	};
}

async function waitFor(predicate, label, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await predicate();
		if (value) return value;
		await sleep(40);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function writeTranscriptFixture(sessionFile, userText, assistantText) {
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s-fixture", timestamp: "2026-12-15T00:00:00.000Z" }),
		JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-15T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: userText }] } }),
		JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-15T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: assistantText }] } }),
	];
	writeFileSync(sessionFile, `${lines.join("\n")}\n`);
}

test("A3/A10: host-unified exposes all host-local sessions over executor.sock with SSE live updates, transcript, scoping, and revocation", async (t) => {
	const f = await createHostUnifiedFixture(t);

	// Create two native local sessions directly in host boardRoot (no meta.remote, no checkout_reservations).
	const metaA = createView(f.boardRoot, {
		id: "local_repo_a",
		name: "Registered Local Task",
		cwd: f.repoA,
		repoCwd: f.repoA,
		repoRoot: f.repoA,
		worktreeMode: "worktree",
		worktreePath: join(f.boardRoot, "remote-worktrees", "repo-a", "local_repo_a"),
	});
	writeState(f.boardRoot, {
		version: 1,
		viewId: metaA.id,
		currentRunId: "run_json_1",
		semanticState: "working",
		processState: "alive",
		summary: "Running tests",
		lastActivityAt: 1000,
		updatedAt: 1000,
		needsInput: false,
		hasError: false,
		latestAssistantPreview: "Starting build",
		latestTool: { name: "bash", path: null },
		question: null,
		pendingQuestions: [],
		error: null,
		lastVisitedAt: null,
	});
	writeTranscriptFixture(metaA.sessionFile, "run unit tests", "All tests green");

	const metaB = createView(f.boardRoot, {
		id: "local_unreg",
		name: "Unregistered Local Task",
		cwd: f.unregisteredRepo,
		repoCwd: f.unregisteredRepo,
		repoRoot: f.unregisteredRepo,
		worktreeMode: "off",
		worktreePath: null,
	});
	writeState(f.boardRoot, {
		version: 1,
		viewId: metaB.id,
		currentRunId: null,
		semanticState: "idle",
		processState: "exited",
		summary: "Waiting for next prompt",
		lastActivityAt: 1100,
		updatedAt: 1100,
		needsInput: false,
		hasError: false,
		latestAssistantPreview: "Initial answer",
		latestTool: null,
		question: null,
		pendingQuestions: [],
		error: null,
		lastVisitedAt: null,
	});
	writeTranscriptFixture(metaB.sessionFile, "inspect app", "Inspection complete");

	// Confirm remote-api isolated root has zero views of its own (A10 boundary proof).
	assert.deepEqual(readRoster(f.apiIsolatedRoot).views, []);

	// hostAccess certificate sees mode metadata and both local sessions without leaking full host paths.
	const wsRes = await f.requestJson("laptop", "/v1/workspaces");
	assert.equal(wsRes.status, 200);
	assert.equal(wsRes.body.mode, "host-unified");
	assert.equal(wsRes.body.hostAccess, true);
	assert.equal(wsRes.body.workspaces.length, 1);

	const listHost = await f.requestJson("laptop", "/v1/sessions");
	assert.equal(listHost.status, 200);
	assert.equal(listHost.body.sessions.length, 2);
	assert.equal(JSON.stringify(listHost.body).includes(f.unregisteredRepo), false);
	const unregEntry = listHost.body.sessions.find((item) => item.sessionId === metaB.id);
	assert.equal(unregEntry.workspaceId, HOST_LOCAL_WORKSPACE_ID);
	assert.equal(unregEntry.repoDisplayLabel, "my-unregistered-app");

	// Scoped certificate sees only registered repo-a and is denied host-local on every route.
	const listScoped = await f.requestJson("scoped", "/v1/sessions");
	assert.equal(listScoped.status, 200);
	assert.deepEqual(listScoped.body.sessions.map((item) => item.sessionId), [metaA.id]);
	assert.equal((await f.requestJson("scoped", `/v1/sessions/${metaB.id}`)).status, 403);
	assert.equal((await f.requestJson("scoped", `/v1/sessions/${metaB.id}/transcript`)).status, 403);

	// Connect real client-backend and observe live SSE updates for local mutations.
	const backend = createRemoteBackend({
		baseUrl: f.baseUrl,
		certificate: f.certs.clients.laptop,
		ca: f.certs.tls.ca,
		cacheDir: join(f.dir, "laptop-cache"),
		workerIdFallback: "workstation-7700k",
	});
	t.after(() => backend.close());

	await backend.refresh();
	const rows = await waitFor(() => {
		const current = backend.rows();
		const a = current.find((row) => row.meta.id === metaA.id);
		const b = current.find((row) => row.meta.id === metaB.id);
		return a?.state.semanticState === "working" && b?.latestAssistantPreview === "Initial answer" && !a.stale && !b.stale
			? current
			: null;
	}, "initial host-unified rows via SSE");

	const rowA = rows.find((row) => row.meta.id === metaA.id);
	const rowB = rows.find((row) => row.meta.id === metaB.id);
	assert.equal(rowA.meta.repoCwd, "Repo A");
	assert.equal(rowA.meta.worktreeMode, "worktree");
	assert.equal(rowA.alive, true);
	assert.equal(rowA.state.semanticState, "working");
	assert.equal(rowA.state.currentRunId, "run_json_1");
	assert.equal(rowB.meta.repoCwd, "my-unregistered-app");
	assert.equal(rowB.state.semanticState, "idle");

	// Transcript endpoint works for host-local session via single-view lookup.
	const transcriptB = await backend.transcript(metaB.id);
	assert.deepEqual(transcriptB.items.map((item) => item.text), ["inspect app", "Inspection complete"]);

	// Unchanged local files must not advance the SSE snapshot cursor on repeated polls.
	const snapBefore = await f.requestJson("laptop", `/v1/sessions/${metaB.id}`);
	await sleep(120);
	const snapAfter = await f.requestJson("laptop", `/v1/sessions/${metaB.id}`);
	assert.equal(snapAfter.body.cursor, snapBefore.body.cursor);

	// Mutate local session B to holding + queued follow-up and verify SSE pushes live update.
	enqueueFollowUp(f.boardRoot, metaB.id, "queued task after hold", { kind: "reply", delivery: "queue", source: "user" });
	writeState(f.boardRoot, {
		version: 1,
		viewId: metaB.id,
		currentRunId: null,
		semanticState: "holding",
		processState: "exited",
		summary: "Holding for review",
		lastActivityAt: 2000,
		updatedAt: 2000,
		needsInput: false,
		hasError: false,
		latestAssistantPreview: "Paused cleanly",
		latestTool: null,
		question: null,
		pendingQuestions: [],
		error: null,
		lastVisitedAt: null,
	});

	const updatedB = await waitFor(() => {
		const row = backend.rows().find((item) => item.meta.id === metaB.id);
		return row?.state.semanticState === "holding" && row.state.queuedFollowUpCount === 1 ? row : null;
	}, "holding+queued SSE update");
	assert.equal(updatedB.latestAssistantPreview, "Paused cleanly");

	// Mutate local session B to archived and verify SSE marks it archived.
	const freshMetaB = readMeta(f.boardRoot, metaB.id);
	writeMeta(f.boardRoot, { ...freshMetaB, archived: true });
	await waitFor(() => {
		const row = backend.rows().find((item) => item.meta.id === metaB.id);
		return row?.meta.archived === true;
	}, "archived SSE update");

	// A10: unsafe socket permissions fail closed on executor.sock.
	chmodSync(f.socketPath, 0o644);
	const badPerm = await f.requestJson("laptop", "/v1/sessions");
	assert.equal(badPerm.status, 503);
	assert.equal(badPerm.body.code, "executor_socket_permissions");
	chmodSync(f.socketPath, 0o600);

	// Revoking laptop hostAccess certificate blocks all subsequent requests immediately.
	f.authorizer.revoke(f.certs.clients.laptop.fingerprint);
	const afterRevoke = await f.requestJson("laptop", "/v1/sessions");
	assert.equal(afterRevoke.status, 403);
});

test("A4: remote attach connects to live local PTY, wakes cold sessions with dedup, closes 4001 on local archive, and maps wake failure to 503", async (t) => {
	let wakeCalls = 0;
	let forceWakeFailure = false;

	const f = await createHostUnifiedFixture(t, {
		attachWakeTimeoutMs: 12_000,
		serviceOverrides: (base) => ({
			async resolveAttachTarget(viewId, opts) {
				wakeCalls += 1;
				if (forceWakeFailure) return { kind: "pending", sessionFile: "", reason: "timeout" };
				return base.resolveAttachTarget(viewId, opts);
			},
		}),
	});

	// Create a local PTY session natively on the host.
	const dispatched = await f.service.dispatch("hello local pty", { cwd: f.unregisteredRepo });
	assert.equal(dispatched.ok, true);
	assert.equal(dispatched.hostMode, "pty");
	const sessionId = dispatched.viewId;
	// Fake idle Pi does not write a JSONL transcript on boot; seed it like real Pi does.
	writeTranscriptFixture(readMeta(f.boardRoot, sessionId).sessionFile, "hello local pty", "ready");

	// Wait until host PTY is alive and ready.
	const liveHost = await waitFor(() => {
		const host = readHost(f.boardRoot, sessionId);
		return host?.state === "alive" && host.readyAt != null ? host : null;
	}, "initial local PTY readiness");

	// 1) Attach over mTLS WebSocket to the already-live local PTY host.
	const attachUrl = `wss://127.0.0.1:${f.port}/v1/sessions/${encodeURIComponent(sessionId)}/attach`;
	const wsLive = new WebSocket(attachUrl, f.clientTls("laptop"));
	t.after(() => wsLive.terminate());
	await once(wsLive, "open");
	const liveFrames = [];
	wsLive.on("message", (chunk) => liveFrames.push(chunk.toString("utf8")));
	const liveClosed = once(wsLive, "close");
	wsLive.send(`${JSON.stringify({ type: "hello", clientId: "live-attach" })}\n`);
	wsLive.send(`${JSON.stringify(encodeCommand("detach", null, {
		commandId: "live-detach-1",
		seq: 1,
		clientId: "live-attach",
		viewId: sessionId,
		instanceId: liveHost.instanceId,
	}))}\n`);
	assert.equal((await liveClosed)[0], 1000);
	assert.ok(
		liveFrames.join("").split("\n").filter(Boolean).map(JSON.parse).some(
			(frame) => frame.type === "cmd_ack" && frame.commandId === "live-detach-1" && frame.value === "detach_accepted",
		),
	);
	assert.equal(wakeCalls, 0);

	// Scoped certificate cannot attach to host-local session.
	const wsDenied = new WebSocket(attachUrl, f.clientTls("scoped"));
	t.after(() => wsDenied.terminate());
	assert.match((await once(wsDenied, "error"))[0].message, /403/);

	// 2) Cool down the settled local session by terminating its warm PTY host.
	f.service.terminateHost(sessionId);
	await waitFor(() => {
		const host = readHost(f.boardRoot, sessionId);
		return !host || host.state === "exited" || host.state === "failed";
	}, "cold local session after host termination");
	// Real settled sessions rest in idle state after their warm PTY host exits.
	writeState(f.boardRoot, {
		version: 1,
		viewId: sessionId,
		currentRunId: null,
		semanticState: "idle",
		processState: "exited",
		summary: "Settled",
		lastActivityAt: Date.now(),
		updatedAt: Date.now(),
		needsInput: false,
		hasError: false,
		latestAssistantPreview: "Ready for follow-up",
		latestTool: null,
		question: null,
		pendingQuestions: [],
		error: null,
		lastVisitedAt: null,
	});

	const coldDetail = await f.requestJson("laptop", `/v1/sessions/${sessionId}`);
	assert.equal(coldDetail.status, 200);
	assert.equal(coldDetail.body.snapshot.hostAlive, false);
	assert.equal(coldDetail.body.snapshot.queue.hostInstanceId, null);

	// 3) Open two concurrent remote attaches against the cold session; verify wake succeeds and deduplicates to ONE host.
	const wsCold1 = new WebSocket(attachUrl, f.clientTls("laptop"));
	const wsCold2 = new WebSocket(attachUrl, f.clientTls("laptop"));
	t.after(() => {
		wsCold1.terminate();
		wsCold2.terminate();
	});
	await Promise.all([once(wsCold1, "open"), once(wsCold2, "open")]);

	const wokenHost = readHost(f.boardRoot, sessionId);
	assert.ok(wokenHost?.instanceId);
	assert.notEqual(wokenHost.instanceId, liveHost.instanceId);
	assert.equal(wokenHost.state, "alive");

	// Confirm the woken session exchanges live attach frames and updated snapshot reports hostAlive: true.
	const coldFrames = [];
	wsCold1.on("message", (chunk) => coldFrames.push(chunk.toString("utf8")));
	const cold1Closed = once(wsCold1, "close");
	wsCold1.send(`${JSON.stringify({ type: "hello", clientId: "cold-attach-1" })}\n`);
	wsCold1.send(`${JSON.stringify(encodeCommand("detach", null, {
		commandId: "cold-detach-1",
		seq: 1,
		clientId: "cold-attach-1",
		viewId: sessionId,
		instanceId: wokenHost.instanceId,
	}))}\n`);
	assert.equal((await cold1Closed)[0], 1000);
	assert.ok(
		coldFrames.join("").split("\n").filter(Boolean).map(JSON.parse).some(
			(frame) => frame.type === "cmd_ack" && frame.commandId === "cold-detach-1" && frame.value === "detach_accepted",
		),
	);
	const wokenDetail = await f.requestJson("laptop", `/v1/sessions/${sessionId}`);
	assert.equal(wokenDetail.body.snapshot.hostAlive, true);
	assert.equal(wokenDetail.body.snapshot.queue.hostInstanceId, wokenHost.instanceId);

	// 4) Archive the session locally on the host while wsCold2 is still attached → must close with 4001.
	const cold2Closed = once(wsCold2, "close");
	const archived = await f.service.archive(sessionId);
	assert.equal(archived.ok, true);
	assert.equal((await cold2Closed)[0], 4001);

	// 5) Failed cold wake must return HTTP 503 Service Unavailable (not 403).
	const metaBroken = createView(f.boardRoot, {
		id: "cold_fail_503",
		name: "Unwakeable Cold Session",
		cwd: f.unregisteredRepo,
		repoCwd: f.unregisteredRepo,
		repoRoot: f.unregisteredRepo,
	});
	forceWakeFailure = true;
	const wsFail = new WebSocket(`wss://127.0.0.1:${f.port}/v1/sessions/${encodeURIComponent(metaBroken.id)}/attach`, f.clientTls("laptop"));
	t.after(() => wsFail.terminate());
	assert.match((await once(wsFail, "error"))[0].message, /503/);
});
