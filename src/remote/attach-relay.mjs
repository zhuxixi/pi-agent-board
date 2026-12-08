import { createConnection } from "node:net";
import { WebSocketServer } from "ws";

/** Secure WebSocket bridge to executor-owned local PTY sockets. */
export function createAttachRelay({ server, authorizer, executor, onArchive } = {}) {
	if (!server || !authorizer || !executor?.listSessions || !executor?.resolveAttachTarget || !executor?.resolveAttachTargetSync) throw new TypeError("attach relay dependencies are required");
	const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 128 * 1024 });
	const channels = new Set();
	let closed = false;

	async function handleUpgrade(req, socket, head) {
		const match = /^\/v1\/sessions\/([^/]+)\/attach$/.exec(new URL(req.url, "https://localhost").pathname);
		if (!match) return false;
		try {
			const fingerprint = req.socket.getPeerCertificate?.().fingerprint256?.replaceAll(":", "").toLowerCase();
			if (!fingerprint || !req.socket.authorized) throw new Error("forbidden");
			const sessionId = decodeURIComponent(match[1]);
			const session = executor.listSessions({ includeArchived: false }).find((item) => item.sessionId === sessionId);
			if (!session) throw new Error("forbidden");
			const principal = authorizer.authorize({ certificateFingerprint: fingerprint, workspaceId: session.workspaceId, sessionId });
			const target = await executor.resolveAttachTarget(sessionId);
			if (target?.kind !== "pty" || !target.socketPath || !target.instanceId) throw new Error("attach_unavailable");
			if (closed) throw new Error("unavailable");
			wss.handleUpgrade(req, socket, head, (ws) => {
				const local = createConnection(target.socketPath);
				const channel = { ws, local, sessionId, workspaceId: session.workspaceId, instanceId: target.instanceId, certificateFingerprint: fingerprint, principalId: principal.principalId };
				channels.add(channel);
				let authorized = true;
				let buffer = "";
				const shutdown = (code = 1011, reason = "attach unavailable") => {
					if (!authorized) return;
					authorized = false;
					channels.delete(channel);
					try { ws.close(code, reason.slice(0, 120)); } catch {}
					local.destroy();
				};
				local.on("data", (chunk) => { if (authorized && ws.readyState === ws.OPEN) ws.send(chunk.toString("utf8"), { binary: false }); });
				local.on("error", () => shutdown());
				local.on("close", () => shutdown(1000, "host closed"));
				ws.on("message", (data, binary) => {
					if (!authorized || binary) return shutdown(1008, "invalid attach frame");
					const text = data.toString("utf8");
					buffer += text;
					if (buffer.length > 128 * 1024) return shutdown(1009, "frame too large");
					let newline;
					while ((newline = buffer.indexOf("\n")) >= 0) {
						const line = buffer.slice(0, newline + 1); buffer = buffer.slice(newline + 1);
						let message;
						try { message = JSON.parse(line); } catch { return shutdown(1008, "invalid JSONL"); }
						if (!message || typeof message !== "object" || Array.isArray(message)) return shutdown(1008, "invalid frame");
						try { authorizer.authorize({ certificateFingerprint: fingerprint, workspaceId: channel.workspaceId, sessionId: channel.sessionId }); }
						catch { return shutdown(1008, "revoked"); }
						const current = executor.resolveAttachTargetSync(sessionId);
					if (!current || current.instanceId !== channel.instanceId || current.socketPath !== target.socketPath) return shutdown(1008, "host changed");
					local.write(line);
						if (message.type === "detach") { authorized = false; channels.delete(channel); local.end(); ws.close(1000, "detached"); }
					}
				});
				ws.on("close", () => { authorized = false; channels.delete(channel); local.destroy(); });
				ws.on("error", () => { authorized = false; channels.delete(channel); local.destroy(); });
			});
		} catch {
			if (!socket.destroyed) {
				const status = req.socket.authorized ? "403 Forbidden" : "401 Unauthorized";
				socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
				socket.destroy();
			}
		}
		return true;
	}

	function closeSession(sessionId, code = 4001, reason = "session archived") {
		for (const channel of [...channels]) if (channel.sessionId === sessionId) {
			try { channel.ws.close(code, reason); } catch {}
			channel.local.destroy(); channels.delete(channel);
		}
	}
	const upgrade = (req, socket, head) => { void handleUpgrade(req, socket, head).then((handled) => { if (!handled && !socket.destroyed) socket.destroy(); }); };
	server.on("upgrade", upgrade);
	const unsubscribe = authorizer.onRevocation?.((notice) => {
		for (const channel of [...channels]) if (channel.certificateFingerprint === notice.certificateFingerprint && (notice.workspaceId === undefined || channel.workspaceId === notice.workspaceId)) {
		try { channel.ws.close(1008, "authorization revoked"); } catch {}
		channel.local.destroy(); channels.delete(channel);
	}
	}) ?? (() => {});
	return { handleUpgrade, closeSession: (id) => { closeSession(id, 4001, "session archived"); onArchive?.(id); }, close() { closed = true; unsubscribe(); server.off("upgrade", upgrade); for (const channel of [...channels]) closeSession(channel.sessionId); wss.close(); } };
}
