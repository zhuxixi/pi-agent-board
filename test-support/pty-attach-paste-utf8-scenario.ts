// Hermetic scenario for issue #322 (A4): exercises PtyAttachComponent's
// `pastePrimarySelection()` with a PATH-stubbed `xclip` that splits a multibyte
// CJK + emoji UTF-8 string mid-character across two separate stdout writes.
// Run via `node --experimental-transform-types`; prints one JSON line.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { exitAfterStdout } from "./stdout-flush.mjs";

const FIXTURE = "中键粘贴-中文🧠测试…";
const root = mkdtempSync(join(tmpdir(), "agentview-paste-utf8-"));
const binDir = join(root, "bin");
mkdirSync(binDir);

// Hermetic xclip stub: writes bytes up to byte 1 of "🧠" (4-byte UTF-8), pauses
// so Node's pipe delivers two distinct `data` chunks, then writes the rest.
const xclipScript = `#!/usr/bin/env node
const raw = Buffer.from(${JSON.stringify(FIXTURE)}, "utf8");
const cut = raw.indexOf(Buffer.from("🧠", "utf8")) + 1;
process.stdout.write(raw.subarray(0, cut), () => {
	setTimeout(() => {
		process.stdout.write(raw.subarray(cut), () => process.exit(0));
	}, 60);
});
`;
writeFileSync(join(binDir, "xclip"), xclipScript);
chmodSync(join(binDir, "xclip"), 0o755);
process.env.PATH = `${binDir}:${process.env.PATH}`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return true;
		await sleep(20);
	}
	return false;
}

const receivedInputs: string[] = [];
const socketPath = process.platform === "win32"
	? `\\\\.\\pipe\\agentview-paste-utf8-${process.pid}-${Date.now()}`
	: join(root, "fake-host.sock");

const server = createServer((socket: Socket) => {
	socket.setEncoding("utf8");
	socket.write(`${JSON.stringify({ type: "hello", status: { viewId: "paste-utf8", state: "alive", cols: 80, rows: 22 }, editorEmpty: true, generation: "g1" })}\n`);
	let buf = "";
	socket.on("data", (chunk: string) => {
		buf += chunk;
		for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			try {
				const msg = JSON.parse(line);
				if (msg?.type === "input" && typeof msg.data === "string") receivedInputs.push(msg.data);
			} catch { /* ignore */ }
		}
	});
	socket.on("error", () => {});
});

const result: {
	ok: boolean;
	expected: string;
	received: string | null;
	error: string | null;
} = {
	ok: false,
	expected: FIXTURE,
	received: null,
	error: null,
};

try {
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	const tui = {
		terminal: { rows: 24, cols: 80, columns: 80, write: () => {} },
		requestRender: () => {},
	};
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const component = new PtyAttachComponent(
		tui as never,
		theme,
		{} as never,
		() => {},
		{ socketPath, title: "paste utf8" } as never,
	);
	const connected = await waitFor(() => (component as any).connected === true, 3000);
	if (!connected) throw new Error("attach component never connected");

	const middlePress = {
		type: "press",
		button: "middle",
		x: 2,
		y: 2,
		screenX: 2,
		screenY: 2,
		width: 80,
		height: 22,
		shift: false,
	};
	(component as any).handleMouse(middlePress);
	const got = await waitFor(() => receivedInputs.length > 0, 3000);
	if (!got) throw new Error("paste input never reached runner socket");
	result.received = receivedInputs[0];
	result.ok = result.received === FIXTURE && !result.received.includes("\uFFFD");
	component.close();
} catch (err) {
	result.error = err instanceof Error ? err.message : String(err);
} finally {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}

exitAfterStdout(`${JSON.stringify(result)}\n`, result.ok ? 0 : 1);
