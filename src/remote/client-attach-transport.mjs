import { EventEmitter } from "node:events";
import WebSocket from "ws";

/** EventEmitter-compatible JSONL socket adapter used by PtyAttachComponent. */
export function openAttachTransport({ url, tls }) {
	if (typeof url !== "string" || !tls?.cert || !tls?.key || !tls?.ca) throw new TypeError("attach URL and client TLS credentials are required");
	const endpoint = new URL(url);
	if (endpoint.protocol !== "https:" && endpoint.protocol !== "wss:") throw new TypeError("remote attach requires secure WebSocket");
	endpoint.protocol = "wss:";
	const emitter = new EventEmitter();
	let socket = null;
	let destroyed = false;
	let opened = false;
	const pending = [];
	const options = { cert: tls.cert, key: tls.key, ca: tls.ca, rejectUnauthorized: tls.rejectUnauthorized !== false, servername: tls.servername ?? endpoint.hostname, perMessageDeflate: false, maxPayload: 128 * 1024 };
	socket = new WebSocket(endpoint, options);
	socket.on("open", () => { if (destroyed) return socket.close(); opened = true; emitter.emit("connect"); for (const data of pending.splice(0)) emitter.write(data); });
	socket.on("message", (data, binary) => { if (!destroyed && !binary) emitter.emit("data", Buffer.from(data)); });
	socket.on("error", (error) => { if (!destroyed) emitter.emit("error", error); });
	socket.on("close", (code, reason) => { if (!destroyed) emitter.emit("close", code, reason.toString()); });
	emitter.write = (data) => {
		if (destroyed) return false;
		if (!opened || socket.readyState !== WebSocket.OPEN) { pending.push(String(data)); return true; }
		socket.send(String(data), { binary: false }, (error) => { if (error) emitter.emit("error", error); });
		return true;
	};
	emitter.destroy = () => { if (destroyed) return emitter; destroyed = true; try { socket.terminate(); } catch {} return emitter; };
	emitter.end = (data) => { if (data !== undefined) emitter.write(data); if (socket.readyState === WebSocket.OPEN) socket.close(1000); else emitter.destroy(); return emitter; };
	emitter.setNoDelay = () => emitter;
	return emitter;
}
