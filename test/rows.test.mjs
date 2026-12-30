import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GENERIC_STATUS_TEXT } from "../src/core/derive.mjs";
import { filterRows, formatRemoteHostLabel, groupRows, groupRowsByFolder, isFilterQuery, neighborAfterRemoval, nextVisibleIdAfterRemoval, parseFilter, rowState, rowView, stateColor, stateGlyph } from "../src/core/rows.mjs";
import { createView, listRows } from "../src/core/store.mjs";
import { GROUP_LABELS, GROUP_ORDER, SEMANTIC_STATES } from "../src/core/types.mjs";

/** @returns {import("../src/core/store.mjs").Row} */
function row(id, semanticState, extra = {}) {
	return {
		meta: {
			id,
			name: extra.name ?? id,
			cwd: extra.cwd ?? "/repo",
			repoCwd: extra.repoCwd ?? "/repo",
			worktreeMode: extra.worktreeMode ?? "off",
			pinned: extra.pinned ?? false,
			updatedAt: extra.updatedAt ?? 0,
			createdAt: extra.createdAt ?? 0,
		},
		state: {
			semanticState,
			summary: extra.summary ?? "",
			lastActivityAt: extra.lastActivityAt ?? 0,
			lastVisitedAt: extra.lastVisitedAt ?? null,
			lastAgentActivityAt: extra.lastAgentActivityAt ?? null,
		},
		alive: extra.alive ?? false,
		codeRefs: extra.codeRefs ?? null,
	};
}

test("rowState defaults to queued", () => {
	assert.equal(rowState({ meta: {}, state: null, alive: false }), "queued");
	assert.equal(rowState(row("x", "working")), "working");
});

test("groupRows orders by GROUP_ORDER and omits empty groups", () => {
	const rows = [row("a", "completed"), row("b", "needs_input"), row("c", "working")];
	const groups = groupRows(rows, 0);
	assert.deepEqual(groups.map((g) => g.state), ["working", "needs_input", "completed"]);
});

test("groupRows sorts pinned first then creation order (oldest first)", () => {
	const rows = [
		row("a", "working", { createdAt: 100 }),
		row("b", "working", { createdAt: 300 }),
		row("c", "working", { createdAt: 200, pinned: true }),
	];
	const [working] = groupRows(rows, 1000);
	assert.deepEqual(working.rows.map((r) => r.id), ["c", "a", "b"]);
});

test("groupRows ignores activity recency so order stays stable", () => {
	const rows = [
		row("a", "working", { createdAt: 100, lastActivityAt: 900 }),
		row("b", "working", { createdAt: 200, lastActivityAt: 100 }),
	];
	const [working] = groupRows(rows, 1000);
	assert.deepEqual(working.rows.map((r) => r.id), ["a", "b"]);
});

test("rows missing meta.createdAt fall back to 0, not updatedAt", () => {
	const legacy = row("a", "working", { updatedAt: 999 });
	delete legacy.meta.createdAt;
	const fresh = row("b", "working", { createdAt: 100 });
	const [working] = groupRows([legacy, fresh], 1000);
	assert.deepEqual(working.rows.map((r) => r.id), ["a", "b"]);
});

test("rowView exposes folder place for dashboard rows", () => {
	const view = rowView(row("a", "working", { repoCwd: "/Users/me/project-a" }), 0);
	assert.equal(view.place, "project-a");
	assert.equal(view.folderName, "project-a");
	assert.equal(view.folderPath, "/Users/me/project-a");
	assert.equal(rowView(row("b", "working", { repoCwd: "/Users/me/project-b", worktreeMode: "worktree" }), 0).place, "project-b⌥");
});

test("groupRowsByFolder nests rows by folder inside each stage", () => {
	const rows = [
		row("a", "working", { repoCwd: "/repo/r-code", createdAt: 300 }),
		row("b", "working", { repoCwd: "/repo/pi-agents-view", createdAt: 100 }),
		row("c", "working", { repoCwd: "/repo/r-code", createdAt: 200 }),
		row("d", "completed", { repoCwd: "/repo/r-code", createdAt: 400 }),
	];
	const groups = groupRowsByFolder(rows, 1000);
	assert.deepEqual(groups.map((g) => g.state), ["working", "completed"]);
	assert.deepEqual(groups[0].folders.map((f) => f.name), ["pi-agents-view", "r-code"]);
	assert.deepEqual(groups[0].folders[1].rows.map((r) => r.id), ["c", "a"]);
	assert.equal(groups[1].folders[0].name, "r-code");
});

