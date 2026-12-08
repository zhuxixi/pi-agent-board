import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRemoteBackend } from "../src/remote/client-backend.mjs";
import { groupRowsByFolder } from "../src/core/rows.mjs";

test("remote rows group by workspace without disturbing local folders", () => {
	const rows = ["a", "b", "c"].map((id) => ({
		meta: { id, name: id, cwd: "/work", repoCwd: "/work", remote: { workerId: "worker", workspaceId: "pilot" }, createdAt: 1 },
		state: { state: "running", summary: `preview ${id}` }, alive: true, hostAlive: true,
	}));
	const groups = groupRowsByFolder(rows, Date.now());
	assert.equal(groups.reduce((sum, group) => sum + group.rowCount, 0), 3);
	assert.equal(groups.flatMap((group) => group.folders).length, 1);
});

test("backend requires an HTTPS endpoint and a private cache location", () => {
	const cacheDir = mkdtempSync(join(tmpdir(), "remote-board-"));
	try {
		assert.throws(() => createRemoteBackend({ baseUrl: "http://localhost", certificate: "cert", cacheDir }), /HTTPS/);
		assert.throws(() => createRemoteBackend({ baseUrl: "https://localhost", cacheDir }), /required/);
	} finally { rmSync(cacheDir, { recursive: true, force: true }); }
});
