/**
 * Process-class real-socket / real-pipe integration tests for issue #322 (A3 & A4):
 * - Real `runner/state-coordinator.mjs` server socket receiving a split CJK/emoji
 *   `state_command` JSON line across two raw socket writes.
 * - Real `runner/pty-runner.mjs` (both owned & legacy server sockets + pipe fallback)
 *   receiving a split CJK/emoji `{type:"input"}` JSON line across two raw socket writes.
 * - Real `src/ui/pty-attach.ts` `pastePrimarySelection()` reading split CJK/emoji
 *   UTF-8 output from a PATH-stubbed `xclip` child process.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { atomicWriteJson } from "../src/core/atomic.mjs";
import { attachJsonLineReader } from "../src/core/json-line-reader.mjs";
import * as P from "../src/core/paths.mjs";
import { claimHost, createView, readHost, readState } from "../src/core/store.mjs";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const COORDINATOR_SCRIPT = join(ROOT_DIR, "runner", "state-coordinator.mjs");
const PTY_RUNNER_SCRIPT = join(ROOT_DIR, "runner", "pty-runner.mjs");
const PASTE_SCENARIO = join(ROOT_DIR, "test-support", "pty-attach-paste-utf8-scenario.ts");
const REPLACEMENT = "\uFFFD";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function splitInsideChar(line, char, afterBytes = 1) {
	const bytes = Buffer.from(line, "utf8");
	const charBytes = Buffer.from(char, "utf8");
	const idx = bytes.indexOf(charBytes);
	assert.ok(idx >= 0, `char ${JSON.stringify(char)} missing`);
	const cut = idx + afterBytes;
	return { head: bytes.subarray(0, cut), tail: bytes.subarray(cut) };
}

async function waitFor(predicate, timeoutMs = 10_000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const value = predicate();
		if (value) return value;
		await sleep(25);
	}
	throw new Error("timed out waiting");
}

async function stopChild(child, timeoutMs = 5000) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	try { child.kill("SIGTERM"); } catch { /* already gone */ }
	const exited = await Promise.race([
		once(child, "exit").then(() => true),
		sleep(timeoutMs).then(() => false),
	]);
	if (!exited) {
		try { child.kill("SIGKILL"); } catch { /* best effort */ }
		await Promise.race([once(child, "exit"), sleep(2000)]);
	}
}

async function connectWhenReady(socketPath, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const socket = createConnection(socketPath);
		try {
			await once(socket, "connect");
			return socket;
		} catch {
			socket.destroy();
			await sleep(40);
		}
	}
	throw new Error(`timed out connecting to ${socketPath}`);
}

test("state-coordinator server socket decodes split CJK/emoji state_command intact", async () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-coord-utf8-"));
	const viewId = "v-utf8-coord";
	createView(root, { id: viewId, name: "initial", cwd: root });

	const coord = spawn(process.execPath, [COORDINATOR_SCRIPT, root], {
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, AGENT_BOARD_ROOT: root, PI_CODING_AGENT_DIR: root },
	});
	coord.stdout.resume();
	coord.stderr.resume();

	let socket = null;
	try {
		const endpoint = P.coordinatorEndpointPathFor(process.platform, root);
		socket = await connectWhenReady(endpoint);
		socket.setNoDelay?.(true);

		const summary = "中文摘要🧠测试…";
		const commandId = "cmd-utf8-split-1";
		const wire = `${JSON.stringify({
			type: "state_command",
			commandId,
			kind: "patch_fields",
			source: "service",
			viewId,
			expectedRevision: null,
			payload: { state: { summary } },
		})}\n`;
		const { head, tail } = splitInsideChar(wire, "中", 1);

		const replyPromise = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("coordinator reply timeout")), 5000);
			attachJsonLineReader(socket, {
				onMessage: (msg) => {
					if (msg?.type === "state_command_result" && msg.commandId === commandId) {
						clearTimeout(timer);
						resolve(msg);
						return false;
					}
				},
			});
		});

		await new Promise((resolve, reject) => socket.write(head, (err) => (err ? reject(err) : resolve())));
		await sleep(60);
		await new Promise((resolve, reject) => socket.write(tail, (err) => (err ? reject(err) : resolve())));

		const reply = await replyPromise;
		assert.equal(reply.status, "applied");
		const persisted = readState(root, viewId);
		assert.equal(persisted?.summary, summary);
		assert.ok(!String(persisted?.summary ?? "").includes(REPLACEMENT));
	} finally {
		try { socket?.destroy(); } catch { /* best effort */ }
		await stopChild(coord);
		rmSync(root, { recursive: true, force: true });
	}
});

