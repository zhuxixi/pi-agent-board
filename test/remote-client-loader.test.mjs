import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteAttachTransportFactory, createRemoteConfigLoader } from "../src/core/remote-client-loader.mjs";

test("remote config loader never imports in local mode", async () => {
	let imports = 0;
	const loader = createRemoteConfigLoader({
		env: {},
		importConfig: () => {
			imports += 1;
			return Promise.reject(new Error("must not import in local mode"));
		},
	});
	assert.deepEqual(await loader.load(), { backend: null, error: null });
	assert.deepEqual(await loader.load(), { backend: null, error: null });
	assert.equal(imports, 0);
});

test("remote config loader imports once when configured and memoizes the result", async () => {
	let imports = 0;
	const backend = { close() {} };
	const configured = { backend, error: null };
	const env = { AGENT_BOARD_REMOTE_URL: "https://worker.example" };
	const loader = createRemoteConfigLoader({
		env,
		root: "/board-root",
		importConfig: async () => {
			imports += 1;
			return {
				createConfiguredRemoteBackend: (options) => {
					assert.deepEqual(options, { env, root: "/board-root" });
					return configured;
				},
			};
		},
	});

	assert.equal(await loader.load(), configured);
	assert.equal(await loader.load(), configured);
	assert.equal(imports, 1, "the configured module is evaluated once per extension lifetime");
});

test("remote config loader degrades to local mode without leaking the import error", async () => {
	const loader = createRemoteConfigLoader({
		env: { AGENT_BOARD_REMOTE_URL: "https://worker.example" },
		importConfig: () => Promise.reject(new Error("private key at /home/user/.config/secret.pem is unreadable")),
	});

	const result = await loader.load();
	assert.equal(result.backend, null);
	assert.match(result.error, /local mode remains available/);
	assert.equal(result.error.includes("secret.pem"), false);
});

test("remote config loader closes a loaded backend once", async () => {
	let closes = 0;
	let imports = 0;
	const configured = { backend: { async close() { closes += 1; } }, error: null };
	const loader = createRemoteConfigLoader({
		env: { AGENT_BOARD_REMOTE_URL: "https://worker.example" },
		importConfig: async () => {
			imports += 1;
			return { createConfiguredRemoteBackend: () => configured };
		},
	});
	assert.equal(await loader.load(), configured);
	await loader.close();
	assert.equal(await loader.load(), configured, "the memoized config survives close");
	assert.equal(imports, 1, "close must not reset the lifetime memoization");
	await loader.close();
	assert.equal(closes, 1, "repeated close is idempotent");
});

test("remote attach builds its transport through the dynamically imported module", async () => {
	const tls = { cert: "cert", key: "key", ca: "ca" };
	const fakeRemoteBackend = {
		attachTarget: async () => ({ url: "wss://worker.example/attach" }),
		attachTls: () => tls,
	};
	let imports = 0;
	let received = null;
	const transport = {
		write: () => true,
		destroy: () => transport,
		end: () => transport,
	};
	const target = await fakeRemoteBackend.attachTarget("session-1");
	const factory = await createRemoteAttachTransportFactory({ url: target.url, tls: fakeRemoteBackend.attachTls() }, async () => {
		imports += 1;
		return {
			openAttachTransport: (options) => {
				received = options;
				return transport;
			},
		};
	});

	assert.equal(imports, 1);
	const built = factory();
	assert.deepEqual(received, { url: "wss://worker.example/attach", tls });
	assert.equal(built, transport);
	transport.destroy();
});

test("remote attach transport failure stays local-safe and non-secret", async () => {
	await assert.rejects(
		createRemoteAttachTransportFactory({ url: "wss://worker.example/attach", tls: {} }, () => Promise.reject(new Error("cannot find ws at /secret/path"))),
		(error) => {
			assert.match(error.message, /remote attach transport unavailable/i);
			assert.equal(error.message.includes("secret"), false);
			return true;
		},
	);
});
