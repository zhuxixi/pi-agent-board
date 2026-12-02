import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TARGET = "test/attach-frame-witness.integration.test.mjs";
const CASE_NAME = "internal marker failure revokes capability via onUnavailable";

function runTargetFile() {
	// node --test sets NODE_TEST_CONTEXT in the children it spawns; an inherited value makes
	// this nested `node --test` skip running files entirely ("recursive run" warning, empty
	// stdout), so it must be scrubbed to measure the real target file.
	const { NODE_TEST_CONTEXT, ...parentEnv } = process.env;
	return new Promise((resolve, reject) => {
		// --test-name-pattern must precede TARGET: node drops args after the first
		// positional path in --test mode, so a trailing pattern would be silently ignored
		// and the whole 29-case file would run behind the A7 structural assertion below.
		const child = spawn(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", "internal marker failure", TARGET], {
			cwd: PACKAGE_ROOT,
			env: parentEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
	});
}

test("A7: TAP runs owned and skips only legacy with the issue reason", { timeout: 240_000 }, async () => { // budget: the pattern narrows the spawn to the 2 marker-failure cases, but a misordered pattern silently runs the whole 29-case file (45.08s local); 4 min keeps that failure observable instead of a timeout
	const result = await runTargetFile();
	assert.equal(result.signal, null, result.stderr);
	assert.equal(result.code, 0, `target file failed\n${result.stdout}\n${result.stderr}`);
	const rows = result.stdout
		.split(/\r?\n/)
		// TAP prints a `# Subtest:` header before each result line; the header carries
		// the case name too, so only `ok`/`not ok` rows may be parsed as a case's outcome.
		.filter((line) => /^(?:not )?ok \d+ - /.test(line));
	// Forward pattern must have filtered: only the two marker-failure rows are results.
	assert.equal(rows.length, 2, `pattern did not narrow the run\n${result.stdout}`);
	const owned = rows.find((line) => line.includes(CASE_NAME) && line.includes("(owned main)"));
	const legacy = rows.find((line) => line.includes(CASE_NAME) && line.includes("(legacy main)"));
	assert.ok(owned, `owned TAP row missing\n${result.stdout}`);
	assert.match(owned, /^ok \d+ - /);
	assert.doesNotMatch(owned, /# SKIP/i);
	assert.ok(legacy, `legacy TAP row missing\n${result.stdout}`);
	// Node's TAP reporter escapes "#" as "\#" inside the skip directive (verified on
	// Node 20 and 24), so the trailing "\\?" accepts both escaped and bare forms.
	assert.match(legacy, /^ok \d+ - .*# SKIP issue \\?#95/);
});
