# Issue #306 Process-Phase Serialization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run process-class test files serially (`--test-concurrency=1`) in a second phase after the concurrent unit phase, with `npm test` as the unchanged single entry point and `ci.yml` untouched; narrow two self-nesting guards with forward name patterns.

**Architecture:** Pure partition/args/aggregation functions live in `test-support/test-partition.mjs`. A new pure orchestrator `runPhases(deps)` in `scripts/run-tests.mjs` drives two phase spawns with every effect injected; `runSuite`'s contract stays byte-identical (its `spawnTest` becomes the phase runner), so the 16 existing wrapper tests pass unchanged. Output is captured and re-emitted so pass counts can be parsed from TAP result rows.

**Tech Stack:** Node.js 22/24, `node:test`, `assert/strict`, ESM, child-process spawn with piped stdio.

## Global Constraints

- Work only in this worktree; never edit the main checkout.
- No `src/`, `runner/`, `.github/workflows/ci.yml`, dependency, test-name, or budget changes; no coverage-threshold change.
- Partition rule is exactly the five families in spec D2; the predicate must be defined once in `hasProcessCallSite`.
- `--test-concurrency=1` only when `major > 20`; the flag must precede the file list; below the threshold emit exactly one warning line and do not fail.
- `--test-name-pattern` must precede the target file in both narrowed guards; forward patterns only (never negative lookaheads).
- Phase order is unit → process; both phases always run; exit = 1 if any phase is non-zero or null.
- `runSuite(deps)` signature and return shape unchanged; `test/run-tests-wrapper.test.mjs` tests unchanged.
- Every five-family literal inside `test/test-partition.test.mjs` must be built by string concatenation so the file classifies itself as `unit`.
- Conventional commits, staged by file name, never `git add -A`.

---

### Task 1: Pure partition, args, and aggregation functions

**Files:**
- Create: `test-support/test-partition.mjs`
- Create: `test/test-partition.test.mjs` (truth-table tests only in this task; consistency guard arrives in Task 2)

**Interfaces:**
- Produces: `hasProcessCallSite(source): boolean`, `classifyTestFile(relPath, source): "process"|"unit"`, `supportsTestConcurrency(nodeVersion): boolean`, `buildPhaseArgs(nodeVersion, files): {args: string[], warning: string|null}`, `aggregatePhaseResults(results: {code:number|null}[]): number`.

**Acceptance IDs:** A1, A2, A3.

- [ ] **Step 1: Write the failing tests**

Create `test/test-partition.test.mjs` (tabs). All five-family literals are built by concatenation:

```js
import assert from "node:assert/strict";
import test from "node:test";

import { aggregatePhaseResults, buildPhaseArgs, classifyTestFile, hasProcessCallSite, supportsTestConcurrency } from "../test-support/test-partition.mjs";

// Family literals are concatenated so this file never matches its own predicate.
const F = {
	runner: (name) => `"${name}"`, // e.g. pty-runner.mjs referenced by filename
	scene: "-scen" + "ario.ts",
	helper: "ensure-coordinator-" + "helper.mjs",
	nested: '"' + "--te" + 'st"',
	ui: 'from "../src/ui/pty-' + 'attach"',
};

test("A1: each of the five process families is detected", () => {
	assert.equal(hasProcessCallSite(`spawn(${F.runner("runner/pty-runner.mjs")})`), true);
	assert.equal(hasProcessCallSite(`import x from "./s22-${F.scene}"`), true);
	assert.equal(hasProcessCallSite(`import { startCoordinator } from "../test-support/${F.helper}";`), true);
	assert.equal(hasProcessCallSite(`spawn(node, [${F.nested}, file])`), true);
	assert.equal(hasProcessCallSite(`import { attach } ${F.ui}.js";`), true);
});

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
	assert.deepEqual(modern, { args: ["--test", "--test-concurrency=1", "test/a.test.mjs", "test/b.test.mjs"], warning: null });
	const old = buildPhaseArgs("20.19.0", ["test/a.test.mjs"]);
	assert.deepEqual(old.args, ["--test", "test/a.test.mjs"], "no flag below Node 21");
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
```

- [ ] **Step 2: Verify RED**

Run: `node --test test/test-partition.test.mjs` — expected: module-resolution failure for `../test-support/test-partition.mjs`.

- [ ] **Step 3: Implement**

Create `test-support/test-partition.mjs`:

```js
/**
 * Test partition (issue #306). Pure functions only — no I/O, no env reads.
 *
 * The process class is defined by five source-level families (spec D2). This
 * predicate is the single definition; scripts/run-tests.mjs and the
 * consistency guard both consume it.
 */