for (const mode of ["owned", "legacy"]) {
	test(`pty-runner (${mode} server socket) decodes split CJK/emoji input intact`, async () => {
		const root = mkdtempSync(join(tmpdir(), `agentview-pty-utf8-${mode}-`));
		const viewId = `v-pty-${mode}`;
		const meta = createView(root, { id: viewId, name: `pty ${mode}`, cwd: root });
		const captureFile = join(root, "stdin-capture.txt");
		const childScript = join(root, "capture-stdin.mjs");
		writeFileSync(
			childScript,
			`import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
const dec = new StringDecoder("utf8");
process.stdout.write("capture-ready\\n");
process.stdin.on("data", (chunk) => {
	const s = dec.write(chunk);
	if (s) appendFileSync(${JSON.stringify(captureFile)}, s, "utf8");
});
process.stdin.resume();
`,
		);

		const instanceId = mode === "owned" ? `inst-${Date.now()}` : undefined;
		const configPath = instanceId ? P.hostConfigPathFor(root, viewId, instanceId) : P.hostConfigPath(root, viewId);
		const socketPath = instanceId ? P.hostEndpointPathFor(process.platform, root, viewId, instanceId) : undefined;
		atomicWriteJson(configPath, {
			root,
			viewId,
			...(instanceId ? { instanceId, configPath, socketPath } : {}),
			sessionFile: meta.sessionFile,
			cwd: root,
			initialPrompt: null,
			piCommand: process.execPath,
			piArgsPrefix: [childScript],
			model: null,
			tools: null,
			env: {
				AGENT_BOARD_ALLOW_PIPE_FALLBACK: "1",
				AGENT_BOARD_COORDINATOR: "off",
			},
			cols: 80,
			rows: 22,
		});
		if (instanceId) {
			const claim = claimHost(root, {
				viewId,
				instanceId,
				configPath,
				socketPath,
				claimAt: Date.now(),
				claimPid: process.pid,
				claimIdentity: { pid: process.pid, startToken: null },
			});
			assert.equal(claim.claimed, true);
		}

		const runner = spawn(process.execPath, [PTY_RUNNER_SCRIPT, configPath], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, AGENT_BOARD_ROOT: root, AGENT_BOARD_COORDINATOR: "off" },
		});
		runner.stdout.resume();
		runner.stderr.resume();

		let socket = null;
		try {
			const host = await waitFor(() => {
				const h = readHost(root, viewId);
				return h && h.state === "alive" && h.socketPath && h.childPid ? h : null;
			}, 10_000);

			socket = await connectWhenReady(host.socketPath);
			socket.setNoDelay?.(true);

			const payload = "输入内容-中文🧠测试…\n";
			const wire = `${JSON.stringify({ type: "input", data: payload })}\n`;
			const { head, tail } = splitInsideChar(wire, "🧠", 2);

			await new Promise((resolve, reject) => socket.write(head, (err) => (err ? reject(err) : resolve())));
			await sleep(60);
			await new Promise((resolve, reject) => socket.write(tail, (err) => (err ? reject(err) : resolve())));

			const captured = await waitFor(() => {
				try {
					const text = readFileSync(captureFile, "utf8");
					return text.includes("\n") ? text : null;
				} catch {
					return null;
				}
			}, 8000);
			assert.equal(captured, payload);
			assert.ok(!captured.includes(REPLACEMENT));
		} finally {
			try { socket?.destroy(); } catch { /* best effort */ }
			await stopChild(runner);
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test("pty-attach pastePrimarySelection decodes split CJK/emoji xclip stdout intact", () => {
	const out = execFileSync(process.execPath, ["--no-warnings", "--experimental-transform-types", PASTE_SCENARIO], {
		encoding: "utf8",
		timeout: 30_000,
	});
	const lines = out.split("\n");
	assert.equal(lines.length, 2, `expected one JSON line, got: ${JSON.stringify(out)}`);
	assert.equal(lines[1], "");
	const parsed = JSON.parse(lines[0]);
	assert.equal(parsed.error, null, `scenario error: ${parsed.error}`);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.received, parsed.expected);
	assert.ok(!String(parsed.received).includes(REPLACEMENT));
});
