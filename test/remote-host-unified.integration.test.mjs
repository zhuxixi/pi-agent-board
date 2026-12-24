import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { encodeCommand } from "../src/core/control-protocol.mjs";
import { enqueueFollowUp, readFollowUpQueue } from "../src/core/follow-up-queue.mjs";
import { tryAcquireOwnedViewLock } from "../src/core/locks.mjs";
import { captureStartToken, currentProcessIdentity } from "../src/core/pid.mjs";
import { filterRows, groupRowsByFolder, rowView } from "../src/core/rows.mjs";
import { createView, readHost, readMeta, readRoster, writeMeta, writeState } from "../src/core/store.mjs";
import { recordCwdLaunch, readCwdStats } from "../src/core/cwd-stats.mjs";
import { createHostLaunchContextProvider } from "../src/remote/host-launch-context.mjs";
import { runRemoteApi } from "../runner/remote-api.mjs";
import { createAuthorizer } from "../src/remote/authz.mjs";
import { createRemoteBackend } from "../src/remote/client-backend.mjs";
import { createExecutorAdapter, mapServiceStateError } from "../src/remote/executor-adapter.mjs";
import { createExecutorClient, createExecutorHandoff } from "../src/remote/executor-handoff.mjs";
import { HOST_LOCAL_WORKSPACE_ID, syntheticPtyRunId } from "../src/remote/host-projection.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { createWorkspaceRegistry, planDynamicWorktree, workspaceKeyForRepoRoot } from "../src/remote/workspace-registry.mjs";
import { createService } from "../src/runtime/service.mjs";
import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";

const ptyRunnerScript = fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url));
const jobRunnerScript = fileURLToPath(new URL("../runner/job-runner.mjs", import.meta.url));
const fakeIdlePiScript = fileURLToPath(new URL("../test-support/fake-idle-tui-pi.mjs", import.meta.url));

