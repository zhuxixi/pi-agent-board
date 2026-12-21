import { isAbsolute, normalize, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ApiProblem, requestFingerprint } from "./protocol.mjs";
import { HOST_UNIFIED_MAX_WRITERS_CAP, PILOT_MAX_WRITERS, worktreePathFor } from "./workspace-registry.mjs";

/**
 * Open the worker-local request ledger and session progress log.
 *
 * Operation admission and event sequence allocation use immediate SQLite
 * transactions so duplicate retries and concurrent session writers cannot
 * create divergent receipts or reuse a sequence number. Session snapshots and
 * sequence high-water marks live apart from replay history so aging out every
 * event does not lose the current snapshot or reuse a cursor.
 *
 * @param {string} dbPath SQLite database filename.
 * @param {{ mode?: "isolated-worker"|"host-unified", maxWritersLimit?: number }} [options]
 */
export function openRequestStore(dbPath, { mode = "isolated-worker", maxWritersLimit = PILOT_MAX_WRITERS } = {}) {
	if (mode !== "isolated-worker" && mode !== "host-unified") {
		throw new TypeError("mode must be isolated-worker or host-unified");
	}
	const isHostUnified = mode === "host-unified";
	const maxCap = isHostUnified ? HOST_UNIFIED_MAX_WRITERS_CAP : PILOT_MAX_WRITERS;
	if (!Number.isInteger(maxWritersLimit) || maxWritersLimit < 1 || maxWritersLimit > maxCap) {
		throw new TypeError("maxWritersLimit must be a bounded positive integer");
	}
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
			prepared_target TEXT,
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
		CREATE TABLE IF NOT EXISTS session_snapshots (
			session_id TEXT PRIMARY KEY,
			seq INTEGER NOT NULL,
			snapshot TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS executor_queues (
			session_id TEXT PRIMARY KEY,
			generation TEXT NOT NULL,
			queue TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS hosted_observations (
			generation TEXT NOT NULL,
			session_id TEXT NOT NULL,
			observation_id TEXT NOT NULL,
			observation TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (generation, session_id, observation_id)
		);
		CREATE TABLE IF NOT EXISTS checkout_reservations (
			session_id TEXT PRIMARY KEY,
			workspace_id TEXT NOT NULL,
			worktree_path TEXT NOT NULL UNIQUE,
			request_id TEXT NOT NULL UNIQUE,
			run_id TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS session_archives (
			session_id TEXT PRIMARY KEY,
			archive TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS certificate_grants (
			fingerprint TEXT PRIMARY KEY,
			principal_id TEXT NOT NULL,
			workspace_ids TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS published_events (
			event_key TEXT PRIMARY KEY,
			session_id TEXT,
			created_at INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS host_operations (
			generation TEXT NOT NULL,
			principal_id TEXT NOT NULL,
			request_id TEXT NOT NULL,
			session_id TEXT,
			kind TEXT NOT NULL,
			state TEXT NOT NULL,
			code TEXT,
			observation TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT 0,
			updated_at INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (generation, principal_id, request_id)
		);
		CREATE INDEX IF NOT EXISTS checkout_reservations_workspace ON checkout_reservations(workspace_id);
		CREATE INDEX IF NOT EXISTS operations_request_id ON operations(request_id);
		CREATE INDEX IF NOT EXISTS events_created_at ON events(created_at);
	`);
	ensureColumn(db, "hosted_observations", "created_at", "INTEGER NOT NULL DEFAULT 0");
	ensureColumn(db, "published_events", "session_id", "TEXT");
	ensureColumn(db, "published_events", "created_at", "INTEGER NOT NULL DEFAULT 0");
	ensureColumn(db, "certificate_grants", "host_access", "INTEGER NOT NULL DEFAULT 0");
	db.exec(`
		CREATE INDEX IF NOT EXISTS hosted_observations_created_at ON hosted_observations(created_at);
		CREATE INDEX IF NOT EXISTS published_events_created_at ON published_events(created_at);
		CREATE INDEX IF NOT EXISTS published_events_session_id ON published_events(session_id);
		CREATE INDEX IF NOT EXISTS host_operations_session ON host_operations(generation, session_id);
		CREATE INDEX IF NOT EXISTS host_operations_created_at ON host_operations(created_at);
	`);
	// Upgrade databases created before snapshots were separated from history.
	db.exec(`
		INSERT INTO session_snapshots(session_id, seq, snapshot)
		SELECT event.session_id, event.seq, event.snapshot FROM events event
		WHERE event.seq = (
			SELECT MAX(latest.seq) FROM events latest
			WHERE latest.session_id = event.session_id
		)
		ON CONFLICT(session_id) DO UPDATE SET
			seq = excluded.seq,
			snapshot = excluded.snapshot
		WHERE excluded.seq > session_snapshots.seq;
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

			if (input.kind === "create") {
				if (!isHostUnified || input.reservation !== null) {
					reserveCheckout(input);
				} else if (getSessionArchive(input.sessionId)) {
					throw new ApiProblem(409, "reservation_conflict", "reservation_conflict: checkout or request is already reserved");
				}
			} else if (input.reservation !== undefined) {
				reserveCheckout(input);
			}
			if (input.kind === "follow_up" || input.kind === "stop") {
				const archive = getSessionArchive(input.sessionId);
				if (archive) {
					const code = `session_${archive.receipt.state}`;
					throw new ApiProblem(409, code, code);
				}
			}
			return { receipt: insertOperation(input, fingerprint, "queued"), created: true };
		});
	}

	function insertOperation(input, fingerprint, state) {
		db.prepare(`
			INSERT INTO operations(
				generation, principal_id, request_id, fingerprint, kind, target,
				payload, session_id, run_id, prepared_target, state, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
			input.preparedTarget ? encodeJson(input.preparedTarget) : null,
			state,
			input.now,
			input.now,
		);
		return getOperation(input);
	}

	function putGrant({ certificateFingerprint, principalId, workspaceIds, hostAccess = false }) {
		db.prepare(`
			INSERT INTO certificate_grants(fingerprint, principal_id, workspace_ids, host_access) VALUES (?, ?, ?, ?)
			ON CONFLICT(fingerprint) DO UPDATE SET
				principal_id = excluded.principal_id,
				workspace_ids = excluded.workspace_ids,
				host_access = excluded.host_access
		`).run(certificateFingerprint, principalId, encodeJson(workspaceIds), hostAccess === true ? 1 : 0);
		return getGrant(certificateFingerprint);
	}

	function getGrant(certificateFingerprint) {
		const row = db.prepare("SELECT * FROM certificate_grants WHERE fingerprint = ?").get(certificateFingerprint);
		return row ? grantMetadata(row) : null;
	}

	function listGrants({ principalId } = {}) {
		const rows = principalId === undefined
			? db.prepare("SELECT * FROM certificate_grants ORDER BY fingerprint").all()
			: db.prepare("SELECT * FROM certificate_grants WHERE principal_id = ? ORDER BY fingerprint").all(principalId);
		return rows.map(grantMetadata);
	}

	function deleteGrant(certificateFingerprint) {
		return db.prepare("DELETE FROM certificate_grants WHERE fingerprint = ?").run(certificateFingerprint).changes === 1;
	}

	function getSessionArchive(sessionId) {
		const row = db.prepare("SELECT archive FROM session_archives WHERE session_id = ?").get(sessionId);
		return row ? decodeJson(row.archive) : null;
	}

	// The adapter holds its per-view lock from queue reconciliation through
	// admission. Update the API receipt, each cancellation and the event together.
	function admitArchive(input, { cancelled = [], hostInstanceId = null }) {
		return transaction(db, () => {
			if (getGeneration() !== input.generation) throw new ApiProblem(409, "recovery_required", "recovery_required");
			const fingerprint = requestFingerprint(input);
			const existing = selectOperation(input.generation, input.principalId, input.requestId);
			if (existing) {
				if (existing.fingerprint !== fingerprint) throw new ApiProblem(409, "request_conflict", "request_conflict");
				return operationReceipt(existing);
			}
			const { sessionId, generation, now } = input;
			const reservation = getCheckoutReservation(sessionId);
			const missingRequired = !isHostUnified && (!reservation || !hostInstanceId);
			if (missingRequired || getSessionArchive(sessionId) || (cancelled.length && input.payload.discardQueued !== true)) {
				throw new ApiProblem(409, "recovery_required", "recovery_required");
			}
			const cancel = db.prepare(`
				UPDATE operations SET state = 'cancelled', updated_at = ?
				WHERE generation = ? AND principal_id = ? AND request_id = ? AND session_id = ?
					AND kind = 'follow_up' AND state = 'queued'
			`);
			for (const operation of cancelled) {
				if (operation.generation !== generation || cancel.run(now, generation, operation.principalId, operation.requestId, sessionId).changes !== 1) {
					throw new ApiProblem(409, "recovery_required", "recovery_required");
				}
			}
			const remaining = db.prepare(`SELECT 1 FROM operations
				WHERE generation = ? AND session_id = ? AND kind IN ('create', 'follow_up', 'stop') AND state IN ('queued', 'running')
			`).get(generation, sessionId);
			if (remaining) throw new ApiProblem(409, "recovery_required", "recovery_required");
			const receipt = insertOperation({ ...input, hostInstanceId }, fingerprint, "archiving");
			const archive = {
				receipt, reservation: reservation ?? null, hostInstanceId: hostInstanceId ?? null,
				cancelled: cancelled.map(({ generation, principalId, requestId, runId }) => ({ generation, principalId, requestId, runId, state: "cancelled" })),
			};
			db.prepare("INSERT INTO session_archives(session_id, archive) VALUES(?, ?)").run(sessionId, encodeJson(archive));
			return receipt;
		});
	}

	function completeArchive(identity, { fence, exit, now }) {
		return transaction(db, () => {
			const receipt = getOperation(identity);
			if (receipt?.kind !== "archive" || receipt.generation !== getGeneration()) throw new ApiProblem(409, "recovery_required", "recovery_required");
			if (receipt.state === "archived") return receipt;
			const { sessionId, generation, principalId, requestId } = receipt;
			const archive = getSessionArchive(sessionId);
			const baseValid = receipt.state === "archiving" && archive?.receipt.requestId === requestId
				&& archive.receipt.principalId === principalId && archive.receipt.generation === generation
				&& fence?.generation === generation && fence.principalId === principalId && fence.requestId === requestId
				&& fence.sessionId === sessionId
				&& (fence.hostInstanceId ?? null) === (archive.hostInstanceId ?? null)
				&& (exit?.hostInstanceId ?? null) === (fence.hostInstanceId ?? null)
				&& Number.isFinite(exit?.verifiedAt);
			const strictIsolatedValid = isHostUnified || (
				Boolean(fence?.hostInstanceId)
				&& [exit?.runner, exit?.child].every((process) => Number.isSafeInteger(process?.pid) && process.pid > 0)
			);
			if (!baseValid || !strictIsolatedValid) {
				throw new ApiProblem(409, "recovery_required", "recovery_required");
			}
			const reservation = archive.reservation;
			if (reservation) {
				const released = db.prepare(`
					DELETE FROM checkout_reservations
					WHERE session_id = ? AND workspace_id = ? AND worktree_path = ? AND request_id = ? AND run_id = ?
				`).run(sessionId, reservation.workspaceId, reservation.worktreePath, reservation.requestId, reservation.runId);
				if (!isHostUnified && released.changes !== 1) throw new ApiProblem(409, "recovery_required", "recovery_required");
			} else if (!isHostUnified) {
				throw new ApiProblem(409, "recovery_required", "recovery_required");
			}
			db.prepare(`UPDATE operations SET state = 'archived', updated_at = ?
				WHERE generation = ? AND principal_id = ? AND request_id = ?`).run(now, generation, principalId, requestId);
			archive.receipt = getOperation(identity);
			archive.exit = exit;
			db.prepare("UPDATE session_archives SET archive = ? WHERE session_id = ?").run(encodeJson(archive), sessionId);
			return archive.receipt;
		});
	}

	function getCheckoutReservation(sessionId) {
		const row = db.prepare(`
			SELECT session_id AS sessionId, workspace_id AS workspaceId, worktree_path AS worktreePath,
				request_id AS requestId, run_id AS runId
			FROM checkout_reservations WHERE session_id = ?
		`).get(sessionId);
		return row ? { ...row } : null;
	}

	function listCheckoutReservations() {
		return db.prepare(`
			SELECT session_id AS sessionId, workspace_id AS workspaceId, worktree_path AS worktreePath,
				request_id AS requestId, run_id AS runId
			FROM checkout_reservations ORDER BY rowid
		`).all().map((row) => ({ ...row }));
	}

	function releaseCheckoutReservation(sessionId) {
		return db.prepare("DELETE FROM checkout_reservations WHERE session_id = ?").run(sessionId).changes === 1;
	}

	function reserveCheckout(input) {
		const { workspaceId, worktreePath, maxWriters = maxWritersLimit } = input.reservation ?? {};
		if (input.kind !== "create" || input.target !== workspaceId || typeof input.runId !== "string" || !input.runId
			|| typeof worktreePath !== "string" || !isAbsolute(worktreePath) || normalize(worktreePath) !== worktreePath
			|| !worktreePath.endsWith(`${sep}${worktreePathFor(workspaceId, input.sessionId)}`)
			|| !Number.isInteger(maxWriters) || maxWriters < 1 || maxWriters > maxWritersLimit) {
			throw new ApiProblem(400, "invalid_reservation", "invalid_reservation: invalid checkout reservation for create");
		}
		if (getSessionArchive(input.sessionId)
			|| db.prepare("SELECT 1 FROM checkout_reservations WHERE session_id = ? OR worktree_path = ? OR request_id = ?")
				.get(input.sessionId, worktreePath, input.requestId)) {
			throw new ApiProblem(409, "reservation_conflict", "reservation_conflict: checkout or request is already reserved");
		}
		const { count } = db.prepare("SELECT COUNT(*) AS count FROM checkout_reservations WHERE workspace_id = ?").get(workspaceId);
		if (count >= maxWriters) {
			throw new ApiProblem(409, "workspace_busy", "workspace_busy: workspace writer limit reached");
		}
		db.prepare(`
			INSERT INTO checkout_reservations(session_id, workspace_id, worktree_path, request_id, run_id)
			VALUES (?, ?, ?, ?, ?)
		`).run(input.sessionId, workspaceId, worktreePath, input.requestId, input.runId);
	}

	function getOperation({ generation, principalId, requestId }) {
		const row = selectOperation(generation, principalId, requestId);
		return row ? operationReceipt(row) : null;
	}

	function getScopedOperation({ generation, principalId, requestId, workspaceIds, sessionIds, allowAnyCreateTarget = false }) {
		const row = allowAnyCreateTarget
			? db.prepare(`
				SELECT *, rowid AS admission_seq FROM operations
				WHERE generation = ? AND principal_id = ? AND request_id = ?
				AND (kind = 'create' OR session_id IN (SELECT value FROM json_each(?)))
			`).get(generation, principalId, requestId, encodeJson(sessionIds))
			: db.prepare(`
				SELECT *, rowid AS admission_seq FROM operations
				WHERE generation = ? AND principal_id = ? AND request_id = ?
				AND ((kind = 'create' AND target IN (SELECT value FROM json_each(?)))
					OR (kind <> 'create' AND session_id IN (SELECT value FROM json_each(?))))
			`).get(generation, principalId, requestId, encodeJson(workspaceIds), encodeJson(sessionIds));
		return row ? operationReceipt(row) : null;
	}

	function getHostOperation({ generation, principalId, requestId }) {
		const row = db.prepare(`
			SELECT * FROM host_operations
			WHERE generation = ? AND principal_id = ? AND request_id = ?
		`).get(generation, principalId, requestId);
		return row ? hostOperationRecord(row) : null;
	}

	function putHostOperation(entry) {
		return transaction(db, () => {
			db.prepare(`
				INSERT INTO host_operations(
					generation, principal_id, request_id, session_id, kind, state, code, observation, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(generation, principal_id, request_id) DO UPDATE SET
					session_id = excluded.session_id,
					state = excluded.state,
					code = excluded.code,
					observation = excluded.observation,
					updated_at = excluded.updated_at
			`).run(
				entry.generation,
				entry.principalId,
				entry.requestId,
				entry.sessionId ?? null,
				entry.kind,
				entry.state,
				entry.code ?? null,
				encodeJson(entry.observation ?? null),
				entry.createdAt ?? entry.now ?? 0,
				entry.updatedAt ?? entry.now ?? 0,
			);
			return getHostOperation(entry);
		});
	}

	function listHostOperationsBySession(generation, sessionId) {
		return db.prepare(`
			SELECT * FROM host_operations
			WHERE generation = ? AND session_id = ?
			ORDER BY rowid
		`).all(generation, sessionId).map(hostOperationRecord);
	}

	function listTerminalArchiveSessionIds(generation) {
		return db.prepare(`SELECT session_id AS sessionId FROM operations
			WHERE generation = ? AND kind = 'archive' AND state = 'archived'`).all(generation).map(({ sessionId }) => sessionId);
	}

	function setOperationState(identity, patch, now) {
		if (!identity || typeof identity !== "object") return null;
		const { generation, principalId, requestId } = identity;
		if (typeof generation !== "string" || typeof principalId !== "string" || typeof requestId !== "string") {
			return null;
		}
		return transaction(db, () => {
			const existing = selectOperation(generation, principalId, requestId);
			if (!existing) return null;
			const hasSessionId = Object.hasOwn(patch, "sessionId");
			const hasRunId = Object.hasOwn(patch, "runId");
			db.prepare(`
				UPDATE operations SET
					state = CASE WHEN ? THEN ? ELSE state END,
					session_id = CASE WHEN ? THEN ? ELSE session_id END,
					run_id = CASE WHEN ? THEN ? ELSE run_id END,
					updated_at = ?
				WHERE generation = ? AND principal_id = ? AND request_id = ?
			`).run(
				Object.hasOwn(patch, "state") ? 1 : 0,
				patch.state ?? null,
				hasSessionId ? 1 : 0,
				hasSessionId ? patch.sessionId : null,
				hasRunId ? 1 : 0,
				hasRunId ? patch.runId : null,
				now,
				generation,
				principalId,
				requestId,
			);
			return operationReceipt(selectOperation(generation, principalId, requestId));
		});
	}

	function listUnsettledOperations() {
		return db.prepare(`
			SELECT *, rowid AS admission_seq FROM operations
			WHERE state IN ('queued', 'running', 'archiving')
			ORDER BY rowid
		`).all().map(operationReceipt);
	}

	function appendSessionEvent(event) {
		return transaction(db, () => writeSessionEvent(event));
	}

	// Retain publication keys independently of replay history so recovery stays idempotent.
	function appendSessionEventOnce(eventKey, event) {
		return transaction(db, () => {
			const createdAt = Number.isFinite(event?.now) ? event.now : 0;
			const { changes } = db.prepare("INSERT OR IGNORE INTO published_events(event_key, session_id, created_at) VALUES (?, ?, ?)").run(eventKey, event?.sessionId ?? null, createdAt);
			if (changes === 1) writeSessionEvent(event);
		});
	}

	function getExecutorQueue(sessionId) {
		const row = db.prepare("SELECT generation, queue FROM executor_queues WHERE session_id = ?").get(sessionId);
		if (row) return { generation: row.generation, queue: decodeJson(row.queue) };
		const legacy = getSessionSnapshot(sessionId)?.snapshot;
		return legacy?.queue && !legacy.projectionVersion ? legacy : null;
	}

	function listHostedObservations(generation, sessionId) {
		return db.prepare(`SELECT observation FROM hosted_observations
			WHERE generation = ? AND session_id = ? ORDER BY rowid`).all(generation, sessionId)
			.map(({ observation }) => decodeJson(observation));
	}

	function hasHostedObservation(generation, sessionId, observationId) {
		return Boolean(db.prepare(`SELECT 1 FROM hosted_observations
			WHERE generation = ? AND session_id = ? AND observation_id = ?`).get(generation, sessionId, observationId));
	}

	// Commit queue state, raw keyed evidence, and its public cursor before ACK.
	function commitExecutorQueue({ generation, queue, observations, event, eventKey }) {
		return transaction(db, () => {
			const createdAt = Number.isFinite(event?.now) ? event.now : 0;
			if (eventKey !== undefined) {
				const { changes } = db.prepare("INSERT OR IGNORE INTO published_events(event_key, session_id, created_at) VALUES (?, ?, ?)").run(eventKey, event?.sessionId ?? queue.sessionId ?? null, createdAt);
				if (changes === 0) return;
			}
			const insert = db.prepare(`INSERT OR IGNORE INTO hosted_observations
				(generation, session_id, observation_id, observation, created_at) VALUES (?, ?, ?, ?, ?)`);
			for (const observation of observations) {
				insert.run(generation, queue.sessionId, observation.observationId, encodeJson(observation), createdAt);
			}
			db.prepare(`INSERT INTO executor_queues(session_id, generation, queue) VALUES (?, ?, ?)
				ON CONFLICT(session_id) DO UPDATE SET generation = excluded.generation, queue = excluded.queue`)
				.run(queue.sessionId, generation, encodeJson(queue));
			return writeSessionEvent(event);
		});
	}

	function writeSessionEvent({ sessionId, kind, payload, now }) {
		const row = db.prepare("SELECT seq FROM session_snapshots WHERE session_id = ?").get(sessionId);
		const seq = (row?.seq ?? 0) + 1;
		const encodedPayload = encodeJson(payload);
		db.prepare(`
			INSERT INTO events(session_id, seq, kind, payload, snapshot, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(sessionId, seq, kind, encodedPayload, encodedPayload, now);
		db.prepare(`
			INSERT INTO session_snapshots(session_id, seq, snapshot) VALUES (?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, snapshot = excluded.snapshot
		`).run(sessionId, seq, encodedPayload);
		return { cursor: encodeCursor(getGeneration(), sessionId, seq), snapshot: decodeJson(encodedPayload) };
	}

	function getSessionSnapshot(sessionId) {
		return readTransaction(db, () => {
			const generation = getGeneration();
			const row = db.prepare("SELECT seq, snapshot FROM session_snapshots WHERE session_id = ?").get(sessionId);
			if (!row) return null;
			return { cursor: encodeCursor(generation, sessionId, row.seq), snapshot: decodeJson(row.snapshot) };
		});
	}

	function readEventsAfter({ sessionId, cursor, limit = -1 }) {
		return readTransaction(db, () => {
			const generation = getGeneration();
			// Only the transport can pass a null anchor after sending a baseline with no commits.
			const decoded = cursor === null ? { g: generation, sessionId, seq: 0 } : decodeCursor(cursor);
			if (!decoded || decoded.g !== generation || decoded.sessionId !== sessionId) {
				return { events: [], resetRequired: true };
			}
			if (decoded.seq !== 0 && !db.prepare("SELECT 1 FROM events WHERE session_id = ? AND seq = ?").get(sessionId, decoded.seq)) {
				return { events: [], resetRequired: true };
			}
			const rows = db.prepare(`
				SELECT seq, kind, payload, created_at AS createdAt FROM events
				WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?
			`).all(sessionId, decoded.seq, limit);
			const highWater = db.prepare("SELECT seq FROM session_snapshots WHERE session_id = ?").get(sessionId);
			let expectedSeq = decoded.seq + 1;
			for (const row of rows) {
				if (row.seq !== expectedSeq) return { events: [], resetRequired: true };
				expectedSeq += 1;
			}
			if (expectedSeq !== Math.min(highWater?.seq ?? 0, limit < 0 ? Infinity : decoded.seq + limit) + 1) {
				return { events: [], resetRequired: true };
			}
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
		});
	}

	function expireProgress({ now, maxAgeMs, maxPerSession }) {
		transaction(db, () => {
			const cutoff = now - maxAgeMs;
			const keep = Math.max(1, Math.trunc(maxPerSession));

			db.prepare("DELETE FROM events WHERE created_at < ?").run(cutoff);
			const sessions = db.prepare("SELECT session_id AS sessionId, COUNT(*) AS count FROM events GROUP BY session_id").all();
			for (const session of sessions) {
				const excess = session.count - keep;
				if (excess <= 0) continue;
				db.prepare(`
					DELETE FROM events WHERE rowid IN (
						SELECT rowid FROM events
						WHERE session_id = ?
						ORDER BY seq LIMIT ?
					)
				`).run(session.sessionId, excess);
			}

			db.prepare("DELETE FROM hosted_observations WHERE created_at > 0 AND created_at < ?").run(cutoff);
			const observationGroups = db.prepare(`
				SELECT generation, session_id AS sessionId, COUNT(*) AS count
				FROM hosted_observations
				GROUP BY generation, session_id
			`).all();
			for (const group of observationGroups) {
				const excess = group.count - keep;
				if (excess <= 0) continue;
				db.prepare(`
					DELETE FROM hosted_observations WHERE rowid IN (
						SELECT rowid FROM hosted_observations
						WHERE generation = ? AND session_id = ?
						ORDER BY rowid LIMIT ?
					)
				`).run(group.generation, group.sessionId, excess);
			}

			db.prepare("DELETE FROM published_events WHERE created_at > 0 AND created_at < ?").run(cutoff);
			const publishedGroups = db.prepare(`
				SELECT session_id AS sessionId, COUNT(*) AS count
				FROM published_events
				GROUP BY session_id
			`).all();
			for (const group of publishedGroups) {
				const excess = group.count - keep;
				if (excess <= 0) continue;
				if (group.sessionId === null) {
					db.prepare(`
						DELETE FROM published_events WHERE rowid IN (
							SELECT rowid FROM published_events
							WHERE session_id IS NULL
							ORDER BY rowid LIMIT ?
						)
					`).run(excess);
				} else {
					db.prepare(`
						DELETE FROM published_events WHERE rowid IN (
							SELECT rowid FROM published_events
							WHERE session_id = ?
							ORDER BY rowid LIMIT ?
						)
					`).run(group.sessionId, excess);
				}
			}

			db.prepare("DELETE FROM host_operations WHERE created_at > 0 AND created_at < ?").run(cutoff);
			const hostOpGroups = db.prepare(`
				SELECT generation, session_id AS sessionId, COUNT(*) AS count
				FROM host_operations
				GROUP BY generation, session_id
			`).all();
			for (const group of hostOpGroups) {
				const excess = group.count - keep;
				if (excess <= 0) continue;
				if (group.sessionId === null) {
					db.prepare(`
						DELETE FROM host_operations WHERE rowid IN (
							SELECT rowid FROM host_operations
							WHERE generation = ? AND session_id IS NULL
							ORDER BY rowid LIMIT ?
						)
					`).run(group.generation, excess);
				} else {
					db.prepare(`
						DELETE FROM host_operations WHERE rowid IN (
							SELECT rowid FROM host_operations
							WHERE generation = ? AND session_id = ?
							ORDER BY rowid LIMIT ?
						)
					`).run(group.generation, group.sessionId, excess);
				}
			}
		});
	}

	function selectOperation(generation, principalId, requestId) {
		return db.prepare(`
			SELECT *, rowid AS admission_seq FROM operations
			WHERE generation = ? AND principal_id = ? AND request_id = ?
		`).get(generation, principalId, requestId);
	}

	return {
		admitOperation,
		admitArchive,
		completeArchive,
		getSessionArchive,
		getCheckoutReservation,
		listCheckoutReservations,
		releaseCheckoutReservation,
		putGrant,
		getGrant,
		listGrants,
		deleteGrant,
		getOperation,
		getScopedOperation,
		getHostOperation,
		putHostOperation,
		listHostOperationsBySession,
		listTerminalArchiveSessionIds,
		setOperationState,
		listUnsettledOperations,
		appendSessionEvent,
		appendSessionEventOnce,
		getExecutorQueue,
		listHostedObservations,
		hasHostedObservation,
		commitExecutorQueue,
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

/** Add a column when upgrading an existing SQLite database in place. */
function ensureColumn(db, table, column, definition) {
	const columns = db.prepare(`PRAGMA table_info(${table})`).all();
	if (!columns.some((col) => col.name === column)) {
		db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
	}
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

/** Run a read unit against one SQLite snapshot, blocking intervening writes. */
function readTransaction(db, work) {
	db.exec("BEGIN");
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Preserve the original storage error.
		}
		throw error;
	}
}

function grantMetadata(row) {
	return {
		certificateFingerprint: row.fingerprint,
		principalId: row.principal_id,
		workspaceIds: decodeJson(row.workspace_ids),
		hostAccess: row.host_access === 1,
	};
}

function hostOperationRecord(row) {
	return {
		generation: row.generation,
		principalId: row.principal_id,
		requestId: row.request_id,
		sessionId: row.session_id,
		kind: row.kind,
		state: row.state,
		...(row.code !== null ? { code: row.code } : {}),
		observation: decodeJson(row.observation),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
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
		...(row.prepared_target && { preparedTarget: decodeJson(row.prepared_target) }),
		state: row.state,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		admissionSeq: row.admission_seq,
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
