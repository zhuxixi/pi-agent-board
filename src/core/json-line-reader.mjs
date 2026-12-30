/**
 * Stateful UTF-8 stream decoder and JSON-line reader (issue #322).
 *
 * Per-chunk `chunk.toString("utf8")` is stateless: a read boundary inside a
 * multibyte character (CJK text, emoji, `…`) turns that character into U+FFFD
 * while `JSON.parse` still succeeds, silently corrupting protocol fields.
 * Wrapping Node's `StringDecoder("utf8")` preserves partial multibyte sequences
 * across arbitrary chunk boundaries and works uniformly on real sockets/pipes
 * as well as lightweight test emitters that do not implement `setEncoding()`.
 */
import { StringDecoder } from "node:string_decoder";

/**
 * Stateful UTF-8 stream decoder (pure state machine, no I/O).
 *
 * Accepts `Buffer`, `Uint8Array`, or pre-decoded `string` chunks.
 * @returns {{
 *   write(chunk: Buffer | Uint8Array | string): string,
 *   end(): string,
 *   reset(): void,
 * }}
 */
export function createUtf8StreamDecoder() {
	let decoder = new StringDecoder("utf8");
	return {
		write(chunk) {
			if (typeof chunk === "string") {
				const pending = decoder.end();
				return pending ? pending + chunk : chunk;
			}
			return decoder.write(chunk);
		},
		end() {
			return decoder.end();
		},
		reset() {
			decoder = new StringDecoder("utf8");
		},
	};
}

/**
 * @typedef {{
 *   onLine?: (line: string) => boolean | void,
 *   onMessage?: (msg: any, rawLine: string) => boolean | void,
 *   onMalformed?: (rawLine: string, error: unknown) => boolean | void,
 *   shouldStop?: () => boolean,
 *   skipBlank?: boolean,
 * }} JsonLineReaderOptions
 */

/**
 * Stateful UTF-8 JSON-line reader (pure state machine, no I/O).
 *
 * Decodes chunked bytes with `StringDecoder("utf8")`, buffers until `\n`, and
 * dispatches each complete line either raw (`onLine`) or JSON-parsed
 * (`onMessage`). Supports early stop via `shouldStop()` or returning `false`
 * from any callback so already-settled sockets stop consuming trailing lines
 * in the same chunk.
 *
 * Unterminated trailing bytes at EOF are never dispatched unless the caller
 * explicitly calls `flush()` (protocol sockets intentionally discard torn
 * tails; child stdout readers may flush on process close).
 *
 * @param {JsonLineReaderOptions} opts
 * @returns {{
 *   feed(chunk: Buffer | Uint8Array | string): void,
 *   flush(): void,
 *   stop(): void,
 *   reset(): void,
 * }}
 */
export function createJsonLineReader(opts) {
	const {
		onLine,
		onMessage,
		onMalformed,
		shouldStop,
		skipBlank = true,
	} = opts ?? {};
	const hasOnLine = typeof onLine === "function";
	const hasOnMessage = typeof onMessage === "function";
	if (!hasOnLine && !hasOnMessage) {
		throw new TypeError("createJsonLineReader requires an onLine or onMessage callback");
	}
	if (hasOnLine && hasOnMessage) {
		throw new TypeError("createJsonLineReader accepts either onLine or onMessage, not both");
	}

	const decoder = createUtf8StreamDecoder();
	let buffer = "";
	let stopped = false;

	function isStopped() {
		return stopped || Boolean(shouldStop?.());
	}

	/** @param {string} line */
	function dispatchLine(line) {
		if (isStopped()) return false;
		if (hasOnLine) {
			if (onLine(line) === false) {
				stopped = true;
				return false;
			}
			return !isStopped();
		}
		if (skipBlank && !line.trim()) return true;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch (err) {
			if (typeof onMalformed === "function" && onMalformed(line, err) === false) {
				stopped = true;
				return false;
			}
			return !isStopped();
		}
		if (onMessage(parsed, line) === false) {
			stopped = true;
			return false;
		}
		return !isStopped();
	}

	function drainCompleteLines() {
		while (!isStopped()) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!dispatchLine(line)) return;
		}
	}

	return {
		feed(chunk) {
			if (isStopped()) return;
			buffer += decoder.write(chunk);
			drainCompleteLines();
		},
		flush() {
			if (isStopped()) return;
			const tail = decoder.end();
			if (tail) buffer += tail;
			drainCompleteLines();
			if (isStopped()) return;
			if (buffer.length > 0) {
				const last = buffer;
				buffer = "";
				dispatchLine(last);
			}
		},
		stop() {
			stopped = true;
		},
		reset() {
			decoder.reset();
			buffer = "";
			stopped = false;
		},
	};
}

/**
 * Bind a stateful UTF-8 JSON-line reader to a readable stream or socket-like
 * emitter (thin I/O shell over `createJsonLineReader`).
 *
 * @param {{
 *   on(event: string, listener: (chunk: any) => void): any,
 *   off?: (event: string, listener: (chunk: any) => void) => any,
 *   removeListener?: (event: string, listener: (chunk: any) => void) => any,
 * }} stream
 * @param {JsonLineReaderOptions} opts
 * @returns {{
 *   reader: ReturnType<typeof createJsonLineReader>,
 *   detach(): void,
 * }}
 */
export function attachJsonLineReader(stream, opts) {
	const reader = createJsonLineReader(opts);
	const onData = (chunk) => reader.feed(chunk);
	stream.on("data", onData);
	return {
		reader,
		detach() {
			reader.stop();
			if (typeof stream.off === "function") stream.off("data", onData);
			else if (typeof stream.removeListener === "function") stream.removeListener("data", onData);
		},
	};
}