const PROCESS_FAMILIES = [
	/(?:^|[^a-z])pty-runner\.mjs/,
	/(?:^|[^a-z])job-runner\.mjs/,
	/(?:^|[^a-z])state-coordinator\.mjs/,
	/[a-z0-9-]+-scenario\.ts/,
	/ensure-coordinator-helper\.mjs/,
	/"--test"/,
	/from\s+"\.\.\/src\/ui\/pty-attach/,
];

/** @param {string} source */
export function hasProcessCallSite(source) {
	return PROCESS_FAMILIES.some((re) => re.test(source));
}

/** @param {string} relPath @param {string} source @returns {"process" | "unit"} */
export function classifyTestFile(relPath, source) {
	if (!relPath.endsWith(".test.mjs")) return "unit";
	return hasProcessCallSite(source) ? "process" : "unit";
}

/** @param {string} nodeVersion @returns {boolean} — the flag is treated as Node 21+ (repo ruling, 2026-09-20) */
export function supportsTestConcurrency(nodeVersion) {
	const m = /^v?(\d+)\./.exec(String(nodeVersion ?? ""));
	return m !== null && Number(m[1]) > 20;
}

/**
 * @param {string} nodeVersion
 * @param {string[]} files
 * @returns {{args: string[], warning: string | null}}
 */
export function buildPhaseArgs(nodeVersion, files) {
	if (supportsTestConcurrency(nodeVersion)) {
		return { args: ["--test", "--test-concurrency=1", ...files], warning: null };
	}
	return {
		args: ["--test", ...files],
		warning: "run-tests: Node < 21 has no --test-concurrency; the process phase runs concurrently on this machine (CI is unaffected)",
	};
}

/** @param {{code: number | null}[]} results @returns {number} */
export function aggregatePhaseResults(results) {
	return results.some((r) => r.code !== 0) ? 1 : 0;
}
```

- [ ] **Step 4: Verify GREEN**

Run: `node --test test/test-partition.test.mjs` — expected 6 pass / 0 fail.

- [ ] **Step 5: Commit**

```bash
git add test-support/test-partition.mjs test/test-partition.test.mjs
git commit -m "test: add the test partition functions (issue #306)"
```

---

### Task 2: Consistency guard + self-classification pin

**Files:**
- Modify: `test/test-partition.test.mjs`

**Interfaces:**
- Consumes: `hasProcessCallSite`, `classifyTestFile` from Task 1.
- Produces: A4 static guard.

**Acceptance IDs:** A4 (and the A1 self-pin).

- [ ] **Step 1: Write the failing guard**

Append to `test/test-partition.test.mjs`:

```js
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIR = join(PACKAGE_ROOT, "test");

// Independent second implementation: different mechanism (includes on tokenized
// string literals) from the regex list in test-partition.mjs. Literals are
// concatenated so this file stays classified as unit.
function secondImplementation(source) {
	const tokens = [...source.matchAll(/"([^"\n]+)"/g)].map((m) => m[1]);
	const has = (frag) => tokens.some((t) => t.includes(frag));
	return (
		has("pty-" + "runner.mjs") || has("job-" + "runner.mjs") || has("state-" + "coordinator.mjs") ||
		has("-sce" + "nario.ts") || has("ensure-coordinator-" + "helper.mjs") ||
		source.includes('"' + "--te" + 'st"') || /from\s+"\.\.\/src\/ui\/pty-attach/.test(source)
	);
}

