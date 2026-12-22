/**
 * Footer status formatting and hosted-child short-circuit for the Pi extension
 * entry point (issue #353). Pure formatting + dependency-injected refresh shell
 * so hosted-child zero-I/O guarantees are directly unit-testable.
 */

/**
 * Format the compact footer status text for visible rows, or `undefined` when
 * there is nothing active or pending to display.
 * @param {Array<{ alive?: boolean, state?: { semanticState?: string|null, followUps?: { queuedCount?: number }|null }|null }>} rows
 * @param {{ fg: (color: "accent"|"warning"|"muted", text: string) => string }} theme
 * @returns {string|undefined}
 */
export function formatFooterStatus(rows, theme) {
	if (!Array.isArray(rows) || rows.length === 0) return undefined;
	let needs = 0;
	let working = 0;
	let queued = 0;
	for (const row of rows) {
		if (row?.state?.semanticState === "needs_input") needs += 1;
		if (row?.alive) working += 1;
		queued += row?.state?.followUps?.queuedCount ?? 0;
	}
	/** @type {string[]} */
	const parts = [];
	if (working > 0) parts.push(theme.fg("accent", `●${working}`));
	if (needs > 0) parts.push(theme.fg("warning", `◆${needs}`));
	if (queued > 0) parts.push(theme.fg("muted", `q${queued}`));
	return parts.length ? `${theme.fg("muted", "agents")} ${parts.join(" ")}` : undefined;
}

/**
 * Refresh the Pi footer status for top-level sessions while skipping hosted
 * children before any service instantiation, reconcile, or filesystem scan.
 *
 * Hosted children never render a dashboard footer (`setStatus`), and remote
 * worker children keep authoritative state via `agent_settled`; returning
 * immediately avoids unnecessary `createService()`, `reconcile()`, and
 * synchronous `listRows(root)` I/O on every child startup and event (issue #353).
 * @param {{
 *   isRemoteWorkerChild: boolean,
 *   isHostedChild: boolean,
 *   reconcile: () => Promise<unknown>|unknown,
 *   listRows: () => Array<{ alive?: boolean, state?: { semanticState?: string|null, followUps?: { queuedCount?: number }|null }|null }>,
 *   theme: { fg: (color: "accent"|"warning"|"muted", text: string) => string },
 *   setStatus: (key: string, text: string|undefined) => void,
 * }} opts
 * @returns {boolean} true when a top-level status refresh ran to completion
 */
export function refreshFooterStatus(opts) {
	if (opts.isRemoteWorkerChild || opts.isHostedChild) return false;
	try {
		void Promise.resolve(opts.reconcile()).catch(() => {});
		const rows = opts.listRows();
		opts.setStatus("agent-board", formatFooterStatus(rows, opts.theme));
		return true;
	} catch {
		/* never break the session over a status update */
		return false;
	}
}

/**
 * Coalesce and rate-limit repeated `reconcile()` triggers from high-frequency
 * foreground events while allowing explicit forced runs (e.g. `session_start`)
 * to execute immediately (issue #354).
 *
 * Non-forced calls inside `minIntervalMs` or while an earlier call is still in
 * flight return a resolved promise without starting another pass. A rejected
 * run still releases the in-flight counter so subsequent calls recover cleanly.
 * @param {() => Promise<unknown>|unknown} reconcileFn
 * @param {{ minIntervalMs?: number, now?: () => number }} [opts]
 * @returns {{ run: (force?: boolean) => Promise<unknown> }}
 */
export function createReconcileThrottle(reconcileFn, opts = {}) {
	const minIntervalMs = Math.max(0, Number(opts.minIntervalMs ?? 2_000));
	const now = opts.now ?? Date.now;
	let lastStartedAt = -Infinity;
	let inFlightCount = 0;

	return {
		run(force = false) {
			const at = now();
			if (!force && (inFlightCount > 0 || at - lastStartedAt < minIntervalMs)) {
				return Promise.resolve(0);
			}
			lastStartedAt = at;
			inFlightCount += 1;
			let result;
			try {
				result = Promise.resolve(reconcileFn());
			} catch (err) {
				inFlightCount = Math.max(0, inFlightCount - 1);
				return Promise.reject(err);
			}
			return result.finally(() => {
				inFlightCount = Math.max(0, inFlightCount - 1);
			});
		},
	};
}
