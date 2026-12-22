import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendDiagnostic, appendDiagnosticOnce, clearDiagnostics, clearDiagnosticSummaryCacheForTests, readDiagnosticSummary, readDiagnostics, tailDiagnostics } from "../src/core/diagnostics.mjs";
import * as P from "../src/core/paths.mjs";
import { createView } from "../src/core/store.mjs";

function freshRoot() {
	return mkdtempSync(join(tmpdir(), "agentview-diag-"));
}

test("diagnostics append, tail, summarize, clear, and redact secrets", () => {
	const root = freshRoot();
	try {
		appendDiagnostic(root, "v1", { code: "runner_start", message: "started", details: { token: "secret", nested: { apiKey: "abc", ok: true } } });
		appendDiagnostic(root, "v1", { level: "error", code: "worker_exit", message: "failed" });
		const tail = tailDiagnostics(root, "v1", { limit: 1 });
		assert.equal(tail.length, 1);
		assert.equal(tail[0].code, "worker_exit");
		const all = tailDiagnostics(root, "v1", { limit: 10 });
		assert.equal(all[0].details.token, "[redacted]");
		assert.equal(all[0].details.nested.apiKey, "[redacted]");
		const summary = readDiagnosticSummary(root, "v1");
		assert.equal(summary.count, 2);
		assert.equal(summary.errorCount, 1);
		clearDiagnostics(root, "v1");
		assert.equal(tailDiagnostics(root, "v1").length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("appendDiagnosticOnce writes once per match key", () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-diag-"));
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const patch = { source: "service", level: "warn", code: "host_recovery_pending", details: { instanceId: "i1", role: "child" } };
		assert.ok(appendDiagnosticOnce(root, "v1", patch, { match: ["instanceId", "role"] }));
		assert.equal(appendDiagnosticOnce(root, "v1", patch, { match: ["instanceId", "role"] }), null);
		assert.ok(appendDiagnosticOnce(root, "v1", { ...patch, details: { instanceId: "i2", role: "child" } }, { match: ["instanceId", "role"] }));
		assert.equal(tailDiagnostics(root, "v1", { limit: 10 }).length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("appendDiagnosticOnce without match keys appends every time", () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-diag-"));
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const patch = { level: "warn", code: "host_recovery_pending", details: { instanceId: "i1", role: "child" } };
		assert.ok(appendDiagnosticOnce(root, "v1", patch));
		assert.ok(appendDiagnosticOnce(root, "v1", patch));
		assert.equal(tailDiagnostics(root, "v1", { limit: 10 }).length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readDiagnosticSummary caches by file fingerprint, returns shallow copies, and invalidates on writes (issue #354)", () => {
	const root = freshRoot();
	clearDiagnosticSummaryCacheForTests();
	try {
		// Missing file returns empty summary without invoking reader.
		let reads = 0;
		const readEvents = (r, v) => {
			reads += 1;
			return readDiagnostics(r, v);
		};
		assert.equal(readDiagnosticSummary(root, "v1", { readEvents }).count, 0);
		assert.equal(reads, 0);

		appendDiagnostic(root, "v1", { level: "warn", code: "w1", message: "first" });
		const first = readDiagnosticSummary(root, "v1", { readEvents });
		assert.equal(first.count, 1);
		assert.equal(first.warningCount, 1);
		assert.equal(reads, 1);

		// Mutating returned object must not corrupt cached summary.
		first.count = 999;
		const second = readDiagnosticSummary(root, "v1", { readEvents });
		assert.equal(second.count, 1, "unchanged file returns cached shallow copy");
		assert.equal(reads, 1, "cache hit avoids re-reading diagnostics.jsonl");

		// Local append invalidates cache immediately.
		appendDiagnostic(root, "v1", { level: "error", code: "e1", message: "second" });
		const third = readDiagnosticSummary(root, "v1", { readEvents });
		assert.equal(third.count, 2);
		assert.equal(third.errorCount, 1);
		assert.equal(reads, 2);

		// External append (bypassing appendDiagnostic) invalidates via file size/mtime fingerprint.
		appendFileSync(P.diagnosticsPath(root, "v1"), `${JSON.stringify({ version: 1, at: Date.now(), viewId: "v1", runId: null, source: "ext", level: "info", code: "ext", message: "ext", details: {} })}\n`);
		const fourth = readDiagnosticSummary(root, "v1", { readEvents });
		assert.equal(fourth.count, 3);
		assert.equal(reads, 3);

		// clearDiagnostics invalidates cache immediately.
		clearDiagnostics(root, "v1");
		const cleared = readDiagnosticSummary(root, "v1", { readEvents });
		assert.equal(cleared.count, 0);
		assert.equal(reads, 4);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
