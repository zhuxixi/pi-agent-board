import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { openRequestStore } from "../src/remote/request-store.mjs";
import { ApiProblem } from "../src/remote/protocol.mjs";
import { worktreePathFor } from "../src/remote/workspace-registry.mjs";

const DAY_MS = 24 * 3600 * 1000;

function testDatabase(t) {
	const directory = mkdtempSync(join(tmpdir(), "remote-request-store-"));
	const stores = [];
	t.after(() => {
		for (const store of stores.reverse()) {
			try {
				store.close();
			} catch {
				// A reopen test may already have closed this handle.
			}
		}
		rmSync(directory, { recursive: true, force: true });
	});
	return {
		path: join(directory, "api.db"),
		open() {
			const store = openRequestStore(join(directory, "api.db"));
			stores.push(store);
			return store;
		},
	};
}

function operationInput(db, overrides = {}) {
	const input = {
		generation: "g1",
		principalId: "p1",
		requestId: crypto.randomUUID(),
		kind: "create",
		target: "ws1",
		payload: { prompt: "x" },
		sessionId: "s1",
		runId: "r1",
		now: 1,
		...overrides,
	};
	if (input.kind === "create") {
		input.reservation = {
			workspaceId: input.target,
			worktreePath: join(dirname(db.path), worktreePathFor(input.target, input.sessionId)),
		};
	}
	return input;
}

test("ledger: new create requires a valid reservation and rejection leaves both tables empty", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	const observer = db.open();
	const { reservation, ...input } = operationInput(db);
	for (const attempt of [input, { ...input, reservation: null }, { ...input, reservation: { ...reservation, worktreePath: "relative" } }]) {
		assert.throws(() => store.admitOperation(attempt), { status: 400, code: "invalid_reservation" });
		assert.equal(observer.getOperation(input), null);
		assert.equal(observer.getCheckoutReservation(input.sessionId), null);
	}
	assert.equal(store.admitOperation({ ...input, reservation }).created, true);
	assert.equal(observer.getCheckoutReservation(input.sessionId).requestId, input.requestId);
});

test("ledger: duplicate create returns the original receipt; conflict is rejected atomically", (t) => {
	const db = testDatabase(t);
	const firstStore = db.open();
	const secondStore = db.open();
	const input = operationInput(db);
	const first = firstStore.admitOperation(input);
	assert.equal(first.created, true);
	assert.deepEqual(first.receipt, {
		generation: "g1",
		principalId: "p1",
		requestId: input.requestId,
		kind: "create",
		target: "ws1",
		payload: { prompt: "x" },
		sessionId: "s1",
		runId: "r1",
		state: "queued",
		createdAt: 1,
		updatedAt: 1,
		admissionSeq: 1,
	});

	const { reservation, ...retry } = input;
	const again = secondStore.admitOperation({ ...retry, payload: { prompt: "x" } });
	assert.equal(again.created, false);
	assert.deepEqual(again.receipt, first.receipt);
	assert.throws(
		() => secondStore.admitOperation({ ...retry, payload: { prompt: "different" } }),
		(error) => {
			assert.ok(error instanceof ApiProblem);
			assert.equal(error.status, 409);
			assert.equal(error.code, "request_conflict");
			return true;
		},
	);
	assert.deepEqual(firstStore.getOperation(input), first.receipt);
	assert.equal(firstStore.getCheckoutReservation(input.sessionId).worktreePath, reservation.worktreePath);
	assert.equal(firstStore.getOperation({ ...input, principalId: "other" }), null);
});

