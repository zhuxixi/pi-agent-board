import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { aggregatePhaseResults, buildPhaseArgs, classifyTestFile, hasProcessCallSite, supportsTestConcurrency } from "../test-support/test-partition.mjs";

// Family literals are concatenated so this file never matches its own predicate.
const F = {
	runner: (name) => `"${name}"`, // e.g. runner entry filenames
	scene: "-scen" + "ario.ts",
	helper: "ensure-coordinator-" + "helper.mjs",
	nested: '"' + "--te" + 'st"',
	ui: 'from "../src/ui/pty-' + 'attach"',
};

test("A1: each of the five process families is detected", () => {
	assert.equal(hasProcessCallSite(`spawn(${F.runner("runner/pty-" + "runner.mjs")})`), true);
	assert.equal(hasProcessCallSite(`import x from "./s22-${F.scene}"`), true);
	assert.equal(hasProcessCallSite(`import { startCoordinator } from "../test-support/${F.helper}";`), true);
	assert.equal(hasProcessCallSite(`spawn(node, [${F.nested}, file])`), true);
	assert.equal(hasProcessCallSite(`import { attach } ${F.ui}.js";`), true);
});

// The A3 expected tokens are also family literals, so they are concatenated too.
const T = "--" + "test";
const TC = "--" + "test-concurrency=1";

test("A1: short-lived CLI smoke/probe spawns and plain tests are unit", () => {
	assert.equal(hasProcessCallSite(`spawn(node, ["--experimental-transform-types", "test-support/dashboard-fold-smoke.ts"])`), false);
	assert.equal(hasProcessCallSite(`import x from "../src/core/store.mjs"; assert.equal(x, 1);`), false);
});

test("A1: classifyTestFile routes by predicate and defaults non-test paths to unit", () => {
	assert.equal(classifyTestFile("test/a.test.mjs", `import "${F.helper}"`), "process");
	assert.equal(classifyTestFile("test/b.test.mjs", "assert.equal(1, 1)"), "unit");
	assert.equal(classifyTestFile("test-support/x.mjs", `import "${F.helper}"`), "unit");
});

test("A2: --test-concurrency is gated at Node 21+", () => {
	for (const v of ["21.0.0", "22.11.0", "24.22.1"]) assert.equal(supportsTestConcurrency(v), true, v);
	for (const v of ["20.19.0", "20.10.0", "19.9.0", "18.19.0", "garbage", ""]) assert.equal(supportsTestConcurrency(v), false, v);
});

test("A3: buildPhaseArgs puts the flag before the files, or degrades with one warning", () => {
	const modern = buildPhaseArgs("24.0.0", ["test/a.test.mjs", "test/b.test.mjs"]);
	assert.deepEqual(modern, { args: [T, TC, "test/a.test.mjs", "test/b.test.mjs"], warning: null });
	const old = buildPhaseArgs("20.19.0", ["test/a.test.mjs"]);
	assert.deepEqual(old.args, [T, "test/a.test.mjs"], "no flag below Node 21");
	assert.match(old.warning ?? "", /--test-concurrency/);
	assert.equal((old.warning ?? "").split("\n").length, 1, "exactly one warning line");
	assert.equal(buildPhaseArgs("garbage", []).warning !== null, true);
});

test("A3: any failed or abnormal phase fails the whole run", () => {
	assert.equal(aggregatePhaseResults([{ code: 0 }, { code: 0 }]), 0);
	assert.equal(aggregatePhaseResults([{ code: 0 }, { code: 1 }]), 1);
	assert.equal(aggregatePhaseResults([{ code: null }, { code: 0 }]), 1);
	assert.equal(aggregatePhaseResults([]), 0);
});

test("A1: this test file classifies itself as unit", () => {
	const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
	assert.equal(hasProcessCallSite(self), false);
});
