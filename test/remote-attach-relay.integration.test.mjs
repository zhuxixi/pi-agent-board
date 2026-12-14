import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

test("real PtyAttachComponent traverses the mTLS relay and survives restart/archive", () => {
	const scenario = join(fileURLToPath(new URL("../", import.meta.url)), "test-support", "remote-attach-relay-scenario.ts");
	assert.doesNotThrow(() => execFileSync(process.execPath, ["--experimental-transform-types", scenario], { encoding: "utf8", timeout: 60_000 }));
});
