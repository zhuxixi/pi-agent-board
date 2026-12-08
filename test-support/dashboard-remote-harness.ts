import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createRemoteBackend } from "../src/remote/client-backend.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";

const config = JSON.parse(process.argv[2] ?? "{}");
const root = mkdtempSync(join(tmpdir(), "dashboard-remote-"));
const local = { meta: { id: "collision", name: "local", cwd: root, repoCwd: root, sessionFile: "", createdAt: 1 }, state: { semanticState: "idle", summary: "local" }, alive: false, hostAlive: false, hostActive: false, hostReady: false, host: null };
const calls: string[] = [];
let doneCalls = 0;
let lastDone: unknown = null;
let remoteArchiveCalls = 0;
let remoteArchiveCompletion: Promise<unknown> = Promise.resolve();
const service: any = {
	rows: () => [local],
	row: (id: string) => id === "collision" ? local : null,
	dispatch: () => ({ ok: true }),
	reply: () => ({ ok: true }),
	stop: () => ({ ok: true }),
	prewarmHost: () => { calls.push("local-prewarm"); return Promise.resolve({ ok: true }); },
	archive: () => { calls.push("archive"); return { ok: true }; },
	markCompletedMany: (ids: string[]) => {
		calls.push(`done:${ids.join(",")}`);
		for (const id of ids) if (id === local.meta.id) local.state = { ...local.state, semanticState: "completed" };
		return Promise.resolve({ ok: true, completed: ids.length, skipped: 0 });
	},
	archiveMany: (ids: string[]) => {
		calls.push(`archiveMany:${ids.join(",")}`);
		if (ids.includes(local.meta.id)) (local as any).archived = true;
		return Promise.resolve({ ok: true, archived: ids.length, skipped: 0 });
	},
	getRoot: () => root,
	getLaunchPrefs: () => null,
};
const remoteBackend: any = createRemoteBackend(config);
const archive = remoteBackend.archive;
remoteBackend.archive = (id: string) => { remoteArchiveCalls++; remoteArchiveCompletion = Promise.resolve(archive(id)); return remoteArchiveCompletion; };
const tui: any = { terminal: { rows: 40, cols: 120, columns: 120, write() {} }, requestRender() {} };
const theme: any = { fg: (_c: string, t: string) => t, bold: (t: string) => t, bg: (_c: string, t: string) => t, italic: (t: string) => t, strikethrough: (t: string) => t };
let dashboard: any;

