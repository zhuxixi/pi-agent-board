/**
 * Real-socket regression tests for issue #322 (A2):
 * Exercises every client-side JSON-line socket family over real OS sockets with
 * deterministic mid-multibyte splits gated on client `socket.bytesRead`, so
 * `head` and `tail` are guaranteed to arrive in two separate `data` events.
 */
import assert from "node:assert/strict";
import { createConnection, createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { probeHost } from "../src/core/host-probe.mjs";
import { ensureCoordinator, sendStateCommand } from "../src/core/coordinator-client.mjs";
import { COORDINATOR_PROTOCOL_VERSION } from "../src/core/coordinator-protocol.mjs";
import { createHostedFrameWitnessSupervisor } from "../src/core/hosted-frame-witness.mjs";
import { sendHostInput } from "../src/runtime/service.mjs";

const REPLACEMENT = "\uFFFD";

/**
 * Split a UTF-8 JSON line inside the first occurrence of `char`.
 * @param {string} line
 * @param {string} char
 * @param {number} [afterBytes]
 */
function splitInsideChar(line, char, afterBytes = 1) {
	const bytes = Buffer.from(line, "utf8");
	const charBytes = Buffer.from(char, "utf8");
	const idx = bytes.indexOf(charBytes);
	assert.ok(idx >= 0, `char ${JSON.stringify(char)} missing from ${line}`);
	assert.ok(afterBytes >= 1 && afterBytes < charBytes.length);
	const cut = idx + afterBytes;
	return { head: bytes.subarray(0, cut), tail: bytes.subarray(cut) };
}

/**
 * Create a deterministic connect wrapper + read gate over real `net.createConnection`.
 * Each connection gets a gate that resolves via `setImmediate` once the client
 * socket has delivered at least `targetBytes` through its `data` listeners.
 */
function createDeterministicSplitGate() {
	/** @type {Array<{ bytesRead: number, waiters: Array<{ target: number, resolve: () => void }> }>} */
	const connections = [];

	function connect(target) {
		const socket = createConnection(target);
		const record = { bytesRead: 0, waiters: [] };
		connections.push(record);
		socket.on("data", () => {
			record.bytesRead = socket.bytesRead;
			setImmediate(() => {
				for (let i = record.waiters.length - 1; i >= 0; i -= 1) {
					if (record.bytesRead >= record.waiters[i].target) {
						const [w] = record.waiters.splice(i, 1);
						w.resolve();
					}
				}
			});
		});
		return socket;
	}

	function waitForClientBytes(connIndex, targetBytes, timeoutMs = 3000) {
		return new Promise((resolve, reject) => {
			const start = Date.now();
			const check = () => {
				const rec = connections[connIndex];
				if (rec) {
					if (rec.bytesRead >= targetBytes) {
						setImmediate(resolve);
						return;
					}
					const timer = setTimeout(() => reject(new Error(`timed out waiting for ${targetBytes} client bytes (got ${rec.bytesRead})`)), timeoutMs);
					rec.waiters.push({
						target: targetBytes,
						resolve: () => {
							clearTimeout(timer);
							resolve();
						},
					});
					return;
				}
				if (Date.now() - start > timeoutMs) {
					reject(new Error(`connection #${connIndex} never opened`));
					return;
				}
				setTimeout(check, 5);
			};
			check();
		});
	}

	return { connect, waitForClientBytes };
}

/** Write `head`, wait for the client to finish processing `head` alone, then write `tail`. */
async function writeSplitLine(serverSocket, line, char, afterBytes, gate, connIndex, priorBytes = 0) {
	const { head, tail } = splitInsideChar(line, char, afterBytes);
	serverSocket.setNoDelay?.(true);
	serverSocket.write(head);
	await gate.waitForClientBytes(connIndex, priorBytes + head.length);
	serverSocket.write(tail);
	return priorBytes + head.length + tail.length;
}

async function withServer(onConnection, fn) {
	const server = createServer(onConnection);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	try {
		return await fn({ host: addr.address, port: addr.port });
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

test("host-probe decodes split CJK/emoji hello over a real socket without U+FFFD", async () => {
	const gate = createDeterministicSplitGate();
	const viewId = "视图-中文🧠";
	const instanceId = "inst-测试…";
	const reply = `${JSON.stringify({ type: "hello", status: { viewId, instanceId, state: "alive", readyAt: 123 } })}\n`;

	await withServer(
		(socket) => {
			socket.on("error", () => {});
			socket.once("data", () => {
				void writeSplitLine(socket, reply, "中", 1, gate, 0);
			});
		},
		async (addr) => {
			const res = await probeHost(addr, {
				expectedViewId: viewId,
				expectedInstanceId: instanceId,
				connect: gate.connect,
				timeoutMs: 3000,
			});
			assert.equal(res.classification, "ready");
			assert.equal(res.ready, true);
			assert.equal(res.viewId, viewId);
			assert.equal(res.instanceId, instanceId);
			assert.ok(!String(res.viewId).includes(REPLACEMENT));
			assert.ok(!String(res.instanceId).includes(REPLACEMENT));
		},
	);
});

test("coordinator-client probeOnce and sendStateCommand decode split CJK/emoji replies over real sockets", async () => {
	// 1. probeOnce via ensureCoordinator
	const probeGate = createDeterministicSplitGate();
	const instanceId = "coord-中文🧠";
	const pong = `${JSON.stringify({ type: "pong", instanceId, protocolVersion: COORDINATOR_PROTOCOL_VERSION })}\n`;
	const tmpRoot = mkdtempSync(join(tmpdir(), "agentview-utf8-coord-client-"));
	try {
		await withServer(
			(socket) => {
				socket.on("error", () => {});
				socket.once("data", () => {
					void writeSplitLine(socket, pong, "🧠", 2, probeGate, 0);
				});
			},
			async (addr) => {
				const ensured = await ensureCoordinator(tmpRoot, {
					connect: () => probeGate.connect(addr),
					probeTimeoutMs: 3000,
				});
				assert.equal(ensured.ok, true);
				assert.equal(ensured.instanceId, instanceId);
				assert.ok(!String(ensured.instanceId).includes(REPLACEMENT));
			},
		);

		// 2. sendStateCommand receiving a split CJK/emoji rejection reason
		const cmdGate = createDeterministicSplitGate();
		const commandId = "cmd-中文🧠";
		const reason = "状态冲突-中文🧠…";
		const resultLine = `${JSON.stringify({ type: "state_command_result", commandId, status: "rejected", reason, materializedRevision: 7 })}\n`;
		await withServer(
			(socket) => {
				socket.on("error", () => {});
				socket.once("data", () => {
					void writeSplitLine(socket, resultLine, "中", 2, cmdGate, 0);
				});
			},
			async (addr) => {
				const res = await sendStateCommand(
					tmpRoot,
					{ kind: "patch_fields", viewId: "v1", commandId },
					{
						ensure: async () => ({ ok: true, instanceId: "c1" }),
						socketPath: addr,
						connect: cmdGate.connect,
						timeoutMs: 3000,
					},
				);
				assert.equal(res.status, "rejected");
				assert.equal(res.reason, reason);
				assert.equal(res.materializedRevision, 7);
				assert.ok(!String(res.reason).includes(REPLACEMENT));
			},
		);
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("service sendHostInput (legacy, staged, and reconcile) decodes split CJK/emoji replies over real sockets", async () => {
	// 1. Legacy sendHostInput: split error code containing CJK + emoji
	const legacyGate = createDeterministicSplitGate();
	const errCode = "输入失败-中文🧠";
	const errLine = `${JSON.stringify({ type: "error", code: errCode })}\n`;
	await withServer(
		(socket) => {
			socket.on("error", () => {});
			socket.once("data", () => {
				void writeSplitLine(socket, errLine, "中", 1, legacyGate, 0);
			});
		},
		async (addr) => {
			const res = await sendHostInput(addr, "hello", {
				requestId: "req-1",
				connect: legacyGate.connect,
				timeoutMs: 3000,
			});
			assert.equal(res.ok, false);
			assert.equal(res.error, errCode);
			assert.ok(!String(res.error).includes(REPLACEMENT));
		},
	);

	// 2. Staged sendHostInputStaged: split hello + split cmd_ack applied with CJK/emoji commandId
	const stagedGate = createDeterministicSplitGate();
	const cmdId = "命令-中文🧠";
	const helloLine = `${JSON.stringify({ type: "hello", generation: "gen-中文" })}\n`;
	const ackLine = `${JSON.stringify({ type: "cmd_ack", commandId: cmdId, stage: "applied" })}\n`;
	await withServer(
		(socket) => {
			socket.on("error", () => {});
			let sentBytes = 0;
			void writeSplitLine(socket, helloLine, "中", 1, stagedGate, 0, 0).then((n) => {
				sentBytes = n;
			});
			socket.once("data", () => {
				void writeSplitLine(socket, ackLine, "🧠", 2, stagedGate, 0, sentBytes);
			});
		},
		async (addr) => {
			const res = await sendHostInput(addr, "你好", {
				viewId: "v1",
				instanceId: "inst-1",
				commandId: cmdId,
				connect: stagedGate.connect,
				timeoutMs: 3000,
			});
			assert.deepEqual(res, { ok: true, applied: true });
		},
	);

	// 3. reconcileQueryCommand: command_failed triggers second socket whose reconcile_result
	// carries a split CJK/emoji commandId — must match `accepted_unknown`, not `reconciled_clean`.
	const recGate = createDeterministicSplitGate();
	const recCmdId = "对账-中文🧠";
	let connCount = 0;
	await withServer(
		(socket) => {
			socket.on("error", () => {});
			const idx = connCount++;
			if (idx === 0) {
				socket.write(`${JSON.stringify({ type: "hello", generation: "g1" })}\n`);
				socket.once("data", () => {
					socket.write(`${JSON.stringify({ type: "error", code: "command_failed" })}\n`);
				});
			} else {
				const recReply = `${JSON.stringify({ type: "reconcile_result", unresolved: [{ commandId: recCmdId }] })}\n`;
				socket.once("data", () => {
					void writeSplitLine(socket, recReply, "中", 2, recGate, idx, 0);
				});
			}
		},
		async (addr) => {
			const res = await sendHostInput(addr, "你好", {
				viewId: "v1",
				instanceId: "inst-1",
				commandId: recCmdId,
				connect: recGate.connect,
				timeoutMs: 3000,
			});
			assert.equal(res.ok, false);
			assert.equal(res.ambiguous, true);
			assert.equal(res.error, "accepted_unknown");
			assert.equal(res.retryable, false);
		},
	);
});

test("hosted-frame-witness supervisor decodes split CJK/emoji enable and intent frames over a real socket", async () => {
	const gate = createDeterministicSplitGate();
	const instanceId = "inst-中文🧠";
	const requestId = "意图-测试…";
	const token = "a".repeat(30);
	const enableLine = `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token, instanceId, sessionEpoch: 1 })}\n`;
	const intentLine = `${JSON.stringify({ type: "frame_witness_intent", instanceId, requestId, geometryRevision: 1, cols: 80, rows: 24 })}\n`;

	const appliedIntents = [];
	const negotiated = [];
	const makeReporter = ({ send }) => ({
		state: "idle",
		announce() {
			send({ type: "hello", clientId: "frame-reporter" });
		},
		handleMessage(msg) {
			negotiated.push(msg);
			this.state = "enabled";
			return { status: "enabled" };
		},
		install() {
			return true;
		},
		applyIntent(msg) {
			appliedIntents.push(msg);
		},
		dispose() {},
	});

	await withServer(
		(socket) => {
			socket.on("error", () => {});
			socket.once("data", async () => {
				const n = await writeSplitLine(socket, enableLine, "中", 1, gate, 0, 0);
				await writeSplitLine(socket, intentLine, "测", 2, gate, 0, n);
			});
		},
		async (addr) => {
			const supervisor = createHostedFrameWitnessSupervisor({
				connect: () => gate.connect(addr),
				sessionEpoch: 1,
				ui: {},
				createReporter: makeReporter,
			});
			supervisor.start();
			try {
				const deadline = Date.now() + 3000;
				while (Date.now() < deadline && appliedIntents.length === 0) {
					await new Promise((r) => setTimeout(r, 10));
				}
				assert.equal(negotiated.length, 1);
				assert.equal(negotiated[0].instanceId, instanceId);
				assert.equal(appliedIntents.length, 1);
				assert.equal(appliedIntents[0].requestId, requestId);
				assert.equal(appliedIntents[0].instanceId, instanceId);
				assert.ok(!negotiated[0].instanceId.includes(REPLACEMENT));
				assert.ok(!appliedIntents[0].requestId.includes(REPLACEMENT));
			} finally {
				supervisor.stop("test-done");
			}
		},
	);
});
