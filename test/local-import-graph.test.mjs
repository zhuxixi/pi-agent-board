import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectStaticImportGraph } from "../test-support/import-graph.mjs";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const REMOTE_DIR = join(ROOT_DIR, "src", "remote") + sep;

test("the walker resolves .js to the .ts sibling, ignores type-only imports and dynamic imports, and reports bare packages", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "agent-board-import-graph-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "entry.ts"), [
		'import type { Kind } from "./kind.js";',
		'import { value } from "./lib.js";',
		'import {} from "./empty-import.js";',
		'import "some-package";',
		'import "node:fs";',
		'export type { Kind as KindAgain } from "./kind.js";',
		'export * from "./lib.js";',
		'export {} from "./empty-export.js";',
		'void import("./dynamic.js");',
		"void value;",
		"",
	].join("\n"));
	writeFileSync(join(dir, "lib.ts"), "export const value = 1;\n");
	writeFileSync(join(dir, "kind.ts"), "export type Kind = string;\n");
	writeFileSync(join(dir, "empty-import.ts"), "export {};\n");
	writeFileSync(join(dir, "empty-export.ts"), "export {};\n");
	writeFileSync(join(dir, "dynamic.ts"), "export const dynamic = 1;\n");

	const graph = collectStaticImportGraph(join(dir, "entry.ts"));

	assert.deepEqual(
		graph.files.sort(),
		[join(dir, "entry.ts"), join(dir, "lib.ts"), join(dir, "empty-import.ts"), join(dir, "empty-export.ts")].sort(),
		"type-only and dynamic targets are not reached; empty import/export clauses are runtime dependencies",
	);
	assert.deepEqual(graph.bareSpecifiers, ["some-package"], "bare package specifiers are reported; node: builtins are not");
});

// Issue #314: a local extension load must not evaluate anything under
// src/remote/ (the HTTPS client) or the ws package (the attach transport).
test("the extension's static import graph reaches no remote-only module or ws", () => {
	const graph = collectStaticImportGraph(join(ROOT_DIR, "src", "index.ts"));
	const remoteFiles = graph.files.filter((file) => file.startsWith(REMOTE_DIR));
	assert.deepEqual(remoteFiles, [], "local startup must not statically import src/remote/");
	assert.equal(graph.bareSpecifiers.includes("ws"), false, `local startup must not load ws (bare specifiers: ${graph.bareSpecifiers.join(", ")})`);
});