function initGitRepo(dir) {
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.name", "Test"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
	writeFileSync(join(dir, "README.md"), "repo fixture\n");
	execFileSync("git", ["-C", dir, "add", "README.md"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-m", "init"], { stdio: "ignore" });
}

async function createHostUnifiedFixture(t, {
	serviceOverrides = null,
	attachWakeTimeoutMs = 15_000,
	initGitRepos = false,
	useSharedBoardRootString = false,
	repoAMaxWriters = 8,
	hostHomeDir = null,
	agentDir = null,
	hostLaunchContextProvider = null,
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-unified-"));
	const boardRoot = join(dir, "host-board");
	const apiIsolatedRoot = join(dir, "api-blind-root");
	const repoA = join(dir, "repos", "repo-a");
	const allowedWorkRoot = join(dir, "work");
	const unregisteredRepo = join(allowedWorkRoot, "my-unregistered-app");
	mkdirSync(boardRoot, { recursive: true });
	mkdirSync(apiIsolatedRoot, { recursive: true });
	if (initGitRepos) {
		initGitRepo(repoA);
		initGitRepo(unregisteredRepo);
	} else {
		mkdirSync(repoA, { recursive: true });
		mkdirSync(unregisteredRepo, { recursive: true });
	}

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
		{ id: "repo-a", baseCheckout: repoA, defaultBranch: "main", displayName: "Repo A", maxWriters: repoAMaxWriters },
	], { maxWritersLimit: 16, mode: "host-unified" });
	const generation = "gen-host-1";
	const workerId = "workstation-7700k";
	const allowedRoots = initGitRepos ? [allowedWorkRoot] : [];

	const executorDbPath = join(dir, "executor.sqlite");
	const executorStore = openRequestStore(executorDbPath, { mode: "host-unified", maxWritersLimit: 16 });
	executorStore.setGeneration(generation);
	const receipts = openReceiptStore(executorDbPath);
	const resolvedHomeDir = hostHomeDir ?? join(dir, "host-home");
	mkdirSync(resolvedHomeDir, { recursive: true });
	const executorAdapter = createExecutorAdapter({
		root: boardRoot,
		service,
		receipts,
		registry,
		workerId,
		executorStore,
		generation,
		mode: "host-unified",
		allowedRoots,
		maxWritersLimit: 16,
		hostHomeDir: resolvedHomeDir,
		...(agentDir ? { agentDir } : {}),
		...(hostLaunchContextProvider ? { hostLaunchContextProvider } : {}),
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
		root: useSharedBoardRootString ? boardRoot : apiIsolatedRoot,
		workerId,
		registry,
		tls: certs.tls,
		generation,
		store: apiStore,
		executor: executorClient,
		authorizer,
		mode: "host-unified",
		allowedRoots,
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
		// Stop any spawned PTY hosts (including newly-starting runners whose runnerIdentity
		// has not yet been written to host.json) and wait for every process to exit before rmSync.
		const viewIds = readRoster(boardRoot).views;
		for (const id of viewIds) {
			try { service.terminateHost(id); } catch {}
		}
		const identities = new Map();
		const collectHostPids = () => {
			for (const id of viewIds) {
				const host = readHost(boardRoot, id);
				if (!host) continue;
				for (const ident of [host.runnerIdentity, host.childIdentity]) {
					if (ident?.pid && ident.pid !== process.pid && ident.startToken) {
						identities.set(ident.pid, ident.startToken);
					}
				}
				for (const pid of [host.runnerPid, host.childPid]) {
					if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !identities.has(pid)) {
						const token = captureStartToken(pid);
						if (token) identities.set(pid, token);
					}
				}
			}
		};
		const owned = (pid) => captureStartToken(pid) === identities.get(pid);
		collectHostPids();
		for (const pid of identities.keys()) {
			if (owned(pid)) {
				try { process.kill(pid, "SIGTERM"); } catch {}
			}
		}
		for (let i = 0; i < 100; i++) {
			collectHostPids();
			let anyAlive = false;
			for (const pid of identities.keys()) {
				if (owned(pid)) {
					anyAlive = true;
					try { process.kill(pid, "SIGTERM"); } catch {}
				}
			}
			if (!anyAlive) break;
			await sleep(20);
		}
		collectHostPids();
		for (const pid of identities.keys()) {
			if (owned(pid)) {
				try { process.kill(pid, "SIGKILL"); } catch {}
			}
		}
		for (let i = 0; i < 50 && [...identities.keys()].some(owned); i++) await sleep(20);
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	function requestJson(clientName, path, { method = "GET", body, headers = {} } = {}) {
		const client = certs.clients[clientName];
		const serialized = body !== undefined ? JSON.stringify(body) : null;
		return new Promise((resolve, reject) => {
			const req = https.request(new URL(path, baseUrl), {
				method,
				headers: {
					...(serialized !== null ? { "content-type": "application/json", "content-length": Buffer.byteLength(serialized) } : {}),
					...headers,
				},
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
					let parsed = {};
					try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
					resolve({ status: res.statusCode, body: parsed });
				});
			});
			req.on("error", reject);
			if (serialized !== null) req.write(serialized);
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
		hostHomeDir: resolvedHomeDir,
		apiIsolatedRoot,
		repoA,
		allowedWorkRoot,
		unregisteredRepo,
		registry,
		generation,
		workerId,
		allowedRoots,
		service,
		api,
		apiStore,
		executorClient,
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
	// hostAccess certificate receives logical hostCwd/hostHomeDir (issue #349), while internal sessionFile/worktreePath stay stripped.
	assert.equal(JSON.stringify(listHost.body).includes("remote-worktrees"), false);
	assert.equal(JSON.stringify(listHost.body).includes(metaA.sessionFile), false);
	const unregEntry = listHost.body.sessions.find((item) => item.sessionId === metaB.id);
	assert.equal(unregEntry.workspaceId, HOST_LOCAL_WORKSPACE_ID);
	assert.equal(unregEntry.repoDisplayLabel, "my-unregistered-app");
	assert.equal(unregEntry.hostCwd, f.unregisteredRepo);
	assert.equal(unregEntry.hostHomeDir, realpathSync(f.hostHomeDir));

	// Scoped certificate sees only registered repo-a, never receives hostCwd/hostHomeDir/baseCheckout, and is denied host-local on every route.
	const listScoped = await f.requestJson("scoped", "/v1/sessions");
	assert.equal(listScoped.status, 200);
	assert.deepEqual(listScoped.body.sessions.map((item) => item.sessionId), [metaA.id]);
	assert.equal(JSON.stringify(listScoped.body).includes(f.repoA), false);
	assert.equal(listScoped.body.sessions[0].hostCwd, undefined);
	assert.equal(listScoped.body.sessions[0].hostHomeDir, undefined);
	const scopedWsList = await f.requestJson("scoped", "/v1/workspaces/repo-a/sessions");
	assert.equal(scopedWsList.status, 200);
	assert.equal(scopedWsList.body.sessions[0].hostCwd, undefined);
	const scopedGetA = await f.requestJson("scoped", `/v1/sessions/${metaA.id}`);
	assert.equal(scopedGetA.status, 200);
	assert.equal(scopedGetA.body.session.hostCwd, undefined);
	assert.equal(scopedGetA.body.snapshot.hostCwd, undefined);
	assert.equal(scopedGetA.body.snapshot.hostHomeDir, undefined);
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
	assert.equal(rowA.meta.remote.cwd, f.repoA);
	assert.equal(rowA.meta.worktreeMode, "worktree");
	assert.equal(rowA.alive, true);
	assert.equal(rowA.state.semanticState, "working");
	assert.equal(rowA.state.currentRunId, "run_json_1");
	assert.equal(rowB.meta.repoCwd, f.unregisteredRepo);
	assert.equal(rowB.meta.remote.cwd, f.unregisteredRepo);
	assert.equal(rowB.meta.remote.homeDir, realpathSync(f.hostHomeDir));
	assert.equal(rowB.state.semanticState, "idle");
	assert.equal(Number.isFinite(rowA.state.lastActivityAt), true);
	assert.equal(Number.isFinite(rowB.state.lastActivityAt), true);
	assert.notEqual(rowView(rowA, Date.now()).age, "NaNd");
	assert.notEqual(rowView(rowB, Date.now()).age, "NaNd");

	// Issue #342: reopening a client with a stale cached idle session + cursor must recover
	// immediately via the server's immediate empty-replay heartbeat without waiting 15s.
	const staleCacheDir = join(f.dir, "laptop-stale-cache");
	mkdirSync(staleCacheDir, { recursive: true });
	const liveCache = JSON.parse(readFileSync(join(f.dir, "laptop-cache", "sessions.json"), "utf8"));
	writeFileSync(join(staleCacheDir, "sessions.json"), JSON.stringify({
		[metaB.id]: { ...liveCache[metaB.id], stale: true },
	}));
	writeFileSync(join(staleCacheDir, "worker.json"), readFileSync(join(f.dir, "laptop-cache", "worker.json")));
	const reopened = createRemoteBackend({
		baseUrl: f.baseUrl,
		certificate: f.certs.clients.laptop,
		ca: f.certs.tls.ca,
		cacheDir: staleCacheDir,
		workerIdFallback: "workstation-7700k",
	});
	t.after(() => reopened.close());
	assert.equal(reopened.rows().find((row) => row.meta.id === metaB.id)?.stale, true);
	await reopened.refresh();
	await waitFor(() => reopened.rows().find((row) => row.meta.id === metaB.id)?.stale === false, "reopened stale idle session recovers via immediate SSE heartbeat", 3_000);
	assert.equal(
		JSON.parse(readFileSync(join(staleCacheDir, "sessions.json"), "utf8"))[metaB.id]?.cursor,
		liveCache[metaB.id].cursor,
	);
	await reopened.close();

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

	// Mutate local session B to archived and verify host-unified remote client evicts it (matching local board),
	// while explicit GET /v1/sessions?includeArchived=true still exposes its archived state.
	const freshMetaB = readMeta(f.boardRoot, metaB.id);
	writeMeta(f.boardRoot, { ...freshMetaB, archived: true });
	await waitFor(() => {
		return !backend.rows().some((item) => item.meta.id === metaB.id);
	}, "archived session evicted from host-unified remote board");
	const activeAfterArchive = await f.requestJson("laptop", "/v1/sessions");
	assert.equal(activeAfterArchive.status, 200);
	assert.equal(activeAfterArchive.body.sessions.some((item) => item.sessionId === metaB.id), false);
	const allAfterArchive = await f.requestJson("laptop", "/v1/sessions?includeArchived=true");
	assert.equal(allAfterArchive.status, 200);
	assert.equal(allAfterArchive.body.sessions.find((item) => item.sessionId === metaB.id)?.state, "archived");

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

test("A6: remote create builds isolated worktrees (workspaceId + dynamic repoPath), interoperates natively on host, allows >3 writers, and recovers after crash", async (t) => {
	const f = await createHostUnifiedFixture(t, { initGitRepos: true, useSharedBoardRootString: true, repoAMaxWriters: 8 });
	const backend = createRemoteBackend({
		baseUrl: f.baseUrl,
		certificate: f.certs.clients.laptop,
		ca: f.certs.tls.ca,
		cacheDir: join(f.dir, "laptop-a6-cache"),
		workerIdFallback: f.workerId,
	});
	t.after(() => backend.close());
	await backend.refresh();

	// 1) Create session in registered workspace repo-a.
	const createdReg = await backend.dispatch("implement registered task", { workspaceId: "repo-a" });
	assert.equal(createdReg.ok, true);
	assert.ok(createdReg.viewId);
	assert.equal(createdReg.rowKey, `remote:${f.workerId}:${createdReg.viewId}`);

	const regMeta = readMeta(f.boardRoot, createdReg.viewId);
	assert.equal(regMeta.worktreeMode, "worktree");
	assert.equal(regMeta.remote, undefined, "host-unified view must not carry meta.remote");
	assert.equal(regMeta.origin?.kind, "remote");
	assert.equal(regMeta.origin?.workspaceId, "repo-a");
	assert.equal(existsSync(join(regMeta.worktreePath, "README.md")), true);
	assert.ok(f.service.rows().some((row) => row.meta.id === createdReg.viewId));

	// Native host reply + attach target resolution work directly on the remotely-created view.
	const hostReply = await f.service.reply(createdReg.viewId, "local host follow-up");
	assert.equal(hostReply.ok, true);
	const hostReady = await waitFor(() => {
		const host = readHost(f.boardRoot, createdReg.viewId);
		return host?.state === "alive" && host.readyAt != null ? host : null;
	}, "registered remote-created PTY host ready");
	const attachTarget = await f.service.resolveAttachTarget(createdReg.viewId);
	assert.equal(attachTarget.kind, "pty");
	assert.equal(attachTarget.instanceId, hostReady.instanceId);

	// 2) Create session targeting dynamic repoPath under allowedRoots.
	const createdDyn = await backend.dispatch("implement dynamic task", { repoPath: f.unregisteredRepo });
	assert.equal(createdDyn.ok, true);
	assert.ok(createdDyn.viewId);
	const dynMeta = readMeta(f.boardRoot, createdDyn.viewId);
	assert.equal(dynMeta.worktreeMode, "worktree");
	assert.equal(dynMeta.remote, undefined);
	assert.equal(dynMeta.origin?.kind, "remote");
	assert.equal(dynMeta.repoRoot, realpathSync(f.unregisteredRepo));
	assert.equal(existsSync(join(dynMeta.worktreePath, "README.md")), true);

	// Scoped certificate cannot create with repoPath or view the dynamic session.
	const scopedCreate = await f.requestJson("scoped", "/v1/sessions", {
		method: "POST",
		headers: { "idempotency-key": crypto.randomUUID(), "board-worker-generation": f.generation },
		body: { repoPath: f.unregisteredRepo, prompt: "nope" },
	});
	assert.equal(scopedCreate.status, 403);
	assert.equal((await f.requestJson("scoped", `/v1/sessions/${createdDyn.viewId}`)).status, 403);

	// 3) >3 concurrent writers (4 total in repo-a) succeed under host-unified maxWritersLimit: 16.
	const extraCreates = await Promise.all([2, 3, 4].map((idx) => backend.dispatch(`parallel writer ${idx}`, { workspaceId: "repo-a" })));
	for (const res of extraCreates) {
		assert.equal(res.ok, true);
		assert.equal(existsSync(readMeta(f.boardRoot, res.viewId).worktreePath), true);
	}

	// 4) Crash recovery: admit a queued dynamic repoPath create in apiStore without executing, then run recovery on restart.
	const recoverReqId = crypto.randomUUID();
	const recoverSessionId = crypto.randomUUID();
	const realDynRoot = realpathSync(f.unregisteredRepo);
	const workspaceKey = workspaceKeyForRepoRoot(realDynRoot);
	const dynPlan = planDynamicWorktree({
		root: f.boardRoot,
		repoRoot: realDynRoot,
		workspaceKey,
		sessionId: recoverSessionId,
		maxWriters: 16,
		maxWritersLimit: 16,
	});
	f.apiStore.admitOperation({
		generation: f.generation,
		principalId: "laptop-owner",
		requestId: recoverReqId,
		kind: "create",
		target: workspaceKey,
		payload: { prompt: "recovered dynamic prompt", repoRoot: realDynRoot },
		sessionId: recoverSessionId,
		runId: crypto.randomUUID(),
		now: Date.now(),
		reservation: { workspaceId: workspaceKey, worktreePath: dynPlan.worktreePath, maxWriters: 16 },
	});
	const restartedApi = runRemoteApi({
		root: f.boardRoot,
		workerId: f.workerId,
		registry: f.registry,
		tls: f.certs.tls,
		generation: f.generation,
		store: f.apiStore,
		executor: f.executorClient,
		authorizer: f.authorizer,
		mode: "host-unified",
		allowedRoots: f.allowedRoots,
		maxWritersLimit: 16,
	});
	t.after(() => restartedApi.close());
	await restartedApi.recoveryReady;

	const recoveredMeta = readMeta(f.boardRoot, recoverSessionId);
	assert.ok(recoveredMeta, "crash recovery materialized the dynamic worktree session on host");
	assert.equal(recoveredMeta.worktreePath, dynPlan.worktreePath);
	assert.equal(existsSync(join(dynPlan.worktreePath, "README.md")), true);
	assert.equal(f.apiStore.getOperation({ generation: f.generation, principalId: "laptop-owner", requestId: recoverReqId })?.state, "observed");

	// GET /v1/operations/:requestId returns 200 for the hostAccess principal and never leaks repoRoot.
	const opRes = await f.requestJson("laptop", `/v1/operations/${recoverReqId}`, {
		headers: { "board-worker-generation": f.generation },
	});
	assert.equal(opRes.status, 200);
	assert.equal(opRes.body.state, "observed");
	assert.equal(opRes.body.sessionId, recoverSessionId);
	assert.equal(JSON.stringify(opRes.body).includes(realDynRoot), false);
});

test("A7: bidirectional follow_up, stop, cold archive, dirty worktree preservation, and stale reservation reclaim", async (t) => {
	const f = await createHostUnifiedFixture(t, { initGitRepos: true, useSharedBoardRootString: true, repoAMaxWriters: 1 });
	const genHeaders = () => ({ "idempotency-key": crypto.randomUUID(), "board-worker-generation": f.generation });

	// 1) Locally-created host session: remote follow_up + idempotency + needs_answer guard + synthetic stop.
	const local = await f.service.dispatch("local base session", { cwd: f.unregisteredRepo });
	assert.equal(local.ok, true);
	const localId = local.viewId;
	const liveHost = await waitFor(() => {
		const host = readHost(f.boardRoot, localId);
		return host?.state === "alive" && host.readyAt != null ? host : null;
	}, "local PTY host live");

	// Duplicate Idempotency-Key retry on follow_up must not double-deliver.
	const replyKey = crypto.randomUUID();
	const firstReply = await f.requestJson("laptop", `/v1/sessions/${localId}/follow-ups`, {
		method: "POST",
		headers: { "idempotency-key": replyKey, "board-worker-generation": f.generation },
		body: { prompt: "remote follow-up once" },
	});
	assert.equal(firstReply.status, 202);
	assert.equal(firstReply.body.state, "observed");
	const queueCountAfterFirst = readFollowUpQueue(f.boardRoot, localId).items.length;

	const retryReply = await f.requestJson("laptop", `/v1/sessions/${localId}/follow-ups`, {
		method: "POST",
		headers: { "idempotency-key": replyKey, "board-worker-generation": f.generation },
		body: { prompt: "remote follow-up once" },
	});
	assert.equal(retryReply.status, 202);
	assert.equal(retryReply.body.requestId, firstReply.body.requestId);
	assert.equal(readFollowUpQueue(f.boardRoot, localId).items.length, queueCountAfterFirst);

	// needs_input rejects remote follow_up with 409 needs_answer.
	writeState(f.boardRoot, {
		version: 1,
		viewId: localId,
		currentRunId: null,
		semanticState: "needs_input",
		processState: "alive",
		summary: "Waiting for answer",
		lastActivityAt: Date.now(),
		updatedAt: Date.now(),
		needsInput: true,
		hasError: false,
		latestAssistantPreview: "Proceed?",
		latestTool: null,
		question: "Proceed?",
		pendingQuestions: [{ toolCallId: "q-1", question: "Proceed?" }],
		error: null,
		lastVisitedAt: null,
	});
	const blockedReply = await f.requestJson("laptop", `/v1/sessions/${localId}/follow-ups`, {
		method: "POST",
		headers: genHeaders(),
		body: { prompt: "blind answer" },
	});
	assert.equal(blockedReply.status, 409);
	assert.equal(blockedReply.body.code, "needs_answer");

	// Remote stop: wrong runId -> 409 stale_run; synthetic pty_<instanceId> -> 202 settled abort_requested.
	const wrongStop = await f.requestJson("laptop", `/v1/sessions/${localId}/stop`, {
		method: "POST",
		headers: genHeaders(),
		body: { runId: "wrong_run_id" },
	});
	assert.equal(wrongStop.status, 409);
	assert.equal(wrongStop.body.code, "stale_run");

	const expectedRunId = syntheticPtyRunId(liveHost.instanceId);
	const okStop = await f.requestJson("laptop", `/v1/sessions/${localId}/stop`, {
		method: "POST",
		headers: genHeaders(),
		body: { runId: expectedRunId },
	});
	assert.equal(okStop.status, 202);
	assert.equal(okStop.body.state, "settled");
	assert.equal(okStop.body.code, "abort_requested");

	// 2) Cold local session with queued follow-up: archive requires discardQueued: true, then succeeds without checkout_reservations.
	const coldLocal = createView(f.boardRoot, {
		id: "cold_local_archive",
		name: "Cold Local Session",
		cwd: f.unregisteredRepo,
		repoCwd: f.unregisteredRepo,
		repoRoot: f.unregisteredRepo,
	});
	enqueueFollowUp(f.boardRoot, coldLocal.id, "queued item", { kind: "reply", delivery: "queue", source: "user" });
	const busyArchive = await f.requestJson("laptop", `/v1/sessions/${coldLocal.id}/archive`, {
		method: "POST",
		headers: genHeaders(),
		body: {},
	});
	assert.equal(busyArchive.status, 409);
	assert.equal(busyArchive.body.code, "session_busy");

	const coldArchive = await f.requestJson("laptop", `/v1/sessions/${coldLocal.id}/archive`, {
		method: "POST",
		headers: genHeaders(),
		body: { discardQueued: true },
	});
	assert.equal(coldArchive.status, 202);
	assert.equal(coldArchive.body.state, "archived");
	assert.equal(readMeta(f.boardRoot, coldLocal.id)?.archived, true);

	// 3) Remotely-created worktree session: remote archive preserves uncommitted dirty file and releases reservation.
	const wtCreate = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: genHeaders(),
		body: { workspaceId: "repo-a", prompt: "create dirty file" },
	});
	assert.equal(wtCreate.status, 202);
	const wtId = wtCreate.body.sessionId;
	const wtPath = readMeta(f.boardRoot, wtId).worktreePath;
	const dirtyFile = join(wtPath, "UNCOMMITTED_WORK.txt");
	writeFileSync(dirtyFile, "preserve me\n");

	const wtArchive = await f.requestJson("laptop", `/v1/sessions/${wtId}/archive`, {
		method: "POST",
		headers: genHeaders(),
		body: { discardQueued: true },
	});
	assert.equal(wtArchive.status, 202);
	assert.equal(wtArchive.body.state, "archived");
	assert.equal(readMeta(f.boardRoot, wtId)?.archived, true);
	assert.equal(readFileSync(dirtyFile, "utf8"), "preserve me\n", "archive must preserve uncommitted worktree files");
	assert.equal(f.apiStore.getCheckoutReservation(wtId), null);

	// 4) Stale reservation reclaim: fill repo-a (maxWriters: 1), archive LOCALLY on host, then next remote create succeeds.
	const slotOne = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: genHeaders(),
		body: { workspaceId: "repo-a", prompt: "slot one" },
	});
	assert.equal(slotOne.status, 202);
	const slotOneId = slotOne.body.sessionId;
	assert.ok(f.apiStore.getCheckoutReservation(slotOneId));

	// Host locally archives slotOne directly (bypassing remote-api).
	const localArchiveRes = await f.service.archive(slotOneId);
	assert.equal(localArchiveRes.ok, true);

	// Next remote create must reclaim the stale reservation instead of failing 409 workspace_busy.
	const slotTwo = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: genHeaders(),
		body: { workspaceId: "repo-a", prompt: "slot two after local archive" },
	});
	assert.equal(slotTwo.status, 202);
	assert.equal(slotTwo.body.state, "observed");
	assert.equal(f.apiStore.getCheckoutReservation(slotOneId), null);
	assert.ok(f.apiStore.getCheckoutReservation(slotTwo.body.sessionId));

	// 5) Crash recovery after admitArchive when host already archived locally (CR issue-1):
	//    archive op must reconcile archiving -> archived, release reservation, and NOT block subsequent recoverOperations().
	const slotTwoId = slotTwo.body.sessionId;
	const slotTwoHost = await waitFor(() => {
		const host = readHost(f.boardRoot, slotTwoId);
		return host?.state === "alive" && host.readyAt != null ? host : null;
	}, "slotTwo live host before admitted archive crash");

	const admittedArchiveReqId = crypto.randomUUID();
	const admittedArchive = f.apiStore.admitArchive({
		generation: f.generation,
		principalId: "laptop-owner",
		requestId: admittedArchiveReqId,
		kind: "archive",
		target: slotTwoId,
		sessionId: slotTwoId,
		payload: {},
		now: Date.now(),
	}, {
		hostInstanceId: slotTwoHost.instanceId,
		cancelled: [],
	});
	assert.equal(admittedArchive.state, "archiving");
	assert.ok(f.apiStore.getCheckoutReservation(slotTwoId));

	// Simulate host locally archiving slotTwo before executor.beginArchive ever persisted evidence.
	const preArchivedLocally = await f.service.archive(slotTwoId);
	assert.equal(preArchivedLocally.ok, true);
	assert.equal(readMeta(f.boardRoot, slotTwoId)?.archived, true);

	// Also queue a dynamic create op on another session to verify recoverOperations() still runs after recoverArchives().
	const queuedReqId = crypto.randomUUID();
	const queuedSessionId = crypto.randomUUID();
	const realDynRoot = realpathSync(f.unregisteredRepo);
	const dynKey = workspaceKeyForRepoRoot(realDynRoot);
	const dynPlan = planDynamicWorktree({
		root: f.boardRoot,
		repoRoot: realDynRoot,
		workspaceKey: dynKey,
		sessionId: queuedSessionId,
		maxWriters: 16,
		maxWritersLimit: 16,
	});
	f.apiStore.admitOperation({
		generation: f.generation,
		principalId: "laptop-owner",
		requestId: queuedReqId,
		kind: "create",
		target: dynKey,
		payload: { prompt: "must still recover after archiving reconciliation", repoRoot: realDynRoot },
		sessionId: queuedSessionId,
		runId: crypto.randomUUID(),
		now: Date.now(),
		reservation: { workspaceId: dynKey, worktreePath: dynPlan.worktreePath, maxWriters: 16 },
	});

	const recoveredApi = runRemoteApi({
		root: f.boardRoot,
		workerId: f.workerId,
		registry: f.registry,
		tls: f.certs.tls,
		generation: f.generation,
		store: f.apiStore,
		executor: f.executorClient,
		authorizer: f.authorizer,
		mode: "host-unified",
		allowedRoots: f.allowedRoots,
		maxWritersLimit: 16,
	});
	t.after(() => recoveredApi.close());
	await recoveredApi.recoveryReady;

	assert.equal(
		f.apiStore.getOperation({ generation: f.generation, principalId: "laptop-owner", requestId: admittedArchiveReqId })?.state,
		"archived",
		"admitted archive settles to archived even when host row was already locally archived",
	);
	assert.equal(f.apiStore.getCheckoutReservation(slotTwoId), null, "checkout reservation is released once archive reconciles");
	assert.equal(
		f.apiStore.getOperation({ generation: f.generation, principalId: "laptop-owner", requestId: queuedReqId })?.state,
		"observed",
		"recoverOperations must continue running for other sessions after archive reconciliation",
	);
	assert.ok(readMeta(f.boardRoot, queuedSessionId), "queued create was materialized by recovery");
});

