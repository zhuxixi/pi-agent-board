import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
	attachJsonLineReader,
	createJsonLineReader,
	createUtf8StreamDecoder,
} from "../src/core/json-line-reader.mjs";

const REPLACEMENT = "\uFFFD";

test("createUtf8StreamDecoder preserves 2-, 3-, and 4-byte UTF-8 characters split at every offset", () => {
	const samples = [
		{ char: "é", bytes: 2, text: "café-line" },
		{ char: "中", bytes: 3, text: "标题-中文-测试" },
		{ char: "…", bytes: 3, text: "Working…" },
		{ char: "🧠", bytes: 4, text: "head-🧠-tail" },
	];

	for (const { char, bytes, text } of samples) {
		const raw = Buffer.from(text, "utf8");
		const charBytes = Buffer.from(char, "utf8");
		assert.equal(charBytes.length, bytes);
		const pos = raw.indexOf(charBytes);
		assert.ok(pos >= 0);

		for (let offset = 1; offset < bytes; offset += 1) {
			const decoder = createUtf8StreamDecoder();
			const cut = pos + offset;
			const out = decoder.write(raw.subarray(0, cut)) + decoder.write(raw.subarray(cut)) + decoder.end();
			assert.equal(out, text, `failed for ${char} at offset ${offset}`);
			assert.ok(!out.includes(REPLACEMENT));
		}
	}
});

test("createUtf8StreamDecoder handles Uint8Array, string chunks, incomplete-buffer-then-string, and reset()", () => {
	const decoder = createUtf8StreamDecoder();
	const raw = new Uint8Array(Buffer.from("中文🧠", "utf8"));
	let out = "";
	for (let i = 0; i < raw.length; i += 1) {
		out += decoder.write(raw.subarray(i, i + 1));
	}
	out += decoder.end();
	assert.equal(out, "中文🧠");

	// Partial UTF-8 byte followed by a pre-decoded string flushes pending byte then appends string.
	const mixed = createUtf8StreamDecoder();
	const part1 = mixed.write(Buffer.from([0xe4]));
	assert.equal(part1, "");
	const part2 = mixed.write("ok");
	assert.equal(part2, `${REPLACEMENT}ok`);

	// reset() drops pending partial bytes without emitting them into subsequent writes.
	const resettable = createUtf8StreamDecoder();
	assert.equal(resettable.write(Buffer.from([0xe4])), "");
	resettable.reset();
	assert.equal(resettable.write(Buffer.from("干净", "utf8")) + resettable.end(), "干净");
});

test("createJsonLineReader decodes multibyte JSON lines fed byte-by-byte without U+FFFD", () => {
	const expected = { type: "title", title: "中文会话标题🧠…café", ok: true };
	const wire = Buffer.from(`${JSON.stringify(expected)}\n`, "utf8");
	const received = [];

	const reader = createJsonLineReader({
		onMessage: (msg, rawLine) => {
			received.push({ msg, rawLine });
		},
	});
	for (let i = 0; i < wire.length; i += 1) {
		reader.feed(wire.subarray(i, i + 1));
	}

	assert.equal(received.length, 1);
	assert.deepEqual(received[0].msg, expected);
	assert.ok(!received[0].rawLine.includes(REPLACEMENT));
});

test("createJsonLineReader handles multi-line chunks, CRLF, blank lines, and malformed JSON", () => {
	const messages = [];
	const malformed = [];
	const reader = createJsonLineReader({
		onMessage: (msg) => {
			messages.push(msg);
		},
		onMalformed: (line) => {
			malformed.push(line);
		},
	});

	reader.feed(Buffer.from('\n  \n{"n":1}\r\nnot-json\n{"n":2,"text":"中文"}\n', "utf8"));
	assert.deepEqual(messages, [{ n: 1 }, { n: 2, text: "中文" }]);
	assert.deepEqual(malformed, ["not-json"]);

	// Returning false from onMalformed halts further processing of the same chunk.
	const seenAfterMalformed = [];
	const haltOnBad = createJsonLineReader({
		onMessage: (msg) => {
			seenAfterMalformed.push(msg);
		},
		onMalformed: () => false,
	});
	haltOnBad.feed('{"a":1}\nbad\n{"a":2}\n');
	assert.deepEqual(seenAfterMalformed, [{ a: 1 }]);
});

