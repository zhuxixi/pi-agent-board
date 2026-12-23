/** `/bg` command: adopt the current interactive Pi session into Agent Board. */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createService } from "../runtime/service.mjs";
import { dashboardAttachLoop } from "./agent-board.js";
import { planBgAdoption } from "./bg-decision.mjs";

export interface BgCommandOptions {
	root: string;
	runnerScript: string;
	ptyRunnerScript?: string;
	titleRunnerScript?: string;
	piCommand: string;
	piArgsPrefix: string[];
	getThinkingLevel: () => "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

export function registerBgCommand(pi: ExtensionAPI, opts: BgCommandOptions): void {
	pi.registerCommand("bg", {
		description: "Adopt the current session into Agent Board and optionally queue a prompt",
		handler: async (args, ctx) => {
			await handleBgCommand(args, ctx, opts);
		},
	});
}

async function handleBgCommand(args: string, ctx: ExtensionCommandContext, opts: BgCommandOptions): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("/bg requires interactive mode.", "warning");
		return;
	}
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) {
		ctx.ui.notify("No current session file is available to background.", "warning");
		return;
	}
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
	const model = modelRef(ctx.model as any);
	const prompt = String(args || "").trim();
	const isHostedChild = process.env.AGENT_BOARD_CHILD === "1" || process.env.AGENT_VIEW_CHILD === "1";
	const adoptionPlan = planBgAdoption({
		isHostedChild,
		isIdle: typeof ctx.isIdle === "function" ? ctx.isIdle() : undefined,
		hasPendingMessages: typeof ctx.hasPendingMessages === "function" ? ctx.hasPendingMessages() : false,
		prompt,
	});
	// adoptSession is async (routes through the view-state coordinator, issue #91).
	// Issue #362: when the foreground Pi process is mid-turn, adopt as foreground-
	// active so dashboard prewarm and attach never spawn a second Pi on the same
	// sessionFile while the original turn is still running.
	const adopted = await service.adoptSession({
		sessionFile,
		cwd: ctx.cwd,
		model,
		thinkingLevel: opts.getThinkingLevel(),
		name: "background-session",
		foregroundActive: adoptionPlan.foregroundActive,
		foregroundPid: adoptionPlan.foregroundActive ? process.pid : null,
	});
	if (!adopted.ok) {
		ctx.ui.notify(adopted.error ?? "Could not background current session.", "warning");
		return;
	}
	if (!adopted.viewId) {
		ctx.ui.notify("Could not background current session.", "warning");
		return;
	}
	if (prompt) {
		const reply = service.queueFollowUp(adopted.viewId, prompt, { delivery: "queue", source: "bg-command" }) as { ok: boolean; error?: string };
		if (!reply.ok) ctx.ui.notify(reply.error ?? "Could not queue background prompt.", "warning");
		else ctx.ui.notify("Prompt queued for background session.", "info");
	}
	await dashboardAttachLoop(ctx, service, opts.root, adopted.viewId, opts.getThinkingLevel, null, adoptionPlan.initialNotice);
}

function modelRef(model: any): string | null {
	if (!model || typeof model !== "object") return null;
	if (typeof model.provider === "string" && typeof model.id === "string") return `${model.provider}/${model.id}`;
	if (typeof model.id === "string") return model.id;
	return null;
}
