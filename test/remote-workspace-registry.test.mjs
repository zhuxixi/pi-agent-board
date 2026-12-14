import test from "node:test";
import assert from "node:assert/strict";
import { createWorkspaceRegistry, resolveWorkspace } from "../src/remote/workspace-registry.mjs";

test("createWorkspaceRegistry validates and freezes configured workspace entries", () => {
	const registry = createWorkspaceRegistry([{ id: "ws-main", baseCheckout: "/srv/work/main", defaultBranch: "main", maxWriters: 3 }]);
	assert.deepEqual(resolveWorkspace(registry, "ws-main"), {
		baseCheckout: "/srv/work/main", defaultBranch: "main", maxWriters: 3,
	});
	assert.equal(Object.isFrozen(registry), true);
	assert.throws(() => createWorkspaceRegistry([{ id: "ws", baseCheckout: "relative", defaultBranch: "main" }]), /invalid checkout/);
	assert.throws(() => createWorkspaceRegistry([
		{ id: "ws", baseCheckout: "/srv/work/a", defaultBranch: "main" },
		{ id: "ws", baseCheckout: "/srv/work/b", defaultBranch: "main" },
	]), /unique/);
});
