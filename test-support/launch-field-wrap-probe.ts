// Launch field wrap probe (issues #314, #346): drive the launch dialog's arrow
// keys through the public handleInput() path and report the focused field index
// for local mode, isolated-worker remote mode, and host-unified remote mode.
// Run via `node --experimental-transform-types` (dashboard.ts uses TS
// parameter properties). Not typechecked (tsconfig excludes test-support).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService } from "../src/runtime/service.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";

const root = mkdtempSync(join(tmpdir(), "agentview-launch-wrap-"));
const service = createService({
	root,
	runnerScript: "/no/runner.mjs",
	piCommand: "pi",
	piArgsPrefix: [],
	defaultCwd: root,
	launch: () => ({ pid: null, configPath: "/no/config.json" }),
	launchHost: () => ({ pid: null, configPath: "/no/host-config.json" }),
	launchTitle: () => ({ pid: null, configPath: "/no/title-config.json" }),
});

const tui = {
	terminal: { rows: 40, cols: 120, columns: 120, write: () => {} },
	requestRender: () => {},
};
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t };

const isolatedRemoteBackend = {
	rows: () => [],
	dispatch: () => ({ ok: true }),
	reply: () => ({ ok: true }),
	archive: () => ({ ok: true }),
	stop: () => ({ ok: true }),
	workspaces: async () => [{ workspaceId: "ws", displayName: "Workspace" }],
};

const hostUnifiedRemoteBackend = {
	...isolatedRemoteBackend,
	workspaces: async () => [],
	hasHostAccess: () => true,
	hostLabel: () => "7700K",
	hostLaunchContext: async () => ({
		supported: true,
		context: {
			homeDir: "/home/remote",
			defaultCwd: "/home/remote/proj",
			favorites: [{ path: "/home/remote/proj", count: 3 }],
			defaultModel: "deepseek/deepseek-flash",
			defaultThinking: "max" as const,
			scopeSource: "scoped" as const,
			choices: [{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true } }],
			thinkingOptions: ["off", "low", "medium", "high", "max"] as const,
		},
	}),
	listHostDirs: async () => ({ supported: true, suggestions: ["/home/remote/proj"] }),
};

