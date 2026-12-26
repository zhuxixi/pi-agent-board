import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { underCoverageInstrumentation } from "../test-support/instrumentation-gate.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TARGET = "test/attach-entry-22.test.mjs";
const CASE_B = "step 22/24 B: 25 ms continuous real-entry modern publish";
const CASE_Q = "step 22/24 Q: nonempty-then-quiet real-entry modern publish";

function runTarget(env) {
	return new Promise((resolve, reject) => {
		// Node 24's default reporter is spec even when piped; the guard parses TAP
		// result rows, so the child must be told to emit TAP (Node 22 piped TAP by
		// default — same output, now explicit). --test-name-pattern must precede
		// TARGET: node drops args after the first positional path in --test mode, so
		// a trailing pattern would be silently ignored and all 4 cases would run.
		const child = spawn(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern", "step 22/24 (B|Q)", TARGET], {
			cwd: PACKAGE_ROOT,
			env,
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

function resultRows(stdout) {
	return stdout.split(/\r?\n/)
		// `# Subtest:` headers carry the same names; only result rows are outcomes.
		.filter((line) => /^(?:not )?ok \d+ - /.test(line));
}

function cleanBaseEnv() {
	const { NODE_TEST_CONTEXT, NODE_V8_COVERAGE, ...base } = process.env;
	return base;
}

test("A4: B/Q run un-skipped in a clean environment", {
	timeout: 120_000,
	skip: underCoverageInstrumentation()
		? "issue #325: clean real-time 200 ms budget proof runs in plain suites, not under c8 coverage"
		: undefined,
}, async () => { // budget: the pattern narrows the spawn to B/Q; 2 min also absorbs a misordered pattern's full 4-case file
	const clean = await runTarget(cleanBaseEnv());
	assert.equal(clean.signal, null, clean.stderr);
	assert.equal(clean.code, 0, `clean run failed\n${clean.stdout}\n${clean.stderr}`);
	for (const name of [CASE_B, CASE_Q]) {
		const row = resultRows(clean.stdout).find((line) => line.includes(name));
		assert.ok(row, `clean TAP row missing for ${name}\n${clean.stdout}`);
		assert.match(row, /^ok \d+ - /);
		assert.doesNotMatch(row, /# SKIP/i);
	}
	// Exactly the B and Q rows are expected: the two non-budget cases of the file
	// do not match the pattern, so 4 rows would mean the pattern was ignored.
	assert.equal(resultRows(clean.stdout).length, 2, `pattern did not narrow the run\n${clean.stdout}`);
});

test("A4: B/Q skip under coverage instrumentation", { timeout: 60_000 }, async () => { // budget: both cases skip immediately under NODE_V8_COVERAGE; 1 min absorbs Node startup under c8
	const covDir = mkdtempSync(join(tmpdir(), "issue305-cov-"));
	try {
		const instrumented = await runTarget({ ...cleanBaseEnv(), NODE_V8_COVERAGE: covDir });
		assert.equal(instrumented.signal, null, instrumented.stderr);
		assert.equal(instrumented.code, 0, `instrumented run failed\n${instrumented.stdout}\n${instrumented.stderr}`);
		for (const name of [CASE_B, CASE_Q]) {
			const row = resultRows(instrumented.stdout).find((line) => line.includes(name));
			assert.ok(row, `instrumented TAP row missing for ${name}\n${instrumented.stdout}`);
			// Node's TAP escapes "#" as "\#" in skip directives; "\\?" = optional literal backslash.
			assert.match(row, /^ok \d+ - .*# SKIP issue \\?#305/);
		}
		assert.equal(resultRows(instrumented.stdout).length, 2, `pattern did not narrow the run\n${instrumented.stdout}`);
	} finally {
		rmSync(covDir, { recursive: true, force: true });
	}
});
