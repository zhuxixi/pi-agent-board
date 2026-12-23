/**
 * `/agent-board` command: opens the dashboard, runs its action loop, and attaches through
 * agent-board PTY hosts for fast switching. `ctx.switchSession` is only a no-PTY fallback.
 * Also wires dispatch+attach and stale-row recovery on open.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { requestDashboardRender } from "../core/dashboard-render.mjs";
import { groupRowsByFolder, neighborAfterRemoval, nextVisibleIdAfterRemoval } from "../core/rows.mjs";
import type { Row } from "../core/store.mjs";
import { createService } from "../runtime/service.mjs";
import { FOREGROUND_RUNNING_ATTACH_MESSAGE, planAttachPrelude, planAttachResolved } from "./attach-decision.mjs";
import { isForegroundBusy } from "../core/warm-host-sweeper.mjs";
import { screenLogPath } from "../core/paths.mjs";
import { appendDiagnostic } from "../core/diagnostics.mjs";
import { createRemoteAttachTransportFactory } from "../core/remote-client-loader.mjs";
import { DashboardComponent, type DashboardResult } from "../ui/dashboard.ts";
import { PtyAttachComponent, type PtyAttachResult } from "../ui/pty-attach.ts";
import { attachPrLabel } from "../core/attach-pr-label.mjs";
import type { openAttachTransport } from "../remote/client-attach-transport.mjs";

const POLL_MS = 700;

export interface AgentBoardCommandOptions {
	root: string;
	runnerScript: string;
	ptyRunnerScript?: string;
	titleRunnerScript?: string;
	piCommand: string;
	piArgsPrefix: string[];
	getThinkingLevel: () => "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	loadRemoteConfig?: () => Promise<RemoteConfig>;
}

type RemoteAttachBackend = ReturnType<typeof import("../remote/client-backend.mjs").createRemoteBackend>;
type RemoteConfig = { backend: RemoteAttachBackend | null; error: string | null };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function registerAgentBoardCommand(pi: ExtensionAPI, opts: AgentBoardCommandOptions): void {
	pi.registerCommand("agent-board", {
		description: "Open the background agent-board dashboard",
		handler: async (args, ctx) => {
			const remoteConfig = opts.loadRemoteConfig ? await opts.loadRemoteConfig() : { backend: null, error: null };
			if (remoteConfig.error) ctx.ui.notify(remoteConfig.error, "warning");
			const remoteBackend = remoteConfig.backend;
			const attachMatch = /(?:^|\s)--attach\s+(\S+)/.exec(args);
			const stopFirst = /(^|\s)--stop(\s|$)/.test(args);
			const service = createService({
				root: opts.root,
				runnerScript: opts.runnerScript,
				ptyRunnerScript: opts.ptyRunnerScript,
				titleRunnerScript: opts.titleRunnerScript,
				piCommand: opts.piCommand,
				piArgsPrefix: opts.piArgsPrefix,
				defaultCwd: ctx.cwd,
				// Stale-defaultModel launch guard (issue #90): live list, undefined
				// when the registry is unavailable so validation conservatively skips.
				availableModels: () => {
					try {
						return ctx.modelRegistry.getAvailable();
					} catch {
						return undefined;
					}
				},
			});

			if (!ctx.hasUI) {
				ctx.ui.notify("The agent-board dashboard requires interactive mode.", "warning");
				return;
			}

			if (attachMatch) {
				const outcome = await attach(ctx, service, opts.root, attachMatch[1], stopFirst);
				if (outcome.action !== "switched") await dashboardAttachLoop(ctx, service, opts.root, attachMatch[1], opts.getThinkingLevel, remoteBackend);
				return;
			}

			await dashboardAttachLoop(ctx, service, opts.root, null, opts.getThinkingLevel, remoteBackend);
		},
	});
}

export async function openDashboard(
	ctx: Pick<ExtensionCommandContext, "ui" | "cwd" | "modelRegistry" | "model">,
	service: ReturnType<typeof createService>,
	options: {
		initialSelectedId?: string | null;
		initialNotice?: string;
		currentThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
		remoteBackend?: import("../ui/dashboard.ts").DashboardDeps["remoteBackend"];
	} = {},
): Promise<DashboardResult> {
	ctx.ui.setWorkingVisible(false);
	ctx.ui.setHeader(() => ({ render: () => [], invalidate() {} }));
	ctx.ui.setFooter(() => ({ render: () => [], invalidate() {} }));
	ctx.ui.setTitle("agent-board");
	let availableModels: any[] = [];
	try {
		availableModels = ctx.modelRegistry.getAvailable();
	} catch {
		availableModels = [];
	}
	try {
		return await ctx.ui.custom<DashboardResult>(
			(tui, theme, keybindings, done) => {
				let interval: ReturnType<typeof setInterval> | null = null;
				const wrappedDone = (result: DashboardResult) => {
					if (interval) clearInterval(interval);
					interval = null;
					done(result);
				};
				const comp = new DashboardComponent(tui, theme as never, keybindings, wrappedDone, {
					service,
					remoteBackend: options.remoteBackend,
					root: service.getRoot(),
					defaultCwd: ctx.cwd,
					initialSelectedId: options.initialSelectedId,
					initialNotice: options.initialNotice,
					availableModels,
					currentModel: ctx.model ?? null,
					currentThinkingLevel: options.currentThinkingLevel ?? "off",
				});
				interval = setInterval(() => {
					void service.reconcile().catch(() => {});
					comp.refresh();
					requestDashboardRender(tui);
				}, POLL_MS);
				const withDispose = comp as DashboardComponent & { dispose: () => void };
				// Chain the component's own dispose so its cleanup (prewarm scheduler
				// cancel) still runs; a plain assignment would shadow the prototype method.
				const origDispose = comp.dispose.bind(comp);
				withDispose.dispose = () => {
					origDispose();
					if (interval) clearInterval(interval);
					interval = null;
				};
				return comp;
			},
			{
				overlay: true,
				overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
			},
		);
	} finally {
		ctx.ui.setHeader(undefined);
		ctx.ui.setFooter(undefined);
		ctx.ui.setWorkingVisible(true);
	}
}

type AttachOutcome = { action: "detached" | "closed" | "switched" | "none"; afterDelete?: { nextSelectedId: string | null; notice: string } };

export async function dashboardAttachLoop(
	ctx: ExtensionCommandContext,
	service: ReturnType<typeof createService>,
	root: string,
	initialSelectedId: string | null,
	getThinkingLevel?: () => "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max",
	remoteBackend?: RemoteAttachBackend | null,
	initialNotice?: string,
): Promise<void> {
	let selectedId = initialSelectedId;
	let again = true;
	let pendingNotice: string | undefined = initialNotice;
	while (again) {
		const currentId = currentViewId(ctx, service);
		if (currentId) void service.markVisited?.(currentId)?.catch(() => {});
		void service.reconcile().catch(() => {});
		const result = await openDashboard(ctx, service, {
			initialSelectedId: selectedId,
			currentThinkingLevel: getThinkingLevel?.(),
			initialNotice: pendingNotice,
			remoteBackend: remoteBackend as never,
		});
		pendingNotice = undefined;
		if (result.action !== "attach") return;
		selectedId = result.rowKey ?? result.viewId;
		if (result.remote && !remoteBackend) return;
		const outcome = result.remote && remoteBackend
			? await attachRemote(ctx, remoteBackend, service, result.viewId, selectedId, result.stopFirst)
			: await attach(ctx, service, root, result.viewId, result.stopFirst);
		if (outcome.afterDelete) {
			// Issue #147: land on the neighbor (null -> deleted id -> existing
			// orderedIds[0] clamp) and show the Deleted notice once.
			selectedId = outcome.afterDelete.nextSelectedId ?? selectedId;
			pendingNotice = outcome.afterDelete.notice;
		}
		again = outcome.action === "detached" || outcome.action === "closed" || outcome.action === "none";
	}
}

async function attachRemote(ctx: ExtensionCommandContext, remoteBackend: RemoteAttachBackend, service: ReturnType<typeof createService>, viewId: string, selectedId: string, stopFirst: boolean): Promise<AttachOutcome> {
	try {
		if (stopFirst) {
			const stopped = await remoteBackend.stop(viewId);
			if (!stopped.ok) {
				ctx.ui.notify(stopped.error ?? "Stop failed", "warning");
				return { action: "none" };
			}
		}
		const target = await remoteBackend.attachTarget(viewId);
		const row = remoteBackend.rows().find((candidate) => candidate.meta.id === viewId);
		const remoteHostLabel = row?.meta.remote?.hostLabel || target.hostLabel || row?.meta.remote?.workerId || target.workerId || "remote";
		const transportFactory = await createRemoteAttachTransportFactory({ url: target.url, tls: remoteBackend.attachTls() });
		const result = await openPtyAttach(ctx, service.root, viewId, row?.meta.name ?? viewId, "", "", transportFactory as never, remoteHostLabel);
		if (result.action === "delete") {
			const rows = [...service.rows(), ...remoteBackend.rows()] as Row[];
			const ordered = groupRowsByFolder(rows, Date.now()).flatMap((group) => group.folders.flatMap((folder) => folder.rows.map(({ rowKey }) => rowKey)));
			const nextSelectedId = neighborAfterRemoval(ordered, [selectedId], selectedId)?.neighborId ?? null;
			const archived = await remoteBackend.archive(viewId);
			if (!archived.ok) ctx.ui.notify(archived.error ?? "Delete failed", "error");
			else return { action: "detached", afterDelete: { nextSelectedId, notice: `Deleted "${row?.meta.name ?? viewId}"` } };
		}
		return { action: result.action === "closed" ? "closed" : "detached" };
	} catch (error) {
		ctx.ui.notify(`Remote attach unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
		return { action: "none" };
	}
}

async function attach(
	ctx: ExtensionCommandContext,
	service: ReturnType<typeof createService>,
	root: string,
	viewId: string,
	stopFirst: boolean,
): Promise<AttachOutcome> {
	const row = service.row(viewId);
	if (!row) {
		ctx.ui.notify("Session no longer exists.", "warning");
		return { action: "none" };
	}
	const prelude = planAttachPrelude({
		rowAlive: row.alive,
		rowHostActive: row.hostActive,
		stopFirst,
		foregroundBusy: isForegroundBusy(row),
	});
	if (prelude.plan === "warn-foreground-running") {
		ctx.ui.notify(FOREGROUND_RUNNING_ATTACH_MESSAGE, "info");
		return { action: "none" };
	}
	if (prelude.plan === "warn-running") {
		ctx.ui.notify("Session is still running. Stop it before attaching, or confirm from the dashboard.", "warning");
		return { action: "none" };
	}
	if (prelude.plan === "stop-first") {
		service.stop(viewId);
		// Give the runner a moment to terminate the worker and release the session file.
		await sleep(500);
	}

	// Single async resolver entry: real probe + bounded recovery decide readiness (issue #70).
	const plan = planAttachResolved(await service.resolveAttachTarget(viewId));
	if (plan.plan === "open-pty") {
		void service.markVisited?.(viewId)?.catch(() => {});
		const latest = service.row(viewId) ?? row;
		const result = await openPtyAttach(ctx, root, row.meta.id, row.meta.name, plan.socketPath, attachPrLabel(latest.codeRefs));
		void service.markVisited?.(viewId)?.catch(() => {});
		if (result.action === "delete") {
			// Issue #147: the component already tore down and exited — archive
			// here so the host's death is never rendered inside the attach view.
			// Neighbor and name are computed BEFORE archiving (rows change).
			const latest = service.row(viewId) ?? row;
			const name = latest.meta.name;
			const nextSelectedId = nextVisibleIdAfterRemoval(service.rows(), viewId, Date.now());
			const res = await service.archive(viewId);
			if (!res.ok) ctx.ui.notify(res.error ?? "Delete failed", "error");
			else return { action: "detached", afterDelete: { nextSelectedId, notice: `Deleted "${name}"` } };
			return { action: "detached" };
		}
		return { action: result.action === "closed" ? "closed" : "detached" };
	}
	if (plan.plan === "session-switch") {
		const latest = service.row(viewId) ?? row;
		if (!existsSync(latest.meta.sessionFile)) {
			ctx.ui.notify("Session file isn't ready yet — try again once the run has started.", "warning");
			return { action: "none" };
		}
		const name = latest.meta.name;
		void service.markVisited?.(viewId)?.catch(() => {});
		const switchingOverlay = await showSwitchingOverlay(ctx, name, "PTY unavailable");
		const result = await ctx.switchSession(latest.meta.sessionFile, {
			withSession: async (replaced) => {
				replaced.ui.notify(`Attached to "${name}". Press ← on empty input to return to agent board.`, "info");
				installBackToDashboard(replaced, service);
			},
		}).finally(() => {
			try {
				switchingOverlay?.hide();
			} catch {}
		});
		if (result.cancelled) {
			ctx.ui.notify("Attach cancelled.", "warning");
			return { action: "none" };
		}
		return { action: "switched" };
	}
	if (plan.plan === "notify-pending") {
		ctx.ui.notify(plan.reason, "info");
		return { action: "none" };
	}
	ctx.ui.notify("Session no longer exists.", "warning");
	return { action: "none" };
}

async function openPtyAttach(
	ctx: ExtensionCommandContext,
	root: string,
	viewId: string,
	name: string,
	socketPath: string,
	prLabel: string,
	transportFactory?: () => ReturnType<typeof openAttachTransport> & { write(data: string): boolean; destroy(): ReturnType<typeof openAttachTransport>; end(): ReturnType<typeof openAttachTransport> },
	remoteHostLabel?: string,
): Promise<PtyAttachResult> {
	ctx.ui.setWorkingVisible(false);
	ctx.ui.setHeader(() => ({ render: () => [], invalidate() {} }));
	ctx.ui.setFooter(() => ({ render: () => [], invalidate() {} }));
	ctx.ui.setTitle(remoteHostLabel ? `agent-board [${remoteHostLabel}]: ${name}` : `agent-board: ${name}`);
	try {
		return await ctx.ui.custom<PtyAttachResult>(
			(tui, theme, keybindings, done) =>
				new PtyAttachComponent(tui, theme as never, keybindings, done, {
					socketPath,
					transportFactory,
					screenLogPath: root ? screenLogPath(root, viewId) : undefined,
					title: name,
					prLabel,
					remoteHostLabel,
					onDiagnostic: root
						? (event) => {
								// Best effort, like every other diagnostics writer.
								try {
									appendDiagnostic(root, viewId, event as never);
								} catch {
									/* diagnostics must never break attach */
								}
							}
						: undefined,
				}),
			{
				overlay: true,
				overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
			},
		);
	} finally {
		ctx.ui.setHeader(undefined);
		ctx.ui.setFooter(undefined);
		ctx.ui.setWorkingVisible(true);
	}
}

