import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfiguredRemoteBackend } from "../src/remote/client-config.mjs";

test("remote client config leaves local mode untouched when URL is absent", () => {
	assert.deepEqual(createConfiguredRemoteBackend({ env: {} }), { backend: null, error: null });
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
	}, root: dir });
	assert.ok(configured.backend);
	assert.equal(configured.error, null);
	return configured.backend.close();
});