test("ledger: operation state changes are durable and unsettled recovery excludes terminal receipts", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	const first = operationInput(db);
	const second = operationInput(db, { sessionId: "s2", runId: "r2", now: 2 });
	store.admitOperation(first);
	store.admitOperation(second);

	const running = store.setOperationState(first, { state: "running", runId: "r-live" }, 3);
	assert.equal(running.state, "running");
	assert.equal(running.runId, "r-live");
	assert.equal(running.createdAt, 1);
	assert.equal(running.updatedAt, 3);
	assert.deepEqual(store.listUnsettledOperations().map((receipt) => receipt.requestId).sort(), [first.requestId, second.requestId].sort());

	store.setOperationState(second, { state: "succeeded", sessionId: null }, 4);
	assert.deepEqual(store.listUnsettledOperations().map((receipt) => receipt.requestId), [first.requestId]);
	store.close();

	const reopened = db.open();
	assert.deepEqual(reopened.listUnsettledOperations().map((receipt) => receipt.requestId), [first.requestId]);
	assert.equal(reopened.getOperation(second).state, "succeeded");
	assert.equal(reopened.getOperation(second).sessionId, null);
	assert.equal(reopened.setOperationState({ ...second, requestId: crypto.randomUUID() }, { state: "running" }, 5), null);
});

test("ledger: state updates use full receipt identity and ambiguous UUID-only writes are rejected", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	const requestId = crypto.randomUUID();
	const identities = [
		{ generation: "g1", principalId: "p1" },
		{ generation: "g1", principalId: "p2" },
		{ generation: "g2", principalId: "p1" },
		{ generation: "g2", principalId: "p2" },
	];
	const receipts = new Map();
	for (const identity of identities) {
		const input = operationInput(db, { ...identity, requestId, kind: "follow_up", target: "s1" });
		receipts.set(identityKey(identity), store.admitOperation(input).receipt);
	}

	assert.equal(store.setOperationState(requestId, { state: "failed" }, 2), null);
	for (const identity of identities) {
		assert.deepEqual(store.getOperation({ ...identity, requestId }), receipts.get(identityKey(identity)));
	}

	const intended = { generation: "g2", principalId: "p1", requestId };
	const updated = store.setOperationState(intended, { state: "running", runId: "r-target" }, 3);
	assert.equal(updated.state, "running");
	assert.equal(updated.runId, "r-target");
	assert.equal(updated.updatedAt, 3);
	for (const identity of identities) {
		const key = identityKey(identity);
		const expected = key === identityKey(intended) ? updated : receipts.get(key);
		assert.deepEqual(store.getOperation({ ...identity, requestId }), expected, key);
	}
});

test("ledger: snapshot S is followed only by events after S, including duplicate replay reads", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "one" }, now: 1 });
	const second = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "two" }, now: 2 });
	assert.deepEqual(first.snapshot, { preview: "one" });
	assert.deepEqual(store.getSessionSnapshot("s1"), second);
	assert.equal(store.getSessionSnapshot("missing"), null);

	const expectedCursor = Buffer.from(JSON.stringify({ g: "g1", sessionId: "s1", seq: 1 })).toString("base64url");
	assert.equal(first.cursor, expectedCursor);
	const replay = store.readEventsAfter({ sessionId: "s1", cursor: first.cursor });
	assert.equal(replay.resetRequired, false);
	assert.deepEqual(replay.events.map((event) => event.cursor), [second.cursor]);
	assert.deepEqual(replay.events[0].payload, { preview: "two" });
	assert.deepEqual(store.readEventsAfter({ sessionId: "s1", cursor: first.cursor }), replay);
	assert.deepEqual(store.readEventsAfter({ sessionId: "s1", cursor: second.cursor }), { events: [], resetRequired: false });
});

test("ledger: invalid, cross-session, future, and stale-generation cursors require reset", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { n: 1 }, now: 1 });
	store.appendSessionEvent({ sessionId: "s2", kind: "session_updated", payload: { n: 1 }, now: 1 });
	const future = Buffer.from(JSON.stringify({ g: "g1", sessionId: "s1", seq: 99 })).toString("base64url");
	for (const cursor of ["not-base64url-json", "", future, first.cursor.replace(/.$/, "A")]) {
		assert.deepEqual(store.readEventsAfter({ sessionId: "s1", cursor }), { events: [], resetRequired: true });
	}
	assert.equal(store.readEventsAfter({ sessionId: "s2", cursor: first.cursor }).resetRequired, true);
	store.setGeneration("g2");
	assert.equal(store.getGeneration(), "g2");
	assert.equal(store.readEventsAfter({ sessionId: "s1", cursor: first.cursor }).resetRequired, true);
});

