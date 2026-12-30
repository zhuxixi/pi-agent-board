/**
 * Stateful UTF-8 line reader and text collector for JSON-line sockets and
 * pipes (issue #322).
 *
 * Uses `StringDecoder("utf8")` instead of calling `stream.setEncoding("utf8")`
 * so callers work identically with real `net.Socket` / `child.stdout` streams
 * and mock EventEmitter sockets that omit `setEncoding`.
 */
import { StringDecoder } from "node:string_decoder";

/**
 * Normalize a Buffer/Uint8Array chunk for `StringDecoder.write()`.
 * @param {Buffer | Uint8Array} chunk
 * @returns {Buffer}
 */
function toBuffer(chunk) {
	return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Create a stateful UTF-8 newline-delimited reader.
 *
 * Incomplete multibyte sequences at the end of a Buffer chunk are carried to
 * the next chunk without emitting spurious U+FFFD replacement characters.
 * Only complete `\n`-terminated lines are delivered to `onLine`.
 *
 * @param {(line: string) => boolean | void} onLine
 *   Called for each complete line. Returning `false` stops processing any
 *   remaining lines buffered in the current chunk.
 * @param {{ onText?: (text: string) => void }} [opts]
 * @returns {{ push(chunk: Buffer | Uint8Array | string): string; flush(): void; reset(): void }}
 */
export function createUtf8LineReader(onLine, opts = {}) {
	let decoder = new StringDecoder("utf8");
	let buffer = "";
	let hasPendingBytes = false;

	return {
		push(chunk) {
			let text;
			if (typeof chunk === "string") {
				const tail = hasPendingBytes ? decoder.end() : "";
				hasPendingBytes = false;
				text = tail + chunk;
			} else {
				text = decoder.write(toBuffer(chunk));
				hasPendingBytes = true;
			}
			if (!text) return "";
			if (opts.onText) opts.onText(text);
			buffer += text;
			if (!buffer.includes("\n")) return text;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (onLine(line) === false) break;
			}
			return text;
		},
		flush() {
			if (hasPendingBytes) {
				const tail = decoder.end();
				hasPendingBytes = false;
				if (tail) {
					if (opts.onText) opts.onText(tail);
					buffer += tail;
				}
			}
			const rest = buffer;
			buffer = "";
			if (rest.trim()) onLine(rest);
		},
		reset() {
			decoder = new StringDecoder("utf8");
			buffer = "";
			hasPendingBytes = false;
		},
	};
}

/**
 * Subscribe a stateful UTF-8 line reader to a stream's `data` events.
 *
 * @param {{ on(event: "data", listener: (chunk: Buffer | Uint8Array | string) => void): unknown }} stream
 * @param {(line: string) => boolean | void} onLine
 * @param {{ onText?: (text: string) => void }} [opts]
 */
export function attachUtf8LineReader(stream, onLine, opts = {}) {
	const reader = createUtf8LineReader(onLine, opts);
	stream.on("data", (chunk) => {
		reader.push(chunk);
	});
	return reader;
}

/**
 * Stateful UTF-8 text collector for plain-text streams (such as xclip stdout).
 * Call `push(chunk)` on each `data` event and `end()` on `close` to flush any
 * trailing bytes.
 *
 * @returns {{ push(chunk: Buffer | Uint8Array | string): void; end(): string }}
 */
export function createUtf8TextCollector() {
	const decoder = new StringDecoder("utf8");
	let out = "";
	let hasPendingBytes = false;

	return {
		push(chunk) {
			if (typeof chunk === "string") {
				if (hasPendingBytes) {
					out += decoder.end();
					hasPendingBytes = false;
				}
				out += chunk;
				return;
			}
			out += decoder.write(toBuffer(chunk));
			hasPendingBytes = true;
		},
		end() {
			if (hasPendingBytes) {
				out += decoder.end();
				hasPendingBytes = false;
			}
			return out;
		},
	};
}
