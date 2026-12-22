/**
 * Pi Agent Board — extension entry point.
 *
 * Registers the `/agent-board` dashboard command, resolves how to
 * launch background workers and the detached runner, and keeps a small footer status with
 * the count of sessions needing attention. See docs/EXPLORATION.md for the design.
 */
import { fileURLToPath } from "node:url";
import { createConnection } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolvePiInvocation } from "./core/invocation.mjs";
import { defaultRoot, resolveControlEndpoint } from "./core/paths.mjs";
import { listRows } from "./core/store.mjs";
import { createExtensionServiceCache } from "./core/extension-service-cache.mjs";
import { createReconcileThrottle, refreshFooterStatus } from "./core/footer-status.mjs";
import { createService, envInt } from "./runtime/service.mjs";
import { attachWarmHostSweeper } from "./core/warm-host-sweeper.mjs";
import { openDashboard, registerAgentBoardCommand } from "./commands/agent-board.js";
import { registerBgCommand } from "./commands/bg.js";
import { createRemoteConfigLoader } from "./core/remote-client-loader.mjs";

const RUNNER_SCRIPT = fileURLToPath(new URL("../runner/job-runner.mjs", import.meta.url));
const PTY_RUNNER_SCRIPT = fileURLToPath(new URL("../runner/pty-runner.mjs", import.meta.url));
const TITLE_RUNNER_SCRIPT = fileURLToPath(new URL("../runner/title-runner.mjs", import.meta.url));
const AUTO_STATE_RUNNER_SCRIPT = fileURLToPath(new URL("../runner/state-runner.mjs", import.meta.url));

let hostedEditorReporter: { start(): void; stop(): void } | null = null;
let hostedRemoteControl: { close(): void } | null = null;
/**
 * Issue #222 (23b1, FW-03/FW-04): hosted-child frame-witness reporter. It is
 * capability-gated by the runner (`frame_witness_enable`) and only exists for hosted
 * children with a view id and a TUI; it publishes NO attach readiness or proof — the
 * runner only consumes the markers for its own bookkeeping until 23b2.
 */
let hostedFrameWitness: { stop(): void } | null = null;
// F4: truthful session epoch source. A hosted runner child currently hosts exactly ONE
// interactive session, so the first session_start is epoch 1; any additional actual
// session_start increments it (and the runner-side intent lifecycle invalidates the old
// candidates). No other topology is used here.
let hostedSessionEpoch = 0;

