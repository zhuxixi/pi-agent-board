import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_WORKER_MODE, readWorkerConfig } from "../src/remote/worker-config.mjs";
import { HOST_UNIFIED_DEFAULT_MAX_WRITERS, PILOT_MAX_WRITERS } from "../src/remote/workspace-registry.mjs";

const FINGERPRINT_A = "a".repeat(64);
const FINGERPRINT_B = "b".repeat(64);

function baseConfig(overrides = {}) {
	return {
		generation: "gen-1",
		workerId: "worker-7700k",
		boardRoot: "/tmp/board",
		apiDatabasePath: "/tmp/api.sqlite",
		executorDatabasePath: "/tmp/executor.sqlite",
		executorSocketPath: "/run/pi-agent-board-remote/executor.sock",
		api: { host: "127.0.0.1", port: 8443 },
		tls: { caPath: "/tmp/ca.pem", certPath: "/tmp/server.pem", keyPath: "/tmp/server.key" },
		workspaces: [
			{ id: "repo-a", baseCheckout: "/tmp/repos/a", defaultBranch: "main" },
		],
		grants: [
			{ certificateFingerprint: FINGERPRINT_A, principalId: "laptop", workspaceIds: ["repo-a"] },
		],
		...overrides,
	};
}

function parse(config) {
	return readWorkerConfig({ AGENT_BOARD_REMOTE_WORKER_CONFIG: JSON.stringify(config) });
}

test("worker-config: defaults to isolated-worker with PILOT_MAX_WRITERS and empty allowedRoots", () => {
	const cfg = parse(baseConfig());
	assert.equal(cfg.mode, DEFAULT_WORKER_MODE);
	assert.equal(cfg.mode, "isolated-worker");
	assert.equal(cfg.maxWritersLimit, PILOT_MAX_WRITERS);
	assert.deepEqual(cfg.allowedRoots, []);
	assert.deepEqual(cfg.grants, [{
		certificateFingerprint: FINGERPRINT_A,
		principalId: "laptop",
		workspaceIds: ["repo-a"],
	}]);
});

test("worker-config: isolated-worker rejects hostAccess, allowedRoots, and maxWritersLimit > 3", () => {
	assert.throws(() => parse(baseConfig({
		grants: [{ certificateFingerprint: FINGERPRINT_A, principalId: "laptop", workspaceIds: ["repo-a"], hostAccess: true }],
	})), /invalid_worker_config/);

	assert.throws(() => parse(baseConfig({
		allowedRoots: ["/tmp/repos"],
	})), /invalid_worker_config/);

	assert.throws(() => parse(baseConfig({
		maxWritersLimit: 4,
	})), /invalid_worker_config/);

	assert.throws(() => parse(baseConfig({
		workspaces: [{ id: "repo-a", baseCheckout: "/tmp/repos/a", defaultBranch: "main", maxWriters: 4 }],
	})), /invalid_worker_config/);

	assert.throws(() => parse(baseConfig({ mode: "unknown-mode" })), /invalid_worker_config/);
});

test("worker-config: host-unified accepts hostAccess, normalized allowedRoots, and configurable maxWritersLimit", () => {
	const cfg = parse(baseConfig({
		mode: "host-unified",
		allowedRoots: ["/tmp/repos/", "/tmp/repos", "/tmp/work/..//projects"],
		maxWritersLimit: 24,
		workspaces: [
			{ id: "repo-a", baseCheckout: "/tmp/repos/a", defaultBranch: "main", maxWriters: 12 },
		],
		grants: [
			{ certificateFingerprint: FINGERPRINT_A.toUpperCase().match(/../g).join(":"), principalId: "laptop", workspaceIds: [], hostAccess: true },
			{ certificateFingerprint: FINGERPRINT_B, principalId: "scoped", workspaceIds: ["repo-a"], hostAccess: false },
		],
	}));
	assert.equal(cfg.mode, "host-unified");
	assert.equal(cfg.maxWritersLimit, 24);
	assert.deepEqual(cfg.allowedRoots, ["/tmp/repos", "/tmp/projects"]);
	assert.deepEqual(cfg.grants, [
		{ certificateFingerprint: FINGERPRINT_A, principalId: "laptop", workspaceIds: [], hostAccess: true },
		{ certificateFingerprint: FINGERPRINT_B, principalId: "scoped", workspaceIds: ["repo-a"] },
	]);
});

test("worker-config: host-unified defaults maxWritersLimit to 16 and rejects bounds violations", () => {
	const cfg = parse(baseConfig({ mode: "host-unified" }));
	assert.equal(cfg.maxWritersLimit, HOST_UNIFIED_DEFAULT_MAX_WRITERS);

	assert.throws(() => parse(baseConfig({ mode: "host-unified", maxWritersLimit: 0 })), /invalid_worker_config/);
	assert.throws(() => parse(baseConfig({ mode: "host-unified", maxWritersLimit: 65 })), /invalid_worker_config/);
	assert.throws(() => parse(baseConfig({ mode: "host-unified", allowedRoots: ["relative/path"] })), /invalid_worker_config/);
	assert.throws(() => parse(baseConfig({
		mode: "host-unified",
		grants: [{ certificateFingerprint: FINGERPRINT_A, principalId: "laptop", workspaceIds: [], hostAccess: "yes" }],
	})), /invalid_worker_config/);
});
