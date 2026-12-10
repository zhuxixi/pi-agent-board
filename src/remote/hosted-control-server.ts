import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultRoot, hostedControlEndpoint } from "../core/paths.mjs";
import { reduceRunObservation } from "./run-lifecycle.mjs";

type RunPhase = "idle" | "submitted" | "active" | "outcome_unknown" | "settled";

export interface HostedRunState {
	runId: string | null;
	hostInstanceId: string | null;
	phase: RunPhase;
	aborted: boolean | null;
}

export interface HostedObservation {
	type: "observation";
	observationId: string;
	runId: string;
	hostInstanceId: string;
	kind: string;
	payload: Record<string, unknown>;
}

export interface HostedControlContext {
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	abort(): void;
	sendUserMessage?(text: string): void | Promise<void>;
	/** Test instrumentation; real Pi contexts simply omit this hook. */
	recordLifecycle?(event: HostedLifecycleEvent): void;
}

export interface HostedLifecycleEvent {
	type: string;
	[key: string]: unknown;
}

export interface HostedControlMessage {
	type: string;
	operationId?: string;
	runId?: string;
	instanceId?: string;
	text?: string;
	observationId?: string;
	[key: string]: unknown;
}

export interface HostedControlResult {
	type: "result" | "hello";
	code?: string;
	operationId?: string;
	runId?: string;
	instanceId?: string;
	viewId?: string;
	observationId?: string;
	ready?: boolean;
}