export default function piAgentBoard(pi: ExtensionAPI): void {
	const root = defaultRoot();
	const { piCommand, piArgsPrefix } = resolvePiInvocation();

	const isHostedChild = process.env.AGENT_BOARD_CHILD === "1" || process.env.AGENT_VIEW_CHILD === "1";
	const isRemoteWorkerChild = process.env.AGENT_BOARD_CHILD === "1" && process.env.AGENT_BOARD_REMOTE_WORKER === "1";
	const hostedViewId = process.env.AGENT_BOARD_VIEW_ID ?? process.env.AGENT_VIEW_VIEW_ID;

	const remoteConfig = createRemoteConfigLoader({ root });
	const commandOpts = {
		root,
		loadRemoteConfig: () => remoteConfig.load(),
		runnerScript: RUNNER_SCRIPT,
		titleRunnerScript: TITLE_RUNNER_SCRIPT,
		autoStateRunnerScript: AUTO_STATE_RUNNER_SCRIPT,
		ptyRunnerScript: PTY_RUNNER_SCRIPT,
		piCommand,
		piArgsPrefix,
		getThinkingLevel: () => pi.getThinkingLevel(),
	};

	// Warm-host reclaim (issue #75): idle PTY hosts must not leak forever after
	// detach. Sweep once now (reclaims hosts orphaned by a previous host pi that
	// exited without cleanup), then periodically; sweep again on shutdown.
	// Child pi processes skip entirely (they share the board root and would
	// terminate their own runner). serviceForContext is defined before the attach
	// call because the sweeper sweeps synchronously on attach and the sweep
	// closure references it (no TDZ).
	const serviceForContext = () =>
		createService({ root, runnerScript: RUNNER_SCRIPT, ptyRunnerScript: PTY_RUNNER_SCRIPT, titleRunnerScript: TITLE_RUNNER_SCRIPT, autoStateRunnerScript: AUTO_STATE_RUNNER_SCRIPT, piCommand, piArgsPrefix, defaultCwd: process.cwd(), scheduleScreenLogGc: false });
	let sweepService: ReturnType<typeof createService> | null = null;
	attachWarmHostSweeper(pi, {
		isHostedChild,
		sweep: () => {
			try {
				// Reuse one service instance per extension lifetime: createService
				// schedules a screen-log GC on construction, so per-tick creation
				// would turn an event-driven cost into a timed one.
				sweepService ??= serviceForContext();
				sweepService.pruneWarmHosts();
			} catch {
				/* best-effort: never break the session over a sweep */
			}
		},
		intervalMs: envInt("AGENT_BOARD_SWEEP_INTERVAL_MS", 60_000, 0, 24 * 60 * 60 * 1000, "AGENT_VIEW_SWEEP_INTERVAL_MS"),
	});

	registerAgentBoardCommand(pi, commandOpts);
	registerBgCommand(pi, commandOpts);
	pi.registerFlag("agent-board", {
		description: "Open the agent-board dashboard on startup",
		type: "boolean",
		default: false,
	});

	// Footer status: reconcile stale rows and surface how many need attention.
	// Reuse one service per cwd across extension events (issue #354) so high-
	// frequency hooks do not re-schedule screen-log GC or wipe service caches;
	// live model lists are still read per validation via the latest ctx ref.
	const serviceCache = createExtensionServiceCache<ReturnType<typeof createService>>({
		isHostedChild,
		createService: ({ defaultCwd, availableModels, scheduleScreenLogGc }) =>
			createService({ root, runnerScript: RUNNER_SCRIPT, ptyRunnerScript: PTY_RUNNER_SCRIPT, titleRunnerScript: TITLE_RUNNER_SCRIPT, autoStateRunnerScript: AUTO_STATE_RUNNER_SCRIPT, piCommand, piArgsPrefix, defaultCwd, availableModels, scheduleScreenLogGc }),
	});
	const serviceFor = (ctx: ExtensionContext) => serviceCache.get(ctx);
	let latestStatusCtx: ExtensionContext | null = null;
	const reconcileThrottle = createReconcileThrottle(() => {
		if (!latestStatusCtx) return 0;
		return serviceFor(latestStatusCtx).reconcile();
	});

	const updateStatus = (ctx: ExtensionContext, opts?: { forceReconcile?: boolean }) => {
		latestStatusCtx = ctx;
		// Hosted children never show a dashboard footer and remote worker children
		// keep authoritative state via agent_settled — short-circuit before
		// instantiating a service, triggering reconcile(), or scanning listRows().
		refreshFooterStatus({
			isRemoteWorkerChild,
			isHostedChild,
			reconcile: () => reconcileThrottle.run(Boolean(opts?.forceReconcile)),
			listRows: () => listRows(root),
			theme: ctx.ui.theme,
			setStatus: (key, text) => ctx.ui.setStatus(key, text),
		});
	};

	async function startHostedFrameWitness(ctx: ExtensionContext): Promise<void> {
		if (hostedFrameWitness !== null || !hostedViewId || !ctx.hasUI || !ctx.ui) return;
		const { createHostedFrameWitness } = await import("./core/hosted-frame-witness.mjs");
		const socketPath = resolveControlEndpoint({
			envSocketPath: process.env.AGENT_BOARD_CONTROL_SOCKET,
			platform: process.platform as "win32" | "linux" | "darwin",
			root,
			viewId: hostedViewId,
		});
		const { reporter, socket, cleanup } = createHostedFrameWitness({
			socketPath,
			sessionEpoch: hostedSessionEpoch,
			ui: ctx.ui as never,
			onUnavailable: (reason: string) => {
				// Internal failure revokes the capability: close the socket so the runner
				// cleans up and broadcasts frameWitness.enabled:false.
				cleanup(`reporter-unavailable:${reason}`);
			},
		});
		let installed = false;
		let buffer = "";
		socket.on("connect", () => reporter.announce());
		socket.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				try {
					const message = JSON.parse(line) as { type?: string };
					if (message.type === "frame_witness_enable") {
						const negotiation = reporter.handleMessage(message);
						if (negotiation.status === "enabled" && !installed) installed = reporter.install();
					} else if (message.type === "frame_witness_intent") {
						reporter.applyIntent(message);
					}
				} catch {
					/* malformed runner message: ignore, the capability stays as it is */
				}
				newline = buffer.indexOf("\n");
			}
		});
		hostedFrameWitness = { stop: () => cleanup("session-shutdown") };
	}

	pi.on("session_start", async (event, ctx) => {
		if (isRemoteWorkerChild && hostedViewId && !hostedRemoteControl) {
			const instanceId = process.env.AGENT_BOARD_REMOTE_INSTANCE_ID;
			if (instanceId) {
				try {
					// Remote-only code and its socket server stay out of local startup and
					// ordinary hosted children.
					const { installHostedControl } = await import("./remote/hosted-control-server.js");
					hostedRemoteControl = installHostedControl(pi, {
						viewId: hostedViewId,
						instanceId,
						context: ctx,
						endpointPath: process.env.AGENT_BOARD_REMOTE_CONTROL_SOCKET,
					});
				} catch {
					/* hosted control must never break the Pi session */
				}
			}
		}
		if (isHostedChild && !hostedEditorReporter && typeof ctx.ui?.getEditorText === "function" && hostedViewId) {
			const { createEditorStateReporter } = await import("./core/editor-state-reporter.mjs");
			hostedEditorReporter = createEditorStateReporter({
				getEditorText: () => ctx.ui.getEditorText(),
				connect: () => createConnection(resolveControlEndpoint({
					// The runner injects the endpoint it actually bound (issue #103);
					// falling back to the stable per-view address keeps older runners
					// and legacy hosts working.
					envSocketPath: process.env.AGENT_BOARD_CONTROL_SOCKET,
					platform: process.platform as "win32" | "linux" | "darwin",
					root,
					viewId: hostedViewId,
				})),
			});
			hostedEditorReporter.start();
		}
		if (isHostedChild) {
			hostedSessionEpoch += 1;
			try {
				// P2: an actual additional session_start invalidates the old witness (its
				// epoch is stale) and starts a new one with the new epoch.
				if (hostedFrameWitness !== null) {
					hostedFrameWitness.stop();
					hostedFrameWitness = null;
				}
				await startHostedFrameWitness(ctx);
			} catch {
				/* the frame witness must never break a hosted session */
			}
		}
		updateStatus(ctx, { forceReconcile: true });
		if (event.reason === "startup" && !isHostedChild && pi.getFlag("agent-board") === true && ctx.hasUI) {
			const service = serviceFor(ctx);
			void service.reconcile().catch(() => {});
			ctx.ui.setWorkingVisible(false);
			ctx.ui.setHeader(() => ({ render: () => [], invalidate() {} }));
			ctx.ui.setFooter(() => ({ render: () => [], invalidate() {} }));
			ctx.ui.setTitle("agent board");
			const result = await openDashboard(ctx, service, { currentThinkingLevel: pi.getThinkingLevel() });
			if (result.action === "attach") {
				ctx.ui.notify("Attach requires the /agent-board command path; launch from a normal Pi session for now.", "warning");
			} else {
				ctx.shutdown();
			}
		}
	});
	const syncForeground = (event: unknown, ctx: ExtensionContext) => {
		try {
			const service = serviceFor(ctx);
			if (hostedViewId) service.syncHostedEvent(hostedViewId, event);
			else service.syncForegroundEvent(ctx.sessionManager.getSessionFile(), event);
			updateStatus(ctx);
		} catch {
			/* never break the session over dashboard mirroring */
		}
	};

	pi.on("session_shutdown", () => {
		try {
			void remoteConfig.close();
			hostedFrameWitness?.stop();
			hostedRemoteControl?.close();
			serviceCache.reset();
			latestStatusCtx = null;
		} catch {
			/* best effort */
		}
		hostedFrameWitness = null;
		hostedRemoteControl = null;
	});
	pi.on("input", async (event, ctx) => syncForeground(event, ctx));
	pi.on("before_agent_start", async (event, ctx) => syncForeground(event, ctx));
	pi.on("agent_start", async (event, ctx) => syncForeground(event, ctx));
	pi.on("tool_execution_start", async (event, ctx) => syncForeground(event, ctx));
	pi.on("tool_execution_end", async (event, ctx) => syncForeground(event, ctx));
	pi.on("message_start", async (event, ctx) => syncForeground(event, ctx));
	pi.on("message_end", async (event, ctx) => syncForeground(event, ctx));
	pi.on("agent_end", async (event, ctx) => {
		if (!isRemoteWorkerChild) syncForeground(event, ctx);
	});
	// Issue #297: compaction is work in progress. Registered separately from the
	// AgentSessionEvent stream because these three hooks are what a live pi
	// session actually emits to extensions.
	pi.on("session_before_compact", async (event, ctx) => syncForeground(event, ctx));
	pi.on("session_compact", async (event, ctx) => syncForeground(event, ctx));
	pi.on("session_compact_failed", async (event, ctx) => syncForeground(event, ctx));
}