test("A10: isolated-worker rejects repoPath with 403 before calling executor and handoff denies resolveAllowedRepo", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-iso-repopath-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repoA = join(dir, "repo-a");
	mkdirSync(repoA, { recursive: true });

	const generation = "gen-iso-1";
	const workerId = "iso-worker";
	const registry = createWorkspaceRegistry([
		{ id: "repo-a", baseCheckout: repoA, defaultBranch: "main", maxWriters: 3 },
	], { maxWritersLimit: 3, mode: "isolated-worker" });

	let resolveCalls = 0;
	const stubExecutor = {
		async resolveAllowedRepo() {
			resolveCalls += 1;
			return { repoRoot: repoA, workspaceKey: "repo_1234", displayName: "repo-a" };
		},
		async listSessions() { return []; },
		async recoverOperations() { return []; },
	};
	const socketPath = join(dir, "iso-executor.sock");
	const handoff = createExecutorHandoff({ executor: stubExecutor, generation, workerId, mode: "isolated-worker" });
	await new Promise((resolve, reject) => {
		handoff.server.once("error", reject);
		handoff.server.listen(socketPath, resolve);
	});
	chmodSync(socketPath, 0o600);
	const executorClient = createExecutorClient({ path: socketPath, generation, workerId });

	const store = openRequestStore(join(dir, "iso-api.sqlite"), { mode: "isolated-worker", maxWritersLimit: 3 });
	store.setGeneration(generation);
	const authorizer = createAuthorizer({ store });
	const certs = remoteTlsCertificates(t, ["client"]);
	authorizer.grant({
		certificateFingerprint: certs.clients.client.fingerprint,
		principalId: "client-1",
		workspaceIds: ["repo-a"],
		hostAccess: false,
	});

	const api = runRemoteApi({
		root: join(dir, "api-root"),
		workerId,
		registry,
		tls: certs.tls,
		generation,
		store,
		executor: executorClient,
		authorizer,
		mode: "isolated-worker",
		maxWritersLimit: 3,
	});
	t.after(async () => {
		await api.close();
		executorClient.close();
		await handoff.close();
		store.close();
	});
	await api.recoveryReady;
	await new Promise((resolve, reject) => {
		api.server.once("error", reject);
		api.server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = api.server.address();

	// 1) HTTP POST /v1/sessions with repoPath fails 403 before ever reaching executor.
	const body = JSON.stringify({ repoPath: repoA, prompt: "hello" });
	const res = await new Promise((resolve, reject) => {
		const req = https.request(new URL("/v1/sessions", `https://127.0.0.1:${port}`), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": Buffer.byteLength(body),
				"idempotency-key": crypto.randomUUID(),
				"board-worker-generation": generation,
			},
			ca: certs.tls.ca,
			cert: certs.clients.client.cert,
			key: certs.clients.client.key,
			rejectUnauthorized: true,
		}, (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
		});
		req.on("error", reject);
		req.write(body);
		req.end();
	});
	assert.equal(res.status, 403);
	assert.equal(res.body.code, "forbidden");
	assert.equal(resolveCalls, 0);

	// 2) Direct RPC call to resolveAllowedRepo over isolated-worker handoff is also denied with 403.
	await assert.rejects(
		() => executorClient.resolveAllowedRepo(repoA),
		{ status: 403, code: "forbidden" },
	);
	assert.equal(resolveCalls, 0);
});