async function showSwitchingOverlay(ctx: ExtensionCommandContext, name: string, reason: string): Promise<{ hide(): void } | null> {
	let handle: { hide(): void } | null = null;
	void ctx.ui.custom<null>(
		(tui, theme) => ({
			render(width: number): string[] {
				const height = tui.terminal?.rows ?? 24;
				const out = Array.from({ length: Math.max(0, Math.floor(height / 2) - 2) }, () => "");
				out.push(clipLine(theme.fg("accent", theme.bold(`Switching to "${name}"…`)), width));
				out.push(clipLine(theme.fg("dim", `Starting fallback session switch (${reason})`), width));
				while (out.length < height) out.push("");
				return out;
			},
			invalidate() {},
		}),
		{
			overlay: true,
			overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
			onHandle: (h) => {
				handle = h;
			},
		},
	);
	await sleep(50);
	return handle;
}

function clipLine(text: string, width: number): string {
	return truncateToWidth(text, width);
}

function installBackToDashboard(ctx: ExtensionCommandContext, service: ReturnType<typeof createService>): void {
	ctx.ui.setStatus("agent-board.back", ctx.ui.theme.fg("muted", "← board"));
	let opening = false;
	ctx.ui.onTerminalInput((data: string) => {
		if (opening || !matchesKey(data, Key.left)) return undefined;
		// Do not steal normal cursor-left while the user is composing a message.
		if (ctx.ui.getEditorText().length > 0) return undefined;
		opening = true;
		void (async () => {
			try {
				let selectedId = currentViewId(ctx, service);
				while (true) {
					if (selectedId) void service.markVisited?.(selectedId)?.catch(() => {});
					void service.reconcile().catch(() => {});
					const result = await openDashboard(ctx, service, { initialSelectedId: selectedId });
					if (result.action !== "attach") return;
					selectedId = result.viewId;
					const target = service.row(result.viewId);
					const currentSessionFile = ctx.sessionManager.getSessionFile();
					if (target && currentSessionFile && samePath(target.meta.sessionFile, currentSessionFile)) {
						ctx.ui.notify("Already attached to this session.", "info");
						continue;
					}
					const outcome = await attach(ctx, service, service.root, result.viewId, result.stopFirst);
					if (outcome.action === "switched") return;
				}
			} catch (err) {
				ctx.ui.notify(`Couldn't open agent board: ${err instanceof Error ? err.message : String(err)}`, "error");
			} finally {
				opening = false;
			}
		})();
		return { consume: true };
	});
}

function currentViewId(ctx: ExtensionCommandContext, service: ReturnType<typeof createService>): string | null {
	const currentSessionFile = ctx.sessionManager.getSessionFile();
	if (!currentSessionFile) return null;
	return service.rows().find((r) => samePath(r.meta.sessionFile, currentSessionFile))?.meta.id ?? null;
}

function samePath(a: string, b: string): boolean {
	return resolve(a) === resolve(b);
}
