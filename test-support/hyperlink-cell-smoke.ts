import { PtyAttachComponent } from "../src/ui/pty-attach.ts";
import { createTerminalModel, feedOutput, whenIdle } from "../src/core/terminal-model.mjs";
import { captureTerminalSnapshot, synthesizeFullRedrawFrame } from "../src/core/terminal-snapshot.mjs";

const tui = {
	terminal: { rows: 12, cols: 80, columns: 80, write: () => {} },
	requestRender: () => {},
};
const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };

function hyperlink(text: string, url: string): string {
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

async function project(data: string, linkProbe?: { line: number; col: number }): Promise<{ lines: string[][]; linkAtPoint: string | null }> {
	const attach = new PtyAttachComponent(
		tui as never,
		theme,
		{} as never,
		() => {},
		{ socketPath: "/no/such/socket", title: "hyperlink-cell" },
	);
	try {
		// SAFETY: These are the component's real private members; the fixture bypasses the socket to feed PTY output.
		const internals = attach as unknown as {
			term: { write: (data: string, callback: () => void) => void };
			receivedOutput: boolean;
			finishAttachTransition: () => void;
			linkAtPoint: (point: { line: number; col: number }) => string | null;
		};
		await new Promise<void>((resolve) => internals.term.write(`${data}\x1b[?25l`, resolve));
		internals.receivedOutput = true;
		internals.finishAttachTransition();
		return {
			lines: [attach.render(80).slice(1, -1), attach.render(80).slice(1, -1)],
			linkAtPoint: linkProbe ? internals.linkAtPoint(linkProbe) : null,
		};
	} finally {
		attach.dispose();
	}
}

async function projectAfterSnapshotReattach(data: string, linkProbe: { line: number; col: number }): Promise<{ lines: string[][]; linkAtPoint: string | null }> {
	// tui.terminal.rows = 12 minus 1 header + 1 footer = 10 PTY viewport rows.
	const runnerModel = createTerminalModel({ cols: 80, rows: 10 });
	try {
		feedOutput(runnerModel, data);
		await whenIdle(runnerModel);
		const dto = JSON.parse(JSON.stringify(await captureTerminalSnapshot(runnerModel)));
		const frame = await synthesizeFullRedrawFrame(dto);
		return await project(frame, linkProbe);
	} finally {
		runnerModel.parser.dispose();
	}
}

const readResult = await project(
	`read ${hyperlink("bin/with-test-lock", "file:///tmp/bin/with-test-lock")} complete\r\n` +
	"status: ready\r\n\r\n\x1b[32mfooter\x1b[0m",
);
const multipleResult = await project(
	`prefix ${hyperlink("first", "file:///tmp/first")} middle ` +
	`${hyperlink("second", "file:///tmp/second")} suffix\r\n` +
	"\x1b[4mordinary underline\x1b[0m\r\nfooter",
);
const reattachResult = await projectAfterSnapshotReattach(
	`• ${hyperlink("#99 docs(#173): 建立 GCash 验签失败事件档案", "https://github.com/zhuxixi/pi-agent-board/issues/99")} (done)\r\n` +
	"plain line\r\nfooter",
	{ line: 0, col: 3 },
);

console.log(JSON.stringify({
	read: readResult.lines,
	multiple: multipleResult.lines,
	reattach: reattachResult.lines,
	reattachLinkAtPoint: reattachResult.linkAtPoint,
}));
