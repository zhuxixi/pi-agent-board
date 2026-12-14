// Launch field wrap probe (issue #314): drive the launch dialog's arrow keys
// through the public handleInput() path and report the focused field index for
// local mode (no remote backend) and remote mode (workspace field rendered).
// Run via `node --experimental-transform-types` (dashboard.ts uses TS
// parameter properties). Not typechecked (tsconfig excludes test-support).
import { mkdtempSync } from "node:fs";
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
const remoteBackend = {
	rows: () => [],
	dispatch: () => ({ ok: true }),
	reply: () => ({ ok: true }),
	archive: () => ({ ok: true }),
	stop: () => ({ ok: true }),
	workspaces: async () => [{ workspaceId: "ws", displayName: "Workspace" }],
};

function makeDashboard(remote: boolean) {
	const dash: any = new DashboardComponent(tui as never, theme as never, {} as never, () => {}, {
		service,
		...(remote ? { remoteBackend } : {}),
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

const local = makeDashboard(false);
const localSequence = [local.launch.fieldIndex];
local.handleInput(DOWN); // 0 -> 1
local.handleInput(DOWN); // 1 -> 2
local.handleInput(DOWN); // 2 -> 3
local.handleInput(DOWN); // 3 -> 4 action
localSequence.push(local.launch.fieldIndex);
local.handleInput(DOWN); // 4 -> 0 Start (the regression: used to land on 5)
localSequence.push(local.launch.fieldIndex);
local.handleInput(UP); // 0 -> 4 action
localSequence.push(local.launch.fieldIndex);
const localRenderedFields = local.renderLaunch(120);
local.dispose();

const remote = makeDashboard(true);
await new Promise((resolve) => setImmediate(resolve));
const remoteSequence = [remote.launch.fieldIndex];
remote.handleInput(DOWN); // 0 -> 1
remote.handleInput(DOWN); // 1 -> 2
remote.handleInput(DOWN); // 2 -> 3
remote.handleInput(DOWN); // 3 -> 4 action
remote.handleInput(DOWN); // 4 -> 5 workspace
remoteSequence.push(remote.launch.fieldIndex);
remote.handleInput(DOWN); // 5 -> 0 Start
remoteSequence.push(remote.launch.fieldIndex);
remote.handleInput(UP); // 0 -> 5 workspace
remoteSequence.push(remote.launch.fieldIndex);
const remoteRenderedFields = remote.renderLaunch(120);
remote.dispose();

console.log(JSON.stringify({
	localSequence,
	localRendersWorkspace: localRenderedFields.some((line: string) => line.includes("workspace")),
	remoteSequence,
	remoteRendersWorkspace: remoteRenderedFields.some((line: string) => line.includes("workspace")),
}));
