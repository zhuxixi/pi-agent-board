import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { hostedControlEndpoint, screenLogPath } from "../src/core/paths.mjs";
import { captureStartToken } from "../src/core/pid.mjs";
import { readHost, readMeta } from "../src/core/store.mjs";
import { createExecutorClient } from "../src/remote/executor-handoff.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { completion, promptToComplete, promptToStop, startLoopbackProvider } from "../test-support/remote-loopback-provider.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const loadJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const piPackage = "@earendil-works/pi-coding-agent";

test("A10: installed executor and real Pi obey readiness, run identity, continuation and settlement", {
	skip: process.env.PI_BOARD_REMOTE_REAL_PI !== "1" && "manual pilot deployment gate",
	timeout: 55_000,
}, async (t) => {
	assert.equal(process.platform, "linux", "A10 requires Linux systemd socket activation and node-pty");
	assert.ok(process.env.PI_BOARD_REMOTE_BUNDLE_DIR, "set PI_BOARD_REMOTE_BUNDLE_DIR to the installed release");
	const bundle = realpathSync(process.env.PI_BOARD_REMOTE_BUNDLE_DIR);
	const manifest = loadJson(join(bundle, "manifest.json"));
	const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
	assert.equal(manifest.version, 1);
	assert.equal(manifest.boardRevision, revision, "use the test checkout matching the bundle revision");
	const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--",
		"test/remote-hosted-control.real.test.mjs", "test-support/remote-loopback-provider.mjs", "src"], {
		cwd: repo, encoding: "utf8",
	}).trim();
	assert.equal(dirty, "", "use the checked-in test and fixture at the bundle revision");
	assert.equal(manifest.nodeVersion, "22.23.4");
	assert.equal(manifest.platform, process.platform);
	assert.equal(manifest.arch, process.arch);
	assert.deepEqual(manifest.pi, { package: piPackage, version: "1.8.0", entryPoint: `node_modules/${piPackage}/dist/bundle/cli.js` });
	assert.equal(manifest.nodeEntryPoint, "bin/node");
	assert.equal(manifest.entryPoints.executor, "runner/remote-executor.mjs");
	assert.equal(manifest.extension, "src/index.ts");
	const installedNode = join(bundle, "bin/node");
	const installedPi = join(bundle, "bin/pi");
	for (const file of [manifest.pi.entryPoint, manifest.entryPoints.executor, manifest.extension, "runner/pty-runner.mjs"]) {
		assert.ok(lstatSync(join(bundle, file)).isFile(), `missing installed ${file}`);
	}
	assert.equal(loadJson(join(bundle, "node_modules", piPackage, "package.json")).version, "1.8.0");
	assert.equal(loadJson(join(bundle, "node_modules/node-pty/package.json")).version, manifest.nodePtyVersion);
	assert.equal(execFileSync(installedNode, ["--version"], { encoding: "utf8" }).trim(), "v22.23.4");

	const provider = await startLoopbackProvider(t);
	const dir = mkdtempSync(join(tmpdir(), "ab-a10-"));
	const boardRoot = join(dir, "b");
	const baseCheckout = join(dir, "repo");
	const agentDir = join(dir, "pi");
	const generation = "real-pi-a10";
	const sessionId = randomUUID();
	const executorSocketPath = join(dir, "executor.sock");
	const worktreePath = join(boardRoot, "remote-worktrees", "a10", sessionId);
	const client = createExecutorClient({ path: executorSocketPath, generation, callTimeoutMs: 20_000 });
	let child;
	let childExited;
	let hosted;
	let output = "";
	t.after(async () => {
		client.close();
		const latest = readHost(boardRoot, sessionId);
		const owned = [latest, hosted].flatMap((host) => [host?.runnerIdentity, host?.childIdentity]).filter((id) => id?.startToken);
		try {
			if (child?.pid && child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM");
				const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
				try { await childExited; } finally { clearTimeout(timer); }
			}
		} finally {
			for (const { pid, startToken } of owned) {
				if (captureStartToken(pid) === startToken) {
					try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
				}
			}
			// The runner owns shutdown. Reap any process still carrying the same token.
			for (let i = 0; i < 120 && owned.some(({ pid, startToken }) => captureStartToken(pid) === startToken); i++) await sleep(25);
			for (const { pid, startToken } of owned) {
				if (captureStartToken(pid) === startToken) {
					try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
				}
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const fixtureExtension = fileURLToPath(new URL("../test-support/remote-loopback-provider.mjs", import.meta.url));
	const checkpoint = join(dir, "checkpoint.jsonl");
	const release = join(dir, "release");
	const shippedSettings = loadJson(join(bundle, "deploy/pi-settings.json"));
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ ...shippedSettings,
		extensions: [fixtureExtension, join(bundle, manifest.extension), ...shippedSettings.extensions.filter((entry) => entry.startsWith("-builtin:"))],
		defaultTools: [], defaultProvider: "loopback-a10", defaultModel: "a10", enabledModels: ["loopback-a10/a10"], defaultThinkingLevel: "off",
		cacheWarming: "off", retry: { enabled: true, maxRetries: 1, baseDelayMs: 50, provider: { maxRetries: 0 } },
	}));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { "loopback-a10": {
		baseUrl: provider.baseUrl, api: "openai-completions", apiKey: "a10-fixture-only",
		models: [{ id: "a10", name: "A10", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 256 }],
	} } }));
	const env = {
		// Intentionally empty of ambient auth, cloud configuration, and proxies.
		PATH: `${join(bundle, "bin")}:/usr/bin:/bin`, HOME: dir, TERM: "xterm-256color", LANG: "C.UTF-8",
		PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", GIT_CONFIG_NOSYSTEM: "1",
		A10_CHECKPOINT: checkpoint, A10_RELEASE: release,
	};
	assert.equal(execFileSync(installedPi, ["--version"], { env, encoding: "utf8", timeout: 5000 }).trim(), "1.8.0");
	mkdirSync(baseCheckout);
	for (const args of [["init", "-b", "main"], ["-c", "user.name=A10", "-c", "user.email=a10@example.invalid", "commit", "--allow-empty", "-m", "A10 base"]]) {
		execFileSync("git", args, { cwd: baseCheckout, env, stdio: "ignore" });
	}
	const config = {
		generation, boardRoot, executorSocketPath, executorDatabasePath: join(dir, "execution.sqlite"), apiDatabasePath: join(dir, "unused-api.sqlite"),
		piCommand: installedPi, api: { host: "127.0.0.1", port: 0 }, grants: [],
		tls: { caPath: join(dir, "unused-ca"), certPath: join(dir, "unused-cert"), keyPath: join(dir, "unused-key") },
		workspaces: [{ id: "a10", baseCheckout, defaultBranch: "main", maxWriters: 1 }],
	};
	env.AGENT_BOARD_REMOTE_WORKER_CONFIG = JSON.stringify(config);
	child = spawn("systemd-socket-activate", [
		...Object.keys(env).flatMap((key) => ["-E", key]), "-l", executorSocketPath, installedNode, join(bundle, manifest.entryPoints.executor),
	], { env, stdio: ["ignore", "pipe", "pipe"] });
	childExited = once(child, "exit");
	void childExited.catch(() => {});
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => { output += text; });
	await waitFor(() => existsSync(executorSocketPath) && output.includes("Listening on"), "socket activation");
	chmodSync(executorSocketPath, 0o600);
	assert.equal(await client.checkGeneration(), generation);
	const listener = readlinkSync(`/proc/${child.pid}/fd/3`);
	assert.match(listener, /^socket:/);

	const operation = (kind, payload, runId = randomUUID(), preparedTarget) => ({
		generation, principalId: "a10", requestId: randomUUID(), sessionId, target: kind === "create" ? "a10" : sessionId,
		kind, runId, state: "queued", payload, preparedTarget, now: Date.now(),
	});
	const first = operation("create", { prompt: promptToStop });
	first.reservation = { requestId: first.requestId, sessionId, runId: first.runId, workspaceId: "a10", worktreePath };
	let dispatched = false;
	const launching = client.enqueueOperation(first).finally(() => { dispatched = true; });
	void launching.catch(() => {});
	await Promise.race([
		waitFor(() => existsSync(checkpoint) && readHost(boardRoot, sessionId)?.state === "alive", "Pi readiness checkpoint"),
		launching.then(() => assert.fail("reserved launch returned before checkpoint release")),
	]);
	hosted = readHost(boardRoot, sessionId);
	const boot = JSON.parse(readFileSync(checkpoint, "utf8").trim());
	assert.deepEqual(boot, { pid: hosted.childPid, cwd: worktreePath, tty: true });
	assert.equal(readMeta(boardRoot, sessionId).cwd, worktreePath);
	const hostedSocket = hostedControlEndpoint(boardRoot, sessionId, hosted.instanceId);
	assert.notEqual(hostedSocket, executorSocketPath);
	for (const pid of [hosted.runnerPid, hosted.childPid]) {
		const fds = `/proc/${pid}/fd`;
		const targets = readdirSync(fds).map((fd) => {
			try { return readlinkSync(join(fds, fd)); } catch (error) { if (error.code !== "ENOENT") throw error; }
		});
		assert.ok(!targets.includes(listener), `executor listener inherited by ${pid}`);
	}
	const queue = async () => (await client.getSessionSnapshot(sessionId)).snapshot.queue;
	for (let check = 0; check < 4; check++) {
		assert.equal(existsSync(hostedSocket), false, "Board control listener opened while checkpoint held");
		assert.equal(dispatched, false);
		assert.deepEqual(provider.requests, []);
		assert.equal((await queue()).entries.find(({ runId }) => runId === first.runId).state, "queued");
		await sleep(100);
	}
	writeFileSync(release, "release\n");
	await launching;
	await waitFor(() => provider.requests.length === 2, "automatic provider retry");
	assert.ok(lstatSync(hostedSocket).isSocket());
	const recoveredQueue = async () => { await client.recoverOperations({ operations: [first] }); return queue(); };
	const executionStore = openRequestStore(config.executorDatabasePath);
	t.after(() => executionStore.close());
	const observations = (run) => executionStore.listHostedObservations(generation, sessionId).filter(({ runId }) => runId === run.runId);
	const retried = await recoveredQueue();
	const firstEvents = observations(first);
	assert.ok(firstEvents.every(({ hostInstanceId }) => hostInstanceId === hosted.instanceId));
	assert.deepEqual(firstEvents.find(({ kind }) => kind === "submitted")?.payload, { operationId: first.requestId });
	const sequence = firstEvents.map(({ kind }) => kind);
	const firstEnd = sequence.indexOf("agent_end");
	assert.ok(firstEnd >= 0 && sequence.indexOf("agent_start", firstEnd) > firstEnd, JSON.stringify(sequence));
	assert.equal(sequence.filter((kind) => kind === "input").length, 1);
	assert.equal(firstEvents.find(({ kind }) => kind === "before_agent_start")?.payload.prompt, promptToStop);
	assert.equal(retried.entries.find(({ requestId }) => requestId === first.requestId).state, "submitted");
	assert.ok(!sequence.includes("agent_settled"));
	await assert.rejects(client.prepareOperation(operation("stop", { runId: randomUUID() })), { code: "stale_run" });
	assert.equal(provider.requests[1].closed, false);
	const preparedStop = await client.prepareOperation(operation("stop", { runId: first.runId }));
	assert.deepEqual(preparedStop.target, { runId: first.runId, hostInstanceId: hosted.instanceId });
	const stop = operation("stop", { runId: first.runId }, preparedStop.runId, preparedStop.target);
	await client.enqueueOperation(stop);
	await waitFor(async () => provider.requests[1].closed && await settled(first, true), "targeted abort and settlement");
	assert.equal((await queue()).entries.find(({ requestId }) => requestId === stop.requestId).code, "abort_requested");

	const payload = { prompt: promptToComplete };
	const preparedNext = await client.prepareOperation(operation("follow_up", payload));
	const next = operation("follow_up", payload, preparedNext.runId, preparedNext.target);
	assert.notEqual(next.runId, first.runId);
	await client.enqueueOperation(next);
	await waitFor(() => settled(next, false), "natural settlement");
	const final = await queue();
	assert.deepEqual(provider.requests.map(({ prompt }) => prompt), [promptToStop, promptToStop, promptToComplete]);
	assert.equal(observations(next).find(({ kind }) => kind === "before_agent_start")?.payload.prompt, promptToComplete);
	assert.equal((await client.getSessionSnapshot(sessionId)).snapshot.latestAssistantPreview, completion);
	assert.equal(final.hostInstanceId, hosted.instanceId);
	t.diagnostic(`Board ${revision}, Node ${manifest.nodeVersion}, Pi ${manifest.pi.version}, node-pty ${manifest.nodePtyVersion}, session ${sessionId}, host ${hosted.instanceId}, runs ${first.runId} ${next.runId}`);

	async function settled(run, aborted) {
		const snapshot = await recoveredQueue();
		const match = observations(run).find(({ kind }) => kind === "agent_settled");
		if (!match) return false;
		assert.equal(match.hostInstanceId, hosted.instanceId);
		assert.equal(match.payload.aborted, aborted);
		assert.equal(snapshot.entries.find(({ requestId }) => requestId === run.requestId).state, "settled");
		return true;
	}

	async function waitFor(check, label) {
		const deadline = Date.now() + 10_000;
		do {
			const value = await check();
			if (value) return value;
			if (child?.exitCode != null || child?.signalCode != null) break;
			await sleep(25);
		} while (Date.now() < deadline);
		const screen = screenLogPath(boardRoot, sessionId);
		assert.fail(`${label} not observed. Executor: ${output}\nHost: ${JSON.stringify(readHost(boardRoot, sessionId))}\nPTY: ${existsSync(screen) ? readFileSync(screen, "utf8").slice(-4000) : "no screen log"}`);
	}
});