test("ledger: event sequences are per-session and remain monotonic after retention and reopen", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const a1 = store.appendSessionEvent({ sessionId: "a", kind: "progress", payload: { n: 1 }, now: 1 });
	const b1 = store.appendSessionEvent({ sessionId: "b", kind: "progress", payload: { n: 1 }, now: 1 });
	const a2 = store.appendSessionEvent({ sessionId: "a", kind: "progress", payload: { n: 2 }, now: 2 });
	const a3 = store.appendSessionEvent({ sessionId: "a", kind: "progress", payload: { n: 3 }, now: 3 });
	assert.equal(decodeCursor(a1.cursor).seq, 1);
	assert.equal(decodeCursor(b1.cursor).seq, 1);
	assert.equal(decodeCursor(a2.cursor).seq, 2);
	assert.equal(decodeCursor(a3.cursor).seq, 3);
	store.expireProgress({ now: 4, maxAgeMs: DAY_MS, maxPerSession: 1 });
	assert.equal(store.readEventsAfter({ sessionId: "a", cursor: a2.cursor }).resetRequired, true);
	store.close();

	const reopened = db.open();
	const a4 = reopened.appendSessionEvent({ sessionId: "a", kind: "progress", payload: { n: 4 }, now: 4 });
	const b2 = reopened.appendSessionEvent({ sessionId: "b", kind: "progress", payload: { n: 2 }, now: 4 });
	assert.equal(decodeCursor(a4.cursor).seq, 4);
	assert.equal(decodeCursor(b2.cursor).seq, 2);
	assert.deepEqual(reopened.readEventsAfter({ sessionId: "a", cursor: a3.cursor }).events.map((event) => event.cursor), [a4.cursor]);
});

test("ledger: expired cursor resets and retention never removes operation receipts", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const operation = operationInput(db);
	const admitted = store.admitOperation(operation);
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "one" }, now: 1 });
	const second = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "two" }, now: 2 });
	store.expireProgress({ now: 8 * DAY_MS, maxAgeMs: 7 * DAY_MS, maxPerSession: 1000 });
	assert.equal(store.readEventsAfter({ sessionId: "s1", cursor: first.cursor }).resetRequired, true);
	assert.equal(store.readEventsAfter({ sessionId: "s1", cursor: second.cursor }).resetRequired, true);
	assert.deepEqual(store.getSessionSnapshot("s1"), second);
	const third = store.appendSessionEvent({ sessionId: "s1", kind: "session_updated", payload: { preview: "three" }, now: 8 * DAY_MS });
	assert.equal(decodeCursor(third.cursor).seq, 3);
	assert.deepEqual(store.getSessionSnapshot("s1"), third);
	assert.deepEqual(store.getOperation(operation), admitted.receipt);
});

test("ledger: replay resets when age retention creates an internal sequence gap", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 1 }, now: 100 });
	store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 2 }, now: 1 });
	const third = store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 3 }, now: 100 });
	store.expireProgress({ now: 100, maxAgeMs: 50, maxPerSession: 1000 });
	assert.deepEqual(store.readEventsAfter({ sessionId: "s1", cursor: first.cursor }), { events: [], resetRequired: true });
	assert.deepEqual(store.getSessionSnapshot("s1"), third);
});