test("groupRowsByFolder keeps folder order stable regardless of activity", () => {
	const rows = [
		row("a", "working", { repoCwd: "/repo/x", createdAt: 100, lastActivityAt: 1 }),
		row("b", "working", { repoCwd: "/repo/y", createdAt: 200, lastActivityAt: 999 }),
	];
	const groups = groupRowsByFolder(rows, 1000);
	assert.deepEqual(groups[0].folders.map((f) => f.name), ["x", "y"]);
});

test("groupRowsByFolder marks showFolders only when a stage spans multiple folders", () => {
	const single = [
		row("a", "working", { repoCwd: "/repo/x" }),
		row("b", "working", { repoCwd: "/repo/x" }),
	];
	assert.equal(groupRowsByFolder(single, 0)[0].showFolders, false);
	const multi = [
		row("a", "working", { repoCwd: "/repo/x" }),
		row("b", "working", { repoCwd: "/repo/y" }),
	];
	assert.equal(groupRowsByFolder(multi, 0)[0].showFolders, true);
});

test("rowView normalizes generic status labels to current display names", () => {
	assert.equal(rowView(row("a", "working", { summary: "Working…" }), 0).summary, "Running…");
	assert.equal(rowView(row("b", "idle", { summary: "Idle" }), 0).summary, "Needs instructions");
	assert.equal(rowView(row("c", "idle", { summary: "In Progress" }), 0).summary, "Needs instructions");
	assert.equal(rowView(row("d", "needs_input", { summary: "Needs input" }), 0).summary, "Needs answer");
});

test("rowView exposes unread when newer agent activity exists", () => {
	assert.equal(rowView(row("a", "idle", { lastVisitedAt: 10, lastAgentActivityAt: 20 }), 0).unread, true);
	assert.equal(rowView(row("b", "idle", { lastVisitedAt: 30, lastAgentActivityAt: 20 }), 0).unread, false);
});

test("rowView maps no codeRefs summary to an empty refsBadge", () => {
	const view = rowView(row("a", "working"), 0);
	assert.equal(view.refsBadge, "");
	assert.equal(view.refsLowConfidence, false);
	assert.equal(view.codeRefs, null);
});

test("rowView refsBadge joins winning issue and pr with provider prefixes", () => {
	const issue = { kind: "issue", number: 40, confidence: "high" };
	const pr = { kind: "pr", number: 45, confidence: "high" };
	const summary = { provider: "github", issuePrefix: "#", prPrefix: "▸#", issue, pr, allRefs: [issue, pr] };
	const view = rowView(row("a", "working", { codeRefs: summary }), 0);
	assert.equal(view.refsBadge, "#40 ▸#45");
	assert.equal(view.refsLowConfidence, false);
	assert.deepEqual(view.codeRefs, summary);

	const issueOnly = rowView(row("b", "working", { codeRefs: { ...summary, pr: null, allRefs: [issue] } }), 0);
	assert.equal(issueOnly.refsBadge, "#40");

	const prOnly = rowView(row("c", "working", { codeRefs: { ...summary, issue: null, allRefs: [pr] } }), 0);
	assert.equal(prOnly.refsBadge, "▸#45");
});

test("rowView refsLowConfidence flags low-confidence winners", () => {
	const lowIssue = { kind: "issue", number: 40, confidence: "low" };
	const lowPr = { kind: "pr", number: 45, confidence: "low" };
	const highPr = { kind: "pr", number: 45, confidence: "high" };
	const base = { provider: "generic", issuePrefix: "#", prPrefix: "▸#" };
	assert.equal(rowView(row("a", "working", { codeRefs: { ...base, issue: lowIssue, pr: highPr, allRefs: [] } }), 0).refsLowConfidence, true);
	assert.equal(rowView(row("b", "working", { codeRefs: { ...base, issue: null, pr: lowPr, allRefs: [] } }), 0).refsLowConfidence, true);
	assert.equal(rowView(row("c", "working", { codeRefs: { ...base, issue: null, pr: highPr, allRefs: [] } }), 0).refsLowConfidence, false);
});

