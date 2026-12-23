/**
 * Shared helper for hosted frame-witness socket/reporter management.
 *
 * Owns the lifecycle of a dedicated frame-reporter socket and its AttachFrameReporter:
 * negotiation, idempotent cleanup, and the onUnavailable → socket.destroy binding.
 *
 * Both production (`src/index.ts`) and tests (A04 child fixture) must use this helper;
 * tests must not duplicate the wiring and then hand-destroy the socket.
 */
import { createConnection } from "node:net";
import { AttachFrameReporter } from "./attach-frame-reporter.mjs";

/**
 * Create a hosted frame-witness connection.
 *
 * @param {{
 *   socketPath: string,
 *   sessionEpoch: number,
 *   ui: import("@earendil-works/pi-tui").ComponentContext["ui"],
 *   onUnavailable?: (reason: string) => void,
 * }} opts
 * @returns {{ reporter: AttachFrameReporter, socket: import("node:net").Socket, cleanup: (reason: string) => void }}
 */
export function createHostedFrameWitness({ socketPath, sessionEpoch, ui, onUnavailable = () => {} }) {
	const socket = createConnection(socketPath);
	const reporter = new AttachFrameReporter({
		ui,
		mode: "fullscreen",
		sessionEpoch,
		send: (message) => {
			try {
				socket.write(`${JSON.stringify(message)}\n`);
			} catch {
				/* socket errors surface through the error handler */
			}
		},
		onUnavailable,
	});

	let cleaned = false;
	const cleanup = (reason) => {
		if (cleaned) return;
		cleaned = true;
		try {
			reporter.dispose(reason);
		} catch {
			/* never break the session over the frame witness */
		}
		try {
			socket.destroy();
		} catch {
			/* already closed */
		}
	};

	socket.on("error", () => cleanup("socket-error"));
	socket.on("close", () => cleanup("socket-close"));

	return { reporter, socket, cleanup };
}

const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 5000;

