import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidencePanel } from "../src/ui/dashboard-evidence.mjs";

test("evidence panel renders key sections", () => {
	const lines = buildEvidencePanel({
		width: 100,
		row: { meta: { name: "fix bug" }, state: { semanticState: "idle" } },
		evidence: {
			outcome: "ready",
			ready: true,
			summary: "Implemented fix",
			fileChanges: [{ path: "src/a.ts", action: "edited", count: 1 }],
			commands: [{ command: "npm test", kind: "test", status: "passed" }],
			errors: [],
			assistantEvidence: [{ text: "Tests pass." }],
		},
		diagnostics: [{ at: Date.now(), level: "info", code: "runner_start", message: "started" }],
		paths: { evidence: "/tmp/evidence.json" },
	});
	const text = lines.join("\n");
	assert.match(text, /Evidence \/ diagnostics/);
	assert.match(text, /Changed files/);
	assert.match(text, /src\/a.ts/);
	assert.match(text, /Commands/);
	assert.match(text, /npm test/);
	assert.match(text, /Diagnostics/);
	assert.match(text, /Artifacts/);
});

test("evidence panel renders Time metrics breakdown and unavailable fallback (issue #319)", () => {
	const lines = buildEvidencePanel({
		width: 100,
		row: { meta: { name: "fix bug" }, state: { semanticState: "idle" } },
		evidence: { outcome: "ready", ready: true, summary: "Implemented fix" },
		diagnostics: [],
		metrics: {
			ok: true,
			available: true,
			metrics: {
				lifetimeMs: 600_000,
				agentMs: 120_000,
				interRoundWaitMs: 240_000,
				holdingMs: 240_000,
				agentShare: 0.2,
				humanMessages: 3,
				humanRuns: 2,
				uiActions: 1,
				modelTurns: 5,
				roundIntervals: 2,
				openEnded: true,
				approximate: true,
				archiveTimeApproximate: false,
				originApproximate: true,
				h3Approximate: true,
			},
		},
	});
	const text = lines.join("\n");
	assert.match(text, /Time metrics \(approximate · open-ended\)/);
	assert.match(text, /  Lifetime: 10m \(open — measured to now\)/);
	assert.match(text, /  Agent work: 2m \(20% of lifetime · 2 intervals\)/);
	assert.match(text, /  Inter-round wait: 4m/);
	assert.match(text, /  Post-completion holding: 4m/);
	assert.match(text, /  Interactions: 3 human msgs \(H1\) · 2 human rounds \(H2\) · 1 UI actions \(H3\)/);
	assert.match(text, /  Model turns: 5/);

	const unavailable = buildEvidencePanel({
		width: 80,
		row: { meta: { name: "remote task" }, state: { semanticState: "idle" } },
		evidence: { outcome: "unknown", ready: false },
		diagnostics: [],
		metrics: { ok: true, available: false, reason: "Local session file unavailable (remote)." },
	}).join("\n");
	assert.match(unavailable, /Time metrics/);
	assert.match(unavailable, /  Local session file unavailable \(remote\)\./);
});
