/**
 * Pure adoption decision for the `/bg` command (issue #362).
 *
 * When `/bg` runs inside a non-hosted foreground Pi process whose current turn
 * is still active (`!isIdle` or `hasPendingMessages`), an external PTY host
 * cannot live-takeover that in-flight turn from another process. The command
 * must adopt the row as foreground-active (never idle) and surface a clear
 * read-only notice until the foreground turn finishes.
 */

export const BG_FOREGROUND_ACTIVE_NOTICE =
	"Foreground turn is still running — press v or Enter for read-only transcript, or Esc to return; interactive attach unlocks once it finishes.";

export const BG_FOREGROUND_ACTIVE_QUEUED_NOTICE =
	"Foreground turn is still running — follow-up queued; press v or Enter for read-only transcript, or Esc to return.";

/**
 * Decide whether `/bg` is adopting an in-flight foreground turn and what
 * initial dashboard banner notice to display.
 *
 * @param {{
 *   isHostedChild?: boolean,
 *   isIdle?: boolean | undefined,
 *   hasPendingMessages?: boolean | undefined,
 *   prompt?: string,
 * }} input
 * @returns {{ foregroundActive: boolean, initialNotice: string | undefined }}
 */
export function planBgAdoption({ isHostedChild = false, isIdle, hasPendingMessages = false, prompt = "" } = {}) {
	const foregroundActive = !isHostedChild && (isIdle === false || hasPendingMessages === true);
	if (!foregroundActive) {
		return { foregroundActive: false, initialNotice: undefined };
	}
	const hasPrompt = String(prompt || "").trim().length > 0;
	return {
		foregroundActive: true,
		initialNotice: hasPrompt ? BG_FOREGROUND_ACTIVE_QUEUED_NOTICE : BG_FOREGROUND_ACTIVE_NOTICE,
	};
}