test("Issue #340: host-unified serves >256 archived sessions without 503, keeps remote client on active rows, and bounds fallback preview concurrency", { timeout: 30_000 }, async (t) => {
	const f = await createHostUnifiedFixture(t);
	const archivedCount = 270;
	const activeCount = 3;
	const activeIds = [];

	// Seed 270 archived views (> executor handoff server.maxConnections = 256) + 3 active views directly on disk.
	const rosterViews = [];
	const viewsDir = join(f.boardRoot, "views");
	mkdirSync(viewsDir, { recursive: true });
	for (let i = 0; i < archivedCount; i += 1) {
		const id = `view_archived_${String(i).padStart(4, "0")}`;
		rosterViews.push(id);
		const dir = join(viewsDir, id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), JSON.stringify({
			version: 1,
			id,
			name: `Archived ${i}`,
			cwd: f.repoA,
			repoCwd: f.repoA,
			repoRoot: f.repoA,
			sessionFile: join(f.dir, `${id}.jsonl`),
			createdAt: 1000 + i,
			updatedAt: 1000 + i,
			archived: true,
		}));
		writeFileSync(join(dir, "state.json"), JSON.stringify({
			version: 1,
			viewId: id,
			currentRunId: null,
			semanticState: "completed",
			processState: "exited",
			summary: `Archived summary ${i}`,
			lastActivityAt: 1000 + i,
			updatedAt: 1000 + i,
			needsInput: false,
			hasError: false,
			latestAssistantPreview: `Archived reply ${i}`,
			latestTool: null,
			question: null,
			pendingQuestions: [],
			error: null,
			lastVisitedAt: null,
		}));
	}
	for (let i = 0; i < activeCount; i += 1) {
		const id = `view_active_${i}`;
		activeIds.push(id);
		rosterViews.push(id);
		const dir = join(viewsDir, id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), JSON.stringify({
			version: 1,
			id,
			name: `Active ${i}`,
			cwd: f.repoA,
			repoCwd: f.repoA,
			repoRoot: f.repoA,
			sessionFile: join(f.dir, `${id}.jsonl`),
			createdAt: 5000 + i,
			updatedAt: 5000 + i,
			archived: false,
		}));
		writeFileSync(join(dir, "state.json"), JSON.stringify({
			version: 1,
			viewId: id,
			currentRunId: null,
			semanticState: "idle",
			processState: "exited",
			summary: `Active summary ${i}`,
			lastActivityAt: 5000 + i,
			updatedAt: 5000 + i,
			needsInput: false,
			hasError: false,
			latestAssistantPreview: `Active reply ${i}`,
			latestTool: null,
			question: null,
			pendingQuestions: [],
			error: null,
			lastVisitedAt: null,
		}));
	}
	writeFileSync(join(f.boardRoot, "roster.json"), JSON.stringify({ version: 1, views: rosterViews }));

	// 1) Default GET /v1/sessions returns only active rows with inline previews.
	const activeRes = await f.requestJson("laptop", "/v1/sessions");
	assert.equal(activeRes.status, 200);
	assert.equal(activeRes.body.sessions.length, activeCount);
	for (let i = 0; i < activeCount; i += 1) {
		const entry = activeRes.body.sessions.find((s) => s.sessionId === `view_active_${i}`);
		assert.equal(entry?.latestAssistantPreview, `Active reply ${i}`);
	}

	// 2) Explicit GET /v1/sessions?includeArchived=true must succeed (200) for >256 rows without hitting 503 executor_unavailable.
	const allRes = await f.requestJson("laptop", "/v1/sessions?includeArchived=true");
	assert.equal(allRes.status, 200);
	assert.equal(allRes.body.sessions.length, archivedCount + activeCount);
	assert.equal(allRes.body.sessions.find((s) => s.sessionId === "view_archived_0269")?.latestAssistantPreview, "Archived reply 269");

	// 3) Single-session lookup scopes executor listSessions to O(1) target sessionId.
	const single = await f.executorClient.listSessions({ includeArchived: true, hostAccess: true, sessionId: activeIds[0] });
	assert.equal(single.length, 1);
	assert.equal(single[0].sessionId, activeIds[0]);
	assert.equal(single[0].latestAssistantPreview, "Active reply 0");

	// 4) Remote client in host-unified mode syncs only active sessions, persists mode, opens SSE, and has no error.
	const cacheDir = join(f.dir, "laptop-cache-340");
	const backend = createRemoteBackend({
		baseUrl: f.baseUrl,
		certificate: { cert: f.certs.clients.laptop.cert, key: f.certs.clients.laptop.key },
		ca: f.certs.tls.ca,
		cacheDir,
	});
	t.after(() => backend.close());
	await backend.refresh();
	await waitFor(() => {
		const rows = backend.rows();
		return rows.length === activeCount && rows.every((r) => !r.stale && r.latestAssistantPreview.startsWith("Active reply "));
	}, "host-unified client syncs only active rows cleanly");
	assert.equal(backend.isConnected(), true);
	assert.equal(backend.lastError(), null);
	assert.equal(JSON.parse(readFileSync(join(cacheDir, "worker.json"), "utf8")).mode, "host-unified");

	// 5) Fallback preview fetch (when a custom executor omits latestAssistantPreview) bounds concurrency <= 16.
	let inFlight = 0;
	let peakInFlight = 0;
	const fallbackSessions = Array.from({ length: 64 }, (_, i) => ({
		sessionId: `fb_${i}`,
		workspaceId: "repo-a",
		name: `Fallback ${i}`,
		state: "current",
	}));
	const fallbackStore = openRequestStore(join(f.dir, "fallback-api.sqlite"), { mode: "host-unified", maxWritersLimit: 16 });
	fallbackStore.setGeneration("gen-fb");
	const fallbackAuthorizer = createAuthorizer({ store: fallbackStore });
	fallbackAuthorizer.grant({
		certificateFingerprint: f.certs.clients.laptop.fingerprint,
		principalId: "laptop-fb",
		workspaceIds: ["repo-a"],
		hostAccess: true,
	});
	const fallbackExecutor = {
		listSessions: async () => fallbackSessions,
		getSessionSnapshot: async (sessionId) => {
			inFlight += 1;
			peakInFlight = Math.max(peakInFlight, inFlight);
			await sleep(10);
			inFlight -= 1;
			return { cursor: "1", snapshot: { sessionId, latestAssistantPreview: `preview-${sessionId}` } };
		},
		readEventsAfter: async () => ({ events: [], resetRequired: false }),
		recoverOperations: async () => [],
	};
	const fallbackApi = runRemoteApi({
		root: join(f.dir, "fallback-root"),
		workerId: "fb-worker",
		registry: createWorkspaceRegistry([{ id: "repo-a", baseCheckout: f.repoA, defaultBranch: "main", maxWriters: 8 }], { maxWritersLimit: 16, mode: "host-unified" }),
		tls: f.certs.tls,
		generation: "gen-fb",
		store: fallbackStore,
		executor: fallbackExecutor,
		authorizer: fallbackAuthorizer,
		mode: "host-unified",
	});
	t.after(async () => {
		await fallbackApi.close();
		fallbackStore.close();
	});
	await fallbackApi.recoveryReady;
	await new Promise((resolve, reject) => {
		fallbackApi.server.once("error", reject);
		fallbackApi.server.listen(0, "127.0.0.1", resolve);
	});
	const fbPort = fallbackApi.server.address().port;
	const fbRes = await new Promise((resolve, reject) => {
		const req = https.request(new URL("/v1/sessions?includeArchived=true", `https://127.0.0.1:${fbPort}`), {
			method: "GET",
			ca: f.certs.tls.ca,
			cert: f.certs.clients.laptop.cert,
			key: f.certs.clients.laptop.key,
			rejectUnauthorized: true,
		}, (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
		});
		req.on("error", reject);
		req.end();
	});
	assert.equal(fbRes.status, 200);
	assert.equal(fbRes.body.sessions.length, 64);
	assert.equal(fbRes.body.sessions[0].latestAssistantPreview, "preview-fb_0");
	assert.ok(peakInFlight > 1 && peakInFlight <= 16, `expected bounded fallback preview concurrency <= 16, got peak=${peakInFlight}`);
});

