// Dashboard time-metrics render harness (issue #319): verifies that list mode
// never calls service.metrics(), while peek (`space`) and evidence (`e`) lazily
// render the Time metrics block and gracefully degrade when a session file is absent.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createView, readMeta, writeMeta } from "../src/core/store.mjs";
import { createService } from "../src/runtime/service.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

const root = mkdtempSync(join(tmpdir(), "agentview-metrics-render-"));
try {
	const v1 = createView(root, { id: "v1", name: "timed row", cwd: root });
	const meta1 = readMeta(root, v1.id);
	if (!meta1) throw new Error("missing meta1");
	meta1.createdAt = T0;
	writeMeta(root, meta1);
	writeFileSync(
		meta1.sessionFile,
		[
			JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: iso(1_000), message: { role: "user", content: "dispatch" } }),
			JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: iso(61_000), message: { role: "assistant", content: "done", stopReason: "stop" } }),
			JSON.stringify({ type: "message", id: "u2", parentId: "a1", timestamp: iso(300_000), message: { role: "user", content: "check" } }),
			JSON.stringify({ type: "message", id: "a2", parentId: "u2", timestamp: iso(360_000), message: { role: "assistant", content: "ok", stopReason: "stop" } }),
		].join("\n") + "\n",
	);

	// Second view has no session file yet -> must show unavailable fallback in peek.
	createView(root, { id: "v2", name: "empty row", cwd: root });

	const baseService = createService({
		root,
		runnerScript: "/no/runner.mjs",
		piCommand: "pi",
		piArgsPrefix: [],
		defaultCwd: root,
		now: () => T0 + 600_000,
		scheduleScreenLogGc: false,
		launch: () => ({ pid: null, configPath: "/no/config.json" }),
		launchHost: () => ({ pid: null, configPath: "/no/host-config.json" }),
		launchTitle: () => ({ pid: null, configPath: "/no/title-config.json" }),
	});

	let metricsCalls = 0;
	const service = {
		...baseService,
		metrics(viewId: string, opts?: { now?: number }) {
			metricsCalls += 1;
			return baseService.metrics(viewId, opts);
		},
	};

	const tui = {
		terminal: { rows: 45, cols: 160, columns: 160, write: () => {} },
		requestRender: () => {},
	};
	const theme = {
		fg: (_c: string, t: string) => t,
		bold: (t: string) => t,
		bg: (_c: string, t: string) => t,
		italic: (t: string) => t,
		strikethrough: (t: string) => t,
	};
	const dashboard = new DashboardComponent(
		tui as never,
		theme as never,
		{} as never,
		() => {},
		{
			service: service as never,
			root,
			defaultCwd: root,
			availableModels: [],
			currentModel: null,
			currentThinkingLevel: "off",
		},
	);

	// List render + refresh must NEVER trigger service.metrics().
	dashboard.render(160);
	dashboard.refresh();
	dashboard.render(160);
	const listMetricsCalls = metricsCalls;

	// Open peek on v1 (timed row).
	dashboard.handleInput(" ");
	const peekLines = dashboard.render(160);
	const peekText = peekLines.join("\n");

	// Open evidence from peek via `e`.
	dashboard.handleInput("e");
	const evidenceLines = dashboard.render(160);
	const evidenceText = evidenceLines.join("\n");

	// Return to list (esc from evidence goes back to peek or list), navigate to v2 (empty row), open peek.
	dashboard.handleInput("\x1b");
	dashboard.handleInput("\x1b");
	dashboard.handleInput("\x1b[B");
	dashboard.handleInput(" ");
	const emptyPeekText = dashboard.render(160).join("\n");

	console.log(
		JSON.stringify({
			ok: true,
			listMetricsCalls,
			peekHasHeading: peekText.includes("Time metrics (approx · open)"),
			peekHasDurations: peekText.includes("Lifetime 10m · Agent 2m (20%) · Wait 4m · Hold 4m"),
			peekHasInteractions: peekText.includes("1 msgs (H1) · 1 rounds (H2) · 0 UI (H3) · 2 turns"),
			evidenceHasHeading: evidenceText.includes("Time metrics (approximate · open-ended)"),
			evidenceHasWaitSplit: evidenceText.includes("Inter-round wait: 4m") && evidenceText.includes("Post-completion holding: 4m"),
			emptyPeekHasFallback: emptyPeekText.includes("Session file not created yet."),
		}),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}