test("rowView refsBadge uses provider-specific prefixes (gitlab PRs)", () => {
	const pr = { kind: "pr", number: 12, confidence: "high" };
	const view = rowView(row("a", "working", { codeRefs: { provider: "gitlab", issuePrefix: "#", prPrefix: "!", issue: null, pr, allRefs: [pr] } }), 0);
	assert.equal(view.refsBadge, "!12");
});

test("parseFilter splits state + terms", () => {
	const f = parseFilter("s:working auth bug");
	assert.deepEqual(f.states, ["working"]);
	assert.deepEqual(f.terms, ["auth", "bug"]);
});

test("parseFilter prefix matches multiple states", () => {
	const f = parseFilter("s:need");
	assert.deepEqual(f.states, ["needs_input", "idle"]);
});

test("parseFilter accepts display-label and historical aliases (issue #19)", () => {
	assert.deepEqual(parseFilter("s:run").states, ["working"]);
	assert.deepEqual(parseFilter("s:needs-instructions").states, ["idle"]);
	assert.deepEqual(parseFilter("s:in-progress").states, ["idle"]);
	assert.deepEqual(parseFilter("s:in-progress").unknownStates, []);
	assert.deepEqual(parseFilter("s:completed").states, ["completed"]);
	assert.deepEqual(parseFilter("s:done").states, ["completed"]);
});

test("filterRows fails closed on unrecognized or punctuation-only s: tokens (issue #19)", () => {
	const rows = [
		row("a", "working", { name: "auth-fix" }),
		row("b", "idle", { name: "idle-task" }),
		row("c", "needs_input", { name: "question-task" }),
	];
	assert.deepEqual(parseFilter("s:xyzzy").states, []);
	assert.deepEqual(parseFilter("s:xyzzy").unknownStates, ["xyzzy"]);
	assert.deepEqual(filterRows(rows, "s:xyzzy"), []);
	assert.deepEqual(filterRows(rows, "s:xyzzy auth"), []);
	assert.deepEqual(filterRows(rows, "s:working s:xyzzy"), []);
	assert.deepEqual(parseFilter("s:---").states, []);
	assert.deepEqual(parseFilter("s:---").unknownStates, ["---"]);
	assert.deepEqual(filterRows(rows, "s:---"), []);
});

test("filterRows s:need matches both needs_input and idle (accepted #18/#19 contract)", () => {
	const rows = [row("a", "working"), row("b", "needs_input"), row("c", "idle")];
	assert.deepEqual(filterRows(rows, "s:need").map((r) => r.meta.id), ["b", "c"]);
	assert.deepEqual(filterRows(rows, "s:in-progress").map((r) => r.meta.id), ["c"]);
});

test("every label in GENERIC_STATUS_TEXT is reachable via s: filter (issue #19 drift guardrail)", () => {
	for (const state of SEMANTIC_STATES) {
		for (const label of GENERIC_STATUS_TEXT[state] ?? []) {
			const slug = label.toLowerCase().replace(/\s+/g, "-");
			const parsed = parseFilter(`s:${slug}`);
			assert.equal(parsed.unknownStates.length, 0, `label "${label}" (s:${slug}) must not be unknown`);
			assert.ok(parsed.states.includes(state), `label "${label}" (s:${slug}) must match state "${state}"`);
		}
	}
});

test("filterRows by state", () => {
	const rows = [row("a", "working"), row("b", "completed")];
	assert.deepEqual(filterRows(rows, "s:working").map((r) => r.meta.id), ["a"]);
});

test("filterRows by free text over name/summary/cwd (AND)", () => {
	const rows = [
		row("a", "working", { name: "auth-fix", summary: "editing middleware" }),
		row("b", "working", { name: "ui-thing", summary: "styling" }),
	];
	assert.deepEqual(filterRows(rows, "auth").map((r) => r.meta.id), ["a"]);
	assert.deepEqual(filterRows(rows, "auth middleware").map((r) => r.meta.id), ["a"]);
	assert.deepEqual(filterRows(rows, "auth styling").map((r) => r.meta.id), []);
});

