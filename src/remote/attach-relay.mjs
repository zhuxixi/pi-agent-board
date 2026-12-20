import { createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { WebSocket, WebSocketServer } from "ws";

export const ATTACH_UPGRADE_PATH = /^\/v1\/sessions\/([^/?]+)\/attach(?:\?|$)/;
const MAX_FRAME_BYTES = 128 * 1024;

/** Secure WebSocket bridge to executor-owned local PTY sockets. */
export function createAttachRelay({ authorizer, executor }) {
	const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES });
	const channels = new Set();
	let closed = false;

	async function handleUpgrade(req, socket, head) {
		let local;
		try {
			const fingerprint = req.socket.getPeerCertificate?.().fingerprint256?.replaceAll(":", "").toLowerCase();
			if (!fingerprint || !req.socket.authorized) throw new Error("forbidden");
			authorizer.authorize({ certificateFingerprint: fingerprint });
			const sessionId = decodeURIComponent(ATTACH_UPGRADE_PATH.exec(req.url)[1]);
			const hostAccess = authorizer.hasHostAccess?.(fingerprint) === true;
			const session = (await executor.listSessions({
				includeArchived: false,
				sessionId,
				...(hostAccess ? { hostAccess: true } : { workspaceIds: authorizer.workspaceIds?.(fingerprint) }),
			})).find((item) => item.sessionId === sessionId);
			if (!session || isArchiving(session)) throw new Error("forbidden");
			const scope = { certificateFingerprint: fingerprint, workspaceId: session.workspaceId, sessionId };
			authorizer.authorize(scope);
			if (executor.openAttachChannel) local = await executor.openAttachChannel(sessionId, session.hostInstanceId ?? null);
			else {
				const target = await executor.resolveAttachTarget(sessionId);
				if (!matchesTarget(target, executor.resolveAttachTargetSync(sessionId))) throw new Error("attach unavailable");
				local = openLocalAttachChannel({ executor, sessionId, target });
			}
			// Authorization and archive admission can change while opening the channel.
			authorizer.authorize(scope);
			if (closed || socket.destroyed || isArchiving(session)) throw new Error("attach unavailable");
			const abandon = () => local.destroy();
			socket.once("close", abandon);
			wss.handleUpgrade(req, socket, head, (ws) => {
				socket.off("close", abandon);
				proxy(ws, local, scope);
			});
		} catch (error) {
			local?.destroy();
			if (!socket.destroyed) {
				if (error?.status === 503) {
					socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				} else {
					socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				}
			}
		}
	}

	function isArchiving({ sessionId, state }) {
		return state === "archiving" || state === "archived" || executor.isArchivePending?.(sessionId);
	}

	function proxy(ws, local, scope) {
		const channel = { ...scope, shutdown };
		let active = true;
		channels.add(channel);

		function shutdown(code, reason) {
			if (!active) return;
			active = false;
			channels.delete(channel);
			if (code !== undefined) ws.close(code, reason);
			local.destroy();
		}

		ws.on("message", (data, binary) => {
			if (!active) return;
			if (binary) return shutdown(1008, "invalid attach frame");
			try {
				authorizer.authorize(scope);
				if (isArchiving(scope)) return shutdown(4001, "session archived");
				local.write(data.toString("utf8"));
			} catch {
				shutdown(1008, "attach frame refused");
			}
		});
		ws.on("close", (code) => {
			if (code === 1000 && active) local.end();
			else shutdown();
		});
		ws.on("error", () => shutdown());
		local.start({ close: shutdown, data(text) {
			if (ws.readyState !== WebSocket.OPEN) return;
			if (ws.bufferedAmount > 512 * 1024) ws.terminate();
			else if (text) ws.send(text);
		} });
	}

	const unsubscribe = authorizer.onRevocation?.((notice) => {
		for (const channel of channels) {
			if (channel.certificateFingerprint === notice.certificateFingerprint
				&& (notice.workspaceId === undefined || channel.workspaceId === notice.workspaceId)) {
				channel.shutdown(1008, "authorization revoked");
			}
		}
	}) ?? (() => {});

	return {
		handleUpgrade,
		closeSession(sessionId) {
			for (const channel of channels) if (channel.sessionId === sessionId) channel.shutdown(4001, "session archived");
		},
		close() {
			if (closed) return;
			closed = true;
			unsubscribe();
			// API shutdown can destroy the underlying TLS sockets before a close
			// handshake completes. Either 1012 or EOF is reconnectable by the client.
			for (const channel of channels) channel.shutdown(1012, "service restart");
			wss.close();
		},
	};
}

/** The terminal relay runs on the side that owns the host socket. */
export function openLocalAttachChannel({ executor, sessionId, target }) {
	const local = createConnection(target.socketPath);
	const decoder = new StringDecoder("utf8");
	const finished = new Promise((resolve) => local.once("close", resolve));
	let callbacks;
	let terminal;
	let active = true;
	let detaching = false;
	let buffer = "";
	local.pause();

	function close(code, reason) {
		if (!active) return;
		active = false;
		terminal = { code, reason };
		if (code !== undefined) callbacks?.close(code, reason);
		local.destroy();
	}

	local.on("data", (chunk) => { if (active) callbacks?.data(decoder.write(chunk)); });
	local.on("error", () => close(1011, "host unavailable"));
	local.on("close", () => {
		if (active) callbacks?.data(decoder.end());
		if (executor.isArchivePending?.(sessionId)) close(4001, "session archived");
		else close(1000, "host closed");
	});

	return {
		start(handlers) {
			callbacks = handlers;
			if (terminal?.code !== undefined) callbacks.close(terminal.code, terminal.reason);
			if (active) local.resume();
		},
		write(data) {
			if (!active || detaching) return;
			buffer += data;
			if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES || local.writableLength > 512 * 1024) return close(1009, "frame too large");
			for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
				const line = buffer.slice(0, newline + 1);
				buffer = buffer.slice(newline + 1);
				try {
					const message = JSON.parse(line);
					if (typeof message?.type !== "string") return close(1008, "invalid attach frame");
					if (executor.isArchivePending?.(sessionId)) return close(4001, "session archived");
					if (!matchesTarget(target, executor.resolveAttachTargetSync(sessionId))) return close(1008, "host changed");
					local.write(line);
					if (message.type === "detach") {
						detaching = true;
						local.end();
						return;
					}
				} catch {
					return close(1008, "attach frame refused");
				}
			}
		},
		async end() {
			if (active && !local.writableEnded) local.end();
			const timer = setTimeout(() => close(1000, "host closed"), 2000).unref();
			try { await finished; } finally { clearTimeout(timer); }
		},
		close,
		destroy() { close(); },
	};
}

function matchesTarget(expected, current) {
	return expected?.kind === "pty" && Boolean(expected.instanceId && expected.socketPath)
		&& current?.instanceId === expected.instanceId && current.socketPath === expected.socketPath;
}