test("ledger: replay generation, anchor, and selection share a transaction during concurrent pruning", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 1 }, now: 1 });
	const second = store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 2 }, now: 2 });
	const third = store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 3 }, now: 100 });
	const writer = new DatabaseSync(db.path);
	writer.exec("PRAGMA busy_timeout = 20");
	t.after(() => writer.close());

	const originalGet = StatementSync.prototype.get;
	let intercepted = false;
	try {
		StatementSync.prototype.get = function (...args) {
			const row = Reflect.apply(originalGet, this, args);
			if (!intercepted && args.length === 2 && args[0] === "s1" && args[1] === 1) {
				intercepted = true;
				StatementSync.prototype.get = originalGet;
				assert.throws(() => writer.exec("DELETE FROM events WHERE created_at < 50"), /busy|locked/i);
			}
			return row;
		};
		const replay = store.readEventsAfter({ sessionId: "s1", cursor: first.cursor });
		assert.equal(intercepted, true);
		assert.equal(replay.resetRequired, false);
		assert.deepEqual(replay.events.map((event) => event.cursor), [second.cursor, third.cursor]);
	} finally {
		StatementSync.prototype.get = originalGet;
	}
	store.expireProgress({ now: 100, maxAgeMs: 50, maxPerSession: 1000 });
	assert.equal(store.readEventsAfter({ sessionId: "s1", cursor: first.cursor }).resetRequired, true);
});

test("ledger: snapshot generation and row share a transaction during a concurrent generation change", (t) => {
	const db = testDatabase(t);
	const store = db.open();
	store.setGeneration("g1");
	const first = store.appendSessionEvent({ sessionId: "s1", kind: "progress", payload: { n: 1 }, now: 1 });
	const writer = new DatabaseSync(db.path);
	writer.exec("PRAGMA busy_timeout = 20");
	t.after(() => writer.close());

	const originalGet = StatementSync.prototype.get;
	let intercepted = false;
	try {
		StatementSync.prototype.get = function (...args) {
			const row = Reflect.apply(originalGet, this, args);
			if (!intercepted && args.length === 1 && args[0] === "s1") {
				intercepted = true;
				StatementSync.prototype.get = originalGet;
				assert.throws(() => writer.exec("UPDATE meta SET value = 'g2' WHERE key = 'generation'"), /busy|locked/i);
			}
			return row;
		};
		assert.deepEqual(store.getSessionSnapshot("s1"), first);
		assert.equal(intercepted, true);
	} finally {
		StatementSync.prototype.get = originalGet;
	}
	assert.equal(store.getGeneration(), "g1");
});

function identityKey({ generation, principalId }) {
	return `${generation}/${principalId}`;
}

function decodeCursor(cursor) {
	return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
}

test("progress: bounded replay pages preserve contiguous cursors", (t) => {
	const store = testDatabase(t).open();
	store.setGeneration("g1");
	const sessionId = "paged";
	const committed = Array.from({ length: 5 }, (_, now) => store.appendSessionEvent({
		sessionId, kind: "observation", payload: { now }, now,
	}));
	let cursor = null;
	const applied = [];
	for (const size of [2, 2, 1, 0]) {
		const { events, resetRequired } = store.readEventsAfter({ sessionId, cursor, limit: 2 });
		assert.equal(resetRequired, false);
		assert.equal(events.length, size);
		applied.push(...events.map((event) => event.cursor));
		cursor = events.at(-1)?.cursor ?? cursor;
	}
	assert.deepEqual(applied, committed.map((event) => event.cursor));
});

