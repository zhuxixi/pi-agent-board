import { DatabaseSync } from "node:sqlite";

/** The executor's durable journal, independent of API create admission. */
export function openReceiptStore(dbPath) {
	const db = new DatabaseSync(dbPath);
	db.exec(`
		PRAGMA busy_timeout = 5000;
		CREATE TABLE IF NOT EXISTS executor_receipts (
			requestId TEXT PRIMARY KEY,
			sessionId TEXT NOT NULL,
			runId TEXT NOT NULL,
			workspaceId TEXT NOT NULL,
			worktreePath TEXT NOT NULL,
			hostInstanceId TEXT NOT NULL,
			phase TEXT NOT NULL,
			claimedAt INTEGER NOT NULL,
			code TEXT
		);
	`);
	const select = db.prepare("SELECT * FROM executor_receipts WHERE requestId = ?");
	const insert = db.prepare(`
		INSERT INTO executor_receipts(requestId, sessionId, runId, workspaceId, worktreePath, hostInstanceId, phase, claimedAt)
		VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?)
		ON CONFLICT(requestId) DO NOTHING
	`);
	const update = db.prepare(`
		UPDATE executor_receipts SET phase = ?, code = ?
		WHERE requestId = ? AND phase = ?
	`);
	const list = db.prepare("SELECT * FROM executor_receipts WHERE phase IN ('claimed', 'ready') ORDER BY claimedAt, requestId");

	function receiptFor(requestId) {
		const row = select.get(requestId);
		return row ? { ...row } : null;
	}

	return {
		receiptFor,
		claim({ requestId, sessionId, runId, workspaceId, worktreePath, hostInstanceId, claimedAt }) {
			const { changes } = insert.run(requestId, sessionId, runId, workspaceId, worktreePath, hostInstanceId, claimedAt);
			return { created: changes === 1, receipt: receiptFor(requestId) };
		},
		transition(receipt, phase, code = null) {
			update.run(phase, code, receipt.requestId, receipt.phase);
			return receiptFor(receipt.requestId);
		},
		listReconcilable() {
			return list.all().map((row) => ({ ...row }));
		},
		close() {
			db.close();
		},
	};
}
