import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readCwdStats } from "../src/core/cwd-stats.mjs";
import { readLastLaunchTarget, saveLastLaunchTarget } from "../src/core/dashboard-prefs.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";
import { PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { EventEmitter } from "node:events";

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
	meta: { id: "sess-1", name: "remote-1", cwd: "ws", repoCwd: "ws", remote: { workerId: "worker-a", workspaceId: "ws", hostLabel: "7700K" }, sessionFile: "", createdAt: 3 },
	state: { semanticState: "working", summary: "working" },
	alive: true, hostAlive: true, hostActive: true, hostReady: true, host: null,
};
const remoteColdRow = {
	meta: { id: "sess-cold", name: "remote-cold", cwd: "ws", repoCwd: "ws", remote: { workerId: "worker-a", workspaceId: "ws", hostLabel: "7700K" }, sessionFile: "", createdAt: 5 },
	state: { semanticState: "idle", summary: "cold idle" },
	alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null,
	stale: false,
};
const remoteHostDirA = {
	meta: {
		id: "sess-jfox-a",
		name: "jfox-task-a",
		cwd: "/home/admin/workspace/a/jfox",
		repoCwd: "/home/admin/workspace/a/jfox",
		remote: {
			workerId: "poolab-worker",
			workspaceId: "host-local",
			hostLabel: "poolab",
			cwd: "/home/admin/workspace/a/jfox",
			homeDir: "/home/admin",
		},
		sessionFile: "",
		createdAt: 6,
	},
	state: { semanticState: "idle", summary: "jfox a" },
	alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null,
	stale: false,
};
const remoteHostDirB = {
	meta: {
		id: "sess-jfox-b",
		name: "jfox-task-b",
		cwd: "/home/admin/workspace/b/jfox",
		repoCwd: "/home/admin/workspace/b/jfox",
		remote: {
			workerId: "poolab-worker",
			workspaceId: "host-local",
			hostLabel: "poolab",
			cwd: "/home/admin/workspace/b/jfox",
			homeDir: "/home/admin",
		},
		sessionFile: "",
		createdAt: 7,
	},
	state: { semanticState: "idle", summary: "jfox b" },
	alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null,
	stale: false,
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
const remotePrewarmCalls: string[] = [];
const remoteDispatchCalls: Array<{ text: string; opts: any }> = [];
const remoteBackend: any = {
	rows: () => [remoteRow, remoteColdRow, remoteHostDirA, remoteHostDirB],
	workspaces: async () => {
		if (workspacesDelayMs > 0) await sleep(workspacesDelayMs);
		return workspacesResponse;
	},
	dispatch: async (text: string, opts: any) => {
		remoteDispatchCalls.push({ text, opts });
		return { ok: true, viewId: "sess-1", rowKey: "remote:worker-a:sess-1" };
	},
	reply: async () => ({ ok: true }),
	stop: async () => ({ ok: true }),
	archive: async () => ({ ok: true }),
	prewarmHost: async (id: string) => {
		remotePrewarmCalls.push(id);
		return { ok: true, state: "prewarming" };
	},
	isConnected: () => remoteConnected,
	lastError: () => remoteLastError,
};

const tui: any = { terminal: { rows: 40, cols: 120, columns: 120, write() {} }, requestRender() {} };
const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t, italic: (t: string) => t, strikethrough: (t: string) => t };

