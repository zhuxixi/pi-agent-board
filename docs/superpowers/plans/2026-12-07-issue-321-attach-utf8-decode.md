# #321 Attach UTF-8 Decode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `PtyAttachComponent` decode its control socket with a stateful UTF-8 decoder so a socket read that ends inside a multibyte character no longer corrupts the frame and trips `hydrate_overflow`.

**Architecture:** One call (`socket.setEncoding("utf8")`) in `PtyAttachComponent.connect()`; Node's per-socket `StringDecoder` carries a partial character into the next read. Nothing else in the production code changes. The regression test is a real Unix-socket scenario in the `pty-attach-frame-overflow-scenario.ts` mold: an in-process fake runner writes the `snapshot_frame` JSON line cut inside `…` and sends the rest only after the component has buffered the first half, so the split is deterministic.

**Tech Stack:** TypeScript (`src/ui/pty-attach.ts`, loaded with `--experimental-transform-types` in tests), `node:test` + `assert/strict`, `@xterm/headless`, `node:net`.

**Spec:** `docs/superpowers/specs/2026-12-07-issue-321-attach-utf8-decode-design.md` (A1–A5, U1).

**Worktree:** every path below is relative to `WT=/home/elling/work/git-repo/pi-agent-board/.pi/worktrees/issue-321-attach-utf8-decode`; run every command from `$WT` (`cd "$WT"` in a subshell or `git -C "$WT"`). Never touch the main checkout.

**Spec deviation, declared:** A3's "second connection after a reconnect" half is narrowed to "the component reconnects after a torn tail, and a *fresh* component/connection hydrates the same split frame clean again". A real reconnect goes through the `reconcile` identity gate (`terminal-attach-client.mjs` `reconnect()`/`sendReconcile()`), which needs a fake runner answering `hello` identity and `reconcile_result`; that handshake is exercised by the existing reconnect suites (`test/pty-attach-geometry-gate.test.mjs` `reconnect-before-deadline`, `reconnect-rearms-deadline`) over the same decoder path, so a dedicated harness here adds no coverage of the decode. Say so in the PR description.

## Global Constraints

- Tabs for indentation; English comments and commit messages (AGENTS.md).
- Conventional commit subjects: `test(attach): …(issue #321)`, `fix(attach): …(issue #321)`. No PR number in branch commits.
- Production change is exactly one call plus the `data` listener parameter type; no refactor, no new diagnostics, no protocol change, #317's guard untouched.
- Test files: `test-support/pty-attach-utf8-split-scenario.ts` (scenario, prints one JSON line) and `test/pty-attach-utf8-split.test.mjs` (assertions only). kebab-case.
- `test-support/` is excluded from `tsc`; the scenario still compiles under `--experimental-transform-types`.
- `git add <file>` by name; never `git add -A`.
- No commits to `main`; all work in `$WT` on branch `issue-321-attach-utf8-decode`.

## Review Focus

1. **4-byte characters (emoji) at a read boundary** — a user pastes or prints `🧠`; expected: intact. Pinned in Task 1 (A2 splits inside `🧠`, two bytes in).
2. **A torn stream at EOF** (host dies mid-character) — expected: the partial character is never painted as a parsed message and nothing leaks into the next connection. Pinned in Task 1 (A3).
3. **Exactly-one-`data`-consumer invariant** — expected: `setEncoding` changes the `data` payload type for every listener; the socket has one. Pinned by `rg` in Task 2 Step 3.
4. **Typecheck with the listener typed as `string`** — expected: `tsc --noEmit` passes via the generic `on(event: string, listener: (...args: any[]) => void)` overload. Pinned in Task 2 Step 5.
5. **Existing attach suites keep their oracles** — expected: frame-overflow, geometry-gate and protocol-e2e unchanged. Pinned in Task 2 Step 6 and Task 3.

---

### Task 1: Real-socket scenario for frames split inside a multibyte character (red first)