test("pr:number finds exact persisted PR refs, not issues or text mentions", () => {
	const rows = [
		row("pr", "working", { name: "review task", codeRefs: { pr: { kind: "pr", number: 22 }, allRefs: [{ kind: "pr", number: 22 }, { kind: "pr", number: 227 }] } }),
		row("issue", "working", { name: "issue report", codeRefs: { issue: { kind: "issue", number: 227 }, allRefs: [{ kind: "issue", number: 227 }] } }),
		row("other", "completed", { codeRefs: { pr: { kind: "pr", number: 2270 }, allRefs: [{ kind: "pr", number: 2270 }] } }),
	];
	assert.deepEqual(filterRows(rows, "pr:227").map((r) => r.meta.id), ["pr"]);
	assert.deepEqual(filterRows(rows, "2").map((r) => r.meta.id), ["pr", "other"], "partial numbers stay searchable while typing");
	assert.deepEqual(filterRows(rows, "22").map((r) => r.meta.id), ["pr", "other"]);
	assert.deepEqual(filterRows(rows, "227").map((r) => r.meta.id), ["pr", "other"]);
	assert.deepEqual(filterRows(rows, "#227").map((r) => r.meta.id), ["pr", "other"], "an issue-only #227 does not supply a PR ref");
	assert.deepEqual(filterRows(rows, "PR 227 review").map((r) => r.meta.id), ["pr"], "reference text composes with ordinary terms");
	assert.deepEqual(filterRows(rows, "PR:#227 s:work review").map((r) => r.meta.id), ["pr"]);
	assert.deepEqual(filterRows(rows, "pr:!227").map((r) => r.meta.id), ["pr"]);
	assert.deepEqual(filterRows(rows, "pr:228"), []);
	const winnerOnly = row("winner", "idle", { codeRefs: { pr: { kind: "pr", number: 227 }, allRefs: [] } });
	assert.deepEqual(filterRows([winnerOnly], "227").map((r) => r.meta.id), ["winner"]);
	assert.deepEqual(filterRows([winnerOnly], "pr:227").map((r) => r.meta.id), ["winner"]);
	assert.equal(parseFilter("pr:227").prNumber, 227);
	assert.deepEqual(parseFilter("pr:0").terms, ["pr:0"], "invalid PR tokens are not silently ignored");
});

test("filterRows empty query returns all", () => {
	const rows = [row("a", "working"), row("b", "completed")];
	assert.equal(filterRows(rows, "").length, 2);
});

test("stateGlyph distinguishes alive working", () => {
	assert.equal(stateGlyph("working", true), "●");
	assert.equal(stateGlyph("working", false), "◐");
	assert.equal(stateGlyph("needs_input", false), "◇");
});

test("stateGlyph uses stronger variants for unread rows", () => {
	assert.equal(stateGlyph("queued", false, false, true), "◎");
	assert.equal(stateGlyph("working", true, false, true), "◉");
	assert.equal(stateGlyph("needs_input", false, false, true), "◆");
	assert.equal(stateGlyph("completed", false, false, true), "✔");
	assert.equal(stateGlyph("idle", false, false, true), "●");
});

test("holding renders with dedicated glyph/color and filters unambiguously (issue #145)", () => {
	assert.notEqual(stateGlyph("holding", false), "?", "stateGlyph must not fall through to default");
	assert.notEqual(stateColor("holding"), "text", "stateColor must not fall through to default");
	for (const q of ["s:hold", "s:onhold", "s:on", "s:holding"]) {
		assert.deepEqual(parseFilter(q).states, ["holding"], `${q} must match only holding`);
	}
});

test("GROUP_ORDER places holding between idle and completed (issue #145)", () => {
	assert.equal(GROUP_ORDER.indexOf("idle") + 1, GROUP_ORDER.indexOf("holding"));
	assert.equal(GROUP_ORDER.indexOf("holding") + 1, GROUP_ORDER.indexOf("completed"));
	assert.equal(GROUP_LABELS.holding, "On hold");
});

