import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfiguredRemoteBackend } from "../src/remote/client-config.mjs";
import { remoteTlsCertificates } from "../test-support/remote-tls.mjs";

test("remote client config leaves local mode untouched when URL is absent", () => {
	assert.deepEqual(createConfiguredRemoteBackend({ env: {} }), { backend: null, error: null });
});

test("worker identity uses the configured fallback until the server reports an ID and preserves reports across restart", async (t) => {
	const { tls, clients: { operator } } = remoteTlsCertificates(t, ["operator"]);
	const root = mkdtempSync(join(tmpdir(), "remote-id-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [name, value] of Object.entries({ ca: tls.ca, cert: operator.cert, key: operator.key })) {
		writeFileSync(join(root, name), value, { mode: 0o600 });
	}
	let workerId;
	const server = createServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
		res.end(JSON.stringify(req.url === "/v1/workspaces" ? { generation: "g1", workerId, workspaces: [] } : { session: { workspaceId: "demo" } }));
	});
	server.listen(0, "127.0.0.1");
	t.after(() => new Promise((resolve) => server.close(resolve)));
	await once(server, "listening");
	const env = {
		AGENT_BOARD_REMOTE_URL: `https://127.0.0.1:${server.address().port}`,
		AGENT_BOARD_REMOTE_CA_FILE: join(root, "ca"),
		AGENT_BOARD_REMOTE_CERT_FILE: join(root, "cert"),
		AGENT_BOARD_REMOTE_KEY_FILE: join(root, "key"),
		AGENT_BOARD_REMOTE_WORKER_ID: "fallback-id",
	};
	async function checkIdentity(expected) {
		const { backend, error } = createConfiguredRemoteBackend({ env, root });
		assert.equal(error, null);
		try {
			await backend.refresh();
			assert.equal((await backend.attachTarget("session")).workerId, expected);
			assert.equal(JSON.parse(readFileSync(join(root, "remote-client", "worker.json"), "utf8")).workerId, expected);
		} finally {
			await backend.close();
		}
	}
	await checkIdentity("fallback-id");
	workerId = "server-id";
	await checkIdentity("server-id");
	workerId = undefined;
	await checkIdentity("server-id");
});

test("remote client config accepts protected credential paths and rejects missing credentials without leaking secrets", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "remote-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const paths = ["ca.pem", "client.pem", "client.key"].map((name) => join(dir, name));
	for (const [index, path] of paths.entries()) {
		writeFileSync(path, `fixture-secret-${index}`);
		chmodSync(path, 0o600);
	}
	const missing = createConfiguredRemoteBackend({ env: { AGENT_BOARD_REMOTE_URL: "https://localhost" }, root: dir });
	assert.equal(missing.backend, null);
	assert.match(missing.error, /CA, client certificate, and private key/);
	assert.equal(missing.error.includes("fixture-secret"), false);
	const configured = createConfiguredRemoteBackend({ env: {
		AGENT_BOARD_REMOTE_URL: "https://localhost",
		AGENT_BOARD_REMOTE_CA_FILE: paths[0],
		AGENT_BOARD_REMOTE_CERT_FILE: paths[1],
		AGENT_BOARD_REMOTE_KEY_FILE: paths[2],
		AGENT_BOARD_REMOTE_WORKER_ID: "fallback-worker",
	}, root: dir });
	assert.ok(configured.backend);
	assert.equal(configured.error, null);
	return configured.backend.close();
});

test("Issue #343: AGENT_BOARD_REMOTE_LABEL propagates hostLabel to remote rows and attachTarget without altering workerId", async (t) => {
	const { tls, clients: { operator } } = remoteTlsCertificates(t, ["operator"]);
	const root = mkdtempSync(join(tmpdir(), "remote-label-"));
	for (const [name, value] of Object.entries({ ca: tls.ca, cert: operator.cert, key: operator.key })) {
		writeFileSync(join(root, name), value, { mode: 0o600 });
	}
	const server = createServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
		if (req.url === "/v1/workspaces") {
			res.end(JSON.stringify({ generation: "g1", workerId: "7700K5G-MODULTRA", mode: "host-unified", workspaces: [{ workspaceId: "ws" }] }));
			return;
		}
		if (req.url === "/v1/sessions") {
			res.end(JSON.stringify({ sessions: [{ sessionId: "s1", workspaceId: "ws", name: "S1", state: "current" }] }));
			return;
		}
		if (req.url.startsWith("/v1/sessions/s1/events")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write('event: snapshot\ndata: {"cursor":"c1","snapshot":{"sessionId":"s1","workspaceId":"ws","state":"idle"}}\n\n');
			return;
		}
		res.writeHead(404);
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { backend, error } = createConfiguredRemoteBackend({
		env: {
			AGENT_BOARD_REMOTE_URL: `https://127.0.0.1:${server.address().port}`,
			AGENT_BOARD_REMOTE_CA_FILE: join(root, "ca"),
			AGENT_BOARD_REMOTE_CERT_FILE: join(root, "cert"),
			AGENT_BOARD_REMOTE_KEY_FILE: join(root, "key"),
			AGENT_BOARD_REMOTE_LABEL: "7700K",
		},
		root,
	});
	t.after(async () => {
		await backend?.close();
		await new Promise((resolve) => server.close(resolve));
		rmSync(root, { recursive: true, force: true });
	});
	assert.equal(error, null);
	await backend.refresh();
	const row = backend.rows().find((r) => r.meta.id === "s1");
	assert.equal(row.meta.remote.workerId, "7700K5G-MODULTRA");
	assert.equal(row.meta.remote.hostLabel, "7700K");
	const target = await backend.attachTarget("s1");
	assert.equal(target.workerId, "7700K5G-MODULTRA");
	assert.equal(target.hostLabel, "7700K");
});