test("Issue #343: POST /v1/sessions/:id/prewarm authorizes hostAccess, triggers non-blocking host prewarm with dedup, rejects archived/forbidden, and skips in isolated-worker", async (t) => {
	const prewarmCalls = [];
	let releasePrewarm;
	const prewarmGate = new Promise((resolve) => { releasePrewarm = resolve; });

	const f = await createHostUnifiedFixture(t, {
		serviceOverrides: () => ({
			async prewarmHost(viewId) {
				prewarmCalls.push(viewId);
				await prewarmGate;
				return { ok: true };
			},
		}),
	});

	const coldMeta = createView(f.boardRoot, {
		id: "view_prewarm_cold",
		name: "Cold Session",
		cwd: f.unregisteredRepo,
		repoCwd: f.unregisteredRepo,
		repoRoot: f.unregisteredRepo,
	});
	writeState(f.boardRoot, {
		version: 1,
		viewId: coldMeta.id,
		currentRunId: null,
		semanticState: "idle",
		processState: "exited",
		summary: "Cold idle",
		lastActivityAt: 1000,
		updatedAt: 1000,
		needsInput: false,
		hasError: false,
		latestAssistantPreview: "Idle",
		latestTool: null,
		question: null,
		pendingQuestions: [],
		error: null,
		lastVisitedAt: null,
	});

	const archivedMeta = createView(f.boardRoot, {
		id: "view_prewarm_archived",
		name: "Archived Session",
		cwd: f.unregisteredRepo,
		repoCwd: f.unregisteredRepo,
		repoRoot: f.unregisteredRepo,
	});
	writeMeta(f.boardRoot, { ...archivedMeta, archived: true });

	// 1) Scoped cert without hostAccess is rejected with 403 before touching executor prewarmHost.
	const forbidden = await f.requestJson("scoped", `/v1/sessions/${coldMeta.id}/prewarm`, { method: "POST", body: {} });
	assert.equal(forbidden.status, 403);
	assert.deepEqual(prewarmCalls, []);

	// 2) Archived session is rejected with 403.
	const archivedRes = await f.requestJson("laptop", `/v1/sessions/${archivedMeta.id}/prewarm`, { method: "POST", body: {} });
	assert.equal(archivedRes.status, 403);
	assert.deepEqual(prewarmCalls, []);

	// 3) Authorized hostAccess cert triggers non-blocking prewarm (202) and concurrent duplicate call dedupes.
	const first = await f.requestJson("laptop", `/v1/sessions/${coldMeta.id}/prewarm`, { method: "POST", body: {} });
	assert.equal(first.status, 202);
	assert.deepEqual(first.body, { ok: true, state: "prewarming" });
	const second = await f.requestJson("laptop", `/v1/sessions/${coldMeta.id}/prewarm`, { method: "POST", body: {} });
	assert.equal(second.status, 202);
	assert.deepEqual(second.body, { ok: true, state: "prewarming" });
	assert.deepEqual(prewarmCalls, [coldMeta.id]);
	releasePrewarm();
	await sleep(20);

	// 4) isolated-worker executor skips prewarm cleanly without spawning anything.
	const isolatedStore = openRequestStore(join(f.dir, "iso-prewarm.sqlite"));
	const isolatedReceipts = openReceiptStore(join(f.dir, "iso-prewarm-receipts.sqlite"));
	t.after(() => {
		isolatedReceipts.close();
		isolatedStore.close();
	});
	const isolatedExecutor = createExecutorAdapter({
		root: f.boardRoot,
		service: { prewarmHost: () => { throw new Error("must not run in isolated-worker"); } },
		receipts: isolatedReceipts,
		registry: f.registry,
		workerId: "iso-worker",
		executorStore: isolatedStore,
		generation: "iso-gen",
		mode: "isolated-worker",
	});
	assert.deepEqual(await isolatedExecutor.prewarmSession(coldMeta.id), { ok: true, state: "skipped" });
});

