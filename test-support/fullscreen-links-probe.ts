// Fullscreen link-click probe: drives PtyAttachComponent.handleMouse() across
// plain-text URLs, OSC 8 hyperlinks, modifier clicks, double-click cancel,
// drag selection, wheel/dispose cancel, and loading state (issue #195).
import { PtyAttachComponent } from "../src/ui/pty-attach.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };

function hyperlink(text: string, url: string): string {
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

function makeEvent(overrides: Record<string, unknown>) {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 1,
		screenX: 0,
		screenY: 1,
		width: 80,
		height: 12,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
		...overrides,
	};
}

async function createSurface(content: string | null, opts: { selectionText?: string } = {}) {
	const opened: string[] = [];
	let clearedSelection = 0;
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 12, cols: 80, columns: 80, write: () => {} },
		requestRender: () => {},
		getActiveSelectionText: () => opts.selectionText,
		getCopyOnSelect: () => true,
		clearTextSelection: () => {
			clearedSelection += 1;
		},
	};
	const attach = new PtyAttachComponent(
		tui as never,
		theme,
		{} as never,
		() => {},
		{
			socketPath: "/no/such/socket",
			title: "fullscreen-links",
			openExternal: (target: string) => {
				opened.push(target);
				return true;
			},
		},
	);
	const internals = attach as unknown as {
		term: { write: (data: string, callback: () => void) => void };
		receivedOutput: boolean;
		finishAttachTransition: () => void;
	};
	if (content !== null) {
		await new Promise<void>((resolve) => internals.term.write(`${content}\x1b[?25l`, resolve));
		internals.receivedOutput = true;
		internals.finishAttachTransition();
	}
	attach.render(80);
	return {
		attach,
		opened,
		getClearedSelection: () => clearedSelection,
	};
}

const body =
	"visit https://example.com/docs/guide now\r\n" +
	`open ${hyperlink("PR #195", "https://github.com/zhuxixi/pi-agent-board/issues/195")} here\r\n` +
	"ordinary text without links\r\n";

// 1) Header (y=0) and non-link body text return undefined and never open
const s1 = await createSurface(body);
const headerRes = s1.attach.handleMouse(makeEvent({ x: 8, y: 0 }) as never);
const plainTextRes = s1.attach.handleMouse(makeEvent({ x: 5, y: 3 }) as never);
await delay(320);
const s1Opened = [...s1.opened];
s1.attach.dispose();

// 2) Plain left-click on HTTP URL consumes click and opens after DOUBLE_CLICK_MS (260ms)
const s2 = await createSurface(body);
const plainClickRes = s2.attach.handleMouse(makeEvent({ x: 10, y: 1 }) as never);
const s2Immediate = [...s2.opened];
await delay(320);
const s2AfterDelay = [...s2.opened];
s2.attach.dispose();

// 3) Double-click sequence (click -> 2nd press within 260ms -> clickCount:2) cancels link open
const s3 = await createSurface(body);
const firstClickRes = s3.attach.handleMouse(makeEvent({ x: 10, y: 1, clickCount: 1 }) as never);
await delay(80);
const secondPressRes = s3.attach.handleMouse(makeEvent({ type: "press", x: 10, y: 1 }) as never);
const secondClickRes = s3.attach.handleMouse(makeEvent({ x: 10, y: 1, clickCount: 2 }) as never);
await delay(320);
const s3Opened = [...s3.opened];
s3.attach.dispose();

// 4) Ctrl+click and Alt+click on HTTP URL & OSC-8 link open synchronously with zero delay
const s4 = await createSurface(body);
const ctrlClickRes = s4.attach.handleMouse(makeEvent({ x: 10, y: 1, ctrl: true }) as never);
const afterCtrl = [...s4.opened];
const altOsc8Res = s4.attach.handleMouse(makeEvent({ x: 7, y: 2, alt: true }) as never);
const afterAltOsc8 = [...s4.opened];
s4.attach.dispose();

// 5) Plain click on OSC-8 hyperlink opens after delay
const s5 = await createSurface(body);
const osc8ClickRes = s5.attach.handleMouse(makeEvent({ x: 7, y: 2 }) as never);
await delay(320);
const s5Opened = [...s5.opened];
s5.attach.dispose();

// 6) Drag selection (press -> drag -> release, no click) never opens and preserves selectionSettler
const s6 = await createSurface(body, { selectionText: "https://example.com" });
const dragPress = s6.attach.handleMouse(makeEvent({ type: "press", x: 6, y: 1 }) as never);
const dragMove = s6.attach.handleMouse(makeEvent({ type: "drag", x: 20, y: 1 }) as never);
const dragRelease = s6.attach.handleMouse(makeEvent({ type: "release", x: 20, y: 1 }) as never);
await delay(320);
const s6Opened = [...s6.opened];
const s6Cleared = s6.getClearedSelection();
s6.attach.dispose();

// 7) Wheel or dispose before 260ms cancels pending click
const s7 = await createSurface(body);
s7.attach.handleMouse(makeEvent({ x: 10, y: 1 }) as never);
s7.attach.dispose();
await delay(320);
const s7Opened = [...s7.opened];

// 8) Loading state (no output yet) does not handle clicks or open links
const s8 = await createSurface(null);
const loadingClickRes = s8.attach.handleMouse(makeEvent({ x: 10, y: 1, ctrl: true }) as never);
const s8Opened = [...s8.opened];
s8.attach.dispose();

console.log(JSON.stringify({
	headerRes: headerRes ?? null,
	plainTextRes: plainTextRes ?? null,
	s1Opened,
	plainClickRes: plainClickRes ?? null,
	s2Immediate,
	s2AfterDelay,
	firstClickRes: firstClickRes ?? null,
	secondPressRes: secondPressRes ?? null,
	secondClickRes: secondClickRes ?? null,
	s3Opened,
	ctrlClickRes: ctrlClickRes ?? null,
	afterCtrl,
	altOsc8Res: altOsc8Res ?? null,
	afterAltOsc8,
	osc8ClickRes: osc8ClickRes ?? null,
	s5Opened,
	dragPress: dragPress ?? null,
	dragMove: dragMove ?? null,
	dragRelease: dragRelease ?? null,
	s6Opened,
	s6Cleared,
	s7Opened,
	loadingClickRes: loadingClickRes ?? null,
	s8Opened,
}));