test("retention: expireProgress prunes hosted_observations and published_events by age and per-session cap, including migrated databases", (t) => {
	const db = testDatabase(t);
	// Simulate an older database schema that predates created_at / session_id columns.
	const legacy = new DatabaseSync(db.path);
	legacy.exec(`
		CREATE TABLE hosted_observations (
			generation TEXT NOT NULL,
			session_id TEXT NOT NULL,
			observation_id TEXT NOT NULL,
			observation TEXT NOT NULL,
			PRIMARY KEY (generation, session_id, observation_id)
		);
		CREATE TABLE published_events (
			event_key TEXT PRIMARY KEY
		);
		INSERT INTO hosted_observations(generation, session_id, observation_id, observation)
		VALUES ('g1', 's1', 'obs-legacy', '{"observationId":"obs-legacy"}');
		INSERT INTO published_events(event_key) VALUES ('legacy-key-1'), ('legacy-key-2'), ('legacy-key-3');
	`);
	legacy.close();

	const store = db.open();
	store.setGeneration("g1");
	for (let i = 1; i <= 4; i++) {
		store.commitExecutorQueue({
			generation: "g1",
			queue: { sessionId: "s1", entries: [] },
			observations: [{ observationId: `obs-${i}`, kind: "progress" }],
			eventKey: `pub-s1-${i}`,
			event: { sessionId: "s1", kind: "observation", payload: { i }, now: i === 1 ? 10 : 8 * DAY_MS + i },
		});
	}
	assert.equal(store.listHostedObservations("g1", "s1").length, 5);

	// Age cutoff removes obs-1 and pub-s1-1; per-session cap (2) trims oldest remaining entries.
	store.expireProgress({ now: 8 * DAY_MS + 100, maxAgeMs: 7 * DAY_MS, maxPerSession: 2 });
	assert.deepEqual(
		store.listHostedObservations("g1", "s1").map((o) => o.observationId),
		["obs-3", "obs-4"],
	);
	const inspect = new DatabaseSync(db.path);
	t.after(() => inspect.close());
	const remainingS1Keys = inspect.prepare("SELECT event_key FROM published_events WHERE session_id = 's1' ORDER BY rowid").all().map((r) => r.event_key);
	assert.deepEqual(remainingS1Keys, ["pub-s1-3", "pub-s1-4"]);
	const remainingNullKeys = inspect.prepare("SELECT event_key FROM published_events WHERE session_id IS NULL ORDER BY rowid").all().map((r) => r.event_key);
	assert.deepEqual(remainingNullKeys, ["legacy-key-2", "legacy-key-3"]);
	// Session snapshot remains intact after retention.
	assert.deepEqual(store.getSessionSnapshot("s1")?.snapshot, { i: 4 });
});

test("host-unified store: migrates certificate_grants.host_access, supports allowAnyCreateTarget, maxWritersLimit > 3, and host_operations", (t) => {
	const db = testDatabase(t);
	// Simulate an existing v1 database without host_access column.
	const legacy = new DatabaseSync(db.path);
	legacy.exec(`
		CREATE TABLE certificate_grants (
			fingerprint TEXT PRIMARY KEY,
			principal_id TEXT NOT NULL,
			workspace_ids TEXT NOT NULL
		);
		INSERT INTO certificate_grants(fingerprint, principal_id, workspace_ids)
		VALUES ('${"a".repeat(64)}', 'legacy-client', '["demo"]');
	`);
	legacy.close();

	const store = openRequestStore(db.path, { mode: "host-unified", maxWritersLimit: 16 });
	t.after(() => store.close());
	store.setGeneration("g1");

	assert.equal(store.getGrant("a".repeat(64))?.hostAccess, false);
	store.putGrant({ certificateFingerprint: "b".repeat(64), principalId: "laptop", workspaceIds: [], hostAccess: true });
	assert.deepEqual(store.getGrant("b".repeat(64)), {
		certificateFingerprint: "b".repeat(64),
		principalId: "laptop",
		workspaceIds: [],
		hostAccess: true,
	});

	// Allow > 3 concurrent writers under host-unified maxWritersLimit.
	for (let i = 1; i <= 4; i++) {
		const sessionId = `sess_${i}`;
		const requestId = `00000000-0000-4000-8000-00000000000${i}`;
		store.admitOperation({
			generation: "g1",
			principalId: "laptop",
			requestId,
			kind: "create",
			target: "repo_abc",
			payload: { prompt: `task ${i}` },
			sessionId,
			runId: `run_${i}`,
			now: 100 + i,
			reservation: {
				workspaceId: "repo_abc",
				worktreePath: join("/tmp/board", worktreePathFor("repo_abc", sessionId)),
				maxWriters: 8,
			},
		});
	}

	// Scoped lookup finds dynamic create target only when allowAnyCreateTarget is true and principal matches.
	const req1 = "00000000-0000-4000-8000-000000000001";
	assert.equal(store.getScopedOperation({ generation: "g1", principalId: "laptop", requestId: req1, workspaceIds: [], sessionIds: [] }), null);
	assert.equal(store.getScopedOperation({ generation: "g1", principalId: "other", requestId: req1, workspaceIds: [], sessionIds: [], allowAnyCreateTarget: true }), null);
	assert.equal(store.getScopedOperation({ generation: "g1", principalId: "laptop", requestId: req1, workspaceIds: [], sessionIds: [], allowAnyCreateTarget: true })?.sessionId, "sess_1");

	// Host operation deduplication table supports CRUD and retention.
	for (let i = 1; i <= 4; i++) {
		store.putHostOperation({
			generation: "g1",
			principalId: "laptop",
			requestId: `req-${i}`,
			sessionId: "sess_1",
			kind: "follow_up",
			state: "observed",
			code: null,
			observation: { state: "observed", seq: i },
			now: i === 1 ? 10 : 8 * DAY_MS + i,
		});
	}
	assert.equal(store.getHostOperation({ generation: "g1", principalId: "laptop", requestId: "req-2" })?.state, "observed");
	assert.equal(store.listHostOperationsBySession("g1", "sess_1").length, 4);
	store.expireProgress({ now: 8 * DAY_MS + 100, maxAgeMs: 7 * DAY_MS, maxPerSession: 2 });
	assert.deepEqual(
		store.listHostOperationsBySession("g1", "sess_1").map((entry) => entry.requestId),
		["req-3", "req-4"],
	);
});