test("Issue #346 PR 1: host-unified /v1/host/launch-context, /v1/host/dirs, and direct-cwd / worktree create with model & thinkingLevel", async (t) => {
	const tempAgent = mkdtempSync(join(tmpdir(), "ab-host-agent-"));
	t.after(() => rmSync(tempAgent, { recursive: true, force: true }));

	const hostHome = join(tempAgent, "home");
	const agentDir = join(hostHome, ".pi", "agent");
	const nonGitDir = join(hostHome, "scratch-notes");
	const scopedProj = join(hostHome, "scoped-proj");
	const outsideDir = join(tempAgent, "outside-secret");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(nonGitDir, { recursive: true });
	mkdirSync(join(scopedProj, ".pi"), { recursive: true });
	mkdirSync(outsideDir, { recursive: true });

	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
		defaultProvider: "deepseek",
		defaultModel: "deepseek-flash",
		defaultThinkingLevel: "max",
		enabledModels: ["deepseek/deepseek-flash", "zai-coding-cn/glm-5.4"],
	}));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({
		providers: {
			deepseek: { apiKey: "SECRET-WIRE-CHECK-999", models: [] },
		},
	}));
	writeFileSync(join(scopedProj, ".pi", "settings.json"), JSON.stringify({
		enabledModels: ["zai-coding-cn/glm-5.4"],
		defaultThinkingLevel: "low",
	}));

	let providerRoot = null;
	const lazyProvider = {
		getContext(input) {
			return createHostLaunchContextProvider({
				root: providerRoot,
				homeDir: hostHome,
				agentDir,
				allowedRoots: [],
				execFileImpl: async () => ({
					stdout: [
						"provider       model          context  max-out  thinking  images",
						"deepseek       deepseek-flash 1M       384K     yes       yes",
						"zai-coding-cn  glm-5.4        200K     32K      yes       no",
					].join("\n"),
				}),
			}).getContext(input);
		},
	};

	const f = await createHostUnifiedFixture(t, {
		initGitRepos: true,
		useSharedBoardRootString: true,
		hostHomeDir: hostHome,
		agentDir,
		hostLaunchContextProvider: lazyProvider,
	});
	providerRoot = f.boardRoot;
	recordCwdLaunch(f.boardRoot, nonGitDir);

	// 1) hostAccess cert reads /v1/host/launch-context and /v1/host/dirs; scoped cert gets 403.
	const ctxRes = await f.requestJson("laptop", "/v1/host/launch-context");
	assert.equal(ctxRes.status, 200, JSON.stringify(ctxRes.body));
	assert.equal(ctxRes.body.homeDir, realpathSync(hostHome));
	assert.equal(ctxRes.body.defaultCwd, realpathSync(nonGitDir));
	assert.equal(ctxRes.body.defaultModel, "deepseek/deepseek-flash");
	assert.equal(ctxRes.body.defaultThinking, "max");
	assert.equal(ctxRes.body.scopeSource, "scoped");
	assert.equal(ctxRes.body.choices.length, 2);
	assert.equal(JSON.stringify(ctxRes.body).includes("SECRET-WIRE-CHECK"), false);

	const scopedCtx = await f.requestJson("laptop", `/v1/host/launch-context?cwd=${encodeURIComponent(scopedProj)}`);
	assert.equal(scopedCtx.status, 200);
	assert.equal(scopedCtx.body.defaultModel, "zai-coding-cn/glm-5.4");
	assert.equal(scopedCtx.body.defaultThinking, "low");

	assert.equal((await f.requestJson("laptop", `/v1/host/launch-context?cwd=${encodeURIComponent(outsideDir)}`)).status, 403);
	assert.equal((await f.requestJson("scoped", "/v1/host/launch-context")).status, 403);

	const dirsRes = await f.requestJson("laptop", `/v1/host/dirs?prefix=${encodeURIComponent("~/scratch")}`);
	assert.equal(dirsRes.status, 200);
	assert.deepEqual(dirsRes.body.suggestions, [realpathSync(nonGitDir)]);
	assert.deepEqual((await f.requestJson("laptop", `/v1/host/dirs?prefix=${encodeURIComponent(outsideDir)}`)).body.suggestions, []);
	assert.equal((await f.requestJson("scoped", "/v1/host/dirs?prefix=~")).status, 403);

	// 2) Direct-cwd create (worktree: false) on a non-Git folder with model & thinkingLevel.
	const createKey = crypto.randomUUID();
	const genHeaders = { "Idempotency-Key": createKey, "Board-Worker-Generation": f.generation };
	const directCreate = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: genHeaders,
		body: {
			cwd: nonGitDir,
			prompt: "inspect host scratch notes",
			worktree: false,
			model: "zai-coding-cn/glm-5.4",
			thinkingLevel: "high",
		},
	});
	assert.equal(directCreate.status, 202, JSON.stringify(directCreate.body));
	const directSessionId = directCreate.body.sessionId;
	assert.ok(directSessionId);
	// Direct-cwd creates do NOT consume a checkout_reservations slot.
	assert.equal(f.apiStore.getCheckoutReservation(directSessionId), null);

	const meta = readMeta(f.boardRoot, directSessionId);
	assert.equal(meta.cwd, realpathSync(nonGitDir));
	assert.equal(meta.worktreeMode, "off");
	assert.equal(meta.worktreePath, null);
	assert.equal(meta.defaultModel, "zai-coding-cn/glm-5.4");
	assert.equal(meta.defaultThinking, "high");
	assert.equal(meta.origin?.kind, "remote");
	assert.ok((readCwdStats(f.boardRoot).entries[realpathSync(nonGitDir)]?.count ?? 0) >= 2);

	// Idempotent retry with omitted `worktree` matches `worktree: false`; changed model conflicts (409).
	const retryRes = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: genHeaders,
		body: {
			cwd: nonGitDir,
			prompt: "inspect host scratch notes",
			model: "zai-coding-cn/glm-5.4",
			thinkingLevel: "high",
		},
	});
	assert.equal(retryRes.status, 202);
	assert.equal(retryRes.body.sessionId, directSessionId);

	const conflictRes = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: genHeaders,
		body: {
			cwd: nonGitDir,
			prompt: "inspect host scratch notes",
			model: "deepseek/deepseek-flash",
			thinkingLevel: "high",
		},
	});
	assert.equal(conflictRes.status, 409);
	assert.equal(conflictRes.body.code, "request_conflict");

	// Operation lookup succeeds for hostAccess cert and returns 404 for scoped cert.
	const opRes = await f.requestJson("laptop", `/v1/operations/${createKey}`, {
		headers: { "Board-Worker-Generation": f.generation },
	});
	assert.equal(opRes.status, 200);
	assert.equal(opRes.body.sessionId, directSessionId);
	assert.equal((await f.requestJson("scoped", `/v1/operations/${createKey}`, {
		headers: { "Board-Worker-Generation": f.generation },
	})).status, 404);

	// Scoped cert and disallowed outside directory are both 403 on cwd create.
	assert.equal((await f.requestJson("scoped", "/v1/sessions", {
		method: "POST",
		headers: { "Idempotency-Key": crypto.randomUUID(), "Board-Worker-Generation": f.generation },
		body: { cwd: nonGitDir, prompt: "no access" },
	})).status, 403);
	assert.equal((await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: { "Idempotency-Key": crypto.randomUUID(), "Board-Worker-Generation": f.generation },
		body: { cwd: outsideDir, prompt: "outside" },
	})).status, 403);

	// 3) Explicit worktree: true on a Git repo under allowedRoots provisions a worktree with model/thinking.
	const wtCreate = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: { "Idempotency-Key": crypto.randomUUID(), "Board-Worker-Generation": f.generation },
		body: {
			cwd: f.unregisteredRepo,
			worktree: true,
			prompt: "run inside isolated worktree",
			model: "deepseek/deepseek-flash",
			thinkingLevel: "medium",
		},
	});
	assert.equal(wtCreate.status, 202, JSON.stringify(wtCreate.body));
	const wtSessionId = wtCreate.body.sessionId;
	assert.ok(f.apiStore.getCheckoutReservation(wtSessionId));
	const wtMeta = readMeta(f.boardRoot, wtSessionId);
	assert.equal(wtMeta.worktreeMode, "worktree");
	assert.equal(wtMeta.repoCwd, realpathSync(f.unregisteredRepo));
	assert.equal(wtMeta.defaultModel, "deepseek/deepseek-flash");
	assert.equal(wtMeta.defaultThinking, "medium");

	// worktree: true on a non-Git folder returns 400 invalid_repo_path.
	const nonGitWt = await f.requestJson("laptop", "/v1/sessions", {
		method: "POST",
		headers: { "Idempotency-Key": crypto.randomUUID(), "Board-Worker-Generation": f.generation },
		body: { cwd: nonGitDir, worktree: true, prompt: "not a repo" },
	});
	assert.equal(nonGitWt.status, 400);
	assert.equal(nonGitWt.body.code, "invalid_repo_path");

	// 4) isolated-worker strictly rejects host context, dir listing, and reservation-less create.
	const isoStore = openRequestStore(join(f.dir, "iso-346.sqlite"), { mode: "isolated-worker" });
	isoStore.setGeneration("iso-g1");
	const isoReceipts = openReceiptStore(join(f.dir, "iso-346-receipts.sqlite"));
	t.after(() => {
		isoReceipts.close();
		isoStore.close();
	});
	assert.throws(
		() => isoStore.admitOperation({
			generation: "iso-g1",
			principalId: "p1",
			requestId: crypto.randomUUID(),
			kind: "create",
			target: "repo-a",
			payload: { prompt: "x", cwd: nonGitDir },
			sessionId: crypto.randomUUID(),
			runId: crypto.randomUUID(),
			reservation: null,
			now: Date.now(),
		}),
		(err) => err?.code === "invalid_reservation",
	);
	const isoAdapter = createExecutorAdapter({
		root: f.boardRoot,
		service: f.service,
		receipts: isoReceipts,
		registry: f.registry,
		workerId: "iso-worker",
		executorStore: isoStore,
		generation: "iso-g1",
		mode: "isolated-worker",
	});
	await assert.rejects(() => isoAdapter.hostLaunchContext(), (err) => err?.status === 403 && err?.code === "forbidden");
	await assert.rejects(() => isoAdapter.listHostDirs({ prefix: "~" }), (err) => err?.status === 403 && err?.code === "forbidden");
	await assert.rejects(() => isoAdapter.resolveAllowedDir(nonGitDir), (err) => err?.status === 403 && err?.code === "forbidden");
});