test("A4: the partition predicate agrees with an independent implementation on the real tree", () => {
	const files = readdirSync(TEST_DIR).filter((n) => n.endsWith(".test.mjs")).sort();
	const processFiles = [];
	for (const name of files) {
		const source = readFileSync(join(TEST_DIR, name), "utf8");
		assert.equal(hasProcessCallSite(source), secondImplementation(source), `disagreement on ${name}`);
		if (hasProcessCallSite(source)) processFiles.push(name);
	}
	assert.ok(processFiles.length > 0, "the process phase must not be empty");
	assert.equal(files.length, 186 + 1, "one new test file (this one) is added by issue #306");
});

test("A1: this guard file classifies itself as unit", () => {
	const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
	assert.equal(classifyTestFile("test/test-partition.test.mjs", self), "unit");
});
```

- [ ] **Step 2: Verify RED for the self-pin only if Task 1's literals leaked**

Run: `node --test test/test-partition.test.mjs`. If the self-pin fails, a literal escaped concatenation — fix the fixture, not the assertion.

- [ ] **Step 3: Commit**

```bash
git add test/test-partition.test.mjs
git commit -m "test: guard the partition against drift (issue #306)"
```

---

### Task 3: Two-phase orchestration in `scripts/run-tests.mjs`

**Files:**
- Modify: `scripts/run-tests.mjs`
- Modify: `test/run-tests-wrapper.test.mjs` (append only — the 16 existing tests stay untouched)
- Modify: `package.json`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: `classifyTestFile`, `buildPhaseArgs`, `aggregatePhaseResults` from Task 1.
- Produces: exported pure `runPhases(deps)`; `runSuite` unchanged; `main()` wires phases into `spawnTest`.

**Acceptance IDs:** A5 (one-shot procedure in Task 5), A6 (one-shot in Task 5), A8 (16 wrapper tests unchanged).

- [ ] **Step 1: Write the failing orchestration tests**

Append to `test/run-tests-wrapper.test.mjs` (import `runPhases` from the existing module import line):

```js
test("A6: runPhases runs both phases in order and aggregates failures", async () => {
	const calls = [];
	const logs = [];
	const result = await runPhases({
		nodeVersion: "24.0.0",
		phases: [{ name: "unit", files: ["test/a.test.mjs"] }, { name: "process", files: ["test/b.test.mjs"] }],
		spawnPhase: async (args) => { calls.push(args); return { code: args.includes("test/b.test.mjs") ? 1 : 0, stdout: "# pass 5\n", stderr: "" }; },
		log: (line) => logs.push(line),
	});
	assert.equal(result.exitCode, 1);
	assert.deepEqual(calls[0], ["--test", "test/a.test.mjs"]);
	assert.deepEqual(calls[1], ["--test", "--test-concurrency=1", "test/b.test.mjs"]);
	assert.ok(logs.some((l) => l.includes("== unit phase")), "unit header");
	assert.ok(logs.some((l) => l.includes("== process phase")), "process header");
	assert.ok(logs.includes("# pass 5"), "child output is forwarded verbatim");
});