const defaultScheduler = {
	timeout(fn, ms) {
		const handle = setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clear(handle) {
		clearTimeout(handle);
	},
};

/**
 * Issue #324: supervised frame-witness connection with bounded exponential-backoff
 * reconnect. Mirrors `createEditorStateReporter`: when the control socket drops on a
 * still-alive host, the dead `AttachFrameReporter` is disposed cleanly (honoring the
 * invariant that a disposed/failed reporter never re-arms itself) and a fresh reporter
 * reconnects and re-negotiates. Unrecoverable marker failures (`onUnavailable`) and
 * incompatible runners (`unsupported`) stop without reconnecting.
 *
 * @param {{
 *   socketPath?: string,
 *   connect?: () => import("node:net").Socket,
 *   sessionEpoch: number,
 *   ui: import("@earendil-works/pi-tui").ComponentContext["ui"],
 *   scheduler?: { timeout(fn: () => void, ms: number): unknown, clear(handle: unknown): void },
 *   initialBackoffMs?: number,
 *   maxBackoffMs?: number,
 *   createReporter?: (opts: {
 *     ui: import("@earendil-works/pi-tui").ComponentContext["ui"],
 *     sessionEpoch: number,
 *     send: (message: unknown) => void,
 *     onUnavailable: (reason: string) => void,
 *   }) => Pick<AttachFrameReporter, "announce" | "handleMessage" | "install" | "applyIntent" | "dispose" | "state">,
 * }} opts
 */
export function createHostedFrameWitnessSupervisor({
	socketPath,
	connect,
	sessionEpoch,
	ui,
	scheduler = defaultScheduler,
	initialBackoffMs = DEFAULT_INITIAL_BACKOFF_MS,
	maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
	createReporter,
}) {
	const dial = connect ?? (() => createConnection(/** @type {string} */ (socketPath)));
	const makeReporter =
		createReporter ??
		(({ ui: targetUi, sessionEpoch: epoch, send, onUnavailable }) =>
			new AttachFrameReporter({ ui: targetUi, mode: "fullscreen", sessionEpoch: epoch, send, onUnavailable }));

	let started = false;
	let stopped = false;
	let backoffMs = initialBackoffMs;
	let reconnectTimer = null;
	/** @type {{ socket: any, reporter: any, installed: boolean, buffer: string, disposed: boolean } | null} */
	let active = null;

	function teardownActive(reason, { graceful = false } = {}) {
		const cur = active;
		if (cur === null) return;
		active = null;
		cur.disposed = true;
		try {
			cur.reporter?.dispose(reason);
		} catch {
			/* never break the session over the frame witness */
		}
		try {
			cur.socket?.removeAllListeners?.();
			cur.socket?.on?.("error", () => {});
		} catch {
			/* already torn down */
		}
		if (graceful && cur.connected) {
			const bye = `${JSON.stringify({ type: "frame_witness_bye", reason })}\n`;
			if (typeof cur.socket?.end === "function") {
				try {
					cur.socket.end(bye);
					const destroyTimer = setTimeout(() => {
						try { cur.socket?.destroy?.(); } catch { /* already closed */ }
					}, 200);
					destroyTimer.unref?.();
					return;
				} catch {
					/* fall through to destroy */
				}
			} else {
				try { cur.socket?.write?.(bye); } catch { /* best effort */ }
			}
		}
		try {
			cur.socket?.destroy?.();
		} catch {
			/* already closed */
		}
	}

	function scheduleReconnect(reason) {
		teardownActive(reason);
		if (stopped || reconnectTimer !== null) return;
		const delay = backoffMs;
		backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
		reconnectTimer = scheduler.timeout(() => {
			reconnectTimer = null;
			tryConnect();
		}, delay);
	}

	function stop(reason = "session-shutdown") {
		stopped = true;
		if (reconnectTimer !== null) {
			scheduler.clear(reconnectTimer);
			reconnectTimer = null;
		}
		// Graceful lifecycle teardowns (session_shutdown, /new epoch rollover) notify the
		// runner before closing so routine exits do not emit warn-level reporter_lost
		// diagnostics; unrecoverable marker failures (`reporter-unavailable:*`) remain
		// unexpected losses on a still-alive host.
		const graceful = typeof reason === "string" && !reason.startsWith("reporter-unavailable:");
		teardownActive(reason, { graceful });
	}

	function tryConnect() {
		if (stopped) return;
		let socket;
		try {
			socket = dial();
		} catch {
			scheduleReconnect("connect-error");
			return;
		}
		socket?.unref?.();
		const cur = { socket, reporter: null, installed: false, connected: false, buffer: "", disposed: false };
		const reporter = makeReporter({
			ui,
			sessionEpoch,
			send: (message) => {
				if (active !== cur || cur.disposed) return;
				try {
					socket.write(`${JSON.stringify(message)}\n`);
				} catch {
					scheduleReconnect("socket-write-error");
				}
			},
			onUnavailable: (reason) => {
				if (active !== cur) return;
				// Internal marker failure is permanent for this terminal: revoke capability
				// and close the socket without reconnecting (#280 A04/A05).
				stop(`reporter-unavailable:${reason}`);
			},
		});
		cur.reporter = reporter;
		active = cur;

		socket.on("connect", () => {
			if (active !== cur || cur.disposed) return;
			cur.connected = true;
			reporter.announce();
		});
		socket.on("data", (chunk) => {
			if (active !== cur || cur.disposed) return;
			cur.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			let newline = cur.buffer.indexOf("\n");
			while (newline >= 0) {
				if (active !== cur || cur.disposed) return;
				const line = cur.buffer.slice(0, newline);
				cur.buffer = cur.buffer.slice(newline + 1);
				try {
					const message = JSON.parse(line);
					if (message?.type === "frame_witness_enable") {
						const negotiation = reporter.handleMessage(message);
						if (negotiation.status === "enabled") {
							backoffMs = initialBackoffMs;
							if (!cur.installed) cur.installed = reporter.install();
							if (reporter.state === "unsupported") {
								stop("reporter-unsupported");
								return;
							}
						} else if (negotiation.status === "unsupported") {
							stop(`negotiation-unsupported:${negotiation.reason}`);
							return;
						}
					} else if (message?.type === "frame_witness_intent") {
						reporter.applyIntent(message);
					}
				} catch {
					/* malformed runner message: ignore, the capability stays as it is */
				}
				newline = cur.buffer.indexOf("\n");
			}
		});
		socket.on("error", () => {
			if (active === cur && !cur.disposed) scheduleReconnect("socket-error");
		});
		socket.on("close", () => {
			if (active === cur && !cur.disposed) scheduleReconnect("socket-close");
		});
	}

	function start() {
		if (started) return;
		started = true;
		stopped = false;
		tryConnect();
	}

	return {
		start,
		stop,
		currentReporter: () => active?.reporter ?? null,
	};
}