export interface HostedClock {
	setTimeout(callback: () => void, milliseconds: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface HostedControlCoreOptions {
	instanceId: string;
	viewId?: string;
	onObservation?: (observation: HostedObservation) => boolean | void | Promise<boolean | void>;
	sendUserMessage?: (text: string) => void | Promise<void>;
	startDeadlineMs?: number;
	clock?: HostedClock;
}

export interface HostedControlCore {
	hello(): HostedControlResult;
	handle(message: HostedControlMessage): Promise<HostedControlResult>;
	emit(event: HostedLifecycleEvent, context?: HostedControlContext): void;
	activeRun(): HostedRunState | null;
	pendingObservations(): HostedObservation[];
	acknowledge(observationId: string): boolean;
	close(): void;
}

const systemClock: HostedClock = {
	setTimeout(callback, milliseconds) {
		return setTimeout(callback, milliseconds);
	},
	clearTimeout(handle) {
		clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
};

/** Build the I/O-free run core around the real Pi context methods. */
export function createHostedControlCore(
	initialContext: HostedControlContext,
	options: HostedControlCoreOptions,
): HostedControlCore {
	let context = initialContext;
	let state: HostedRunState | null = null;
	let activeAttempt: { runId: string; hostInstanceId: string } | null = null;
	let boundPrompt: string | null = null;
	let promptStage: "awaiting_input" | "awaiting_before_agent_start" | "awaiting_agent_start"
		| "agent_running" | "after_agent_end" = "awaiting_input";
	let closed = false;
	let sequence = 0;
	let startDeadline: unknown = null;
	const clock = options.clock ?? systemClock;
	const startDeadlineMs = options.startDeadlineMs ?? 5_000;
	const pending = new Map<string, HostedObservation>();
	const sendUserMessage = options.sendUserMessage ?? ((text: string) => {
		if (!initialContext.sendUserMessage) throw new Error("Pi sendUserMessage is unavailable");
		return initialContext.sendUserMessage(text);
	});

	function activeRun(): HostedRunState | null {
		return state === null ? null : { ...state };
	}

	function clearStartDeadline(): void {
		if (startDeadline === null) return;
		clock.clearTimeout(startDeadline);
		startDeadline = null;
	}

	function acknowledge(observationId: string): boolean {
		return pending.delete(observationId);
	}

	function retain(run: HostedRunState, kind: string, payload: Record<string, unknown>): HostedObservation | null {
		if (run.runId === null || run.hostInstanceId === null) return null;
		sequence += 1;
		const observation: HostedObservation = {
			type: "observation",
			observationId: `${run.hostInstanceId}:${run.runId}:${sequence}`,
			runId: run.runId,
			hostInstanceId: run.hostInstanceId,
			kind,
			payload,
		};
		pending.set(observation.observationId, observation);
		if (!options.onObservation) return observation;
		try {
			const delivered = options.onObservation(observation);
			if (delivered && typeof delivered === "object" && "then" in delivered) {
				void Promise.resolve(delivered).then((confirmed) => {
					if (confirmed === true) acknowledge(observation.observationId);
				}).catch(() => {
					// A lost adapter acknowledgement leaves the observation replayable.
				});
			} else if (delivered === true) {
				acknowledge(observation.observationId);
			}
		} catch {
			// Persistence is confirmed only by acknowledgement, never by invocation.
		}
		return observation;
	}

	function reduce(kind: string, payload: Record<string, unknown>): HostedRunState | null {
		if (state === null) return null;
		state = reduceRunObservation(state, {
			kind,
			runId: state.runId ?? undefined,
			hostInstanceId: state.hostInstanceId ?? undefined,
			payload,
		}) as HostedRunState;
		retain(state, kind, payload);
		return state;
	}

	function emit(event: HostedLifecycleEvent, eventContext?: HostedControlContext): void {
		if (eventContext) context = eventContext;
		context.recordLifecycle?.(event);
		if (closed || state === null || typeof event?.type !== "string") return;
		// Worker-local recovery must resolve quarantine before any new handoff.
		if (state.phase === "outcome_unknown" || state.phase === "settled") return;
		const { type, ...payload } = event;

		// Pi's events have no submission ID. Any unexpected boundary makes all
		// subsequent events ambiguous, even when settlement makes Pi report idle.
		switch (type) {
			case "input":
				if (promptStage !== "awaiting_input" || event.text !== boundPrompt
					|| event.source !== "extension" || event.streamingBehavior !== undefined) {
					return quarantine({ reason: "unexpected_prompt_lifecycle", event: type });
				}
				promptStage = "awaiting_before_agent_start";
				break;
			case "before_agent_start":
				if (promptStage !== "awaiting_before_agent_start" || event.prompt !== boundPrompt) {
					return quarantine({ reason: "unexpected_prompt_lifecycle", event: type });
				}
				promptStage = "awaiting_agent_start";
				break;
			case "agent_start":
				// Pi can start another loop for an automatic continuation.
				if (promptStage !== "awaiting_agent_start" && promptStage !== "after_agent_end") {
					return quarantine({ reason: "unexpected_prompt_lifecycle", event: type });
				}
				if (promptStage === "awaiting_agent_start") clearStartDeadline();
				promptStage = "agent_running";
				break;
			case "agent_end":
				if (promptStage !== "agent_running") {
					return quarantine({ reason: "unexpected_prompt_lifecycle", event: type });
				}
				promptStage = "after_agent_end";
				break;
			case "agent_settled":
				if (promptStage !== "after_agent_end") {
					return quarantine({ reason: "unexpected_prompt_lifecycle", event: type });
				}
				if (context.hasPendingMessages() !== false) {
					return quarantine({ reason: "pending_messages", event: type });
				}
				if (context.isIdle() !== true) {
					return quarantine({ reason: "session_busy", event: type });
				}
				break;
			case "message_start":
			case "message_update":
			case "message_end":
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end":
				if (promptStage !== "agent_running") {
					return quarantine({ reason: "unexpected_prompt_lifecycle", event: type });
				}
				break;
			default:
				if (promptStage === "awaiting_input" || promptStage === "awaiting_before_agent_start") return;
		}

		const reduced = reduce(type, payload);
		if (type === "agent_settled" && reduced?.phase === "settled") {
			// The terminal observation above retains the identity for replay.
			state = null;
			activeAttempt = null;
			boundPrompt = null;
			promptStage = "awaiting_input";
		}
	}

	function quarantine(payload: { reason: string; event?: string }): void {
		clearStartDeadline();
		reduce("outcome_unknown", payload);
	}

	function markSubmissionUnknown(reason: string, attempt: { runId: string; hostInstanceId: string }): void {
		// Attempt identity, not reusable run/host strings, fences late callbacks.
		if (closed || activeAttempt !== attempt || state?.phase !== "submitted") return;
		quarantine({ reason });
	}

	function readinessCode(): string | undefined {
		if (closed) return "closed";
		if (state !== null) return "run_pending";
		if (context.hasPendingMessages() !== false) return "pending_messages";
		if (context.isIdle() !== true) return "session_busy";
		return undefined;
	}

	function hello(): HostedControlResult {
		const code = readinessCode();
		return { type: "hello", instanceId: options.instanceId, viewId: options.viewId, ready: code === undefined, code };
	}

	async function handle(message: HostedControlMessage): Promise<HostedControlResult> {
		if (!message || typeof message !== "object" || typeof message.type !== "string") {
			return { type: "result", code: "invalid_message" };
		}
		if (message.type === "hello") {
			if (message.instanceId !== options.instanceId) {
				return { type: "result", code: "stale_host", instanceId: options.instanceId };
			}
			return hello();
		}
		if (message?.type === "ack") {
			if (typeof message.observationId !== "string") return { type: "result", code: "invalid_message" };
			return {
				type: "result",
				code: acknowledge(message.observationId) ? "acknowledged" : "unknown_observation",
				observationId: message.observationId,
			};
		}
		if (closed) return { type: "result", code: "closed", operationId: message.operationId };
		if (message.instanceId !== undefined && message.instanceId !== options.instanceId) {
			return { type: "result", code: "stale_host", operationId: message.operationId, runId: message.runId };
		}
		if (message?.type === "submit") {
			if (typeof message.operationId !== "string" || typeof message.runId !== "string"
				|| message.runId.length === 0 || typeof message.text !== "string" || message.text.length === 0) {
				return { type: "result", code: "invalid_message", operationId: message.operationId, runId: message.runId };
			}
			const code = readinessCode();
			if (code) return { type: "result", code, operationId: message.operationId, runId: message.runId };

			// Identity is bound before crossing into Pi. A throw after this point is
			// therefore uncertain, never a licence for the adapter to retry blindly.
			state = reduceRunObservation(null, {
				kind: "submitted",
				runId: message.runId,
				hostInstanceId: options.instanceId,
			}) as HostedRunState;
			const bound = state;
			const attempt = { runId: message.runId, hostInstanceId: options.instanceId };
			activeAttempt = attempt;
			boundPrompt = message.text;
			promptStage = "awaiting_input";
			startDeadline = clock.setTimeout(() => {
				markSubmissionUnknown("start_deadline", attempt);
			}, startDeadlineMs);
			try {
				const sending = sendUserMessage(message.text);
				retain(bound, "submitted", { operationId: message.operationId });
				if (sending && typeof sending === "object" && "then" in sending) await sending;
				return { type: "result", code: "submitted", operationId: message.operationId, runId: message.runId };
			} catch {
				markSubmissionUnknown("send_user_message_failed", attempt);
				return { type: "result", code: "outcome_unknown", operationId: message.operationId, runId: message.runId };
			}
		}
		if (message?.type === "abort") {
			const active = state;
			if (typeof message.runId !== "string" || active === null || active.runId !== message.runId) {
				return { type: "result", code: "stale_run", operationId: message.operationId, runId: message.runId };
			}
			// No await belongs between these checks and abort: the target must still
			// be this host, this run, and non-idle in the same event-loop callback.
			if (active.hostInstanceId !== options.instanceId || message.instanceId !== undefined && message.instanceId !== active.hostInstanceId) {
				return { type: "result", code: "stale_host", operationId: message.operationId, runId: message.runId };
			}
			if (active.phase === "outcome_unknown" || promptStage === "awaiting_input" || promptStage === "awaiting_before_agent_start") {
				return { type: "result", code: "outcome_unknown", operationId: message.operationId, runId: message.runId };
			}
			if (active.phase !== "active") {
				return { type: "result", code: "run_not_active", operationId: message.operationId, runId: message.runId };
			}
			if (context.isIdle() !== false) {
				return { type: "result", code: "stale_run", operationId: message.operationId, runId: message.runId };
			}
			context.abort();
			retain(active, "abort_requested", { operationId: message.operationId ?? null });
			return { type: "result", code: "abort_requested", operationId: message.operationId, runId: message.runId };
		}
		return { type: "result", code: "invalid_message", operationId: message.operationId, runId: message.runId };
	}

	return {
		hello,
		handle,
		emit,
		activeRun,
		pendingObservations() {
			return [...pending.values()];
		},
		acknowledge,
		close() {
			closed = true;
			clearStartDeadline();
		},
	};
}

const LIFECYCLE_HOOKS = [
	"agent_start",
	"agent_end",
	"agent_settled",
	"session_before_compact",
	"session_compact",
	"session_compact_failed",
	"input",
	"before_agent_start",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
] as const;

/** Register the actual Pi lifecycle handlers; tests dispatch through these. */
export function registerHostedControlLifecycle(pi: ExtensionAPI, control: HostedControlCore): () => void {
	const api = pi as unknown as {
		on(name: string, handler: (event: HostedLifecycleEvent, context: HostedControlContext) => void): () => void;
	};
	const unsubscribers = LIFECYCLE_HOOKS.map((name) => api.on(name, (event, context) => control.emit(event, context)));
	return () => {
		for (const unsubscribe of unsubscribers) unsubscribe();
	};
}

export interface InstallHostedControlOptions extends HostedControlCoreOptions {
	viewId: string;
	/** Supplied by the index session_start hook; otherwise wait for session_start. */
	context?: HostedControlContext;
	endpointPath?: string;
	root?: string;
}

/** Install the worker-only NDJSON Unix socket/named pipe and Pi lifecycle bridge. */
export function installHostedControl(
	pi: ExtensionAPI,
	options: InstallHostedControlOptions,
): { endpointPath: string; close(): void } {
	const endpointPath = options.endpointPath ?? hostedControlEndpoint(options.root ?? defaultRoot(), options.viewId, options.instanceId);
	let core: HostedControlCore | null = null;
	let unregisterLifecycle: (() => void) | null = null;
	let server: Server | null = null;
	let endpointOwned = false;
	let closed = false;
	const sockets = new Set<Socket>();
	const boundSockets = new WeakMap<Socket, boolean>();

	function send(socket: Socket, message: HostedObservation | HostedControlResult): void {
		if (socket.destroyed) return;
		try {
			socket.write(`${JSON.stringify(message)}\n`);
		} catch {
			// Error replies must not recursively echo the value that failed to
			// serialize. A static fallback is always safe to write.
			try {
				socket.write('{"type":"result","code":"internal_error"}\n');
			} catch {
				socket.destroy();
			}
		}
	}

	function sendCommandResult(socket: Socket, code: string, message: HostedControlMessage): void {
		send(socket, {
			type: "result",
			code,
			operationId: boundedControlId(message.operationId),
			runId: boundedControlId(message.runId),
		});
	}

	function broadcast(observation: HostedObservation): void {
		for (const socket of sockets) {
			if (boundSockets.get(socket) === true) send(socket, observation);
		}
	}

	function replay(socket: Socket): void {
		if (!core) return;
		for (const observation of core.pendingObservations()) send(socket, observation);
	}

	function onConnection(socket: Socket): void {
		sockets.add(socket);
		boundSockets.set(socket, false);
		const decoder = new StringDecoder("utf8");
		let buffer = "";
		socket.on("error", () => {
			// A disconnected adapter can reconnect and replay pending observations.
		});
		socket.on("close", () => sockets.delete(socket));
		send(socket, { type: "hello", instanceId: options.instanceId, viewId: options.viewId, ready: false });
		socket.on("data", (chunk) => {
			buffer += decoder.write(chunk);
			if (buffer.length > 128 * 1024) {
				socket.destroy();
				return;
			}
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line) as unknown;
				} catch {
					send(socket, { type: "result", code: "invalid_message" });
					continue;
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
					|| typeof (parsed as {type?: unknown}).type !== "string") {
					send(socket, { type: "result", code: "invalid_message" });
					continue;
				}
				const message = parsed as HostedControlMessage;
				if (!validOptionalControlId(message.operationId) || !validOptionalControlId(message.runId)) {
					send(socket, { type: "result", code: "invalid_message" });
					continue;
				}
				if (message.type === "hello") {
					if (message.instanceId !== options.instanceId) {
						boundSockets.set(socket, false);
						send(socket, { type: "result", code: "stale_host", instanceId: options.instanceId });
						continue;
					}
					try {
						const hello = core?.hello() ?? { type: "hello", instanceId: options.instanceId, viewId: options.viewId, ready: false, code: "not_ready" };
						boundSockets.set(socket, true);
						send(socket, hello);
						replay(socket);
					} catch {
						boundSockets.set(socket, false);
						sendCommandResult(socket, "internal_error", message);
					}
					continue;
				}
				if (boundSockets.get(socket) !== true) {
					send(socket, { type: "result", code: "hello_required", operationId: message.operationId });
					continue;
				}
				if (message.instanceId !== undefined && message.instanceId !== options.instanceId) {
					send(socket, { type: "result", code: "stale_host", operationId: message.operationId, runId: message.runId });
					continue;
				}
				if (!core) {
					send(socket, { type: "result", code: "not_ready", operationId: message.operationId });
					continue;
				}
				void core.handle(message).then((result) => send(socket, result)).catch(() => {
					sendCommandResult(socket, "internal_error", message);
				});
			}
		});
	}

