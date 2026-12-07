import { DatabaseSync } from "node:sqlite";

import { ApiProblem, requestFingerprint } from "./protocol.mjs";

/**
 * Open the worker-local request ledger and session progress log.
 *
 * Operation admission and event sequence allocation use immediate SQLite
 * transactions so duplicate retries and concurrent session writers cannot
 * create divergent receipts or reuse a sequence number. The latest event is
 * always retained as both the session snapshot and the sequence high-water
 * mark.
 *
 * @param {string} dbPath SQLite database filename.
 */
export function openRequestStore(dbPath) {
	const db = new DatabaseSync(dbPath);
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec(`
		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS operations (
			generation TEXT NOT NULL,
			principal_id TEXT NOT NULL,
			request_id TEXT NOT NULL,
			fingerprint TEXT NOT NULL,
			kind TEXT NOT NULL,
			target TEXT,
			payload TEXT NOT NULL,
			session_id TEXT,
			run_id TEXT,
			state TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (generation, principal_id, request_id)
		);
		CREATE TABLE IF NOT EXISTS events (
			session_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL,
			payload TEXT NOT NULL,
			snapshot TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (session_id, seq)
		);
		CREATE TABLE IF NOT EXISTS runs (
			run_id TEXT PRIMARY KEY,
			session_id TEXT,
			state TEXT,
			updated_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS operations_request_id ON operations(request_id);
		CREATE INDEX IF NOT EXISTS events_created_at ON events(created_at);
	`);

	function getGeneration() {
		const row = db.prepare("SELECT value FROM meta WHERE key = 'generation'").get();
		return row ? row.value : "";
	}

	function setGeneration(value) {
		transaction(db, () => {
			db.prepare(`
				INSERT INTO meta(key, value) VALUES('generation', ?)
				ON CONFLICT(key) DO UPDATE SET value = excluded.value
			`).run(value);
		});
	}

	function admitOperation(input) {
		const fingerprint = requestFingerprint(input);
		return transaction(db, () => {
			const existing = selectOperation(input.generation, input.principalId, input.requestId);
			if (existing) {
				if (existing.fingerprint !== fingerprint) {
					throw new ApiProblem(409, "request_conflict", "request_conflict: idempotency key was already used for a different request");
				}
				return { receipt: operationReceipt(existing), created: false };
			}

			db.prepare(`
				INSERT INTO operations(
					generation, principal_id, request_id, fingerprint, kind, target,
					payload, session_id, run_id, state, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
			`).run(
				input.generation,
				input.principalId,
				input.requestId,
				fingerprint,
				input.kind,
				input.target ?? null,
				encodeJson(input.payload),
				input.sessionId ?? null,
				input.runId ?? null,
				input.now,
				input.now,
			);
			const inserted = selectOperation(input.generation, input.principalId, input.requestId);
			return { receipt: operationReceipt(inserted), created: true };
		});
	}

	function getOperation({ generation, principalId, requestId }) {
		const row = selectOperation(generation, principalId, requestId);
		return row ? operationReceipt(row) : null;
	}

	function setOperationState(requestId, patch, now) {
		return transaction(db, () => {
			const existing = db.prepare("SELECT * FROM operations WHERE request_id = ? LIMIT 1").get(requestId);
			if (!existing) return null;
			const hasSessionId = Object.hasOwn(patch, "sessionId");
			const hasRunId = Object.hasOwn(patch, "runId");
			db.prepare(`
				UPDATE operations SET
					state = CASE WHEN ? THEN ? ELSE state END,
					session_id = CASE WHEN ? THEN ? ELSE session_id END,
					run_id = CASE WHEN ? THEN ? ELSE run_id END,
					updated_at = ?
				WHERE request_id = ?
			`).run(
				Object.hasOwn(patch, "state") ? 1 : 0,
				patch.state ?? null,
				hasSessionId ? 1 : 0,
				hasSessionId ? patch.sessionId : null,
				hasRunId ? 1 : 0,
				hasRunId ? patch.runId : null,
				now,
				requestId,
			);
			const updated = db.prepare("SELECT * FROM operations WHERE request_id = ? LIMIT 1").get(requestId);
			return operationReceipt(updated);
		});
	}

	function listUnsettledOperations() {
		return db.prepare(`
			SELECT * FROM operations
			WHERE state IN ('queued', 'running')
			ORDER BY created_at, generation, principal_id, request_id
		`).all().map(operationReceipt);
	}

	function appendSessionEvent({ sessionId, kind, payload, now }) {
		return transaction(db, () => {
			const row = db.prepare("SELECT MAX(seq) AS maxSeq FROM events WHERE session_id = ?").get(sessionId);
			const seq = (row.maxSeq ?? 0) + 1;
			const encodedPayload = encodeJson(payload);
			db.prepare(`
				INSERT INTO events(session_id, seq, kind, payload, snapshot, created_at)
				VALUES (?, ?, ?, ?, ?, ?)
			`).run(sessionId, seq, kind, encodedPayload, encodedPayload, now);
			return {
				cursor: encodeCursor(getGeneration(), sessionId, seq),
				snapshot: decodeJson(encodedPayload),
			};
		});
	}

	function getSessionSnapshot(sessionId) {
		const row = db.prepare(`
			SELECT seq, snapshot FROM events
			WHERE session_id = ? ORDER BY seq DESC LIMIT 1
		`).get(sessionId);
		if (!row) return null;
		return {
			cursor: encodeCursor(getGeneration(), sessionId, row.seq),
			snapshot: decodeJson(row.snapshot),
		};
	}

	function readEventsAfter({ sessionId, cursor }) {
		const decoded = decodeCursor(cursor);
		if (!decoded || decoded.g !== getGeneration() || decoded.sessionId !== sessionId) {
			return { events: [], resetRequired: true };
		}
		const anchor = db.prepare("SELECT 1 FROM events WHERE session_id = ? AND seq = ?").get(sessionId, decoded.seq);
		if (!anchor) return { events: [], resetRequired: true };
		const rows = db.prepare(`
			SELECT seq, kind, payload, created_at AS createdAt FROM events
			WHERE session_id = ? AND seq > ? ORDER BY seq
		`).all(sessionId, decoded.seq);
		return {
			events: rows.map((row) => ({
				cursor: encodeCursor(decoded.g, sessionId, row.seq),
				sessionId,
				seq: row.seq,
				kind: row.kind,
				payload: decodeJson(row.payload),
				createdAt: row.createdAt,
			})),
			resetRequired: false,
		};
	}

	function expireProgress({ now, maxAgeMs, maxPerSession }) {
		transaction(db, () => {
			const cutoff = now - maxAgeMs;
			db.prepare(`
				DELETE FROM events
				WHERE created_at < ?
				AND seq < (SELECT MAX(latest.seq) FROM events latest WHERE latest.session_id = events.session_id)
			`).run(cutoff);

			const keep = Math.max(1, Math.trunc(maxPerSession));
			const sessions = db.prepare("SELECT session_id AS sessionId, COUNT(*) AS count FROM events GROUP BY session_id").all();
			for (const session of sessions) {
				const excess = session.count - keep;
				if (excess <= 0) continue;
				db.prepare(`
					DELETE FROM events WHERE rowid IN (
						SELECT rowid FROM events
						WHERE session_id = ?
						AND seq < (SELECT MAX(seq) FROM events WHERE session_id = ?)
						ORDER BY seq LIMIT ?
					)
				`).run(session.sessionId, session.sessionId, excess);
			}
		});
	}

	function selectOperation(generation, principalId, requestId) {
		return db.prepare(`
			SELECT * FROM operations
			WHERE generation = ? AND principal_id = ? AND request_id = ?
		`).get(generation, principalId, requestId);
	}

	return {
		admitOperation,
		getOperation,
		setOperationState,
		listUnsettledOperations,
		appendSessionEvent,
		getSessionSnapshot,
		readEventsAfter,
		getGeneration,
		setGeneration,
		expireProgress,
		close() {
			db.close();
		},
	};
}

/** Run a write unit while holding SQLite's reserved write lock. */
function transaction(db, work) {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Preserve the original storage or conflict error.
		}
		throw error;
	}
}

function operationReceipt(row) {
	return {
		generation: row.generation,
		principalId: row.principal_id,
		requestId: row.request_id,
		kind: row.kind,
		target: row.target,
		payload: decodeJson(row.payload),
		sessionId: row.session_id,
		runId: row.run_id,
		state: row.state,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function encodeCursor(generation, sessionId, seq) {
	return Buffer.from(JSON.stringify({ g: generation, sessionId, seq }), "utf8").toString("base64url");
}

function decodeCursor(cursor) {
	if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
	try {
		if (Buffer.from(cursor, "base64url").toString("base64url") !== cursor) return null;
		const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		if (typeof value.g !== "string" || typeof value.sessionId !== "string") return null;
		if (!Number.isSafeInteger(value.seq) || value.seq < 1) return null;
		return value;
	} catch {
		return null;
	}
}

function encodeJson(value) {
	return JSON.stringify(value ?? null);
}

function decodeJson(value) {
	return JSON.parse(value);
}
