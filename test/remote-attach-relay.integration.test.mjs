import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { WebSocket } from "ws";
import { createAttachRelay } from "../src/remote/attach-relay.mjs";
import { openAttachTransport } from "../src/remote/client-attach-transport.mjs";
import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";

const wait = (fn, ms = 3000) => new Promise((resolve, reject) => {
	const started = Date.now();
	const poll = () => { try { if (fn()) return resolve(); } catch (error) { return reject(error); } if (Date.now() - started > ms) return reject(new Error("timed out")); setTimeout(poll, 10); };
	poll();
});

test("secure attach relay authorizes a session and relays JSONL to one owned host", async (t) => {
	const fixture = remoteTlsCertificates(t);
	let authorized = true;
	const host = createNetServer((socket) => {
		let buffered = "";
		socket.on("data", (data) => {
			buffered += data.toString();
			for (const line of buffered.split("\n").slice(0, -1)) {
				const frame = JSON.parse(line);
				received.push(frame);
				if (frame.type === "hello") {
					socket.write(`${JSON.stringify({ type: "hello", generation: "g1" })}\n`);
					socket.write(`${JSON.stringify({ type: "snapshot_begin", generation: "g1", seq: 1, cols: 80, rows: 24 })}\n`);
					socket.write(`${JSON.stringify({ type: "snapshot_data", seq: 1, data: "question?" })}\n`);
					socket.write(`${JSON.stringify({ type: "snapshot_end", seq: 1 })}\n`);
				} else if (frame.type === "subscribe_terminal") socket.write(`${JSON.stringify({ type: "output", seq: 2, data: "live" })}\n`);
				else if (frame.type === "input" && frame.data === "answer\n") socket.write(`${JSON.stringify({ type: "output", seq: 3, data: "answer accepted" })}\n`);
			}
			buffered = buffered.slice(buffered.lastIndexOf("\n") + 1);
		});
	});
	const received = [];
	const socketPath = `/tmp/attach-relay-${process.pid}-${Date.now()}.sock`;
	await new Promise((resolve) => host.listen(socketPath, resolve));
	const fakeServer = createServer({ key: fixture.tls.key, cert: fixture.tls.cert, ca: fixture.tls.ca, requestCert: true, rejectUnauthorized: true });
	const executor = {
		listSessions: () => [{ sessionId: "s1", workspaceId: "w1" }],
		resolveAttachTarget: async () => ({ kind: "pty", socketPath, instanceId: "host-1" }),
		resolveAttachTargetSync: () => ({ kind: "pty", socketPath, instanceId: "host-1" }),
	};
	const authorizer = { authorize: () => { if (!authorized) throw new Error("revoked"); return { principalId: "p1" }; }, onRevocation: () => () => {} };
	const relay = createAttachRelay({ server: fakeServer, executor, authorizer });
	t.after(async () => { relay.close(); host.close(); await new Promise((resolve) => fakeServer.close(resolve));  });
	await new Promise((resolve) => fakeServer.listen(0, "127.0.0.1", resolve));
	const port = fakeServer.address().port;
	const transport = openAttachTransport({ url: `https://127.0.0.1:${port}/v1/sessions/s1/attach`, tls: { cert: fixture.clients.old.cert, key: fixture.clients.old.key, ca: fixture.tls.ca, servername: "localhost" } });
	const lines = [];
	transport.on("data", (chunk) => lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line))));
	await new Promise((resolve, reject) => { transport.once("connect", resolve); transport.once("error", reject); });
	transport.write(`${JSON.stringify({ type: "hello", clientId: "ui" })}\n`);
	transport.write(`${JSON.stringify({ type: "subscribe_terminal", afterSeq: 0 })}\n`);
	transport.write(`${JSON.stringify({ type: "input", data: "answer\n" })}\n`);
	transport.write(`${JSON.stringify({ type: "resize", cols: 91, rows: 31 })}\n`);
	transport.write(`${JSON.stringify({ type: "interrupt" })}\n`);
	transport.write(`${JSON.stringify({ type: "editor_state", empty: true })}\n`);
	await wait(() => received.some((frame) => frame.type === "resize"));
	assert.deepEqual(received.slice(0, 5), [
		{ type: "hello", clientId: "ui" }, { type: "subscribe_terminal", afterSeq: 0 }, { type: "input", data: "answer\n" },
		{ type: "resize", cols: 91, rows: 31 }, { type: "interrupt" },
	]);
	await wait(() => lines.some((frame) => frame.type === "snapshot_begin"));
	assert.ok(lines.some((frame) => frame.type === "snapshot_begin"));
	assert.ok(lines.some((frame) => frame.type === "output" && frame.seq === 2));
	assert.ok(lines.some((frame) => frame.type === "output" && frame.data === "answer accepted"));
	const archived = new Promise((resolve) => transport.once("close", (code) => resolve(code)));
	relay.closeSession("s1");
	assert.equal(await archived, 4001);

	authorized = false;
	const denied = new WebSocket(`wss://127.0.0.1:${port}/v1/sessions/s1/attach`, { cert: fixture.clients.old.cert, key: fixture.clients.old.key, ca: fixture.tls.ca, rejectUnauthorized: true, servername: "localhost" });
	const rejected = await new Promise((resolve) => { denied.once("unexpected-response", (_req, res) => resolve(res.statusCode)); denied.once("error", () => resolve("error")); });
	assert.equal(rejected, 403);
});
