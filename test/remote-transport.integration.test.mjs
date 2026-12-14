import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";
import { createAuthorizer } from "../src/remote/authz.mjs";
import { createRemoteApi } from "../src/remote/http-api.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";

async function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "remote-transport-api-"));
	const certs = remoteTlsCertificates(t);
	const ledgerPath = join(directory, "api.sqlite");
	const apiStore = openRequestStore(ledgerPath);
	const progressStore = openRequestStore(join(directory, "progress.sqlite"));
	apiStore.setGeneration("generation-1");
	progressStore.setGeneration("generation-1");
	const authorizer = createAuthorizer({ store: apiStore });
	for (const name of ["old", "new"]) {
		authorizer.grant({ certificateFingerprint: certs.clients[name].fingerprint, principalId: "operator", workspaceIds: ["demo"] });
	}
	authorizer.grant({ certificateFingerprint: certs.clients.other.fingerprint, principalId: "intruder", workspaceIds: [] });
	const catalog = new Map();
	const calls = [];
	const executor = {
		listSessions({ includeArchived = false, workspaceIds } = {}) {
			const allowed = workspaceIds && new Set(workspaceIds);
			return [...catalog.values()].filter((session) => (includeArchived || session.state !== "archived") && (!allowed || allowed.has(session.workspaceId)));
		},
		async recoverOperations({ resolveUnknown } = {}) {
			calls.push({ method: "recoverOperations", sessionId: resolveUnknown });
			const operation = apiStore.listUnsettledOperations().find(({ sessionId }) => sessionId === resolveUnknown);
			if (operation?.kind === "create") {
				catalog.set(operation.sessionId, { sessionId: operation.sessionId, workspaceId: operation.target, name: "created session", state: "current", sessionFile: join(directory, "private.jsonl") });
				progressStore.appendSessionEvent({ sessionId: operation.sessionId, kind: "expect_host", payload: { generation: "generation-1", queue: { sessionId: operation.sessionId, entries: [] } }, now: 1 });
			}
		},
		async enqueueFollowUp(input) { calls.push({ method: "follow_up", input }); return fakeReceipt(input, "follow_up"); },
		async requestStop(input) { calls.push({ method: "stop", input }); return fakeReceipt(input, "stop"); },
		async archiveSession(input) { calls.push({ method: "archive", input }); return fakeReceipt(input, "archive", "archiving"); },
		readTranscript() { return { items: [] }; },
		getSessionSnapshot: progressStore.getSessionSnapshot,
		readEventsAfter: progressStore.readEventsAfter,
	};
	const store = {
		...apiStore,
		getSessionSnapshot: executor.getSessionSnapshot,
		readEventsAfter: executor.readEventsAfter,
	};
	const registry = {
		demo: { baseCheckout: directory, defaultBranch: "main", displayName: "Demo", capabilities: ["sessions", "events"] },
		other: { baseCheckout: directory, defaultBranch: "main" },
	};
	const api = createRemoteApi({ store, executor, registry, authorizer, tls: certs.tls, clock: () => 100, root: directory });
	await new Promise((resolve, reject) => {
		api.server.once("error", reject);
		api.server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = api.server.address();
	t.after(async () => {
		await api.close();
		progressStore.close();
		apiStore.close();
		rmSync(directory, { recursive: true, force: true });
	});

	function client(name, { keepAlive = false } = {}) {
		const selected = certs.clients[name];
		const agent = new https.Agent({ ca: certs.tls.ca, cert: selected.cert, key: selected.key, keepAlive, maxSockets: 1 });
		t.after(() => agent.destroy());
		return function request({ method = "GET", path = "/v1/workspaces", body, headers = {}, maxVersion } = {}) {
			return new Promise((resolve, reject) => {
				const payload = body === undefined ? null : JSON.stringify(body);
				const req = https.request({
					host: "127.0.0.1", port, servername: "localhost", path, method, agent, maxVersion,
					headers: { ...(payload !== null && { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }), ...headers },
				}, (res) => {
					const protocol = res.socket.getProtocol();
					const chunks = [];
					res.on("data", (chunk) => chunks.push(chunk));
					res.on("end", () => resolve({
						status: res.statusCode,
						headers: res.headers,
						body: parseBody(Buffer.concat(chunks).toString("utf8")),
						protocol,
					}));
				});
				req.on("error", reject);
				if (payload !== null) req.write(payload);
				req.end();
			});
		};
	}

	function subscribe(name, path) {
		const selected = certs.clients[name];
		const req = https.request({ host: "127.0.0.1", port, servername: "localhost", path, ca: certs.tls.ca, cert: selected.cert, key: selected.key });
		req.end();
		return req;
	}
	return { api, apiStore, ledgerPath, progressStore, authorizer, certs, catalog, calls, old: client("old", { keepAlive: true }), rotated: client("new", { keepAlive: true }), other: client("other"), subscribe };
}

function parseBody(text) {
	if (!text) return null;
	try { return JSON.parse(text); } catch { return text; }
}

function fakeReceipt(input, kind, state = "queued") {
	return {
		generation: input.generation, principalId: input.principalId, requestId: input.requestId,
		kind, target: input.sessionId, sessionId: input.sessionId,
		runId: input.runId ?? randomUUID(), state, createdAt: 100, updatedAt: 100,
	};
}

function mutation(body, requestId = randomUUID()) {
	return { method: "POST", path: "/v1/sessions", body, headers: { "idempotency-key": requestId, "board-worker-generation": "generation-1" } };
}

test("A06: TLS 1.3 mTLS create/list and rotation preserve one principal and receipt", async (t) => {
	const f = await fixture(t);
	const requestId = randomUUID();
	const prompt = `synthetic prompt ${randomUUID()} \x1b[31mprivate\x1b[0m`;
	const input = mutation({ workspaceId: "demo", prompt }, requestId);
	const created = await f.old(input);
	assert.equal(created.status, 202);
	assert.equal(created.protocol, "TLSv1.3");
	assert.equal(created.body.requestId, requestId);
	assert.ok(created.body.sessionId);
	assert.ok(created.body.runId);
	assert.equal(JSON.stringify(created.body).includes(prompt), false);
	assert.equal(Object.hasOwn(created.body, "payload"), false);

	const workspaces = await f.old();
	assert.equal(workspaces.status, 200);
	assert.equal(workspaces.body.generation, "generation-1");
	assert.deepEqual(workspaces.body.workspaces.map(({ workspaceId }) => workspaceId), ["demo"]);
	const sessions = await f.old({ path: "/v1/workspaces/demo/sessions" });
	assert.equal(sessions.status, 200);
	assert.equal(sessions.body.sessions[0].sessionId, created.body.sessionId);
	assert.equal(Object.hasOwn(sessions.body.sessions[0], "sessionFile"), false);

	const retry = await f.rotated(input);
	assert.equal(retry.status, 202);
	assert.equal(retry.body.sessionId, created.body.sessionId);
	assert.equal(retry.body.runId, created.body.runId);
	assert.equal(f.catalog.size, 1);
	const operation = await f.rotated({ path: `/v1/operations/${requestId}`, headers: { "board-worker-generation": "generation-1" } });
	assert.equal(operation.status, 200);
	assert.equal(operation.body.principalId, "operator");
	assert.equal(JSON.stringify(operation.body).includes(prompt), false);
	await assert.rejects(f.old({ maxVersion: "TLSv1.2" }), /protocol|handshake|alert/i);
});

test("A06: follow-up, stop, and archive retain authenticated identities without returning prompts", async (t) => {
	const f = await fixture(t);
	const created = await f.old(mutation({ workspaceId: "demo", prompt: "route fixture" }));
	const base = `/v1/sessions/${created.body.sessionId}`;
	const requests = [
		{ method: "POST", path: `${base}/follow-ups`, body: { prompt: "private follow-up" } },
		{ method: "POST", path: `${base}/stop`, body: { runId: created.body.runId } },
		{ method: "POST", path: `${base}/archive`, body: { discardQueued: true } },
	];
	for (const request of requests) {
		const requestId = randomUUID();
		const response = await f.old({ ...request, headers: { "idempotency-key": requestId, "board-worker-generation": "generation-1" } });
		assert.equal(response.status, 202);
		assert.equal(response.body.requestId, requestId);
		assert.equal(response.body.principalId, "operator");
		assert.equal(JSON.stringify(response.body).includes("private follow-up"), false);
	}
	assert.deepEqual(f.calls.filter(({ method }) => method !== "recoverOperations").map(({ method }) => method), ["follow_up", "stop", "archive"]);
	assert.equal((await f.old({ path: `${base}/attach` })).status, 501);
});

test("A06: wrong principals and workspace grants are denied before session access", async (t) => {
	const f = await fixture(t);
	const created = await f.old(mutation({ workspaceId: "demo", prompt: "authorization fixture" }));
	const sessionPath = `/v1/sessions/${created.body.sessionId}`;
	assert.equal((await f.other({ path: sessionPath })).status, 403);
	assert.equal((await f.old({ path: "/v1/workspaces/other/sessions" })).status, 403);
	assert.equal((await f.other(mutation({ workspaceId: "other", prompt: "must not execute" }))).status, 403);
	assert.equal((await f.other({ path: "/v1/sessions" })).body.sessions.length, 0);
	assert.equal(f.calls.filter(({ method }) => method !== "recoverOperations").length, 0);
});

test("A06: operation lookup scopes create and session receipts before payload decoding", async (t) => {
	const f = await fixture(t);
	const created = await f.old(mutation({ workspaceId: "demo", prompt: "scoped receipt fixture" }));
	assert.equal(created.status, 202);
	const { sessionId, requestId } = created.body;
	const followUpId = randomUUID();
	f.apiStore.admitOperation({
		generation: "generation-1", principalId: "operator", requestId: followUpId, kind: "follow_up",
		target: sessionId, sessionId, runId: randomUUID(), payload: { prompt: "follow-up fixture" }, now: 100,
	});
	const lookup = (id) => ({ path: `/v1/operations/${id}`, headers: { "board-worker-generation": "generation-1" } });
	assert.equal((await f.rotated(lookup(followUpId))).status, 200);
	f.authorizer.grant({ certificateFingerprint: f.certs.clients.old.fingerprint, principalId: "operator", workspaceIds: ["other"] });
	const unknown = await f.old(lookup(randomUUID()));
	assert.equal(unknown.status, 404);

	// A row outside the grant must never reach the JSON decoder.
	const db = new DatabaseSync(f.ledgerPath);
	try {
		db.prepare("UPDATE operations SET payload = 'invalid JSON' WHERE request_id IN (?, ?)").run(requestId, followUpId);
	} finally {
		db.close();
	}
	for (const id of [requestId, followUpId]) {
		const hidden = await f.old(lookup(id));
		assert.equal(hidden.status, unknown.status);
		assert.deepEqual(hidden.body, unknown.body);
	}
});

test("A06: certificate and workspace revocation close streams and existing-connection retries recheck grants", async (t) => {
	const f = await fixture(t);
	const created = await f.old(mutation({ workspaceId: "demo", prompt: "revocation fixture" }));
	const stream = f.subscribe("old", `/v1/sessions/${created.body.sessionId}/events`);
	const res = await new Promise((resolve, reject) => { stream.once("response", resolve); stream.once("error", reject); });
	assert.equal(res.statusCode, 200);
	res.resume();
	const closed = new Promise((resolve) => res.once("close", resolve));
	const rotatedStream = f.subscribe("new", `/v1/sessions/${created.body.sessionId}/events`);
	const rotatedRes = await new Promise((resolve, reject) => { rotatedStream.once("response", resolve); rotatedStream.once("error", reject); });
	assert.equal(rotatedRes.statusCode, 200);
	rotatedRes.resume();
	let rotatedClosed = false;
	rotatedRes.once("close", () => { rotatedClosed = true; });
	f.authorizer.revoke({ certificateFingerprint: f.certs.clients.old.fingerprint, workspaceId: "demo" });
	await closed;
	await sleep(100);
	assert.equal(rotatedClosed, false, "revoking one overlap certificate must not close the other certificate stream");
	assert.equal((await f.old({ path: `/v1/sessions/${created.body.sessionId}` })).status, 403);
	assert.equal((await f.rotated({ path: `/v1/sessions/${created.body.sessionId}` })).status, 200);
	rotatedRes.destroy();
	rotatedStream.destroy();

	f.authorizer.revoke(f.certs.clients.new.fingerprint);
	const afterRevocation = await f.rotated().then((response) => response.status).catch(() => "connection-closed");
	assert.ok(afterRevocation === 403 || afterRevocation === "connection-closed");
});

test("A06: certificate revocation only visits live TLS sockets", { timeout: 5000 }, async (t) => {
	const f = await fixture(t);
	const disconnected = new Promise((resolve) => {
		f.api.server.once("secureConnection", (socket) => socket.once("close", () => resolve(socket)));
	});
	assert.equal((await f.old({ headers: { connection: "close" } })).status, 200);
	const closedSocket = await disconnected;
	const connected = once(f.api.server, "secureConnection");
	assert.equal((await f.old()).status, 200);
	const [liveSocket] = await connected;
	const closed = once(liveSocket, "close");
	const closedDestroy = t.mock.method(closedSocket, "destroy");
	const descriptor = Object.getOwnPropertyDescriptor(closedSocket, "destroyed");
	let closedStateReads = 0;
	Object.defineProperty(closedSocket, "destroyed", {
		configurable: true,
		get() { closedStateReads++; return true; },
	});
	try {
		f.authorizer.revoke(f.certs.clients.old.fingerprint);
	} finally {
		if (descriptor) Object.defineProperty(closedSocket, "destroyed", descriptor);
		else delete closedSocket.destroyed;
	}
	assert.equal(closedDestroy.mock.callCount(), 0);
	assert.equal(closedStateReads, 0);
	await closed;
});

test("A06: transport rejects missing client certificates and bounds mutation input", async (t) => {
	const f = await fixture(t);
	const oversized = await f.old(mutation({ workspaceId: "demo", prompt: "x".repeat(64 * 1024 + 1) }));
	assert.equal(oversized.status, 413);
	assert.equal(oversized.body.code, "prompt_too_large");
	const { port } = f.api.server.address();
	await assert.rejects(new Promise((resolve, reject) => {
		const req = https.get({ host: "127.0.0.1", port, servername: "localhost", ca: f.certs.tls.ca, path: "/v1/workspaces" }, resolve);
		req.on("error", reject);
	}), /certificate|handshake|alert|required/i);
});