function makeDashboard(remoteBackend?: any) {
	const dash: any = new DashboardComponent(tui as never, theme as never, {} as never, () => {}, {
		service,
		...(remoteBackend ? { remoteBackend } : {}),
		root,
		defaultCwd: root,
		availableModels: [],
		currentModel: null,
		currentThinkingLevel: "off",
	});
	// openLaunchDialog() bails to list mode unless the prompt is non-empty.
	dash.input = "go";
	dash.openLaunchDialog();
	return dash;
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";

try {
	const local = makeDashboard();
	const localSequence = [local.launch.fieldIndex];
	local.handleInput(DOWN); // 0 -> 1 cwd
	local.handleInput(DOWN); // 1 -> 2 model
	local.handleInput(DOWN); // 2 -> 3 thinking
	local.handleInput(DOWN); // 3 -> 4 action
	localSequence.push(local.launch.fieldIndex);
	local.handleInput(DOWN); // 4 -> 0 Start
	localSequence.push(local.launch.fieldIndex);
	local.handleInput(UP); // 0 -> 4 action
	localSequence.push(local.launch.fieldIndex);
	const localRenderedFields = local.renderLaunch(120);
	local.dispose();

	const isolated = makeDashboard(isolatedRemoteBackend);
	await new Promise((resolve) => setTimeout(resolve, 15));
	// Issue #351: with no remembered target, remote-enabled dialogs default to Local (this machine) (6 fields: 0..5).
	const remoteDefaultLocalSequence = [isolated.launch.fieldIndex];
	for (let i = 0; i < 5; i++) isolated.handleInput(DOWN); // 0 -> 5 action
	remoteDefaultLocalSequence.push(isolated.launch.fieldIndex);
	isolated.handleInput(DOWN); // 5 -> 0 Start
	remoteDefaultLocalSequence.push(isolated.launch.fieldIndex);
	// Switch workspace picker from Local (index 0) to isolated remote workspace "ws" (index 1), then return focus to Start (0).
	isolated.handleInput(DOWN); // 0 -> 1 workspace
	isolated.handleInput("\r"); // open workspace picker
	isolated.handleInput(DOWN); // Local -> Workspace
	isolated.handleInput("\r"); // select Workspace (focus stays on workspace field 1)
	isolated.handleInput(UP); // 1 -> 0 Start
	const remoteSequence = [isolated.launch.fieldIndex];
	isolated.handleInput(DOWN); // 0 -> 1 workspace (first field)
	remoteSequence.push(isolated.launch.fieldIndex);
	isolated.handleInput(DOWN); // 1 -> 2 action (skips read-only cwd/model/thinking)
	remoteSequence.push(isolated.launch.fieldIndex);
	isolated.handleInput(DOWN); // 2 -> 0 Start
	remoteSequence.push(isolated.launch.fieldIndex);
	isolated.handleInput(UP); // 0 -> 2 action
	remoteSequence.push(isolated.launch.fieldIndex);
	const remoteRenderedFields = isolated.renderLaunch(120);
	isolated.dispose();

	const hostUnified = makeDashboard(hostUnifiedRemoteBackend);
	await new Promise((resolve) => setTimeout(resolve, 15));
	// Switch workspace picker from Local (index 0) to 7700K (remote host) (index 1), then return focus to Start (0).
	hostUnified.handleInput(DOWN); // 0 -> 1 workspace
	hostUnified.handleInput("\r"); // open workspace picker
	hostUnified.handleInput(DOWN); // Local -> 7700K (remote host)
	hostUnified.handleInput("\r"); // select 7700K (remote host)
	await new Promise((resolve) => setTimeout(resolve, 15));
	hostUnified.handleInput(UP); // 1 -> 0 Start
	const hostUnifiedSequence = [hostUnified.launch.fieldIndex];
	for (let i = 0; i < 6; i++) hostUnified.handleInput(DOWN); // 0 -> 1..6 (action)
	hostUnifiedSequence.push(hostUnified.launch.fieldIndex);
	hostUnified.handleInput(DOWN); // 6 -> 0 Start
	hostUnifiedSequence.push(hostUnified.launch.fieldIndex);
	hostUnified.handleInput(UP); // 0 -> 6 action
	hostUnifiedSequence.push(hostUnified.launch.fieldIndex);
	const hostUnifiedRenderedFields = hostUnified.renderLaunch(120);
	hostUnified.dispose();

	const workspaceLineIdx = remoteRenderedFields.findIndex((line: string) => line.includes("workspace"));
	const cwdLineIdx = remoteRenderedFields.findIndex((line: string) => line.includes("cwd"));

	console.log(JSON.stringify({
		localSequence,
		localRendersWorkspace: localRenderedFields.some((line: string) => line.includes("workspace")),
		remoteDefaultLocalSequence,
		remoteSequence,
		remoteRendersWorkspace: workspaceLineIdx >= 0,
		remoteWorkspaceBeforeCwd: workspaceLineIdx >= 0 && cwdLineIdx > workspaceLineIdx,
		remoteShowsWorktreePlaceholder: remoteRenderedFields.some((line: string) => line.includes("(remote worktree: Workspace)")),
		remoteShowsModelDefaultPlaceholder: remoteRenderedFields.some((line: string) => line.includes("(remote host default)")),
		remoteLeaksLocalRoot: remoteRenderedFields.some((line: string) => line.includes(root)),
		hostUnifiedSequence,
		hostUnifiedRendersWorktree: hostUnifiedRenderedFields.some((line: string) => line.includes("worktree  off (direct cwd)")),
		hostUnifiedRendersRemoteCwd: hostUnifiedRenderedFields.some((line: string) => line.includes("~/proj")),
		hostUnifiedRendersRemoteModel: hostUnifiedRenderedFields.some((line: string) => line.includes("deepseek/deepseek-flash")),
	}));
} finally {
	rmSync(root, { recursive: true, force: true });
}
