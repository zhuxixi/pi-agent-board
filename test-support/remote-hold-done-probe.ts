// Remote hold/done dashboard probe (issue #370):
// Verifies remote row routing for `h` (hold/resume) and `d` (mark done),
// `rowKey`-based position anchoring (issue #254), peek mode, busy guard,
// and missing-method degradation without touching the local service.
// Run via `node --experimental-transform-types`. Not typechecked.
import { DashboardComponent } from "../src/ui/dashboard.ts";

const localCalls: string[] = [];
const remoteCalls: string[] = [];

const localState = { semanticState: "idle", processState: "exited", pendingQuestions: [] };
const remoteStates: Record<string, { semanticState: string; processState: string; pendingQuestions: unknown[] }> = {
	r1: { semanticState: "idle", processState: "exited", pendingQuestions: [] },
	r2: { semanticState: "idle", processState: "exited", pendingQuestions: [] },
	r3: { semanticState: "working", processState: "alive", pendingQuestions: [] },
};

const localRow = () => ({
	meta: { id: "r1", name: "local-r1", cwd: "/local", repoCwd: "/local", sessionFile: "/s/local.jsonl", createdAt: 10 },
	state: localState,
	alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null,
});

const remoteRow = (id: string, createdAt: number, overrides: Record<string, unknown> = {}) => ({
	meta: {
		id,
		name: `remote-${id}`,
		cwd: "/home/elling/proj",
		repoCwd: "/home/elling/proj",
		remote: { workerId: "7700k", workspaceId: "host-local", hostLabel: "7700K", cwd: "/home/elling/proj", homeDir: "/home/elling" },
		sessionFile: "",
		createdAt,
	},
	state: remoteStates[id],
	alive: id === "r3",
	hostAlive: id === "r3",
	hostActive: id === "r3",
	hostReady: id === "r3",
	host: null,
	...overrides,
});

const service = {
	rows: () => [localRow()],
	row: (id: string) => (id === "r1" ? localRow() : null),
	holdView: async (id: string) => { localCalls.push(`hold:${id}`); return { ok: true }; },
	clearHoldView: async (id: string) => { localCalls.push(`clearHold:${id}`); return { ok: true }; },
	markCompleted: async (id: string) => { localCalls.push(`done:${id}`); return { ok: true }; },
	reconcile: async () => 0,
};

const remoteBackend = {
	rows: () => [remoteRow("r1", 300), remoteRow("r2", 200), remoteRow("r3", 100)],
	reply: async () => ({ ok: true }),
	archive: async () => ({ ok: true }),
	dispatch: async () => ({ ok: true }),
	stop: async () => ({ ok: true }),
	holdView: async (id: string) => {
		remoteCalls.push(`hold:${id}`);
		remoteStates[id].semanticState = "holding";
		return { ok: true };
	},
	clearHoldView: async (id: string) => {
		remoteCalls.push(`clearHold:${id}`);
		remoteStates[id].semanticState = "idle";
		return { ok: true };
	},
	markCompleted: async (id: string) => {
		remoteCalls.push(`done:${id}`);
		remoteStates[id].semanticState = "completed";
		return { ok: true };
	},
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));
const tui = { terminal: { rows: 30, cols: 100, columns: 100, write: () => {} }, requestRender: () => {} };
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t, italic: (t: string) => t, strikethrough: (t: string) => t };

const dash: any = new DashboardComponent(tui as never, theme as never, {} as never, () => {}, {
	service: service as never,
	remoteBackend: remoteBackend as never,
	root: "/",
	defaultCwd: "/",
	availableModels: [],
	currentModel: null,
	currentThinkingLevel: "off",
});

// 1. Hold remote r1 in list mode -> routes to remoteBackend, anchors cursor to adjacent remote r2.
dash.selectedId = "remote:7700k:r1";
dash.handleInput("h");
await flush();
const selectedAfterHold = dash.selectedId;
const stateAfterHold = remoteStates.r1.semanticState;

// 2. Resume remote r1 from ON HOLD -> routes to clearHoldView.
dash.selectedId = "remote:7700k:r1";
dash.handleInput("h");
await flush();
const stateAfterResume = remoteStates.r1.semanticState;

// 3. Mark remote r1 done via `d` then `y` -> routes to remoteBackend.markCompleted, anchors cursor to remote r2.
dash.selectedId = "remote:7700k:r1";
dash.handleInput("d");
dash.handleInput("y");
await flush();
const selectedAfterDone = dash.selectedId;
const stateAfterDone = remoteStates.r1.semanticState;

// 4. Peek mode on remote r2: `h` holds, then `d` + `y` completes.
dash.peekId = "remote:7700k:r2";
dash.mode = "peek";
dash.handleInput("h");
await flush();
const peekStateAfterHold = remoteStates.r2.semanticState;
dash.handleInput("d");
dash.handleInput("y");
await flush();
const peekStateAfterDone = remoteStates.r2.semanticState;

// 5. Busy remote r3: both `h` and `d` are blocked before hitting remoteBackend or service.
dash.mode = "list";
dash.selectedId = "remote:7700k:r3";
dash.handleInput("h");
dash.handleInput("d");
await flush();

dash.dispose();

// 6. Legacy remoteBackend without holdView/markCompleted never falls back to local service.
const legacyLocalCalls: string[] = [];
const legacyDash: any = new DashboardComponent(tui as never, theme as never, {} as never, () => {}, {
	service: {
		...service,
		holdView: async (id: string) => { legacyLocalCalls.push(`hold:${id}`); return { ok: true }; },
		markCompleted: async (id: string) => { legacyLocalCalls.push(`done:${id}`); return { ok: true }; },
	} as never,
	remoteBackend: {
		rows: () => [remoteRow("r1", 300, { state: { semanticState: "idle", processState: "exited", pendingQuestions: [] } })],
		reply: async () => ({ ok: true }),
		archive: async () => ({ ok: true }),
		dispatch: async () => ({ ok: true }),
		stop: async () => ({ ok: true }),
	} as never,
	root: "/",
	defaultCwd: "/",
	availableModels: [],
	currentModel: null,
	currentThinkingLevel: "off",
});
legacyDash.selectedId = "remote:7700k:r1";
legacyDash.handleInput("h");
await flush();
const legacyHoldNotice = legacyDash.flash?.text;
legacyDash.handleInput("d");
legacyDash.handleInput("y");
await flush();
const legacyDoneNotice = legacyDash.flash?.text;
legacyDash.dispose();

console.log(JSON.stringify({
	localCalls,
	remoteCalls,
	selectedAfterHold,
	stateAfterHold,
	stateAfterResume,
	selectedAfterDone,
	stateAfterDone,
	peekStateAfterHold,
	peekStateAfterDone,
	legacyLocalCalls,
	legacyHoldNotice,
	legacyDoneNotice,
}));
