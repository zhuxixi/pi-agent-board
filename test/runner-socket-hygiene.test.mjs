// Issue #311 hygiene gate: the frame-witness integration harness must open every
// runner socket through the shared factory in test-support/runner-socket.mjs.
// The factory installs an `error` handler, so a peer reset during runner cleanup
// (child onUnavailable -> runner cleanup -> close) is absorbed instead of
// surfacing as an uncaught `read ECONNRESET` that kills the whole test-file
// process — the exact CI failure frame from runs 46326706342 and 46329540519.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { openSocket } from "../test-support/runner-socket.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TARGETS = [
	{ path: "test/attach-frame-witness.integration.test.mjs", minFactoryCalls: 30 },
	{ path: "test/attach-frame-witness.real.test.mjs", minFactoryCalls: 2 },
	{ path: "test/attach-frame-witness.epoch.real.test.mjs", minFactoryCalls: 2 },
];

test("A1: a factory-opened socket survives a peer reset instead of crashing the process", async () => {
	const server = createServer((conn) => {
		conn.write("x");
		setTimeout(() => {
			try {
				conn.resetAndDestroy();
			} catch {
				/* already gone */
			}
		}, 20);
	});
	let client;
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		client = openSocket({ port: server.address().port, host: "127.0.0.1" });
		await once(client, "connect");
		// The reset lands ~20 ms after connect. Reaching the assertions below means
		// the process did not throw: without the factory's error handler the
		// ECONNRESET is an uncaught exception (the CI crash), not a test failure.
		await new Promise((r) => setTimeout(r, 2000));
		assert.ok(client.listenerCount("error") >= 1, "openSocket keeps an error handler installed");
	} finally {
		if (client) client.destroy();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("A2: the frame-witness harnesses open sockets only through the factory", () => {
	for (const target of TARGETS) {
		const source = readFileSync(join(PACKAGE_ROOT, target.path), "utf8");
		// Strip the import line first: importing createConnection is not itself the
		// bug; bare call sites that skip the error handler are.
		const stripped = source.split("\n").filter((line) => !/^import .*createConnection/.test(line)).join("\n");
		const bare = (stripped.match(/\bcreateConnection\(/g) ?? []).length;
		assert.equal(bare, 0, `no direct createConnection( call sites may remain in ${target.path}`);
		const viaFactory = (source.match(/\bopenSocket\(/g) ?? []).length;
		assert.ok(viaFactory >= target.minFactoryCalls, `expected at least ${target.minFactoryCalls} openSocket( call sites in ${target.path}, found ${viaFactory}`);
	}
});
