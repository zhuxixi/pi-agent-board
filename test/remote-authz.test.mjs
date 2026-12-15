import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAuthorizer } from "../src/remote/authz.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";

const FP_HOST = "1".repeat(64);
const FP_SCOPED = "2".repeat(64);
const FP_UNKNOWN = "3".repeat(64);

function createFixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "ab-authz-"));
	const store = openRequestStore(join(dir, "api.sqlite"), { mode: "host-unified", maxWritersLimit: 16 });
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const authorizer = createAuthorizer({ store });
	return { store, authorizer };
}

test("authz: hostAccess grant authorizes any session workspace while scoped grant rejects host-local", (t) => {
	const { authorizer } = createFixture(t);
	authorizer.grant({ certificateFingerprint: FP_HOST, principalId: "laptop", workspaceIds: ["repo-a"], hostAccess: true });
	authorizer.grant({ certificateFingerprint: FP_SCOPED, principalId: "ci", workspaceIds: ["repo-a"] });

	assert.equal(authorizer.hasHostAccess(FP_HOST), true);
	assert.equal(authorizer.hasHostAccess(FP_SCOPED), false);
	assert.equal(authorizer.hasHostAccess(FP_UNKNOWN), false);

	assert.deepEqual(
		authorizer.authorize({ certificateFingerprint: FP_HOST, workspaceId: "host-local", sessionId: "s1" }),
		{ principalId: "laptop", certificateFingerprint: FP_HOST, hostAccess: true },
	);
	assert.deepEqual(
		authorizer.authorize({ certificateFingerprint: FP_SCOPED, workspaceId: "repo-a", sessionId: "s2" }),
		{ principalId: "ci", certificateFingerprint: FP_SCOPED },
	);
	assert.throws(
		() => authorizer.authorize({ certificateFingerprint: FP_SCOPED, workspaceId: "host-local", sessionId: "s1" }),
		(err) => err.status === 403 && err.code === "forbidden",
	);
});

test("authz: revoking a hostAccess certificate emits a global revocation notice and immediately blocks access", (t) => {
	const { authorizer } = createFixture(t);
	authorizer.grant({ certificateFingerprint: FP_HOST, principalId: "laptop", workspaceIds: ["repo-a"], hostAccess: true });

	const notices = [];
	const unsub = authorizer.onRevocation((notice) => notices.push(notice));
	t.after(unsub);

	const revoked = authorizer.revoke(FP_HOST);
	assert.deepEqual(revoked, [{ certificateFingerprint: FP_HOST, principalId: "laptop" }]);
	assert.deepEqual(notices, [{ certificateFingerprint: FP_HOST, principalId: "laptop" }]);
	assert.equal(authorizer.hasHostAccess(FP_HOST), false);
	assert.throws(
		() => authorizer.authorize({ certificateFingerprint: FP_HOST }),
		(err) => err.status === 403 && err.code === "forbidden",
	);
});

test("authz: workspace-scoped revocation on a hostAccess grant clears hostAccess and emits global notice", (t) => {
	const { authorizer } = createFixture(t);
	authorizer.grant({ certificateFingerprint: FP_HOST, principalId: "laptop", workspaceIds: ["repo-a", "repo-b"], hostAccess: true });

	const notices = [];
	authorizer.onRevocation((notice) => notices.push(notice));

	authorizer.revoke({ certificateFingerprint: FP_HOST, workspaceId: "repo-a" });
	assert.equal(authorizer.hasHostAccess(FP_HOST), false);
	assert.deepEqual(notices, [{ certificateFingerprint: FP_HOST, principalId: "laptop" }]);
	assert.equal(notices[0].workspaceId, undefined);

	// Remaining explicit workspace still works, while host-local and revoked repo-a are denied.
	assert.equal(authorizer.authorize({ certificateFingerprint: FP_HOST, workspaceId: "repo-b" }).principalId, "laptop");
	assert.throws(() => authorizer.authorize({ certificateFingerprint: FP_HOST, workspaceId: "repo-a" }), /forbidden/);
	assert.throws(() => authorizer.authorize({ certificateFingerprint: FP_HOST, workspaceId: "host-local" }), /forbidden/);
});

test("authz: removing the last workspace of a scoped grant deletes it and emits a global notice", (t) => {
	const { authorizer } = createFixture(t);
	authorizer.grant({ certificateFingerprint: FP_SCOPED, principalId: "ci", workspaceIds: ["repo-a"] });

	const notices = [];
	authorizer.onRevocation((notice) => notices.push(notice));

	authorizer.revoke({ certificateFingerprint: FP_SCOPED, workspaceId: "repo-a" });
	assert.deepEqual(notices, [{ certificateFingerprint: FP_SCOPED, principalId: "ci" }]);
	assert.throws(() => authorizer.authorize({ certificateFingerprint: FP_SCOPED }), /forbidden/);
});