test("Issue #349: same-basename host-unified remote cwds stay in separate groups, never collapse with local rows, and stay hidden from scoped SSE/API", async (t) => {
	const f = await createHostUnifiedFixture(t);
	const dirA = join(f.hostHomeDir, "workspace", "a", "jfox");
	const dirB = join(f.hostHomeDir, "workspace", "b", "jfox");
	mkdirSync(dirA, { recursive: true });
	mkdirSync(dirB, { recursive: true });
	const realA = realpathSync(dirA);
	const realB = realpathSync(dirB);
	const realHome = realpathSync(f.hostHomeDir);

	const metaReg = createView(f.boardRoot, {
		id: "view_reg_349",
		name: "Registered Task",
		cwd: f.repoA,
		repoCwd: f.repoA,
		repoRoot: f.repoA,
	});
	const metaA = createView(f.boardRoot, {
		id: "view_jfox_a",
		name: "JFox A",
		cwd: realA,
		repoCwd: realA,
		repoRoot: realA,
	});
	const metaB = createView(f.boardRoot, {
		id: "view_jfox_b",
		name: "JFox B",
		cwd: realB,
		repoCwd: realB,
		repoRoot: realB,
	});
	for (const meta of [metaReg, metaA, metaB]) {
		writeState(f.boardRoot, {
			version: 1,
			viewId: meta.id,
			currentRunId: null,
			semanticState: "idle",
			processState: "exited",
			summary: `Ready in ${meta.name}`,
			lastActivityAt: 10_000,
			updatedAt: 10_000,
			needsInput: false,
			hasError: false,
			latestAssistantPreview: `Answer ${meta.name}`,
			latestTool: null,
			question: null,
			pendingQuestions: [],
			error: null,
			lastVisitedAt: null,
		});
	}

	// Scoped cert SSE snapshot for registered workspace must NOT contain hostCwd or hostHomeDir.
	const scopedSse = await new Promise((resolve, reject) => {
		const req = https.get(new URL(`/v1/sessions/${metaReg.id}/events`, f.baseUrl), f.clientTls("scoped"), (res) => {
			let data = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				data += chunk;
				if (data.includes("\n\n")) {
					req.destroy();
					resolve({ status: res.statusCode, text: data });
				}
			});
		});
		req.on("error", reject);
	});
	assert.equal(scopedSse.status, 200);
	assert.equal(scopedSse.text.includes("hostCwd"), false);
	assert.equal(scopedSse.text.includes("hostHomeDir"), false);
	assert.equal(scopedSse.text.includes(f.repoA), false);

	// hostAccess client gets both same-basename dirs as distinct folder groups, and never collapses with a local row at the identical path.
	const backend = createRemoteBackend({
		baseUrl: f.baseUrl,
		certificate: f.certs.clients.laptop,
		ca: f.certs.tls.ca,
		cacheDir: join(f.dir, "laptop-349-cache"),
		workerIdFallback: f.workerId,
		remoteLabel: "poolab",
	});
	t.after(() => backend.close());
	await backend.refresh();

	const remoteRows = await waitFor(() => {
		const current = backend.rows();
		const a = current.find((r) => r.meta.id === metaA.id);
		const b = current.find((r) => r.meta.id === metaB.id);
		const reg = current.find((r) => r.meta.id === metaReg.id);
		return a && b && reg && !a.stale && !b.stale && !reg.stale ? current : null;
	}, "Issue #349 remote rows hydrated");

	const localSamePath = {
		meta: { id: "local_jfox_a", name: "Local JFox A", cwd: realA, repoCwd: realA, sessionFile: "", createdAt: 1 },
		state: { semanticState: "idle", summary: "Local idle", lastActivityAt: 10_000 },
		alive: false,
		hostAlive: false,
		hostActive: false,
		hostReady: false,
		host: null,
	};
	const grouped = groupRowsByFolder([localSamePath, ...remoteRows], Date.now());
	assert.equal(grouped.length, 1);
	const folders = grouped[0].folders;
	assert.equal(folders.length, 4, "local A, remote A, remote B, and registered Repo A must stay in 4 distinct folder groups");

	const localFolder = folders.find((folder) => !folder.isRemote);
	const remoteFolderA = folders.find((folder) => folder.isRemote && folder.remotePath === realA);
	const remoteFolderB = folders.find((folder) => folder.isRemote && folder.remotePath === realB);
	const remoteFolderReg = folders.find((folder) => folder.isRemote && folder.name === "Repo A");
	assert.ok(localFolder && remoteFolderA && remoteFolderB && remoteFolderReg);
	assert.notEqual(localFolder.key, remoteFolderA.key);
	assert.notEqual(remoteFolderA.key, remoteFolderB.key);
	assert.equal(remoteFolderA.name, "jfox");
	assert.equal(remoteFolderB.name, "jfox");
	assert.equal(remoteFolderA.remoteHomeDir, realHome);
	assert.equal(remoteFolderB.remoteHomeDir, realHome);
	assert.equal(remoteFolderReg.remotePath, f.repoA);

	// Free-text filter matches remote parent path segments cleanly.
	const filteredB = filterRows([localSamePath, ...remoteRows], "workspace/b");
	assert.deepEqual(filteredB.map((r) => r.meta.id), [metaB.id]);
});

