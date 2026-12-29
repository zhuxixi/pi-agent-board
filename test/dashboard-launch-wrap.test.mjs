import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const PROBE = join(ROOT_DIR, "test-support", "launch-field-wrap-probe.ts");

// Issues #314, #346, #379: arrow keys must wrap over the fields the launch dialog
// actually renders as interactive. Local mode has no workspace field; remote
// mode places workspace first, skips read-only remote placeholders on
// isolated-worker, and exposes cwd/model/thinking (no worktree toggle) on host-unified.
test("launch dialog arrow keys wrap over rendered fields", () => {
	const out = execFileSync(process.execPath, ["--experimental-transform-types", PROBE], {
		encoding: "utf8",
		timeout: 30_000,
	});
	const result = JSON.parse(out);
	assert.deepEqual(result.localSequence, [0, 4, 0, 4], "local: action -> Start -> action");
	assert.equal(result.localRendersWorkspace, false, "local mode renders no workspace field");
	assert.deepEqual(result.remoteDefaultLocalSequence, [0, 5, 0], "remote-enabled default Local: wraps 6 interactive fields (0..5)");
	assert.deepEqual(result.remoteSequence, [0, 1, 2, 0, 2], "isolated remote: Start -> workspace -> action -> Start -> action");
	assert.equal(result.remoteRendersWorkspace, true, "remote mode renders the workspace field");
	assert.equal(result.remoteWorkspaceBeforeCwd, true, "workspace field appears first, before cwd");
	assert.equal(result.remoteShowsWorktreePlaceholder, true, "isolated remote shows remote worktree placeholder instead of local cwd");
	assert.equal(result.remoteShowsModelDefaultPlaceholder, true, "isolated remote shows remote host default instead of local model/thinking");
	assert.equal(result.remoteLeaksLocalRoot, false, "isolated remote dialog must never display local root cwd");
	assert.deepEqual(result.hostUnifiedSequence, [0, 5, 0, 5], "host-unified remote: wraps 6 interactive fields (0..5)");
	assert.equal(result.hostUnifiedRendersWorktree, false, "host-unified omits the removed worktree toggle");
	assert.equal(result.hostUnifiedRendersRemoteCwd, true, "host-unified formats remote cwd relative to remote homeDir");
	assert.equal(result.hostUnifiedRendersRemoteModel, true, "host-unified renders remote host model");
});