**Files:**
- Create: `test-support/pty-attach-utf8-split-scenario.ts`
- Create: `test/pty-attach-utf8-split.test.mjs`

**Interfaces:**
- Consumes: `PtyAttachComponent` constructor `(tui, theme, keybindings, done, opts)` with `PtyAttachOptions { socketPath, title, onDiagnostic? }` (`src/ui/pty-attach.ts:118-131, 681-686`); the component connects on construction (`src/ui/pty-attach.ts:724`); private fields read in-process: `parserBuffer` (:399), `attachMode` (:432), `hydrateOverflowSkip` (:503), `hydrateOverflowCapped` (:507), `receivedOutput` (:629), `attaching` (:633), `connectionToken`; `render(width): string[]` (:931); `term` (xterm `Terminal`).
- Consumes: attach-client wire contract (`src/core/terminal-attach-client.mjs`): `snapshot_begin {snapshotSeq, cols, rows, frameVersion}` → `snapshot_frame {frameVersion, data}` → `snapshot_end {nextSeq === snapshotSeq + 1, scrollbackLines}`; live `output {seq === nextSeq, data}` in state `live` (:793-802).
- Produces: `splitInsideMultibyte(line, char, { afterBytes }) → { head: Buffer, tail: Buffer }`, `buildFrameText()`, and the JSON result shape asserted in Task 1's test.

- [ ] **Step 1: Write the scenario**

Create `test-support/pty-attach-utf8-split-scenario.ts`:

```ts
// Production-topology scenario for issue #321 (A1–A3): the REAL PtyAttachComponent
// receiving JSON lines whose multibyte characters are split across two socket reads.
//
// Why this exists: the component used to decode each `data` event on its own with
// `chunk.toString("utf8")`. A read that ended inside a multibyte character turned the
// rest of that character into U+FFFD cells, so a `…` in a 175-column row grew the row
// by one or two cells, the bottom row wrapped, and the #316/#317 overflow detector
// rejected every such snapshot (`hydrate_overflow` → capped →
// `Terminal snapshot recovery failed`) while the host was alive.
//
// Topology:
//   - the fake runner is a real Unix socket in this process; on `subscribe_terminal`
//     it writes begin, the `snapshot_frame` line cut INSIDE `…` (head ends with 0xE2,
//     tail starts with 0x80), then end;
//   - the split is deterministic, not timing-based: the runner writes the head and
//     writes the tail only once the component has buffered that fragment
//     (`component.parserBuffer.length > 0`, observable in-process), so the two halves
//     always land in different `data` events;
//   - no `screenLogPath`: the legacy screen-log replay must not contribute rows;
//   - the fake runner reads its own socket with `setEncoding("utf8")` — the same
//     mechanism the fix puts on the client side.
//
// Cases: A1 split snapshot hydrates clean (baseY 0, no overflow diagnostics, `…`
// intact); A2 a live `output` line split inside a 4-byte character renders intact;
// A3 a torn tail at EOF never reaches the screen and the component reconnects, and a
// fresh component/connection hydrates the same split frame clean again.
//
// Run via `node --experimental-transform-types`; prints one JSON line.
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { exitAfterStdout } from "./stdout-flush.mjs";

const COLS = 175;
const ROWS = 36; // snapshot geometry from the issue
const TERMINAL_ROWS = 38; // attach terminal: the body is ROWS rows
const FRAME_VERSION = 1;
const ELLIPSIS = "…"; // U+2026: three bytes E2 80 A6
const MARKER = "中文🧠输出"; // CJK plus one four-byte character

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return true;
		await sleep(25);
	}
	return false;
}

/**
 * Encode `line` as UTF-8 and cut it inside the first occurrence of `char`, `afterBytes`
 * bytes into that character: `head` ends with the first `afterBytes` bytes of the
 * character, `tail` starts with the remaining bytes.
 */
export function splitInsideMultibyte(
	line: string,
	char: string,
	{ afterBytes = 1 }: { afterBytes?: number } = {},
): { head: Buffer; tail: Buffer } {
	const bytes = Buffer.from(line, "utf8");
	const charBytes = Buffer.from(char, "utf8");
	const index = bytes.indexOf(charBytes);
	if (index < 0) throw new Error(`splitInsideMultibyte: ${JSON.stringify(char)} not found`);
	if (afterBytes < 1 || afterBytes >= charBytes.length) {
		throw new Error(`afterBytes must be within 1..${charBytes.length - 1}`);
	}
	const cut = index + afterBytes;
	return { head: bytes.subarray(0, cut), tail: bytes.subarray(cut) };
}

/** A full-redraw frame: ROWS rows × COLS columns, the bottom row ending with `…` in the last column. */
export function buildFrameText(): string {
	const rows: string[] = [];
	for (let i = 0; i < ROWS; i++) {
		rows.push(
			i === ROWS - 1
				? `${"Working".padEnd(COLS - 1)}${ELLIPSIS}`
				: `row${String(i + 1).padStart(2, "0")}`.padEnd(COLS),
		);
	}
	return `\x1b[?2026h\x1b[2J\x1b[1;1H${rows.join("\r\n")}\x1b[?2026l`;
}

/** Drop SGR / OSC / DCS sequences so header assertions read plain text. */
function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07]*?(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b_[^\x1b]*\x1b\\/g, "");
}

/** The whole normal buffer (scrollback + viewport) as text, one line per row. */
function bufferText(component: any): string {
	const buffer = component.term.buffer.active;
	const lines: string[] = [];
	for (let y = 0; y < buffer.length; y++) lines.push(buffer.getLine(y)?.translateToString(false) ?? "");
	return lines.join("\n");
}

function countReplacementChars(text: string): number {
	return (text.match(/\uFFFD/g) ?? []).length;
}

/** @xterm/headless parses asynchronously: an empty trailing write resolves once the frame is applied. */
function drain(component: any): Promise<void> {
	return new Promise((resolve) => component.term.write("", resolve));
}

function readouts(component: any, diagnostics: string[]) {
	const buffer = component.term.buffer.active;
	const rendered = component.render(COLS);
	return {
		attachMode: component.attachMode,
		receivedOutput: component.receivedOutput,
		attaching: component.attaching,
		baseY: buffer.baseY,
		hydrateOverflowSkip: component.hydrateOverflowSkip,
		hydrateOverflowCapped: component.hydrateOverflowCapped,
		diagnostics: [...diagnostics],
		bottomRow: buffer.getLine(buffer.baseY + ROWS - 1)?.translateToString(true) ?? "",
		replacementChars: countReplacementChars(bufferText(component)),
		header: stripAnsi(rendered[0] ?? ""),
	};
}

let runnerCounter = 0;

/** A real Unix-socket fake runner in this process; every `subscribe_terminal` is answered by `answer`. */
async function startFakeRunner(answer: (socket: Socket) => Promise<void>, onError: (err: unknown) => void) {
	const pipePath = join(mkdtempSync(join(tmpdir(), `attach-utf8-split-${process.pid}-${++runnerCounter}-`)), "runner.sock");
	const sockets = new Set<Socket>();
	const server: Server = createServer((socket) => {
		sockets.add(socket);
		socket.setEncoding("utf8");
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		let buffer = "";
		socket.on("data", (text: string) => {
			buffer += text;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				let msg: any;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg?.type !== "subscribe_terminal") continue;
				answer(socket).catch(onError);
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(pipePath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	return {
		pipePath,
		close: () => {
			for (const socket of sockets) {
				try {
					socket.destroy();
				} catch {
					/* best-effort teardown */
				}
			}
			server.close();
		},
	};
}

function buildComponent(pipePath: string, onDiagnostic: (code: string) => void): any {
	const tui = {
		mode: "fullscreen",
		terminal: { rows: TERMINAL_ROWS, cols: COLS, columns: COLS, write: () => {} },
		requestRender: () => {},
	};
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	return new PtyAttachComponent(tui as never, theme as never, {} as never, () => {}, {
		socketPath: pipePath,
		title: "utf8 split",
		onDiagnostic: (event: any) => onDiagnostic(String(event?.code ?? "unknown")),
	} as never);
}

const snapshotBegin = `${JSON.stringify({ type: "snapshot_begin", snapshotSeq: 0, cols: COLS, rows: ROWS, frameVersion: FRAME_VERSION })}\n`;
const snapshotEnd = `${JSON.stringify({ type: "snapshot_end", nextSeq: 1, scrollbackLines: 0 })}\n`;
const frameLine = `${JSON.stringify({ type: "snapshot_frame", frameVersion: FRAME_VERSION, data: buildFrameText() })}\n`;
const { head, tail } = splitInsideMultibyte(frameLine, ELLIPSIS);
// A2: the live output line, cut two bytes into the four-byte `🧠`.
const outputLine = `${JSON.stringify({ type: "output", seq: 1, data: `\x1b[1;1H${MARKER}` })}\n`;
const live = splitInsideMultibyte(outputLine, "🧠", { afterBytes: 2 });
// A3: a line that will never be completed — cut inside `在` and followed by EOF.
const tornLine = `${JSON.stringify({ type: "status", note: "在线" })}\n`;
const torn = splitInsideMultibyte(tornLine, "在").head;

/** Write the split snapshot: begin + head, wait until the component buffered the head, then tail + end. */
async function writeSplitSnapshot(socket: Socket, component: () => any): Promise<void> {
	socket.write(snapshotBegin);
	socket.write(head);
	if (!(await waitFor(() => component().parserBuffer.length > 0, 5000))) {
		throw new Error("the component never buffered the head fragment");
	}
	socket.write(tail);
	socket.write(snapshotEnd);
}

const result: Record<string, any> = {
	error: null,
	split: { headBytes: head.length, tailBytes: tail.length, headLastByte: head[head.length - 1], tailFirstByte: tail[0] },
	liveSplit: { headLastByte: live.head[live.head.length - 1], tailFirstByte: live.tail[0] },
	a1: null,
	a2: null,
	a3: null,
};
const cleanups: Array<() => void> = [];

/** Attach a fresh real component to a fresh fake runner serving the split snapshot. */
async function attachSplit(): Promise<{ component: any; diagnostics: string[]; socket: Socket }> {
	let component: any = null;
	let socket: Socket | null = null;
	const runner = await startFakeRunner(async (s) => {
		socket = s;
		await writeSplitSnapshot(s, () => component);
	}, (err) => {
		result.error = err instanceof Error ? err.message : String(err);
	});
	const diagnostics: string[] = [];
	component = buildComponent(runner.pipePath, (code) => diagnostics.push(code));
	cleanups.push(() => {
		try {
			component.dispose();
		} catch {
			/* best-effort teardown */
		}
		runner.close();
	});
	const hydrated = await waitFor(() => component.receivedOutput || component.hydrateOverflowSkip, 10_000);
	if (!hydrated) {
		throw new Error(`attach never hydrated (mode=${component.attachMode}, receivedOutput=${component.receivedOutput})`);
	}
	await drain(component);
	await waitFor(() => socket !== null, 1_000);
	return { component, diagnostics, socket: socket as Socket };
}

try {
	if (head[head.length - 1] !== 0xe2 || tail[0] !== 0x80) {
		throw new Error("the frame cut must land inside the ellipsis (head ends with 0xE2, tail starts with 0x80)");
	}

	// --- A1: the split snapshot frame hydrates clean ---------------------------
	const first = await attachSplit();
	result.a1 = readouts(first.component, first.diagnostics);

	// --- A2: a live output line split inside a four-byte character ------------
	first.socket.write(live.head);
	if (!(await waitFor(() => first.component.parserBuffer.length > 0, 5000))) {
		throw new Error("the component never buffered the live head fragment");
	}
	first.socket.write(live.tail);
	await drain(first.component);
	const firstBuffer = first.component.term.buffer.active;
	result.a2 = {
		row0: firstBuffer.getLine(firstBuffer.baseY)?.translateToString(true) ?? "",
		replacementChars: countReplacementChars(bufferText(first.component)),
	};

	// --- A3: torn tail at EOF, reconnect, and a fresh connection hydrates clean -
	const firstToken = first.component.connectionToken;
	first.socket.write(torn);
	first.socket.end();
	const reconnected = await waitFor(() => first.component.connectionToken > firstToken, 5_000);
	await drain(first.component);
	const tornTail = {
		reconnected,
		replacementChars: countReplacementChars(bufferText(first.component)),
		protocolErrors: first.diagnostics.filter((code) => /error/i.test(code)),
	};
	const fresh = await attachSplit();
	result.a3 = { tornTail, fresh: readouts(fresh.component, fresh.diagnostics) };
} catch (err) {
	result.error = err instanceof Error ? err.message : String(err);
} finally {
	for (const cleanup of cleanups.reverse()) {
		try {
			cleanup();
		} catch {}
	}
}

exitAfterStdout(JSON.stringify(result) + "\n", 0);
```

- [ ] **Step 2: Write the test**

Create `test/pty-attach-utf8-split.test.mjs`:

```js
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const SCENARIO = join(ROOT_DIR, "test-support", "pty-attach-utf8-split-scenario.ts");

// Issue #321: the Dashboard used to decode each socket read on its own, so a read
// boundary inside a multibyte character turned `…` into U+FFFD cells, the bottom row
// of a 36×175 frame wrapped, and the #316/#317 overflow detector rejected the snapshot
// (`hydrate_overflow` → capped → "Terminal snapshot recovery failed") while the host
// was alive. The fake runner cuts the frame line inside `…` and sends the rest only
// once the component has buffered the first half, so the split is deterministic.
test("a snapshot frame split inside a multibyte character hydrates clean over a real socket", () => {
	const out = execFileSync(process.execPath, ["--experimental-transform-types", SCENARIO], {
		encoding: "utf8",
		timeout: 60_000,
	});
	assert.ok(out.endsWith("\n"), "the result channel keeps console.log's trailing newline");
	const parsed = JSON.parse(out.trim().split("\n").filter(Boolean).pop());
	assert.equal(parsed.error, null, `scenario error: ${parsed.error}`);
	// The cuts really land inside the characters (U+2026 = E2 80 A6; U+1F9E0 = F0 9F A7 A0).
	assert.equal(parsed.split.headLastByte, 0xe2);
	assert.equal(parsed.split.tailFirstByte, 0x80);
	assert.equal(parsed.liveSplit.headLastByte, 0x9f);
	assert.equal(parsed.liveSplit.tailFirstByte, 0xa7);
	// A1
	const a1 = parsed.a1;
	assert.equal(a1.attachMode, "protocol");
	assert.equal(a1.receivedOutput, true);
	assert.equal(a1.baseY, 0, "the split frame must not wrap the bottom row");
	assert.equal(a1.hydrateOverflowSkip, false);
	assert.equal(a1.hydrateOverflowCapped, false);
	assert.deepEqual(a1.diagnostics.filter((code) => String(code).startsWith("hydrate_overflow")), []);
	assert.ok(a1.bottomRow.endsWith("…"), `bottom row keeps the ellipsis: ${JSON.stringify(a1.bottomRow.slice(-8))}`);
	assert.equal(a1.replacementChars, 0, "no U+FFFD anywhere in the hydrated buffer");
	assert.ok(!a1.header.includes("recovery failed"), `header: ${JSON.stringify(a1.header)}`);
	// A2
	assert.ok(parsed.a2.row0.startsWith("中文🧠输出"), `row 0: ${JSON.stringify(parsed.a2.row0)}`);
	assert.equal(parsed.a2.replacementChars, 0);
	// A3
	assert.equal(parsed.a3.tornTail.reconnected, true, "a torn tail at EOF drops the socket and the component reconnects");
	assert.equal(parsed.a3.tornTail.replacementChars, 0, "a torn tail never reaches the screen");
	assert.deepEqual(parsed.a3.tornTail.protocolErrors, []);
	assert.equal(parsed.a3.fresh.baseY, 0);
	assert.equal(parsed.a3.fresh.replacementChars, 0);
	assert.ok(parsed.a3.fresh.bottomRow.endsWith("…"));
});
```

- [ ] **Step 3: Run the scenario against the unfixed code and record the A4 evidence**

Run (from `$WT`): `node --experimental-transform-types test-support/pty-attach-utf8-split-scenario.ts | tail -n 1 | jq '{error, split, a1: {baseY: .a1.baseY, hydrateOverflowSkip: .a1.hydrateOverflowSkip, hydrateOverflowCapped: .a1.hydrateOverflowCapped, diagnostics: .a1.diagnostics, replacementChars: .a1.replacementChars, bottomRowTail: .a1.bottomRow[-6:]}}'`

Expected (this is spec A4 — the test proves the bug): `error: null`, `a1.baseY: 1`, `a1.hydrateOverflowSkip: true`, `a1.diagnostics` contains `"hydrate_overflow"`, `a1.replacementChars` ≥ 2, `a1.bottomRowTail` contains `�`. Save this JSON line verbatim for the PR description. If `error` is not null, fix the harness (not the assertions) until the scenario runs through.

- [ ] **Step 4: Run the test to verify it fails on the unfixed code**

Run: `node --test test/pty-attach-utf8-split.test.mjs`
Expected: FAIL — the first failing assertion is `a1.baseY` (`1 !== 0`) or an earlier A1 assertion; the A4 readouts in the failure message show `hydrate_overflow`.

- [ ] **Step 5: Commit the red test**

```bash
git -C "$WT" add test-support/pty-attach-utf8-split-scenario.ts test/pty-attach-utf8-split.test.mjs
git -C "$WT" commit -m "test(attach): add a real-socket scenario for frames split inside a multibyte character (issue #321)"
```

---

### Task 2: Decode the attach socket with a stateful UTF-8 decoder

**Files:**
- Modify: `src/ui/pty-attach.ts:1221-1222` (`createConnection` + `this.socket = socket`) and `:1278-1281` (the `data` listener)

**Interfaces:**
- Consumes: `net.Socket.setEncoding("utf8")` — subsequent `data` events deliver `string`; Node keeps the partial character in the socket's decoder.
- Produces: `onSocketData(text: string)` receives complete characters across reads; nothing else changes.

- [ ] **Step 1: Confirm the one-consumer invariant before touching the socket**

Run: `rg -n 'socket\.(on|once|read|pipe|setEncoding)\(' src/ui/pty-attach.ts`
Expected: the only `data` listener is at `:1278`; no `read`/`pipe` consumers. (If a second `data` listener ever appears, it must accept `string` too.)

- [ ] **Step 2: Apply the fix**

In `src/ui/pty-attach.ts`, in `connect()`, replace:

```ts
		const socket = createConnection(this.opts.socketPath);
		this.socket = socket;
```

with:

```ts
		const socket = createConnection(this.opts.socketPath);
		// Issue #321: decode with a stateful UTF-8 decoder so a read that ends inside
		// a multibyte character (CJK text, the `…` in `Working…`) does not turn into
		// U+FFFD cells. `chunk.toString("utf8")` per `data` event is stateless; it grew
		// a 36×175 frame by one cell, wrapped its bottom row and tripped the #316
		// overflow detector. Node's decoder carries the partial character across reads;
		// this is the socket's only `data` consumer, and `write()` is unaffected.
		socket.setEncoding("utf8");
		this.socket = socket;
```

and replace the listener:

```ts
		socket.on("data", (chunk) => {
			if (this.socket !== socket) return;
			this.onSocketData(chunk.toString("utf8"));
		});
```

with:

```ts
		socket.on("data", (text: string) => {
			if (this.socket !== socket) return;
			this.onSocketData(text);
		});
```

- [ ] **Step 3: Run the new test to verify it passes**

Run: `node --test test/pty-attach-utf8-split.test.mjs`
Expected: PASS (1 test, 0 fail).

- [ ] **Step 4: Run the scenario once more and record the green readouts**

Run: `node --experimental-transform-types test-support/pty-attach-utf8-split-scenario.ts | tail -n 1 | jq '{error, a1: {baseY: .a1.baseY, replacementChars: .a1.replacementChars, header: .a1.header}, a2: {row0: .a2.row0[0:12], replacementChars: .a2.replacementChars}, a3: {reconnected: .a3.tornTail.reconnected, freshBaseY: .a3.fresh.baseY}}'`
Expected: `error: null`, `a1.baseY: 0`, `a1.replacementChars: 0`, `a1.header` not mentioning recovery failure, `a2.row0` starting with `中文🧠输出`, `a3.reconnected: true`, `a3.freshBaseY: 0`. Save for the PR description next to the Step 3/Task 1 evidence.

- [ ] **Step 5: Typecheck**

Run: `npm run typecheck`
Expected: PASS. (If `tsc` rejects the `(text: string)` listener, use `socket.on("data", (chunk: string | Buffer) => { if (this.socket !== socket) return; this.onSocketData(String(chunk)); });` and re-run.)

- [ ] **Step 6: Run the neighbouring attach suites**

Run: `node --test test/pty-attach-frame-overflow.test.mjs test/pty-attach-geometry-gate.test.mjs test/pty-attach-protocol-e2e.test.mjs test/pty-attach-ready.test.mjs test/attach-recovery-component.test.mjs`
Expected: all PASS, unchanged.

- [ ] **Step 7: Commit the fix**

```bash
git -C "$WT" add src/ui/pty-attach.ts
git -C "$WT" commit -m "fix(attach): decode the attach socket with a stateful UTF-8 decoder (issue #321)"
```

---

### Task 3: Repository verification and acceptance ledger

**Files:** none (verification only; the ledger goes into the PR description, not a file)

- [ ] **Step 1: Full verification**

Run (from `$WT`): `npm run verify`
Expected: typecheck, perf gate, the whole suite (no leaked coordinators), coverage thresholds (lines 85 / funcs 80 / branches 70) and `pack:dry` all pass. Note the run time.

- [ ] **Step 2: Acceptance ledger for the PR description**

Fill in from the actual runs — every ID from the spec matrix:

| ID | Command / action | Result |
| --- | --- | --- |
| A1 | `node --test test/pty-attach-utf8-split.test.mjs` (A1 assertions) | PASS |
| A2 | same command (A2 assertions) | PASS |
| A3 | same command (A3 assertions; reconnect half narrowed — see plan header) | PASS |
| A4 | Task 1 Step 3 scenario output on the unfixed commit `<sha>` | `baseY 1`, `hydrate_overflow`, U+FFFD present — JSON pasted |
| A5 | `npm run verify` + neighbouring suites | PASS |
| U1 | user smoke on a Dashboard that runs the new code (pre-merge: `pi -ne -e "$WT/src/index.ts"`; post-merge: `git pull` + reload) | `pending` — the user runs it; 5 reattaches to a live CJK session, no `hydrate_overflow` |

- [ ] **Step 3: Confirm `main` is untouched**

Run: `git -C /home/elling/work/git-repo/pi-agent-board status --short --branch && git -C "$WT" log --oneline main..HEAD`
Expected: the main checkout still on `main` with only the pre-existing untracked `plans/` files; the worktree branch has exactly three commits ahead of `main` (docs, test, fix).