try {
	const dashboard: any = new DashboardComponent(tui, theme, {} as never, () => {}, {
		service, remoteBackend, root, defaultCwd: root, availableModels: [], currentModel: null, currentThinkingLevel: "off",
	});
	// 0. Render list lines and verify host-side remote-origin badge (↗), remote client badge (⇄), remote folder [7700K] tag, and #349 home-shortened remote cwd headers + peek path.
	const renderedList = dashboard.render(120).join("\n");
	const remoteOriginRowLine = renderedList.split("\n").find((line: string) => line.includes("from-laptop")) ?? "";
	const remoteRowLine = renderedList.split("\n").find((line: string) => line.includes("remote-cold")) ?? "";
	const remoteFolderHeaderLine = renderedList.split("\n").find((line: string) => line.includes("▾ ws") && line.includes("[7700K]")) ?? "";
	const remoteJfoxAHeaderLine = renderedList.split("\n").find((line: string) => line.includes("▾ jfox") && line.includes("~/workspace/a/jfox")) ?? "";
	const remoteJfoxBHeaderLine = renderedList.split("\n").find((line: string) => line.includes("▾ jfox") && line.includes("~/workspace/b/jfox")) ?? "";
	dashboard.selectedId = "remote:poolab-worker:sess-jfox-a";
	const remoteJfoxAPeek = dashboard.renderPeek(120).join("\n");

	// 0b. Hovering on a cold idle remote row triggers remoteBackend.prewarmHost cleanly once; busy/stale remote rows do not.
	dashboard.selectedId = "remote:worker-a:sess-cold";
	dashboard.prewarmSelected();
	dashboard.prewarmSelected(); // same-tick re-entry must dedupe
	await sleep(20);
	dashboard.selectedId = "remote:worker-a:sess-1"; // busy/hostActive remote row must skip remote prewarm
	dashboard.prewarmSelected();
	await sleep(20);
	const remotePrewarmCallsAfterHover = [...remotePrewarmCalls];

	// 1. Remote backend configured and last target was remote workspace "ws", but workspaces have not loaded yet -> refuse silent local fallback.
	saveLastLaunchTarget(root, "ws");
	dashboard.lastLaunchTarget = "ws";
	dashboard.setInput("run remotely");
	dashboard.openLaunchDialog();
	dashboard.confirmLaunch();
	const missingWorkspaceWarning = dashboard.flash?.text ?? "";
	const localDispatchesWhenMissingWorkspace = localDispatches;

	// 2. Once a workspace is selected, remote dispatch focuses the remote rowKey and never pollutes local cwd-stats.
	workspacesResponse = [{ workspaceId: "ws", displayName: "Workspace" }];
	dashboard.openLaunchDialog();
	await sleep(20);
	const isolatedLaunchRendered = dashboard.renderLaunch(120).join("\n");
	dashboard.confirmLaunch();
	await sleep(20);
	const selectedAfterRemoteDispatch = dashboard.selectedId;
	const localCwdStatsCountAfterRemoteDispatch = Object.keys(readCwdStats(root).entries).length;

	// 3. Explicit "Local (this machine)" opt-in survives delayed remote workspaces resolution and selectLaunchCwd,
	// and persists __local__ as the remembered launch target.
	workspacesDelayMs = 30;
	dashboard.setInput("run locally on purpose");
	dashboard.openLaunchDialog();
	// Before workspaces resolve, open workspace picker (now field 1, first field!) and press Enter to pick Local (this machine).
	dashboard.launch.fieldIndex = 1;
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
	const rememberedTargetAfterLocalLaunch = readLastLaunchTarget(root);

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

	// 6. PtyAttachComponent renders remote host wake banner & header tag when remoteHostLabel is set.
	const silentTransport = () => Object.assign(new EventEmitter(), { write: () => true, destroy: () => {}, end: () => {} });
	const attachComp = new PtyAttachComponent(tui, theme, {} as never, () => {}, {
		title: "remote-cold",
		remoteHostLabel: "7700K",
		transportFactory: silentTransport,
	});
	const remoteAttachLoadingFrame = attachComp.render(100).join("\n");
	attachComp.dispose();

	dashboard.dispose();

	// 7. Host-unified remote launch dialog (issues #346, #351): defaults to Local (this machine) on fresh root,
	// switches to remote host for remote favorites & live dir browse, project-scoped remote models/thinking,
	// worktree toggle, remembers remote target across reopen, and switches back to Local cleanly.
	const hostRoot = mkdtempSync(join(tmpdir(), "dashboard-host-ux-"));
	const hostContextCwds: Array<string | undefined> = [];
	const hostDirPrefixes: string[] = [];
	const hostDispatches: Array<{ text: string; opts: any }> = [];
	const doneResults: any[] = [];
	const hostUnifiedBackend: any = {
		rows: () => [],
		workspaces: async () => [],
		hasHostAccess: () => true,
		hostLabel: () => "7700K",
		hostLaunchContext: async (cwd?: string) => {
			hostContextCwds.push(cwd);
			if (cwd === "/home/elling/git-repo/zima") {
				return {
					supported: true,
					context: {
						homeDir: "/home/elling",
						defaultCwd: "/home/elling/git-repo/zima",
						favorites: [
							{ path: "/home/elling/notes", count: 5 },
							{ path: "/home/elling", count: 1 },
						],
						defaultModel: "zai-coding-cn/glm-5.4",
						defaultThinking: "medium",
						scopeSource: "scoped",
						choices: [
							{ model: { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true }, thinkingLevel: "medium" },
							{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true } },
						],
						thinkingOptions: ["off", "low", "medium", "high", "max"],
					},
				};
			}
			return {
				supported: true,
				context: {
					homeDir: "/home/elling",
					defaultCwd: "/home/elling/notes",
					favorites: [
						{ path: "/home/elling/notes", count: 5 },
						{ path: "/home/elling", count: 1 },
					],
					defaultModel: "deepseek/deepseek-flash",
					defaultThinking: "max",
					scopeSource: "scoped",
					choices: [
						{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true } },
						{ model: { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true } },
					],
					thinkingOptions: ["off", "low", "medium", "high", "max"],
				},
			};
		},
		listHostDirs: async (prefix: string) => {
			hostDirPrefixes.push(prefix);
			return { supported: true, suggestions: ["/home/elling/git-repo/zima"] };
		},
		dispatch: async (text: string, opts: any) => {
			hostDispatches.push({ text, opts });
			return { ok: true, viewId: "host-new-1", rowKey: "remote:7700k:host-new-1" };
		},
		reply: async () => ({ ok: true }),
		stop: async () => ({ ok: true }),
		archive: async () => ({ ok: true }),
		isConnected: () => true,
		lastError: () => null,
	};
	const hostDash: any = new DashboardComponent(tui, theme, {} as never, (result) => { doneResults.push(result); }, {
		service,
		remoteBackend: hostUnifiedBackend,
		root: hostRoot,
		defaultCwd: root,
		availableModels: [{ provider: "local-prov", id: "local-model", reasoning: false }],
		currentModel: { provider: "local-prov", id: "local-model", reasoning: false },
		currentThinkingLevel: "off",
	});
	// Fresh root starts on Local (this machine) by default!
	hostDash.setInput("run on 7700k");
	hostDash.openLaunchDialog();
	await sleep(30);
	const hostDialogDefaultLocal = hostDash.renderLaunch(120).join("\n");

	// Switch workspace (field 1) down from Local (0) to 7700K (remote host) (1).
	hostDash.launch.fieldIndex = 1;
	hostDash.activateLaunchField();
	hostDash.handleLaunchKey("\x1b[B");
	hostDash.handleLaunchKey("\r");
	await sleep(20);
	const hostDialogInitial = hostDash.renderLaunch(120).join("\n");

	// Open cwd picker (field 2), type a non-favorite path to trigger remote dir browse, then select it.
	hostDash.launch.fieldIndex = 2;
	hostDash.activateLaunchField();
	const hostCwdFavoritesRender = hostDash.renderLaunch(120).join("\n");
	for (const ch of "~/git-repo/z") hostDash.handleLaunchKey(ch);
	await sleep(140);
	hostDash.handleLaunchKey("\r"); // select /home/elling/git-repo/zima
	await sleep(30);
	const hostDialogAfterRemoteCwd = hostDash.renderLaunch(120).join("\n");

	// Toggle worktree (field 3) -> on, and toggle action (field 6) -> start & attach, then launch!
	hostDash.launch.fieldIndex = 3;
	hostDash.activateLaunchField();
	hostDash.launch.fieldIndex = 6;
	hostDash.activateLaunchField();
	hostDash.confirmLaunch();
	await sleep(20);
	const rememberedTargetAfterRemoteHost = readLastLaunchTarget(hostRoot);

	// Re-open dialog: remembered remote target starts directly on 7700K (remote host)!
	hostDash.setInput("run on laptop");
	hostDash.openLaunchDialog();
	await sleep(30);
	const hostDialogReopenedRemembersRemote = hostDash.renderLaunch(120).join("\n");

	// Switch workspace (field 1) up to Local (this machine), verify local values appear!
	hostDash.launch.fieldIndex = 1;
	hostDash.activateLaunchField();
	hostDash.handleLaunchKey("\x1b[A"); // up to Local (this machine)
	hostDash.handleLaunchKey("\r");
	const hostDialogSwitchedLocal = hostDash.renderLaunch(120).join("\n");
	hostDash.dispose();

	// 8. Instant cached render + non-clobbering background SWR revalidation + re-entry with manual project cwd (issue #351).
	let releaseSlowSwr: (() => void) | null = null;
	const slowSwrGate = new Promise<void>((resolve) => { releaseSlowSwr = resolve; });
	const swrRequestedCwds: Array<string | null> = [];
	const cachedHostBackend: any = {
		...hostUnifiedBackend,
		cachedWorkspaces: () => [],
		cachedHostLaunchContext: () => ({
			supported: true,
			stale: true,
			fetchedAt: 1000,
			context: {
				homeDir: "/home/elling",
				defaultCwd: "/home/elling/cached-proj",
				favorites: [{ path: "/home/elling/cached-proj", count: 3 }],
				defaultModel: "deepseek/deepseek-flash",
				defaultThinking: "high",
				scopeSource: "scoped",
				choices: [
					{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true } },
					{ model: { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true } },
				],
				thinkingOptions: ["off", "low", "medium", "high", "max"],
			},
		}),
		hostLaunchContext: async (cwd?: string) => {
			swrRequestedCwds.push(cwd ?? null);
			if (cwd === "/home/elling/project-only") {
				return {
					supported: true,
					context: {
						homeDir: "/home/elling",
						defaultCwd: "/home/elling/project-only",
						favorites: [{ path: "/home/elling/project-only", count: 4 }],
						defaultModel: "project-prov/only-here",
						defaultThinking: "medium",
						scopeSource: "scoped",
						choices: [
							{ model: { provider: "project-prov", id: "only-here", reasoning: true } },
						],
						thinkingOptions: ["off", "medium", "high"],
					},
				};
			}
			await slowSwrGate;
			return {
				supported: true,
				context: {
					homeDir: "/home/elling",
					defaultCwd: "/home/elling/fresh-proj",
					favorites: [
						{ path: "/home/elling/fresh-proj", count: 9 },
						{ path: "/home/elling/cached-proj", count: 3 },
					],
					defaultModel: "deepseek/deepseek-flash",
					defaultThinking: "low",
					scopeSource: "scoped",
					choices: [
						{ model: { provider: "deepseek", id: "deepseek-flash", reasoning: true } },
						{ model: { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true } },
					],
					thinkingOptions: ["off", "low", "medium", "high", "max"],
				},
			};
		},
	};
	// hostRoot already remembers __remote_host__ from step 7.
	const swrDash: any = new DashboardComponent(tui, theme, {} as never, () => {}, {
		service,
		remoteBackend: cachedHostBackend,
		root: hostRoot,
		defaultCwd: root,
		availableModels: [{ provider: "local-prov", id: "local-model", reasoning: false }],
		currentModel: { provider: "local-prov", id: "local-model", reasoning: false },
		currentThinkingLevel: "off",
	});
	swrDash.setInput("swr test");
	swrDash.openLaunchDialog();
	// Immediately (0ms, BEFORE slowSwrGate resolves!) cached remote cwd/model/thinking render with no spinner!
	const swrImmediateRender = swrDash.renderLaunch(120).join("\n");
	const swrImmediateLoading = swrDash.launch?.remoteLoading === true;
	// User manually picks glm-5.4, thinking=max, and manual cwd while SWR is still in flight.
	swrDash.selectRemoteLaunchModel({ model: { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true } });
	swrDash.launch.remoteThinking = "max";
	swrDash.launch.remoteThinkingOverridden = true;
	swrDash.launch.remoteCwd = "/home/elling/manual-dir";
	swrDash.launch.remoteCwdOverridden = true;
	// Now let SWR resolve: favorites update, but manual cwd/model/thinking must NOT be clobbered.
	releaseSlowSwr?.();
	await sleep(30);
	const swrAfterRefresh = {
		cwd: swrDash.launch?.remoteCwd,
		model: swrDash.launch?.remoteModel ? `${swrDash.launch.remoteModel.provider}/${swrDash.launch.remoteModel.id}` : null,
		thinking: swrDash.launch?.remoteThinking,
		favoritePaths: (swrDash.launch?.remoteFavorites ?? []).map((f: any) => f.path),
	};
	// Pick a manual cwd with a project-only model, then bounce Local -> remote host:
	// re-entry revalidation must pass the manual cwd and keep project-prov/only-here intact.
	swrDash.launch.remoteModelOverridden = false;
	swrDash.selectRemoteLaunchCwd("/home/elling/project-only");
	await sleep(30);
	swrDash.selectRemoteLaunchModel({ model: { provider: "project-prov", id: "only-here", reasoning: true } });
	swrDash.launch.fieldIndex = 1;
	swrDash.activateLaunchField();
	swrDash.handleLaunchKey("\x1b[A"); // remote host -> Local
	swrDash.handleLaunchKey("\r");
	swrDash.activateLaunchField();
	swrDash.handleLaunchKey("\x1b[B"); // Local -> remote host (triggers re-entry revalidation)
	swrDash.handleLaunchKey("\r");
	await sleep(30);
	const swrAfterScopedReentry = {
		cwd: swrDash.launch?.remoteCwd,
		model: swrDash.launch?.remoteModel ? `${swrDash.launch.remoteModel.provider}/${swrDash.launch.remoteModel.id}` : null,
		inFlight: swrDash.launch?.remoteContextInFlight === true,
		loading: swrDash.launch?.remoteLoading === true,
		requestedCwds: [...swrRequestedCwds],
	};
	swrDash.dispose();
	rmSync(hostRoot, { recursive: true, force: true });

	console.log(JSON.stringify({
		localDispatchesWhenMissingWorkspace,
		missingWorkspaceWarning,
		selectedAfterRemoteDispatch,
		localCwdStatsCountAfterRemoteDispatch,
		isolatedLaunchRendered,
		selectedWorkspaceAfterAsyncLoad,
		explicitLocalAfterCwdChange,
		localDispatchesAfterExplicitOptIn,
		explicitLocalDispatchCwd,
		expectedAltCwd: altCwd,
		rememberedTargetAfterLocalLaunch,
		remoteOriginRowLine,
		remoteRowLine,
		remoteFolderHeaderLine,
		remoteJfoxAHeaderLine,
		remoteJfoxBHeaderLine,
		remoteJfoxAPeek,
		remotePrewarmCallsAfterHover,
		remoteAttachLoadingFrame,
		mixedDoneConfirmPrompt,
		renderedWithRemoteError,
		renderedWithRemoteErrorWhileConnected,
		renderedAfterRemoteRecovery,
		hostDialogDefaultLocal,
		hostDialogInitial,
		hostCwdFavoritesRender,
		hostDialogAfterRemoteCwd,
		rememberedTargetAfterRemoteHost,
		hostDialogReopenedRemembersRemote,
		hostDialogSwitchedLocal,
		hostContextCwds,
		hostDirPrefixes,
		hostDispatches,
		hostDoneResults: doneResults,
		swrImmediateRender,
		swrImmediateLoading,
		swrAfterRefresh,
		swrAfterScopedReentry,
	}));
} finally {
	rmSync(root, { recursive: true, force: true });
}