test("rowView marks staleHost when host.json says alive but the process is gone and the heartbeat is stale", () => {
	const now = 1_000_000;
	const base = row("a", "idle");
	const host = { version: 1, viewId: "a", state: "alive", lastSeenAt: now - 60_000, runnerPid: 999999, childPid: null, socketPath: "/x", startedAt: now - 3_600_000, endedAt: null, exitCode: null, error: null, cols: 80, rows: 24, attachedClients: 0, attachedEver: true };
	assert.equal(rowView({ ...base, host, hostAlive: false }, now).staleHost, true);
});

test("rowView does not mark staleHost for fresh heartbeats, terminal states, or live hosts", () => {
	const now = 1_000_000;
	const base = row("a", "idle");
	const host = { version: 1, viewId: "a", state: "alive", lastSeenAt: now - 60_000, runnerPid: 999999, childPid: null, socketPath: "/x", startedAt: now - 3_600_000, endedAt: null, exitCode: null, error: null, cols: 80, rows: 24, attachedClients: 0, attachedEver: true };
	const fresh = { ...host, lastSeenAt: now - 1_000 };
	assert.equal(rowView({ ...base, host: fresh, hostAlive: false }, now).staleHost, false);
	const exited = { ...host, state: "exited" };
	assert.equal(rowView({ ...base, host: exited, hostAlive: false }, now).staleHost, false);
	assert.equal(rowView({ ...base, host: fresh, hostAlive: true }, now).staleHost, false);
	assert.equal(rowView({ ...base, host: null, hostAlive: false }, now).staleHost, false);
});

