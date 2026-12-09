import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import WebSocket from "ws";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { loadSessionView } from "../src/core/session-view.mjs";
import { createAuthorizer } from "../src/remote/authz.mjs";
import { createRemoteApi } from "../src/remote/http-api.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";

const SESSION_ID = "session-progress";

async function fixture(t, { attachRelay } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "remote-progress-api-"));
	const openssl = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
	openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Progress Test CA", "-keyout", join(directory, "ca.key"), "-out", join(directory, "ca.pem"));
	openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", join(directory, "server.key"), "-out", join(directory, "server.csr"));
	writeFileSync(join(directory, "server.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
	openssl("x509", "-req", "-in", join(directory, "server.csr"), "-CA", join(directory, "ca.pem"), "-CAkey", join(directory, "ca.key"), "-CAcreateserial", "-days", "1", "-extfile", join(directory, "server.ext"), "-out", join(directory, "server.pem"));
	openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=progress-client", "-keyout", join(directory, "client.key"), "-out", join(directory, "client.csr"));
	writeFileSync(join(directory, "client.ext"), "extendedKeyUsage=clientAuth\n");
	openssl("x509", "-req", "-in", join(directory, "client.csr"), "-CA", join(directory, "ca.pem"), "-CAkey", join(directory, "ca.key"), "-CAcreateserial", "-days", "1", "-extfile", join(directory, "client.ext"), "-out", join(directory, "client.pem"));
	const ca = readFileSync(join(directory, "ca.pem"));
	const cert = readFileSync(join(directory, "client.pem"));
	const key = readFileSync(join(directory, "client.key"));
	const fingerprint = createHash("sha256").update(Buffer.from(cert.toString().replace(/-----[^-]+-----|\s/g, ""), "base64")).digest("hex");
	const apiStore = openRequestStore(join(directory, "api.sqlite"));
	const progressStore = openRequestStore(join(directory, "progress.sqlite"));
	apiStore.setGeneration("g-progress");
	progressStore.setGeneration("g-progress");
	const authorizer = createAuthorizer({ store: apiStore });
	authorizer.grant({ certificateFingerprint: fingerprint, principalId: "reader", workspaceIds: ["demo"] });
	const sessionFile = join(directory, "private-transcript.jsonl");
	const catalog = [{ sessionId: SESSION_ID, workspaceId: "demo", name: "Progress", state: "current", sessionFile }];
	const executor = {
		listSessions({ includeArchived = false, workspaceIds } = {}) {
			const allowed = workspaceIds && new Set(workspaceIds);
			return catalog.filter((session) => (includeArchived || session.state !== "archived") && (!allowed || allowed.has(session.workspaceId)));
		},
		readTranscript(sessionId, { workspaceId } = {}) {
			const session = catalog.find((entry) => entry.sessionId === sessionId && entry.workspaceId === workspaceId);
			return session ? loadSessionView(session.sessionFile) : null;
		},
		getSessionSnapshot: progressStore.getSessionSnapshot,
		readEventsAfter: progressStore.readEventsAfter,
	};
	const store = {
		...apiStore,
		getSessionSnapshot: executor.getSessionSnapshot,
		readEventsAfter: executor.readEventsAfter,
	};
	const registry = { demo: { baseCheckout: directory, defaultBranch: "main" } };
	const api = createRemoteApi({ store, executor, registry, authorizer, tls: { ca, cert: readFileSync(join(directory, "server.pem")), key: readFileSync(join(directory, "server.key")) }, clock: Date.now, root: directory, attachRelay });
	await new Promise((resolve, reject) => { api.server.once("error", reject); api.server.listen(0, "127.0.0.1", resolve); });
	const { port } = api.server.address();
	t.after(async () => {
		await api.close();
		progressStore.close();
		apiStore.close();
		rmSync(directory, { recursive: true, force: true });
	});

	function request(path) {
		return new Promise((resolve, reject) => {
			https.get({ host: "127.0.0.1", port, servername: "localhost", path, ca, cert, key }, (res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
			}).on("error", reject);
		});
	}
	async function subscribe(path = `/v1/sessions/${SESSION_ID}/events`) {
		const req = https.get({ host: "127.0.0.1", port, servername: "localhost", path, ca, cert, key });
		const res = await new Promise((resolve, reject) => { req.once("response", resolve); req.once("error", reject); });
		assert.equal(res.statusCode, 200);
		const reader = sseReader(res);
		t.after(() => { res.destroy(); req.destroy(); });
		return { req, res, reader };
	}
	function append(payload, now = Date.now()) {
		return progressStore.appendSessionEvent({ sessionId: SESSION_ID, kind: "session_updated", payload, now });
	}
	return { api, apiStore, progressStore, authorizer, fingerprint, sessionFile, request, subscribe, append, ca, cert, key };
}

function sseReader(res) {
	res.setEncoding("utf8");
	let buffer = "";
	let heartbeat = 0;
	let closed = false;
	const events = [];
	const waiters = [];
	const closeWaiters = [];
	res.on("data", (chunk) => {
		buffer += chunk;
		for (let end; (end = buffer.indexOf("\n\n")) >= 0;) {
			const block = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			if (block.split("\n").every((line) => line.startsWith(":"))) {
				heartbeat++;
				continue;
			}
			let event = "message";
			let id = "";
			const data = [];
			for (const line of block.split("\n")) {
				if (line.startsWith("event:")) event = line.slice(6).trim();
				else if (line.startsWith("id:")) id = line.slice(3).trim();
				else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
			}
			const parsed = { event, id, data: data.length ? JSON.parse(data.join("\n")) : null };
			events.push(parsed);
			for (const waiter of waiters.splice(0)) waiter();
		}
	});
	const finish = () => {
		if (closed) return;
		closed = true;
		for (const waiter of waiters.splice(0)) waiter();
		for (const resolve of closeWaiters.splice(0)) resolve();
	};
	res.on("close", finish);
	res.socket.once("close", finish);
	return {
		events,
		get heartbeat() { return heartbeat; },
		async next(index) {
			while (events.length <= index && !closed) await new Promise((resolve) => waiters.push(resolve));
			assert.ok(events[index], `missing SSE event ${index}; stream closed=${closed}`);
			return events[index];
		},
		async waitForHeartbeat(count) {
			while (heartbeat < count && !closed) await sleep(25);
			assert.ok(heartbeat >= count, "heartbeat did not arrive");
		},
		async closed() {
			if (!closed) await new Promise((resolve) => closeWaiters.push(resolve));
		},
	};
}

test("injected attach relay receives only its attach WebSocket upgrade, exactly once", { timeout: 5000 }, async (t) => {
	const upgrades = [];
	const f = await fixture(t, { attachRelay: {
		handleUpgrade(req, socket) { upgrades.push(req.url); socket.destroy(); },
		close() {},
	} });
	const attachPath = `/v1/sessions/${SESSION_ID}/attach`;
	for (const path of [attachPath, `${attachPath}/extra`, `/v1/sessions/${SESSION_ID}/events`]) {
		const ws = new WebSocket(`wss://127.0.0.1:${f.api.server.address().port}${path}`, { cert: f.cert, key: f.key, ca: f.ca, servername: "localhost" });
		await once(ws, "error");
	}
	assert.deepEqual(upgrades, [attachPath]);
});

test("A05: snapshot→live ordering, retained replay, invalid cursors, and retention all converge", async (t) => {
	const f = await fixture(t);
	const first = f.append({ generation: "g-progress", preview: "one\x1b[31mred\x1b[0m", queue: { sessionId: SESSION_ID, entries: [] } }, 1);
	const subscription = await f.subscribe();
	const snapshot = await subscription.reader.next(0);
	assert.equal(snapshot.event, "snapshot");
	assert.equal(snapshot.id, first.cursor);
	assert.equal(snapshot.data.sessionId, SESSION_ID);
	assert.equal(snapshot.data.snapshot.preview, "onered");
	const second = f.append({ generation: "g-progress", preview: "two", queue: { sessionId: SESSION_ID, entries: [] } }, 2);
	const live = await subscription.reader.next(1);
	assert.equal(live.event, "session_updated");
	assert.equal(live.id, second.cursor);
	assert.equal(live.data.snapshot.preview, "two");

	const replay = await f.subscribe(`/v1/sessions/${SESSION_ID}/events?after=${encodeURIComponent(first.cursor)}`);
	const replayed = await replay.reader.next(0);
	assert.equal(replayed.event, "session_updated");
	assert.equal(replayed.id, second.cursor);
	assert.equal(replayed.data.snapshot.preview, "two");

	for (const cursor of ["not-a-cursor", first.cursor]) {
		if (cursor === first.cursor) {
			f.append({ generation: "g-progress", preview: "three" }, 100);
			f.progressStore.expireProgress({ now: 1000, maxAgeMs: 10, maxPerSession: 1000 });
		}
		const reset = await f.subscribe(`/v1/sessions/${SESSION_ID}/events?after=${encodeURIComponent(cursor)}`);
		const fresh = await reset.reader.next(0);
		assert.equal(fresh.event, "snapshot");
		assert.equal(fresh.data.snapshot.preview, cursor === first.cursor ? "three" : "two");
		assert.ok(fresh.id);
	}
});

test("A05: a subscription before the first committed event sends one baseline and then replays the first updates in order", { timeout: 5000 }, async (t) => {
	const f = await fixture(t);
	const subscription = await f.subscribe();
	const baseline = await subscription.reader.next(0);
	assert.equal(baseline.event, "snapshot");
	assert.equal(baseline.id, "");
	await sleep(150);
	assert.equal(subscription.reader.events.length, 1);
	const update = f.append({ generation: "g-progress", preview: "first commit" });
	const second = f.append({ generation: "g-progress", preview: "second commit" });
	const committed = await subscription.reader.next(1);
	assert.equal(committed.event, "session_updated");
	assert.equal(committed.id, update.cursor);
	assert.equal((await subscription.reader.next(2)).id, second.cursor);
	await sleep(150);
	assert.equal(subscription.reader.events.length, 3);
});

test("A05: heartbeat comments never move the applied cursor", { timeout: 25_000 }, async (t) => {
	const f = await fixture(t);
	const current = f.append({ generation: "g-progress", preview: "quiet" });
	const subscription = await f.subscribe(`/v1/sessions/${SESSION_ID}/events?after=${encodeURIComponent(current.cursor)}`);
	await subscription.reader.waitForHeartbeat(1);
	assert.equal(subscription.reader.events.length, 0);
	assert.equal(subscription.reader.heartbeat, 1);
	const update = f.append({ generation: "g-progress", preview: "after heartbeat" });
	const event = await subscription.reader.next(0);
	assert.equal(event.id, update.cursor);
	assert.notEqual(event.id, current.cursor);
});

test("A05: transcript is a sanitized oldest-first bounded tail independent of progress retention", async (t) => {
	const f = await fixture(t);
	const lines = [];
	let parentId = null;
	for (let i = 1; i <= 25; i++) {
		const text = i === 25 ? `final\x1b]0;secret-title\x07 ${"x".repeat(17 * 1024)}` : `message ${i}\x1b[2J`;
		lines.push(JSON.stringify({ type: "message", id: `m${i}`, parentId, timestamp: i, message: { role: i % 2 ? "user" : "assistant", content: text } }));
		parentId = `m${i}`;
		if (i === 10) {
			lines.push(JSON.stringify({ type: "message", id: "tool", parentId, message: { role: "tool", content: "raw tool output must not ship" } }));
			parentId = "tool";
		}
	}
	writeFileSync(f.sessionFile, `${lines.join("\n")}\n`);
	f.append({ generation: "g-progress", preview: "expires" }, 1);
	f.progressStore.expireProgress({ now: 100, maxAgeMs: 1, maxPerSession: 1 });
	const response = await f.request(`/v1/sessions/${SESSION_ID}/transcript`);
	assert.equal(response.status, 200);
	assert.equal(response.body.entries.length, 20);
	assert.equal(response.body.entries[0].id, "m6");
	assert.equal(response.body.entries.at(-1).id, "m25");
	assert.equal(response.body.truncated, true);
	assert.ok(response.body.entries.every(({ role }) => role === "user" || role === "assistant"));
	assert.ok(response.body.entries.every(({ text }) => !text.includes("\x1b") && Buffer.byteLength(text) <= 16 * 1024));
	assert.equal(JSON.stringify(response.body).includes("raw tool output"), false);
	assert.equal(JSON.stringify(response.body).includes(f.sessionFile), false);
});

test("A05: a paused consumer is disconnected and can recover from its last cursor", { timeout: 15_000 }, async (t) => {
	const f = await fixture(t);
	const first = f.append({ generation: "g-progress", preview: "a".repeat(32 * 1024) });
	const paused = await f.subscribe();
	await paused.reader.next(0);
	paused.res.pause();
	for (let i = 0; i < 128; i++) f.append({ generation: "g-progress", preview: `${i}-${"b".repeat(64 * 1024)}` });
	await sleep(2_500);
	paused.res.resume();
	await Promise.race([paused.reader.closed(), sleep(5_000).then(() => assert.fail("slow consumer was not disconnected"))]);
	const recovered = await f.subscribe(`/v1/sessions/${SESSION_ID}/events?after=${encodeURIComponent(first.cursor)}`);
	const replay = await recovered.reader.next(0);
	assert.equal(replay.event, "session_updated");
	assert.equal(replay.data.sessionId, SESSION_ID);
});