test("request-store enforces isolated-worker maxWritersLimit cap and supports host-unified cold archive + reservation release", (t) => {
	const db = testDatabase(t);
	assert.throws(
		() => openRequestStore(db.path, { mode: "isolated-worker", maxWritersLimit: 4 }),
		TypeError,
	);

	const store = openRequestStore(db.path, { mode: "host-unified", maxWritersLimit: 16 });
	t.after(() => store.close());
	store.setGeneration("g1");

	// Create a reservation, verify listCheckoutReservations and releaseCheckoutReservation.
	store.admitOperation({
		generation: "g1",
		principalId: "laptop",
		requestId: crypto.randomUUID(),
		kind: "create",
		target: "ws1",
		payload: { prompt: "hello" },
		sessionId: "sess_res",
		runId: "run_1",
		now: 10,
		reservation: {
			workspaceId: "ws1",
			worktreePath: join("/tmp/board", worktreePathFor("ws1", "sess_res")),
			maxWriters: 1,
		},
	});
	assert.equal(store.listCheckoutReservations().length, 1);
	assert.equal(store.releaseCheckoutReservation("sess_res"), true);
	assert.equal(store.releaseCheckoutReservation("sess_res"), false);
	assert.equal(store.listCheckoutReservations().length, 0);

	// Host-unified archive accepts cold local sessions with reservation: null and hostInstanceId: null.
	const archiveReqId = crypto.randomUUID();
	const admitted = store.admitArchive({
		generation: "g1",
		principalId: "laptop",
		requestId: archiveReqId,
		kind: "archive",
		target: "local_cold_1",
		sessionId: "local_cold_1",
		payload: {},
		now: 20,
	}, {
		hostInstanceId: null,
		cancelled: [],
	});
	assert.equal(admitted.state, "archiving");
	const completed = store.completeArchive(admitted, {
		fence: {
			generation: "g1",
			principalId: "laptop",
			requestId: archiveReqId,
			sessionId: "local_cold_1",
			hostInstanceId: null,
		},
		exit: {
			hostInstanceId: null,
			verifiedAt: 25,
			runner: null,
			child: null,
		},
		now: 25,
	});
	assert.equal(completed.state, "archived");
});