test("Issue #370: host-unified hold/resume/complete works end-to-end with authz, busy guard, and isolated-worker rejection", async (t) => {
	const f = await createHostUnifiedFixture(t);
	const hostLocalCwd = join(f.dir, "host-local-proj");
	mkdirSync(hostLocalCwd, { recursive: true });

	const localMeta = createView(f.boardRoot, {
		id: "view_370_local",
		name: "Host Local Idle",
		cwd: hostLocalCwd,
		repoCwd: hostLocalCwd,
		repoRoot: hostLocalCwd,
	});
	const regMeta = createView(f.boardRoot, {
		id: "view_370_reg",
		name: "Repo A Idle",
		cwd: f.repoA,
		repoCwd: f.repoA,
		repoRoot: f.repoA,
	});
	const busyMeta = createView(f.boardRoot, {
		id: "view_370_busy",
		name: "Host Local Busy",
		cwd: hostLocalCwd,
		repoCwd: hostLocalCwd,
		repoRoot: hostLocalCwd,
	});
	const archivedMeta = createView(f.boardRoot, {
		id: "view_370_archived",
		name: "Archived View",
		cwd: f.repoA,
		repoCwd: f.repoA,
		repoRoot: f.repoA,
	});
	writeMeta(f.boardRoot, { ...archivedMeta, archived: true });

	for (const meta of [localMeta, regMeta]) {
		writeState(f.boardRoot, {
			version: 1,
			viewId: meta.id,
			currentRunId: null,
			semanticState: "idle",
			processState: "exited",
			summary: "Ready",
			lastActivityAt: 10_000,
			updatedAt: 10_000,
			latestAssistantPreview: "Ready",
			needsInput: false,
			hasError: false,
			question: null,
			pendingQuestions: [],
			error: null,
			lastVisitedAt: null,
		});
	}
	writeState(f.boardRoot, {
		version: 1,
		viewId: busyMeta.id,
		currentRunId: "run_busy_370",
		semanticState: "working",
		processState: "alive",
		summary: "Running",
		lastActivityAt: 10_000,
		updatedAt: 10_000,
		latestAssistantPreview: "Running",
		needsInput: false,
		hasError: false,
		question: null,
		pendingQuestions: [],
		error: null,
		lastVisitedAt: null,
	});

	const backend = createRemoteBackend({
		baseUrl: f.baseUrl,
		certificate: f.certs.clients.laptop,
		ca: f.certs.tls.ca,
		cacheDir: join(f.dir, "laptop-370-cache"),
		workerIdFallback: f.workerId,
		remoteLabel: "7700K",
	});
	t.after(() => backend.close());
	await backend.refresh();
	await waitFor(() => {
		const row = backend.rows().find((r) => r.meta.id === localMeta.id);
		return row && !row.stale ? row : null;
	}, "localMeta hydrated");

	// 1. laptop (hostAccess) holds, resumes, and marks done a host-local session end-to-end.
	assert.deepEqual(await backend.holdView(localMeta.id), { ok: true });
	assert.equal(backend.rows().find((r) => r.meta.id === localMeta.id)?.state?.semanticState, "holding");
	assert.equal(f.service.row(localMeta.id)?.state?.semanticState, "holding");

	assert.deepEqual(await backend.clearHoldView(localMeta.id), { ok: true });
	assert.equal(backend.rows().find((r) => r.meta.id === localMeta.id)?.state?.semanticState, "idle");
	assert.equal(f.service.row(localMeta.id)?.state?.semanticState, "idle");

	assert.deepEqual(await backend.markCompleted(localMeta.id), { ok: true });
	assert.equal(backend.rows().find((r) => r.meta.id === localMeta.id)?.state?.semanticState, "completed");
	assert.equal(f.service.row(localMeta.id)?.state?.semanticState, "completed");

	// 2. Busy session rejects hold and complete with 409 session_busy and friendly client notice.
	const busyHold = await backend.holdView(busyMeta.id);
	assert.equal(busyHold.ok, false);
	assert.match(busyHold.error, /Wait for the active run to finish before placing on hold/);
	const busyDone = await backend.markCompleted(busyMeta.id);
	assert.equal(busyDone.ok, false);
	assert.match(busyDone.error, /Wait for the active run to finish before marking done/);

	// 2b. Per-session remote-queue lock contention returns 409 session_busy (never silent 200 ok).
	const heldLock = tryAcquireOwnedViewLock(f.boardRoot, localMeta.id, "remote-queue", { identity: currentProcessIdentity() });
	assert.equal(heldLock.acquired, true, "fixture must acquire remote-queue lease");
	try {
		const contendedHttp = await f.requestJson("laptop", `/v1/sessions/${localMeta.id}/state`, { method: "POST", body: { action: "hold" } });
		assert.equal(contendedHttp.status, 409);
		assert.equal(contendedHttp.body.code, "session_busy");
		const contendedClient = await backend.holdView(localMeta.id);
		assert.equal(contendedClient.ok, false);
		assert.match(contendedClient.error, /Wait for the active run to finish before placing on hold/);
		assert.equal(f.service.row(localMeta.id)?.state?.semanticState, "completed", "contended hold must not mutate session state");
	} finally {
		heldLock.lease.release();
	}
	assert.deepEqual(await backend.holdView(localMeta.id), { ok: true });
	assert.equal(f.service.row(localMeta.id)?.state?.semanticState, "holding");

	// 3. Scoped client can hold its authorized workspace session, receives NO hostCwd/hostHomeDir, and gets 403 on host-local.
	const scopedHold = await f.requestJson("scoped", `/v1/sessions/${regMeta.id}/state`, { method: "POST", body: { action: "hold" } });
	assert.equal(scopedHold.status, 200);
	assert.equal(scopedHold.body.ok, true);
	assert.equal(scopedHold.body.state, "holding");
	assert.equal(Object.hasOwn(scopedHold.body.snapshot ?? {}, "hostCwd"), false, "scoped response must strip hostCwd");
	assert.equal(Object.hasOwn(scopedHold.body.snapshot ?? {}, "hostHomeDir"), false, "scoped response must strip hostHomeDir");
	assert.equal(f.service.row(regMeta.id)?.state?.semanticState, "holding");

	const scopedForbidden = await f.requestJson("scoped", `/v1/sessions/${localMeta.id}/state`, { method: "POST", body: { action: "hold" } });
	assert.equal(scopedForbidden.status, 403);

	const outsiderForbidden = await f.requestJson("outsider", `/v1/sessions/${regMeta.id}/state`, { method: "POST", body: { action: "resume" } });
	assert.equal(outsiderForbidden.status, 403);

	const archivedForbidden = await f.requestJson("laptop", `/v1/sessions/${archivedMeta.id}/state`, { method: "POST", body: { action: "hold" } });
	assert.equal(archivedForbidden.status, 403);

	// 4. isolated-worker rejects setSessionState at API (501) and at executor handoff socket (403).
	const isoDir = mkdtempSync(join(tmpdir(), "ab-iso-370-"));
	t.after(() => rmSync(isoDir, { recursive: true, force: true }));
	const isoGen = "gen-iso-370";
	const isoExecDb = join(isoDir, "exec.sqlite");
	const isoExecStore = openRequestStore(isoExecDb, { mode: "isolated-worker" });
	isoExecStore.setGeneration(isoGen);
	const isoReceipts = openReceiptStore(isoExecDb);
	const isoAdapter = createExecutorAdapter({
		root: isoDir,
		service: f.service,
		receipts: isoReceipts,
		registry: f.registry,
		workerId: "iso-worker",
		executorStore: isoExecStore,
		generation: isoGen,
		mode: "isolated-worker",
	});
	const isoSock = join(isoDir, "iso.sock");
	const isoHandoff = createExecutorHandoff({ executor: isoAdapter, generation: isoGen, workerId: "iso-worker", mode: "isolated-worker" });
	await new Promise((resolve, reject) => { isoHandoff.server.once("error", reject); isoHandoff.server.listen(isoSock, resolve); });
	chmodSync(isoSock, 0o600);
	const isoClient = createExecutorClient({ path: isoSock, generation: isoGen, workerId: "iso-worker" });
	const isoApiStore = openRequestStore(join(isoDir, "api.sqlite"), { mode: "isolated-worker" });
	isoApiStore.setGeneration(isoGen);
	const isoAuthorizer = createAuthorizer({ store: isoApiStore });
	isoAuthorizer.grant({ certificateFingerprint: f.certs.clients.scoped.fingerprint, principalId: "scoped", workspaceIds: ["repo-a"], hostAccess: false });
	const isoApi = runRemoteApi({
		root: isoDir,
		workerId: "iso-worker",
		registry: f.registry,
		tls: f.certs.tls,
		generation: isoGen,
		store: isoApiStore,
		executor: isoClient,
		authorizer: isoAuthorizer,
		mode: "isolated-worker",
	});
	await isoApi.recoveryReady;
	await new Promise((resolve, reject) => { isoApi.server.once("error", reject); isoApi.server.listen(0, "127.0.0.1", resolve); });
	t.after(async () => {
		await isoApi.close();
		isoClient.close();
		await isoHandoff.close();
		isoReceipts.close();
		isoExecStore.close();
		isoApiStore.close();
	});
	const isoBaseUrl = `https://127.0.0.1:${isoApi.server.address().port}`;
	const isoHttp = await new Promise((resolve, reject) => {
		const payload = JSON.stringify({ action: "hold" });
		const req = https.request(new URL(`/v1/sessions/${regMeta.id}/state`, isoBaseUrl), {
			...f.clientTls("scoped"),
			method: "POST",
			headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
		}, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
		});
		req.on("error", reject);
		req.end(payload);
	});
	assert.equal(isoHttp.status, 501);
	assert.equal(isoHttp.body.code, "unsupported_operation");
	await assert.rejects(() => isoClient.setSessionState(regMeta.id, "hold"), (err) => err?.status === 403 && err?.code === "forbidden");

	// 5. Pure helper mapServiceStateError covers busy, unknown, and generic failures.
	assert.equal(mapServiceStateError({ ok: false, error: "Wait for the active run to finish before placing on hold" }).status, 409);
	assert.equal(mapServiceStateError({ ok: false, error: "Unknown session" }).status, 404);
	assert.equal(mapServiceStateError({ ok: false, error: "coordinator_timeout" }).status, 503);
});