test("A6: an old Node degrades with exactly one warning and no flag", async () => {
	const logs = [];
	const calls = [];
	await runPhases({
		nodeVersion: "20.19.0",
		phases: [{ name: "process", files: ["test/b.test.mjs"] }],
		spawnPhase: async (args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; },
		log: (line) => logs.push(line),
	});
	assert.deepEqual(calls[0], ["--test", "test/b.test.mjs"]);
	assert.equal(logs.filter((l) => l.includes("no --test-concurrency")).length, 1);
});
```

- [ ] **Step 2: Verify RED**

Run: `node --test test/run-tests-wrapper.test.mjs` — expected: 16 pass, 2 fail (`runPhases is not a function`).

- [ ] **Step 3: Implement**

In `scripts/run-tests.mjs`:

1. Add imports: `import { aggregatePhaseResults, buildPhaseArgs, classifyTestFile } from "../test-support/test-partition.mjs";`
2. Add a piped spawn that forwards verbatim and returns `{code, stdout, stderr}`:

```js
function spawnPhase(repoRoot, args) {
	return new Promise((settle) => {
		const child = spawn(process.execPath, args, { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => { stdout += chunk; process.stdout.write(chunk); });
		child.stderr.on("data", (chunk) => { stderr += chunk; process.stderr.write(chunk); });
		child.on("error", (error) => { console.error(`run-tests: failed to spawn a phase: ${describeError(error)}`); settle({ code: 1, stdout, stderr }); });
		child.on("close", (code, signal) => settle({ code: signal ? null : (code ?? 1), stdout, stderr }));
	});
}
```

3. Add the pure orchestrator (every effect injected):

```js
/**
 * Run both phases in order, forwarding child output verbatim. Pure
 * orchestration: spawn/log are injected so the unit tests drive it.
 * @param {{nodeVersion: string, phases: {name: string, files: string[], serial?: boolean}[], spawnPhase: (args: string[]) => Promise<{code: number|null, stdout: string, stderr: string}>, log: (line: string) => void}} deps
 * @returns {Promise<{exitCode: number, passTotal: number}>}
 */
export async function runPhases(deps) {
	const { nodeVersion, phases, spawnPhase, log } = deps;
	const results = [];
	let passTotal = 0;
	for (const phase of phases) {
		if (phase.files.length === 0) continue;
		const built = phase.serial ? buildPhaseArgs(nodeVersion, phase.files) : { args: ["--test", ...phase.files], warning: null };
		if (built.warning) log(built.warning);
		log(`== ${phase.name} phase (${phase.files.length} files${phase.serial ? ", serial" : ""}) :: node ${built.args.join(" ")} ==`);
		const result = await spawnPhase(built.args);
		results.push({ code: result.code });
		passTotal += countPass(result.stdout);
	}
	return { exitCode: aggregatePhaseResults(results), passTotal };
}

/** Count `# pass N` summary lines across TAP output (both phases). */
function countPass(stdout) {
	let total = 0;
	for (const m of stdout.matchAll(/^# pass (\d+)\s*$/gm)) total += Number(m[1]);
	return total;
}
```

4. In `main()`: classify files into `unitFiles`/`processFiles` via `classifyTestFile(path, readFileSync(join(repoRoot, path), "utf8"))`; honor `--phase=` from `process.argv` (`unit` / `process` / default `all`); pass `spawnTest: () => runPhases({ nodeVersion: process.versions.node, phases, spawnPhase: (args) => spawnPhase(repoRoot, args), log: (line) => console.log(line) })`. Map `exitCode` to the shape `runSuite` expects (return `{exitCode, signal: null}`).
5. After `runSuite` returns, `main()` logs `run-tests: pass total = N` from the orchestrator result (keep `runSuite`'s own return untouched).

- [ ] **Step 4: Verify GREEN**

Run: `node --test test/run-tests-wrapper.test.mjs` — expected 18 pass / 0 fail.

- [ ] **Step 5: Scripts and docs**

`package.json`: add `"test:unit": "node scripts/run-tests.mjs --phase=unit"` and `"test:process": "node scripts/run-tests.mjs --phase=process"`. Do not touch `test`, `test:coverage`, `test:perf`, `verify`.
`AGENTS.md` Commands block: add one line `npm run test:process # only the process-class files, run serially` right after the `npm test` line.

- [ ] **Step 6: Commit**

```bash
git add scripts/run-tests.mjs test/run-tests-wrapper.test.mjs package.json AGENTS.md
git commit -m "test: serialize the process phase in the suite runner (issue #306)"
```

---

### Task 4: Narrow the two self-nesting guards

**Files:**
- Modify: `test/frame-witness-quarantine-tap.test.mjs`
- Modify: `test/attach-entry-22-instrumentation.test.mjs`

**Interfaces:**
- Consumes: nothing new.
- Produces: forward `--test-name-pattern` before the target path.

**Acceptance IDs:** A7 (structural assertion in-suite; wall-clock recorded in Task 5).

- [ ] **Step 1: Add the structural assertion (failing first)**

In `test/frame-witness-quarantine-tap.test.mjs`, add inside the existing A7 test after `rows` is computed:

```js
	// Forward pattern must have filtered: only the two marker-failure rows are results.
	assert.equal(rows.length, 2, `pattern did not narrow the run\n${result.stdout}`);
```

In `test/attach-entry-22-instrumentation.test.mjs`, after the clean-direction rows are found:

```js
	// Only B/Q (plus the two non-budget cases of the file) may appear as result rows; pattern must not be ignored.
	assert.ok(resultRows(clean.stdout).length <= 4, `pattern did not narrow the run\n${clean.stdout}`);
```

- [ ] **Step 2: Verify RED**

Run both files. `frame-witness-quarantine-tap` fails with `rows.length` = 29 (pattern not yet applied). `attach-entry-22-instrumentation` still passes (4 rows) — this one's RED arrives structurally only if the pattern is misordered, which Step 4 guards.

- [ ] **Step 3: Apply the forward patterns (flag before target)**

- `frame-witness-quarantine-tap.test.mjs`: `["--test", "--test-reporter=tap", "--test-name-pattern", "internal marker failure", TARGET]`
- `attach-entry-22-instrumentation.test.mjs`: `["--test", "--test-reporter=tap", "--test-name-pattern", "step 22/24 (B|Q)", TARGET]` for BOTH the clean and the instrumented spawn.

- [ ] **Step 4: Verify GREEN and that misordering would be caught**

Run both files — pass. Then temporarily move the pattern flag after `TARGET` in one file and confirm the new structural assertion fails; restore.

- [ ] **Step 5: Commit**

```bash
git add test/frame-witness-quarantine-tap.test.mjs test/attach-entry-22-instrumentation.test.mjs
git commit -m "test: narrow the self-nesting guards with forward name patterns (issue #306)"
```

---

### Task 5: One-shot acceptance procedures and the full gate

**Files:** none (verification only; evidence goes to the report and the PR description)

**Acceptance IDs:** A5, A6, A7 (wall-clock record), A9.

- [ ] **Step 1: A5 — phases and conservation**

```bash
npm run test:unit 2>&1 | tee /tmp/a5-unit.log
npm run test:process 2>&1 | tee /tmp/a5-process.log
npm test 2>&1 | tee /tmp/a5-all.log
node --test test/*.test.mjs 2>&1 | tee /tmp/a5-direct.log
```

Check: both phase headers appear in `a5-all.log` with their full command lines; process header contains `--test-concurrency=1`; the two header file counts sum to the number of `.test.mjs` files (186 + 1 new = 187); `pass total` from `a5-all.log` equals the `ℹ pass` of `a5-direct.log`.

- [ ] **Step 2: A6 — failure aggregation end to end**

Create `test/zz-tmp-fail.integration.test.mjs` containing `import "../runner/pty-runner.mjs";` plus `test("fails", () => { assert.fail("injected"); })` (it matches the runner family). Run `npm test`; expect: unit phase header + its full run, process phase reports the failure, exit code non-zero. Delete the temp file; confirm `git status` clean.

- [ ] **Step 3: A7 — wall-clock record (not an assertion)**

Time both narrowed guards; record: expect `frame-witness-quarantine-tap` well under 5 s and `attach-entry-22-instrumentation` around 11 s or less.

- [ ] **Step 4: A9 — full gate**

```bash
npm run test:coverage 2>&1 | tee /tmp/a9-coverage.log
npm run verify 2>&1 | tee /tmp/a9-verify.log
```

Record the **coverage-phase wall-clock** (spec D6 待证项) from `a9-coverage.log` timestamps. Expect exit 0 for both; thresholds ≥ 85/80/70.

## Acceptance Traceability

| ID | Owning task | Evidence |
|---|---|---|
| A1 | Tasks 1–2 | Truth table + self-pin |
| A2 | Task 1 | Version truth table |
| A3 | Task 1 | Args shape, single warning line, aggregation |
| A4 | Task 2 | Independent implementation agreement on 187 files, non-empty |
| A5 | Task 5 Step 1 | Phase headers, counts, pass-total conservation |
| A6 | Task 3 (unit) + Task 5 Step 2 (end to end) | Both phases run; non-zero exit |
| A7 | Task 4 (structural) + Task 5 Step 3 (timing) | Rows narrowed; wall-clock recorded |
| A8 | Task 3 | 16 wrapper tests unchanged and green |
| A9 | Task 5 Step 4 | coverage + verify exit 0 |
| A10 | After PR authorization | CI dual matrix with phase headers |
| U1 / U2 | After merge | ≥5 main runs; wall-clock accounting incl. coverage phase |