test("nextVisibleIdAfterRemoval: neighbor semantics (issue #147 A2)", () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-neighbor-"));
	try {
		for (const id of ["v1", "v2", "v3"]) createView(root, { id, name: id, cwd: root });
		const now = Date.now();
		const rows = listRows(root);
		assert.equal(nextVisibleIdAfterRemoval(rows, "v2", now), "v3", "middle row -> next visible row");
		assert.equal(nextVisibleIdAfterRemoval(rows, "v3", now), "v2", "last row -> previous row");
		const single = mkdtempSync(join(tmpdir(), "agentview-neighbor-single-"));
		try {
			createView(single, { id: "only", name: "only", cwd: single });
			assert.equal(nextVisibleIdAfterRemoval(listRows(single), "only", Date.now()), null, "single row -> null (board falls back to orderedIds[0])");
			assert.equal(nextVisibleIdAfterRemoval([], "only", Date.now()), null, "empty list -> null");
			assert.equal(nextVisibleIdAfterRemoval(rows, "nope", now), null, "unknown id -> null");
		} finally {
			rmSync(single, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("neighborAfterRemoval: same slot semantics as the delete helper (issue #254 A1)", () => {
	const ids = ["a", "b", "c", "d"];
	assert.deepEqual(neighborAfterRemoval(ids, ["b"], "b"), { neighborId: "c", anchorIndex: 1 }, "middle row -> next row");
	assert.deepEqual(neighborAfterRemoval(ids, ["d"], "d"), { neighborId: "c", anchorIndex: 3 }, "last row -> previous row");
	assert.deepEqual(neighborAfterRemoval(["a"], ["a"], "a"), { neighborId: null, anchorIndex: 0 }, "only row -> no neighbor, slot kept");
	assert.equal(neighborAfterRemoval(ids, ["a"], "missing"), null, "unknown anchor -> null");
	assert.deepEqual(
		neighborAfterRemoval(ids, ["b", "c"], "b"),
		{ neighborId: "d", anchorIndex: 1 },
		"contiguous block -> first row after the block",
	);
	assert.deepEqual(
		neighborAfterRemoval(ids, ["a", "b", "c", "d"], "a"),
		{ neighborId: null, anchorIndex: 0 },
		"every row removed -> no neighbor",
	);
	assert.deepEqual(
		neighborAfterRemoval(["a", "b", "c"], new Set(["c"]), "c"),
		{ neighborId: "b", anchorIndex: 2 },
		"Set input works and block removal prefers the previous surviving row",
	);
	assert.deepEqual(
		neighborAfterRemoval(["a", "b", "c", "d"], ["c", "d"], "d"),
		{ neighborId: "b", anchorIndex: 3 },
		"backward scan skips removed rows preceding the anchor (issue #304)",
	);
});

test("Issue #343: remote rows namespace folderKey, carry hostLabel, split local/remote folders, and filter via remote:/local:", () => {
	assert.equal(formatRemoteHostLabel(undefined), null);
	assert.equal(formatRemoteHostLabel({ workerId: "7700K5G", workspaceId: "ws" }), "7700K5G");
	assert.equal(formatRemoteHostLabel({ workerId: "7700K5G", workspaceId: "ws", hostLabel: "7700K" }), "7700K");

	const localHome = {
		...row("local-1", "idle", { name: "local-task", repoCwd: "/home/elling", cwd: "/home/elling", createdAt: 10 }),
	};
	const remoteHome = {
		...row("remote-1", "idle", { name: "remote-task", repoCwd: "elling", cwd: "elling", createdAt: 20 }),
		meta: {
			...row("remote-1", "idle", { name: "remote-task", repoCwd: "elling", cwd: "elling", createdAt: 20 }).meta,
			remote: { workerId: "7700K5G", workspaceId: "host-local", hostLabel: "7700K" },
		},
	};
	const remoteHome2 = {
		...row("remote-2", "idle", { name: "remote-task-2", repoCwd: "elling", cwd: "elling", createdAt: 30 }),
		meta: {
			...row("remote-2", "idle", { name: "remote-task-2", repoCwd: "elling", cwd: "elling", createdAt: 30 }).meta,
			remote: { workerId: "7700K5G", workspaceId: "host-local", hostLabel: "7700K" },
		},
	};

	const localView = rowView(localHome, 1000);
	const remoteView = rowView(remoteHome, 1000);
	assert.equal(localView.isRemote, false);
	assert.equal(localView.remoteHostLabel, null);
	assert.equal(remoteView.isRemote, true);
	assert.equal(remoteView.remoteHostLabel, "7700K");
	assert.equal(remoteView.place, "elling [7700K]");
	assert.equal(remoteView.folderKey, "remote:7700K5G:elling");

	const groups = groupRowsByFolder([localHome, remoteHome, remoteHome2], 1000);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].showFolders, true);
	assert.equal(groups[0].folders.length, 2, "local and remote rows with matching basename stay in distinct folders");
	assert.equal(groups[0].folders[0].isRemote, false);
	assert.equal(groups[0].folders[1].isRemote, true);
	assert.equal(groups[0].folders[1].remoteHostLabel, "7700K");
	assert.equal(groups[0].folders[1].rows.length, 2);

	assert.equal(isFilterQuery("remote:true"), true);
	assert.equal(isFilterQuery("local:true"), true);
	assert.equal(parseFilter("remote:true").remote, true);
	assert.equal(parseFilter("local:false").remote, true);
	assert.equal(parseFilter("local:true").remote, false);
	assert.equal(parseFilter("remote:false").remote, false);
	assert.equal(parseFilter("remote:true local:true").sourceConflict, true);
	assert.deepEqual(parseFilter("remote:bogus").terms, ["remote:bogus"], "invalid source token falls back to text term");

	const all = [localHome, remoteHome, remoteHome2];
	assert.deepEqual(filterRows(all, "remote:true").map((r) => r.meta.id), ["remote-1", "remote-2"]);
	assert.deepEqual(filterRows(all, "local:true").map((r) => r.meta.id), ["local-1"]);
	assert.deepEqual(filterRows(all, "remote:false").map((r) => r.meta.id), ["local-1"]);
	assert.deepEqual(filterRows(all, "local:false").map((r) => r.meta.id), ["remote-1", "remote-2"]);
	assert.deepEqual(filterRows(all, "remote:true local:true"), []);
	assert.deepEqual(filterRows(all, "7700k").map((r) => r.meta.id), ["remote-1", "remote-2"], "free-text filter matches remote hostLabel/workerId");
});
