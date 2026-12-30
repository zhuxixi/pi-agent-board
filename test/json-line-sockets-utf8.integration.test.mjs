/**
 * Real-socket integration tests for stateful UTF-8 JSON-line decoding across
 * every socket family (issue #322):
 * 1. host-probe (probeHost)
 * 2. coordinator-client (probeCoordinator + sendStateCommand)
 * 3. service (sendHostInput legacy + sendHostInputStaged + reconcileQueryCommand)
 * 4. hosted-frame-witness (createHostedFrameWitnessSupervisor)
 * 5. real state-coordinator process receiving split multibyte commands
 * 6. real pty-runner process receiving split multibyte input over its control socket
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { atomicWriteJson } from "../src/core/atomic.mjs";
import { ensureCoordinator, sendStateCommand } from "../src/core/coordinator-client.mjs";
import { COORDINATOR_PROTOCOL_VERSION } from "../src/core/coordinator-protocol.mjs";
import { probeHost } from "../src/core/host-probe.mjs";
import { createHostedFrameWitnessSupervisor } from "../src/core/hosted-frame-witness.mjs";
import { attachUtf8LineReader } from "../src/core/json-line-reader.mjs";
import * as P from "../src/core/paths.mjs";
import { createView, readHost, readState } from "../src/core/store.mjs";
import { sendHostInput } from "../src/runtime/service.mjs";

const COORDINATOR_SCRIPT = fileURLToPath(new URL("../runner/state-coordinator.mjs", import.meta.url));
const PTY_RUNNER_SCRIPT = fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url));
const FAKE_PTY_PI_SCRIPT = fileURLToPath(new URL("../test-support/fake-pty-pi.mjs", import.meta.url));

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Write a JSON line to a real socket split right inside the first multibyte
 * occurrence of `needleChar`, pausing between writes so the peer observes
 * separate `data` events (which previously turned the split char into U+FFFD).
 */
async function writeSplitInsideChar(socket, msg, needleChar) {
	socket.setNoDelay?.(true);
	const raw = Buffer.from(`${JSON.stringify(msg)}\n`, "utf8");
	const needle = Buffer.from(needleChar, "utf8");
	const idx = raw.indexOf(needle);
	assert.ok(idx >= 0 && needle.length >= 2, `needle ${needleChar} must be multibyte and present`);
	const splitAt = idx + 1; // cut inside the multibyte UTF-8 sequence
	socket.write(raw.subarray(0, splitAt));
	await delay(20);
	socket.write(raw.subarray(splitAt));
}

async function listenLoopback(onConnection) {
	const server = createServer(onConnection);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	return {
		port,
		connect: () => createConnection({ host: "127.0.0.1", port }),
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

async function waitFor(predicate, timeoutMs = 10000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return;
		await delay(25);
	}
	throw new Error("timed out waiting for condition");
}

async function waitForExit(child, timeoutMs = 8000) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	await Promise.race([once(child, "exit"), delay(timeoutMs)]);
}

test("host-probe decodes hello reply split inside multibyte UTF-8 over a real socket", async () => {
	const instanceId = "inst-中文实例🚀";
	const srv = await listenLoopback((socket) => {
		attachUtf8LineReader(socket, async (line) => {
			if (!line.trim()) return;
			await writeSplitInsideChar(
				socket,
				{
					type: "hello",
					status: { viewId: "v-utf8", instanceId, state: "alive", readyAt: Date.now(), title: "中文标题" },
				},
				"中",
			);
		});
	});
	try {
		const res = await probeHost("loopback", {
			timeoutMs: 3000,
			expectedViewId: "v-utf8",
			expectedInstanceId: instanceId,
			connect: srv.connect,
		});
		assert.equal(res.ready, true);
		assert.equal(res.classification, "ready");
		assert.equal(res.instanceId, instanceId);
		assert.ok(!String(res.instanceId).includes("\uFFFD"));
	} finally {
		await srv.close();
	}
});

