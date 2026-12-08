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
		try {
			const fingerprint = req.socket.getPeerCertificate?.().fingerprint256?.replaceAll(":", "").toLowerCase();
			if (!fingerprint || !req.socket.authorized) throw new Error("forbidden");
			authorizer.authorize({ certificateFingerprint: fingerprint });
			const sessionId = decodeURIComponent(ATTACH_UPGRADE_PATH.exec(req.url)[1]);
			const session = executor.listSessions({ includeArchived: false }).find((item) => item.sessionId === sessionId);
			if (!session || isArchiving(session)) throw new Error("forbidden");
			const scope = { certificateFingerprint: fingerprint, workspaceId: session.workspaceId, sessionId };
			authorizer.authorize(scope);
			const target = await executor.resolveAttachTarget(sessionId);
			// Resolution can yield while the session is archived, revoked, or rebound.
			authorizer.authorize(scope);
			if (closed || socket.destroyed || isArchiving(session) || !matchesTarget(target, executor.resolveAttachTargetSync(sessionId))) throw new Error("attach unavailable");
			wss.handleUpgrade(req, socket, head, (ws) => proxy(ws, target, scope));
		} catch {
			if (!socket.destroyed) socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		}
	}

	function isArchiving({ sessionId, state }) {
		return state === "archiving" || state === "archived" || executor.isArchivePending?.(sessionId);
	}

	function proxy(ws, target, scope) {
		const local = createConnection(target.socketPath);
		const decoder = new StringDecoder("utf8");
		const channel = { ...scope, shutdown };
		let active = true;
		let buffer = "";
		channels.add(channel);

		function send(text) {
			if (text && ws.readyState === WebSocket.OPEN) ws.send(text);
		}

		function shutdown(code, reason, flush = false) {
			if (!active) return;
			active = false;
			channels.delete(channel);
			const tail = decoder.end();
			if (flush) send(tail);
			if (code !== undefined) ws.close(code, reason);
			local.destroy();
		}

		local.on("data", (chunk) => {
			if (active) send(decoder.write(chunk));
		});
		local.on("error", () => shutdown(1011, "host unavailable"));
		local.on("close", () => shutdown(1000, "host closed", true));
		ws.on("message", (data, binary) => {
			if (!active) return;
			if (binary) return shutdown(1008, "invalid attach frame");
			buffer += data.toString("utf8");
			if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) return shutdown(1009, "frame too large");
			for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
				const line = buffer.slice(0, newline + 1);
				buffer = buffer.slice(newline + 1);
				try {
					const message = JSON.parse(line);
					if (!message || typeof message.type !== "string") return shutdown(1008, "invalid attach frame");
					authorizer.authorize(scope);
					if (isArchiving(scope)) return shutdown(4001, "session archived");
					if (!matchesTarget(target, executor.resolveAttachTargetSync(scope.sessionId))) return shutdown(1008, "host changed");
					local.write(line);
					if (message.type === "detach") {
						local.end();
						return;
					}
				} catch {
					return shutdown(1008, "attach frame refused");
				}
			}
		});
		ws.on("close", () => shutdown());
		ws.on("error", () => shutdown());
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

function matchesTarget(expected, current) {
	return expected?.kind === "pty" && Boolean(expected.instanceId && expected.socketPath)
		&& current?.instanceId === expected.instanceId && current.socketPath === expected.socketPath;
}