function cache() {
	return JSON.parse(readFileSync(join(config.cacheDir, "sessions.json"), "utf8"));
}
async function waitFor(predicate: () => boolean) {
	for (let attempt = 0; attempt < 1000; attempt++) {
		if (predicate()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for real remote backend state: ${JSON.stringify(cache())}`);
}
function render() {
	return dashboard.render(120).join("\n");
}
function currentRemote() {
	return dashboard.rows.find((row: any) => row.meta.remote);
}
function bulkSnapshot() {
	return {
		local: structuredClone(local),
		markCompletedMany: calls.filter((call) => call.startsWith("done:")).length,
		archiveMany: calls.filter((call) => call.startsWith("archiveMany:")).length,
		archive: calls.filter((call) => call === "archive").length,
	};
}

try {
	await remoteBackend.refresh();
	await waitFor(() => cache().collision?.cursor === "c1");
	dashboard = new DashboardComponent(tui, theme, {} as never, (result: any) => { doneCalls++; lastDone = result; }, { service, remoteBackend, root, defaultCwd: root, availableModels: [], currentModel: null, currentThinkingLevel: "off" });
	await remoteBackend.refresh();
	dashboard.refresh();
	dashboard.selectedId = "remote:worker:collision";
	dashboard.refresh();
	dashboard.prewarmSelected();
	dashboard.requestAttach(currentRemote());
	const remoteAttachRequested = (lastDone as any)?.remote === true;

	await remoteBackend.reply("collision", "__heartbeat");
	await remoteBackend.refresh();
	dashboard.refresh();
	const componentSseHeartbeatFrame = render();

	await remoteBackend.reply("collision", "__disconnect");
	await waitFor(() => cache().collision?.stale === true);
	dashboard.refresh();
	const componentSseStaleFrame = render();
	await remoteBackend.refresh();
	await waitFor(() => cache().collision?.cursor === "c2");
	dashboard.refresh();
	const componentSseReplayFrame = render();

	await remoteBackend.reply("collision", "__reset");
	await waitFor(() => cache().collision?.stale === true);
	await remoteBackend.refresh();
	await waitFor(() => cache().collision?.cursor === "c3");
	dashboard.refresh();
	const componentSseResetFrame = render();

	const transportResult = await dashboard.serviceFor(currentRemote()).reply("collision", "transport failure");
	const transportFailureFrame = render();
	const transportFailureNotices = remoteBackend.unresolvedOperations().map((operation: any) => operation.notice);
	const protocolResult = await dashboard.serviceFor(currentRemote()).reply("collision", "needs answer");
	const protocolRejectionFrame = render();
	const protocolRejectionNotices = remoteBackend.unresolvedOperations().map((operation: any) => operation.notice);

	await remoteBackend.refresh();
	dashboard.refresh();
	await waitFor(() => remoteBackend.unresolvedOperations().length === 2 && remoteBackend.unresolvedOperations().every((operation: any) => operation.notice === "queued"));
	dashboard.refresh();
	const reconnectLookupFrame = render();
	const reconnectLookupNotices = remoteBackend.unresolvedOperations().map((operation: any) => operation.notice);
	await remoteBackend.refresh();
	dashboard.refresh();
	const generationInvalidationFrame = render();
	const generationInvalidationNotices = remoteBackend.unresolvedOperations().map((operation: any) => operation.notice);
	const selectionSurvived = dashboard.selectedId === "remote:worker:collision";

	dashboard.selectedIds = new Set(["remote:worker:collision"]);
	const remoteDoneBefore = bulkSnapshot();
	dashboard.confirmDoneSelection();
	const remoteDoneAfter = bulkSnapshot();
	const remoteDoneRejected = dashboard.pending === null;

	dashboard.selectedIds = new Set(["collision", "remote:worker:collision"]);
	dashboard.confirmDoneSelection();
	const mixedDoneConfirmed = dashboard.pending !== null;
	if (mixedDoneConfirmed) {
		dashboard.pending.onYes();
		await waitFor(() => calls.filter((call) => call.startsWith("done:")).length === 1);
	}
	const localStateAfterDone = local.state.semanticState;

	dashboard.pending = null;
	dashboard.mode = "select";
	dashboard.selectedIds = new Set(["remote:worker:collision"]);
	const remoteDeleteBefore = bulkSnapshot();
	dashboard.confirmDeleteSelection();
	const remoteDeleteAfter = bulkSnapshot();
	const remoteDeleteRejected = dashboard.pending === null;

	dashboard.selectedIds = new Set(["collision", "remote:worker:collision"]);
	dashboard.confirmDeleteSelection();
	const mixedDeleteConfirmed = dashboard.pending !== null;
	if (mixedDeleteConfirmed) {
		dashboard.pending.onYes();
		await waitFor(() => calls.filter((call) => call.startsWith("archiveMany:")).length === 1);
	}
	const mixedArchiveCall = calls.find((call) => call.startsWith("archiveMany:")) ?? "";
	const mixedLocalArchived = (local as any).archived === true;

	(local as any).archived = false;
	dashboard.pending = null;
	dashboard.mode = "select";
	dashboard.selectedIds = new Set(["collision"]);
	dashboard.confirmDeleteSelection();
	const localDeleteConfirmed = dashboard.pending !== null;
	if (localDeleteConfirmed) {
		dashboard.pending.onYes();
		await waitFor(() => calls.filter((call) => call.startsWith("archiveMany:")).length === 2);
	}
	const localArchived = (local as any).archived === true;

	dashboard.pending = null;
	dashboard.mode = "list";
	dashboard.selectedIds = new Set();
	dashboard.selectedId = "remote:worker:collision";
	dashboard.refresh();
	dashboard.confirmDelete();
	dashboard.pending.onYes();
	await waitFor(() => remoteArchiveCalls === 1);
	await remoteArchiveCompletion;
	await remoteBackend.refresh();

	console.log(JSON.stringify({
		frame: dashboard.render(120),
		transportResult,
		protocolResult,
		transportFailureFrame,
		protocolRejectionFrame,
		reconnectLookupFrame,
		generationInvalidationFrame,
		transportFailureNotices,
		protocolRejectionNotices,
		reconnectLookupNotices,
		generationInvalidationNotices,
		componentSseHeartbeatFrame,
		componentSseStaleFrame,
		componentSseReplayFrame,
		componentSseResetFrame,
		calls,
		selected: dashboard.selectedId,
		rowKeys: dashboard.orderedIds,
		selectionSurvived,
		remoteAttachRequested,
		doneCalls,
		localSummary: local.state.summary,
		localStateAfterDone,
		remoteDoneBefore,
		remoteDoneAfter,
		remoteDeleteBefore,
		remoteDeleteAfter,
		remoteDoneRejected,
		remoteDeleteRejected,
		mixedDoneConfirmed,
		mixedDeleteConfirmed,
		mixedArchiveCall,
		mixedLocalArchived,
		localDeleteConfirmed,
		localArchived,
		remoteArchiveRouted: remoteArchiveCalls === 1,
	}));
} finally {
	dashboard?.dispose();
	await remoteBackend.close();
	rmSync(root, { recursive: true, force: true });
}