	function start(context: HostedControlContext): void {
		if (closed || core) return;
		core = createHostedControlCore(context, {
			...options,
			// sendUserMessage belongs to ExtensionAPI, not ExtensionContext.
			sendUserMessage: (text) => pi.sendUserMessage(text),
			onObservation: (observation) => {
				broadcast(observation);
				return options.onObservation?.(observation);
			},
		});
		unregisterLifecycle = registerHostedControlLifecycle(pi, core);
		if (process.platform !== "win32") mkdirSync(dirname(endpointPath), { recursive: true, mode: 0o700 });
		server = createServer(onConnection);
		server.on("error", () => {
			// Hosted control must never take down the ordinary Pi session.
		});
		server.listen(endpointPath, () => {
			endpointOwned = true;
			if (process.platform !== "win32") {
				try {
					chmodSync(endpointPath, 0o600);
				} catch {
					// The private per-view directory remains the fallback permission boundary.
				}
			}
		});
	}

	const api = pi as unknown as {
		on(name: string, handler: (event: HostedLifecycleEvent, context: HostedControlContext) => void): () => void;
	};
	const unsubscribeStart = api.on("session_start", (_event, context) => start(context));
	const unsubscribeShutdown = api.on("session_shutdown", () => close());
	if (options.context) start(options.context);

	function close(): void {
		if (closed) return;
		closed = true;
		unsubscribeStart();
		unsubscribeShutdown();
		unregisterLifecycle?.();
		unregisterLifecycle = null;
		core?.close();
		core = null;
		for (const socket of sockets) socket.destroy();
		sockets.clear();
		server?.close();
		server = null;
		if (endpointOwned && process.platform !== "win32") {
			try {
				unlinkSync(endpointPath);
			} catch {
				// Already removed or never bound.
			}
		}
		endpointOwned = false;
	}

	return { endpointPath, close };
}

function boundedControlId(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}

function validOptionalControlId(value: unknown): boolean {
	return value === undefined || boundedControlId(value) !== undefined;
}
