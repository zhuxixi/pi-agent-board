import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const PROBE = join(ROOT_DIR, "test-support", "launch-field-wrap-probe.ts");

// Issue #314: arrow keys must wrap over the fields the launch dialog actually
// renders. Local mode has no workspace field, so Down from action returns to
// the Start button instead of focusing an invisible field.
test("launch dialog arrow keys wrap over rendered fields", () => {
	const out = execFileSync(process.execPath, ["--experimental-transform-types", PROBE], {
		encoding: "utf8",
		timeout: 30_000,
	});
	const result = JSON.parse(out);
	assert.deepEqual(result.localSequence, [0, 4, 0, 4], "local: action -> Start -> action");
	assert.equal(result.localRendersWorkspace, false, "local mode renders no workspace field");
	assert.deepEqual(result.remoteSequence, [0, 5, 0, 5], "remote: action -> workspace -> Start -> workspace");
	assert.equal(result.remoteRendersWorkspace, true, "remote mode renders the workspace field");
});