test("coordinator-client decodes pong and state_command_result split inside multibyte UTF-8 over a real socket", async () => {
	const instanceId = "coord-协调器✨";
	const reason = "拒绝原因：中文冲突🚫";
	const srv = await listenLoopback((socket) => {
		attachUtf8LineReader(socket, async (line) => {
			if (!line.trim()) return;
			const msg = JSON.parse(line);
			if (msg.type === "ping") {
				await writeSplitInsideChar(
					socket,
					{ type: "pong", instanceId, protocolVersion: COORDINATOR_PROTOCOL_VERSION },
					"协",
				);
			} else if (msg.type === "state_command") {
				await writeSplitInsideChar(
					socket,
					{
						type: "state_command_result",
						commandId: msg.commandId,
						status: "rejected",
						reason,
						materializedRevision: 7,
					},
					"冲",
				);
			}
		});
	});
	try {
		const root = mkdtempSync(join(tmpdir(), "agentview-utf8-cc-"));
		try {
			const ensured = await ensureCoordinator(root, { probeTimeoutMs: 3000, connect: srv.connect });
			assert.equal(ensured.ok, true);
			assert.equal(ensured.instanceId, instanceId);

			const res = await sendStateCommand(
				root,
				{ kind: "patch_fields", viewId: "v1", commandId: "cmd-1", patch: { summary: "ok" } },
				{
					timeoutMs: 3000,
					socketPath: "loopback",
					connect: srv.connect,
					ensure: async () => ({ ok: true, endpoint: "loopback", instanceId }),
				},
			);
			assert.equal(res.status, "rejected");
			assert.equal(res.reason, reason);
			assert.equal(res.materializedRevision, 7);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	} finally {
		await srv.close();
	}
});

test("service sendHostInput (legacy + staged + reconcile) decodes replies split inside multibyte UTF-8 over a real socket", async () => {
	const errorCode = "中文错误码⚠️";
	const srvLegacy = await listenLoopback((socket) => {
		attachUtf8LineReader(socket, async (line) => {
			if (!line.trim()) return;
			const msg = JSON.parse(line);
			if (msg.type === "input") {
				await writeSplitInsideChar(socket, { type: "error", code: errorCode, requestId: msg.requestId }, "错");
			}
		});
	});
	let stagedConn = 0;
	const srvStaged = await listenLoopback((socket) => {
		stagedConn += 1;
		const isFirst = stagedConn === 1;
		if (isFirst) void writeSplitInsideChar(socket, { type: "hello", generation: "gen-世代🎯" }, "世");
		attachUtf8LineReader(socket, async (line) => {
			if (!line.trim()) return;
			const msg = JSON.parse(line);
			if (msg.type === "input") {
				await writeSplitInsideChar(socket, { type: "error", code: "command_failed", commandId: msg.commandId }, "中");
			} else if (msg.type === "reconcile") {
				await writeSplitInsideChar(
					socket,
					{ type: "reconcile_result", unresolved: [{ commandId: "cmd-中文🚀" }] },
					"中",
				);
			}
		});
	});
	try {
		const legacyRes = await sendHostInput("loopback", "你好", {
			requestId: "req-1",
			timeoutMs: 3000,
			connect: srvLegacy.connect,
		});
		assert.equal(legacyRes.ok, false);
		assert.equal(legacyRes.error, errorCode);

		const stagedRes = await sendHostInput("loopback", "你好", {
			viewId: "v1",
			instanceId: "inst-1",
			commandId: "cmd-中文🚀",
			timeoutMs: 3000,
			connect: srvStaged.connect,
		});
		assert.equal(stagedRes.ok, false);
		assert.equal(stagedRes.ambiguous, true);
		assert.equal(stagedRes.error, "accepted_unknown");
	} finally {
		await srvLegacy.close();
		await srvStaged.close();
	}
});

test("hosted-frame-witness decodes enable and intent frames split inside multibyte UTF-8 over a real socket", async () => {
	const receivedEnable = [];
	const receivedIntents = [];
	const srv = await listenLoopback((socket) => {
		attachUtf8LineReader(socket, async (line) => {
			if (!line.trim()) return;
			await writeSplitInsideChar(
				socket,
				{ type: "frame_witness_enable", protocol: 1, token: "tok-令牌🔐", instanceId: "gen-1", sessionEpoch: 1 },
				"令",
			);
			await delay(10);
			await writeSplitInsideChar(
				socket,
				{ type: "frame_witness_intent", requestId: "req-意图🎯", geometryRevision: 2, cols: 80, rows: 24 },
				"意",
			);
		});
	});
	let sup;
	try {
		sup = createHostedFrameWitnessSupervisor({
			connect: srv.connect,
			sessionEpoch: 1,
			ui: /** @type {any} */ ({}),
			createReporter: ({ send }) => ({
				state: "active",
				announce: () => send({ type: "hello", clientId: "frame-reporter", frameWitness: { protocol: 1, sessionEpoch: 1 } }),
				handleMessage: (msg) => {
					receivedEnable.push(msg);
					return { status: "enabled" };
				},
				install: () => true,
				applyIntent: (msg) => {
					receivedIntents.push(msg);
				},
				dispose: () => {},
			}),
		});
		sup.start();
		await waitFor(() => receivedEnable.length === 1 && receivedIntents.length === 1, 5000);
		assert.equal(receivedEnable[0].token, "tok-令牌🔐");
		assert.equal(receivedIntents[0].requestId, "req-意图🎯");
	} finally {
		sup?.stop("test-done");
		await srv.close();
	}
});

test("real state-coordinator process decodes a state_command split inside CJK/emoji over its socket", async () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-utf8-coord-"));
	let coordinator;
	try {
		createView(root, { id: "v1", name: "utf8", cwd: root });
		coordinator = spawn(process.execPath, [COORDINATOR_SCRIPT, root], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, AGENT_BOARD_COORDINATOR: "on" },
		});
		const endpoint = P.coordinatorEndpointPathFor(process.platform, root);

		// Wait until coordinator accepts connections
		let socket = null;
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline) {
			const candidate = createConnection(endpoint);
			const ok = await new Promise((resolve) => {
				candidate.once("connect", () => resolve(true));
				candidate.once("error", () => {
					candidate.destroy();
					resolve(false);
				});
			});
			if (ok) {
				socket = candidate;
				break;
			}
			await delay(50);
		}
		assert.ok(socket, "coordinator socket must accept connections");

		const replies = [];
		attachUtf8LineReader(socket, (line) => {
			if (line.trim()) replies.push(JSON.parse(line));
		});

		const expectedSummary = "实时状态：中文分片🚀完成";
		await writeSplitInsideChar(
			socket,
			{
				type: "state_command",
				commandId: "cmd-utf8-coord-1",
				source: "service",
				kind: "patch_fields",
				viewId: "v1",
				payload: { state: { summary: expectedSummary } },
			},
			"片",
		);
		await waitFor(() => replies.some((m) => m.type === "state_command_result" && m.commandId === "cmd-utf8-coord-1"), 5000);
		socket.destroy();

		const result = replies.find((m) => m.commandId === "cmd-utf8-coord-1");
		assert.equal(result.status, "applied");
		const state = readState(root, "v1");
		assert.equal(state?.summary, expectedSummary);
		assert.ok(!String(state?.summary).includes("\uFFFD"));
	} finally {
		if (coordinator && coordinator.exitCode === null) {
			coordinator.kill("SIGTERM");
			await waitForExit(coordinator);
		}
		rmSync(root, { recursive: true, force: true });
	}
});

