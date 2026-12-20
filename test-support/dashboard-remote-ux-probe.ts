import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DashboardComponent } from "../src/ui/dashboard.ts";

const root = mkdtempSync(join(tmpdir(), "dashboard-remote-ux-"));
const altCwd = join(root, "alt-cwd");
mkdirSync(altCwd, { recursive: true });
let localDispatches = 0;
const localDispatchCwds: string[] = [];

const localIdle = {
	meta: { id: "local-idle", name: "local-idle", cwd: root, repoCwd: root, sessionFile: "", createdAt: 1 },
	state: { semanticState: "idle", summary: "idle" },
	alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null,
};
const localDone = {
	meta: { id: "local-done", name: "local-done", cwd: root, repoCwd: root, sessionFile: "", createdAt: 2 },
	state: { semanticState: "completed", summary: "done" },
	alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null,
};
const localRemoteOrigin = {
	meta: {
		id: "local-from-remote",
		name: "from-laptop",
		cwd: root,
		repoCwd: root,
		worktreeMode: "worktree",
		worktreePath: join(root, "wt"),
		origin: { kind: "remote", workerId: "w-7700k", workspaceId: "ws" },
		sessionFile: "",
		createdAt: 4,
	},
	state: { semanticState: "working", summary: "remote origin task" },
	alive: true, hostAlive: true, hostActive: true, hostReady: true, host: null,
};
const remoteRow = {
	meta: { id: "sess-1", name: "remote-1", cwd: "ws", repoCwd: "ws", remote: { workerId: "worker-a", workspaceId: "ws" }, sessionFile: "", createdAt: 3 },
	state: { semanticState: "working", summary: "working" },
	alive: true, hostAlive: true, hostActive: true, hostReady: true, host: null,
};

const service: any = {
	rows: () => [localIdle, localDone, localRemoteOrigin],
	row: (id: string) => [localIdle, localDone, localRemoteOrigin].find((r) => r.meta.id === id) ?? null,
	dispatch: (_text: string, opts?: { cwd?: string }) => {
		localDispatches++;
		if (opts?.cwd) localDispatchCwds.push(opts.cwd);
		return { ok: true, viewId: `local-new-${localDispatches}` };
	},
	reply: () => ({ ok: true }),
	stop: () => ({ ok: true }),
	archive: () => ({ ok: true }),
	getRoot: () => root,
	getLaunchPrefs: () => null,
};

let workspacesResponse: Array<{ workspaceId: string; displayName: string }> = [];
let workspacesDelayMs = 0;
let remoteConnected = true;
let remoteLastError: { code: string; status: number | null; message: string } | null = null;
const remoteBackend: any = {
	rows: () => [remoteRow],
	workspaces: async () => {
		if (workspacesDelayMs > 0) await sleep(workspacesDelayMs);
		return workspacesResponse;
	},
	dispatch: async () => ({ ok: true, viewId: "sess-1", rowKey: "remote:worker-a:sess-1" }),
	reply: async () => ({ ok: true }),
	stop: async () => ({ ok: true }),
	archive: async () => ({ ok: true }),
	isConnected: () => remoteConnected,
	lastError: () => remoteLastError,
};

const tui: any = { terminal: { rows: 40, cols: 120, columns: 120, write() {} }, requestRender() {} };
const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t, italic: (t: string) => t, strikethrough: (t: string) => t };

try {
	const dashboard: any = new DashboardComponent(tui, theme, {} as never, () => {}, {
		service, remoteBackend, root, defaultCwd: root, availableModels: [], currentModel: null, currentThinkingLevel: "off",
	});
	// 0. Render list lines and verify host-side remote-origin badge (↗) alongside worktree glyph (⌥).
	const renderedList = dashboard.render(120).join("\n");
	const remoteOriginRowLine = renderedList.split("\n").find((line: string) => line.includes("from-laptop")) ?? "";

	// 1. Remote backend configured, but workspaces have not loaded yet -> refuse silent local fallback.
	dashboard.setInput("run remotely");
	dashboard.openLaunchDialog();
	dashboard.confirmLaunch();
	const missingWorkspaceWarning = dashboard.flash?.text ?? "";
	const localDispatchesWhenMissingWorkspace = localDispatches;

	// 2. Once a workspace is selected, remote dispatch focuses the remote rowKey.
	workspacesResponse = [{ workspaceId: "ws", displayName: "Workspace" }];
	dashboard.openLaunchDialog();
	await sleep(20);
	dashboard.confirmLaunch();
	await sleep(20);
	const selectedAfterRemoteDispatch = dashboard.selectedId;

	// 3. Explicit "Local (this machine)" opt-in survives delayed remote workspaces resolution and selectLaunchCwd.
	workspacesDelayMs = 30;
	dashboard.setInput("run locally on purpose");
	dashboard.openLaunchDialog();
	// Before workspaces resolve, open workspace picker (field 5) and press Enter to pick Local (this machine).
	dashboard.launch.fieldIndex = 5;
	dashboard.activateLaunchField();
	dashboard.handleLaunchKey("\r");
	// Wait for delayed workspaces() promise to settle; explicitLocal choice must stay selected.
	await sleep(50);
	const selectedWorkspaceAfterAsyncLoad = dashboard.launch?.workspaces?.[dashboard.launch.workspaceIndex]?.workspaceId ?? null;
	// Changing cwd must also preserve explicitLocal choice.
	dashboard.selectLaunchCwd(altCwd);
	const explicitLocalAfterCwdChange = dashboard.launch?.explicitLocal === true;
	dashboard.confirmLaunch();
	await sleep(20);
	const localDispatchesAfterExplicitOptIn = localDispatches;
	const explicitLocalDispatchCwd = localDispatchCwds.at(-1) ?? null;

	// 4. confirmDoneSelection counts skipped among local rows only (not remote rows already excluded).
	dashboard.mode = "select";
	dashboard.selectedIds = new Set(["local-idle", "local-done", "remote:worker-a:sess-1"]);
	dashboard.confirmDoneSelection();
	const mixedDoneConfirmPrompt = dashboard.pending?.prompt ?? "";
	dashboard.pending = null;
	dashboard.mode = "list";

	// 5. Remote sync failure surfaces readable warning line even if isConnected() is true, and clears once error clears.
	remoteConnected = false;
	remoteLastError = { code: "executor_unavailable", status: 503, message: "executor_unavailable (HTTP 503)" };
	const renderedWithRemoteError = dashboard.render(120).join("\n");
	remoteConnected = true;
	const renderedWithRemoteErrorWhileConnected = dashboard.render(120).join("\n");
	remoteLastError = null;
	const renderedAfterRemoteRecovery = dashboard.render(120).join("\n");

	dashboard.dispose();
	console.log(JSON.stringify({
		localDispatchesWhenMissingWorkspace,
		missingWorkspaceWarning,
		selectedAfterRemoteDispatch,
		selectedWorkspaceAfterAsyncLoad,
		explicitLocalAfterCwdChange,
		localDispatchesAfterExplicitOptIn,
		explicitLocalDispatchCwd,
		expectedAltCwd: altCwd,
		remoteOriginRowLine,
		mixedDoneConfirmPrompt,
		renderedWithRemoteError,
		renderedWithRemoteErrorWhileConnected,
		renderedAfterRemoteRecovery,
	}));
} finally {
	rmSync(root, { recursive: true, force: true });
}
