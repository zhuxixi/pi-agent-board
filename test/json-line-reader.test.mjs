import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
	attachUtf8LineReader,
	createUtf8LineReader,
	createUtf8TextCollector,
} from "../src/core/json-line-reader.mjs";

test("createUtf8LineReader decodes multibyte CJK and emoji split at every byte boundary", () => {
	const payload = { title: "中文会话标题🚀测试", prompt: "请检查状态…完成✨" };
	const raw = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");

	// Split at every single byte boundary (1 byte per chunk)
	const singleByteLines = [];
	const byteReader = createUtf8LineReader((line) => singleByteLines.push(line));
	for (let i = 0; i < raw.length; i++) {
		byteReader.push(raw.subarray(i, i + 1));
	}
	assert.equal(singleByteLines.length, 1);
	assert.ok(!singleByteLines[0].includes("\uFFFD"), "must not emit replacement chars");
	assert.deepEqual(JSON.parse(singleByteLines[0]), payload);

	// Split at every two-part boundary across the whole buffer
	for (let splitAt = 1; splitAt < raw.length; splitAt++) {
		const lines = [];
		const reader = createUtf8LineReader((line) => lines.push(line));
		reader.push(raw.subarray(0, splitAt));
		reader.push(raw.subarray(splitAt));
		assert.equal(lines.length, 1, `splitAt=${splitAt}`);
		assert.ok(!lines[0].includes("\uFFFD"), `splitAt=${splitAt} emitted U+FFFD`);
		assert.deepEqual(JSON.parse(lines[0]), payload, `splitAt=${splitAt}`);
	}
});

test("createUtf8LineReader handles multiple lines per chunk, Uint8Array, onText order, early-stop, and reset", () => {
	const events = [];
	const reader = createUtf8LineReader(
		(line) => {
			events.push(`line:${line}`);
			if (line === "stop") return false;
		},
		{ onText: (text) => events.push(`text:${text}`) },
	);

	// Multiple lines in one chunk with early stop on second line
	const chunk = new Uint8Array(Buffer.from("first\nstop\nignored\npartial", "utf8"));
	const decoded = reader.push(chunk);
	assert.equal(decoded, "first\nstop\nignored\npartial");
	assert.deepEqual(events, [
		"text:first\nstop\nignored\npartial",
		"line:first",
		"line:stop",
	]);

	// Incomplete trailing line stays buffered until newline arrives, unless reset() or flush()
	reader.reset();
	const afterReset = [];
	const reader2 = createUtf8LineReader((line) => afterReset.push(line));
	reader2.push(Buffer.from("half"));
	reader2.reset();
	reader2.push(Buffer.from("fresh\n"));
	assert.deepEqual(afterReset, ["fresh"]);

	// flush() emits a non-empty unterminated trailing line and flushes pending decoder bytes
	const flushed = [];
	const flushedTexts = [];
	const reader3 = createUtf8LineReader((line) => flushed.push(line), { onText: (t) => flushedTexts.push(t) });
	reader3.push(Buffer.from("尾行", "utf8").subarray(0, 4)); // "尾" + 1 orphan byte of "行"
	reader3.flush();
	assert.deepEqual(flushed, ["尾\uFFFD"]);
	assert.equal(flushedTexts.join(""), "尾\uFFFD");
	// Empty flush is a no-op
	reader3.flush();
	assert.deepEqual(flushed, ["尾\uFFFD"]);
});

test("createUtf8LineReader handles mixed Buffer and string chunks cleanly", () => {
	const lines = [];
	const reader = createUtf8LineReader((line) => lines.push(line));
	const cjk = Buffer.from("你好", "utf8");
	// Complete Buffer followed by string chunk
	reader.push(cjk);
	reader.push("世界\n");
	assert.deepEqual(lines, ["你好世界"]);

	// Incomplete Buffer tail followed by string chunk flushes tail without corrupting the string
	const mixed = [];
	const reader2 = createUtf8LineReader((line) => mixed.push(line));
	reader2.push(cjk.subarray(0, 1));
	reader2.push("ok\n");
	assert.equal(mixed.length, 1);
	assert.equal(mixed[0], "\uFFFDok");
});

test("attachUtf8LineReader works on plain EventEmitter mocks without setEncoding", () => {
	const emitter = new EventEmitter();
	const received = [];
	attachUtf8LineReader(emitter, (line) => received.push(line));
	const bytes = Buffer.from('{"msg":"中文字段🎉"}\n', "utf8");
	const split = bytes.indexOf(Buffer.from("中", "utf8")) + 1;
	emitter.emit("data", bytes.subarray(0, split));
	emitter.emit("data", bytes.subarray(split));
	assert.equal(received.length, 1);
	assert.deepEqual(JSON.parse(received[0]), { msg: "中文字段🎉" });
});

test("createUtf8TextCollector decodes split multibyte streams and flushes trailing bytes on end()", () => {
	const text = "中键粘贴测试：你好世界🚀结束";
	const raw = Buffer.from(text, "utf8");
	const collector = createUtf8TextCollector();
	for (let i = 0; i < raw.length; i += 2) {
		collector.push(raw.subarray(i, i + 2));
	}
	assert.equal(collector.end(), text);

	// Mixed string + truncated multibyte at EOF does not throw and flushes U+FFFD
	const truncated = createUtf8TextCollector();
	truncated.push(Buffer.from("你好", "utf8").subarray(0, 4)); // 3 bytes + 1 orphan byte
	assert.equal(truncated.end(), "你\uFFFD");
	// Idempotent second end()
	assert.equal(truncated.end(), "你\uFFFD");

	// Mixed Buffer then string
	const mixed = createUtf8TextCollector();
	mixed.push(Buffer.from("甲", "utf8").subarray(0, 1));
	mixed.push("乙");
	assert.equal(mixed.end(), "\uFFFD乙");
});