test("real pty-runner process decodes an input frame split inside CJK/emoji over its control socket", async () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-utf8-pty-"));
	let runner;
	try {
		const meta = createView(root, { id: "v1", name: "utf8-pty", cwd: root });
		const configPath = P.hostConfigPath(root, "v1");
		atomicWriteJson(configPath, {
			root,
			viewId: "v1",
			sessionFile: meta.sessionFile,
			cwd: root,
			initialPrompt: null,
			piCommand: process.execPath,
			piArgsPrefix: [FAKE_PTY_PI_SCRIPT],
			model: null,
			tools: null,
			env: {
				AGENT_BOARD_ALLOW_PIPE_FALLBACK: "1",
				AGENT_BOARD_COORDINATOR: "off",
			},
			cols: 80,
			rows: 24,
		});
		runner = spawn(process.execPath, [PTY_RUNNER_SCRIPT, configPath], {
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				AGENT_BOARD_ALLOW_PIPE_FALLBACK: "1",
				AGENT_BOARD_COORDINATOR: "off",
			},
		});
		await waitFor(() => {
			const h = readHost(root, "v1");
			return Boolean(h && h.state === "alive" && h.socketPath && h.childPid);
		}, 10000);

		const socket = createConnection(P.controlSocketPath(root, "v1"));
		await once(socket, "connect");
		const messages = [];
		attachUtf8LineReader(socket, (line) => {
			if (line.trim()) messages.push(JSON.parse(line));
		});
		socket.write(`${JSON.stringify({ type: "hello" })}\n`);
		await waitFor(() => {
			try {
				return readFileSync(P.screenLogPath(root, "v1"), "utf8").includes("fake pi ready");
			} catch {
				return false;
			}
		}, 10000);
		const expectedInput = "中文控制输入🎉测试\r";
		await writeSplitInsideChar(
			socket,
			{ type: "input", data: expectedInput },
			"控",
		);
		await waitFor(() => {
			const output = messages.filter((m) => m.type === "output").map((m) => m.data).join("");
			return output.includes("echo:中文控制输入🎉测试");
		}, 5000);
		socket.destroy();

		const output = messages.filter((m) => m.type === "output").map((m) => m.data).join("");
		assert.ok(output.includes("echo:中文控制输入🎉测试"), `unexpected echoed output: ${JSON.stringify(output)}`);
		assert.ok(!output.includes("\uFFFD"), "echoed output must not contain U+FFFD");
	} finally {
		if (runner && runner.exitCode === null) {
			runner.kill("SIGTERM");
			await waitForExit(runner);
		}
		try {
			const pid = readHost(root, "v1")?.childPid;
			if (pid) process.kill(pid, "SIGKILL");
		} catch {}
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
