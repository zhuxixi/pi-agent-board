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
// A3 a torn tail at EOF never reaches the screen, the component reconnects, and the
// replacement snapshot hydrates the SAME reconnected component clean (`a3.afterReconnect`);
// a fresh component/connection also hydrates the split frame clean (`a3.fresh`).
//
// Run via `node --experimental-transform-types`; prints one JSON line.
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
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
	const dir = mkdtempSync(join(tmpdir(), `attach-utf8-split-${process.pid}-${++runnerCounter}-`));
	const pipePath = join(dir, "runner.sock");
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
		const onError = (err: unknown) => {
			rmSync(dir, { recursive: true, force: true });
			reject(err);
		};
		server.once("error", onError);
		server.listen(pipePath, () => {
			server.off("error", onError);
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
			rmSync(dir, { recursive: true, force: true });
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
// A3: an `output` line that will never be completed — it carries a unique printable
// marker (`TORN`) before the cut inside `中`, so a leak would be detectable on screen.
const tornLine = `${JSON.stringify({ type: "output", seq: 2, data: "\x1b[2;1HTORN中" })}\n`;
const torn = splitInsideMultibyte(tornLine, "中").head;

/** Write the split snapshot: begin + head, wait until the client has read every head
 * byte (so the read containing the cut byte definitely landed) AND buffered the
 * fragment, then tail + end. `snapshotBegin` is ASCII, so `.length` is its byte length. */
async function writeSplitSnapshot(socket: Socket, component: () => any): Promise<void> {
	const base = component().socket?.bytesRead ?? 0;
	socket.write(snapshotBegin);
	socket.write(head);
	const expected = base + snapshotBegin.length + head.length;
	if (
		!(await waitFor(
			() => (component().socket?.bytesRead ?? 0) >= expected && component().parserBuffer.length > 0,
			5000,
		))
	) {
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
async function attachSplit(opts: { gate?: () => Promise<void> } = {}): Promise<{ component: any; diagnostics: string[]; socket: Socket }> {
	let component: any = null;
	let socket: Socket | null = null;
	let subscriptions = 0;
	const runner = await startFakeRunner(async (s) => {
		socket = s;
		subscriptions++;
		// The runner holds the replacement snapshot (reconnect or recovery resubscribe)
		// until the scenario has read the screen it wants to inspect.
		if (subscriptions > 1) await opts.gate?.();
		// A reply released by the gate may belong to a socket the scenario has already
		// ended (a broken build's recovery resubscribe on the original connection): drop
		// it instead of writing to a dead socket and polling a replacement for bytes that
		// were never sent on it.
		if (s.destroyed || s.writableEnded || !s.writable) return;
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
	// The gate is pending from the start so a recovery resubscribe on a broken build
	// is held behind the torn-tail readout too; A3 resolves it.
	let resolveTornReadout: () => void = () => {};
	const tornReadoutDone = new Promise<void>((resolve) => {
		resolveTornReadout = resolve;
	});
	const first = await attachSplit({ gate: () => tornReadoutDone });
	result.a1 = readouts(first.component, first.diagnostics);

	// --- A2: a live output line split inside a four-byte character ------------
	const liveBase = first.component.socket?.bytesRead ?? 0;
	first.socket.write(live.head);
	if (
		!(await waitFor(
			() => (first.component.socket?.bytesRead ?? 0) >= liveBase + live.head.length && first.component.parserBuffer.length > 0,
			5000,
		))
	) {
		throw new Error("the component never buffered the live head fragment");
	}
	first.socket.write(live.tail);
	if (!(await waitFor(() => (first.component.socket?.bytesRead ?? 0) >= liveBase + live.head.length + live.tail.length, 5000))) {
		throw new Error("the component never read the live tail fragment");
	}
	// Row 0 starts as "row01" from the snapshot; the live output line begins with the
	// `中文` prefix, which sits BEFORE the cut and is intact on every build, so it is
	// positive evidence that the live output — not the snapshot row — has been applied.
	// The U+FFFD disjunct covers a build that corrupts even the prefix.
	const liveApplied = await waitFor(() => {
		const buffer = first.component.term.buffer.active;
		const row0 = buffer.getLine(buffer.baseY)?.translateToString(true) ?? "";
		return row0.startsWith("中文") || row0.includes("\uFFFD");
	}, 5000);
	await drain(first.component);
	const firstBuffer = first.component.term.buffer.active;
	result.a2 = {
		liveApplied,
		row0: firstBuffer.getLine(firstBuffer.baseY)?.translateToString(true) ?? "",
		replacementChars: countReplacementChars(bufferText(first.component)),
	};

	// --- A3: torn tail at EOF, reconnect, and the replacement snapshot hydrates
	// the SAME reconnected component clean; a fresh connection hydrates it too. -----
	const firstToken = first.component.connectionToken;
	// parserEpoch bumps in replaceParser() when the reconnect's snapshot completes;
	// captured before the torn tail so the post-reconnect wait below is positive.
	const firstEpoch = first.component.parserEpoch;
	const tornBase = first.component.socket.bytesRead;
	first.socket.write(torn);
	if (!(await waitFor(() => first.component.socket.bytesRead >= tornBase + torn.length, 5000))) {
		throw new Error("the component never read the torn head fragment");
	}
	first.socket.end();
	// Wait for the close handler to null the socket: that is the window before the
	// 150 ms reconnect can replace the parser and overwrite any leaked evidence.
	if (!(await waitFor(() => first.component.socket === null, 5000))) {
		throw new Error("the component never dropped the torn socket");
	}
	await drain(first.component);
	const tornText = bufferText(first.component);
	const tornTail = {
		reconnected: false,
		markerSeen: tornText.includes("TORN"),
		replacementChars: countReplacementChars(tornText),
		protocolErrors: first.diagnostics.filter((code) => /error/i.test(code)),
	};
	// The torn-tail readout is collected; release the runner's replacement snapshot.
	resolveTornReadout();
	tornTail.reconnected = await waitFor(() => first.component.connectionToken > firstToken, 5_000);
	// A3's post-reconnect half in full: the reconnect's reply runs on the NEW server
	// socket (alive, so the gate guard lets it through) and writeSplitSnapshot waits
	// until the new connection has buffered the head fragment; replaceParser() bumps
	// parserEpoch when that snapshot completes on the SAME component. Bounded, no
	// throw: `applied` records whether the replacement snapshot was installed.
	const applied = await waitFor(() => first.component.parserEpoch > firstEpoch, 10_000);
	await drain(first.component);
	const afterReconnect = { applied, ...readouts(first.component, first.diagnostics) };
	const fresh = await attachSplit();
	result.a3 = { tornTail, afterReconnect, fresh: readouts(fresh.component, fresh.diagnostics) };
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