test("createJsonLineReader respects early stop via callback return false, shouldStop(), and stop()", () => {
	const viaReturn = [];
	const r1 = createJsonLineReader({
		onMessage: (msg) => {
			viaReturn.push(msg.n);
			if (msg.n === 2) return false;
		},
	});
	r1.feed('{"n":1}\n{"n":2}\n{"n":3}\n');
	r1.feed('{"n":4}\n');
	assert.deepEqual(viaReturn, [1, 2]);

	let settled = false;
	const viaShouldStop = [];
	const r2 = createJsonLineReader({
		shouldStop: () => settled,
		onLine: (line) => {
			viaShouldStop.push(line);
			settled = true;
		},
	});
	r2.feed("first\nsecond\nthird\n");
	assert.deepEqual(viaShouldStop, ["first"]);

	const viaStop = [];
	const r3 = createJsonLineReader({
		onLine: (line) => {
			viaStop.push(line);
			r3.stop();
		},
	});
	r3.feed("a\nb\n");
	r3.flush();
	assert.deepEqual(viaStop, ["a"]);
});

test("createJsonLineReader withholds unterminated tails until flush() and supports reset()", () => {
	const lines = [];
	const reader = createJsonLineReader({
		onLine: (line) => {
			lines.push(line);
		},
	});

	// Partial multibyte sequence without trailing newline must not dispatch on feed().
	const raw = Buffer.from('{"text":"中文"}', "utf8");
	reader.feed(raw.subarray(0, raw.length - 4));
	assert.deepEqual(lines, []);

	// Completing the line without "\n" still withholds dispatch until flush().
	reader.feed(raw.subarray(raw.length - 4));
	assert.deepEqual(lines, []);

	reader.flush();
	assert.deepEqual(lines, ['{"text":"中文"}']);

	// Torn UTF-8 tail at flush() flushes replacement char cleanly rather than throwing.
	const tornLines = [];
	const tornReader = createJsonLineReader({
		onLine: (line) => {
			tornLines.push(line);
		},
	});
	tornReader.feed(Buffer.from([0x61, 0xe4])); // "a" + lead byte of 3-byte char
	assert.deepEqual(tornLines, []);
	tornReader.flush();
	assert.equal(tornLines.length, 1);
	assert.equal(tornLines[0], `a${REPLACEMENT}`);

	// reset() clears stopped state and buffered partial bytes.
	reader.stop();
	reader.feed("ignored\n");
	assert.equal(lines.length, 1);
	reader.reset();
	reader.feed("after-reset\n");
	assert.deepEqual(lines, ['{"text":"中文"}', "after-reset"]);
});

test("createJsonLineReader validates mutually exclusive onLine/onMessage callbacks", () => {
	assert.throws(() => createJsonLineReader({}), TypeError);
	assert.throws(() => createJsonLineReader({ onLine: () => {}, onMessage: () => {} }), TypeError);
});

test("attachJsonLineReader works on EventEmitter and minimal fake sockets without setEncoding", () => {
	// 1. Standard EventEmitter (has .off, no .setEncoding)
	const emitter = new EventEmitter();
	const out1 = [];
	const { detach } = attachJsonLineReader(emitter, {
		onMessage: (msg) => {
			out1.push(msg);
		},
	});
	const wire = Buffer.from(`${JSON.stringify({ msg: "中文🧠" })}\n`, "utf8");
	const cut = wire.indexOf(Buffer.from("中", "utf8")) + 1;
	emitter.emit("data", wire.subarray(0, cut));
	emitter.emit("data", wire.subarray(cut));
	assert.deepEqual(out1, [{ msg: "中文🧠" }]);
	detach();
	emitter.emit("data", Buffer.from('{"msg":"after"}\n', "utf8"));
	assert.equal(out1.length, 1);

	// 2. Minimal stub with only .on + .removeListener
	const listeners = new Set();
	const stubWithRemove = {
		on(_ev, fn) { listeners.add(fn); },
		removeListener(_ev, fn) { listeners.delete(fn); },
	};
	const handle2 = attachJsonLineReader(stubWithRemove, { onLine: () => {} });
	assert.equal(listeners.size, 1);
	handle2.detach();
	assert.equal(listeners.size, 0);

	// 3. Minimal stub with ONLY .on (no off, no removeListener, no setEncoding)
	let handler = null;
	const out3 = [];
	const bareStub = {
		on(_ev, fn) { handler = fn; },
	};
	const handle3 = attachJsonLineReader(bareStub, {
		onLine: (line) => { out3.push(line); },
	});
	handler("one\n");
	handle3.detach();
	handler("two\n");
	assert.deepEqual(out3, ["one"]);
});
