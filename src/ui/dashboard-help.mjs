/**
 * Pure viewport geometry, key routing, and dialog assembly helpers for the
 * dashboard `?` help overlay (issue #246).
 */

/** @type {ReadonlyArray<readonly [string, string]>} */
export const HELP_KEY_ROWS = [
	["normal/insert", "Normal: board keys; i enters insert; Esc returns to normal"],
	["i", "Enter insert/compose mode; then / is literal for slash commands"],
	["m", "Enter multi-select mode from the board list"],
	["enter", "Normal/insert with draft: open start-session dialog; empty: attach/resume"],
	["shift+enter", "Insert a newline while in insert/reply"],
	["esc", "Insert → normal; Normal with draft clears; empty quits standalone dashboard"],
	["↑/↓ or j/k", "Normal: navigate sessions and section headings; Insert: move cursor"],
	["tab", "Fold/unfold the selected section (or session's section); remembered on reopen"],
	["ctrl/alt+←/→", "Jump by word in insert mode"],
	["→ / > / l", "Session: attach; section heading: →/l expand / ← collapse"],
	["d", "Confirm and mark selected inactive session done"],
	["h", "Hold / unhold the selected inactive session (on-hold state)"],
	["space", "Session: peek; section: fold/unfold; multi-select: toggle row"],
	["e", "Open evidence / diagnostics panel for selected session"],
	["/", "Filter in normal mode (s:, pr:, remote:true, local:true); i then / for commands"],
	["?", "Open the key help overlay (list and multi-select)"],
	["!", "Open node-pty diagnostics and fix steps"],
	["ctrl+n", "Open the new-session launch dialog (prompt pre-filled)"],
	["ctrl+r/t/s", "Rename · pin · stop selected"],
	["x", "Delete selected session (y/N confirm)"],
	["ctrl+x x2", "Delete selected session (quick double-press, no confirm)"],
	["X", "Delete all inactive sessions in selected state"],
	["v", "Open read-only transcript view"],
	["In select", "↑↓/j/k move · space toggle · a all · u clear · d done · ctrl+x delete · m/esc cancel"],
	["In peek", "→/l attach · v transcript · e evidence · r reply · ↑↓/j/k adjacent"],
	["In session", "← back · ↑↓/j/k scroll · e evidence · enter attach · r reply"],
	["In evidence", "← back · ↑↓/j/k scroll · →/l attach · r reply · v transcript · x clear diag"],
];

/**
 * @typedef {"full" | "scroll" | "compact" | "minimal"} HelpLayout
 * @typedef {{
 *   layout: HelpLayout;
 *   overflow: boolean;
 *   bodyCapacity: number;
 *   scrollTop: number;
 *   maxScrollTop: number;
 *   hiddenAbove: number;
 *   hiddenBelow: number;
 *   pageStep: number;
 * }} HelpViewport
 */

/**
 * Compute how many help rows fit inside a centered box for a given terminal
 * height, clamping `scrollTop` to the valid range.
 *
 * Box chrome breakdown (excluding the 2 border rows added by renderCenteredBox):
 * - `full` (innerBudget >= total + 4): title + blank + all rows + blank + footer
 * - `scroll` (7 <= innerBudget < total + 4): title + top indicator slot + body + bottom indicator slot + footer
 * - `compact` (3 <= innerBudget <= 6): title + body + compact footer
 * - `minimal` (innerBudget < 3): body slice only (at least 1 row when total > 0)
 *
 * @param {number} totalRows
 * @param {number} terminalRows
 * @param {number} [scrollTop]
 * @returns {HelpViewport}
 */
export function computeHelpViewport(totalRows, terminalRows, scrollTop = 0) {
	const total = Math.max(0, Math.floor(Number(totalRows) || 0));
	const height = Math.max(1, Math.floor(Number(terminalRows) || 24));
	const innerBudget = Math.max(0, height - 2);

	if (innerBudget >= total + 4) {
		return {
			layout: "full",
			overflow: false,
			bodyCapacity: total,
			scrollTop: 0,
			maxScrollTop: 0,
			hiddenAbove: 0,
			hiddenBelow: 0,
			pageStep: Math.max(1, total),
		};
	}

	/** @type {HelpLayout} */
	let layout;
	let bodyCapacity;
	if (innerBudget >= 7) {
		layout = "scroll";
		bodyCapacity = Math.min(total, innerBudget - 4);
	} else if (innerBudget >= 3) {
		layout = "compact";
		bodyCapacity = Math.min(total, innerBudget - 2);
	} else {
		layout = "minimal";
		bodyCapacity = Math.min(total, Math.max(1, innerBudget));
	}

	const maxScrollTop = Math.max(0, total - bodyCapacity);
	const rawTop = Number.isFinite(Number(scrollTop)) ? Math.floor(Number(scrollTop)) : 0;
	const clampedTop = Math.max(0, Math.min(rawTop, maxScrollTop));
	const hiddenAbove = clampedTop;
	const hiddenBelow = Math.max(0, total - (clampedTop + bodyCapacity));

	return {
		layout,
		overflow: maxScrollTop > 0,
		bodyCapacity,
		scrollTop: clampedTop,
		maxScrollTop,
		hiddenAbove,
		hiddenBelow,
		pageStep: Math.max(1, bodyCapacity - 1),
	};
}

/**
 * Decide whether a key in help mode scrolls or closes the overlay.
 * When the overlay does not overflow, every key closes it (legacy behavior).
 * When overflowing, navigation keys clamp at the bounds without closing, and
 * every other key closes the overlay.
 *
 * @param {string} data
 * @param {HelpViewport} viewport
 * @param {(data: string, key: any) => boolean} matchesKeyFn
 * @param {{ up: any; down: any; pageUp: any; pageDown: any; home: any; end: any }} keyMap
 * @returns {{ type: "scroll"; nextScrollTop: number } | { type: "close" }}
 */
export function resolveHelpKeyAction(data, viewport, matchesKeyFn, keyMap) {
	if (!viewport.overflow) return { type: "close" };
	if (matchesKeyFn(data, keyMap.down) || data === "j") {
		return { type: "scroll", nextScrollTop: Math.min(viewport.maxScrollTop, viewport.scrollTop + 1) };
	}
	if (matchesKeyFn(data, keyMap.up) || data === "k") {
		return { type: "scroll", nextScrollTop: Math.max(0, viewport.scrollTop - 1) };
	}
	if (matchesKeyFn(data, keyMap.pageDown)) {
		return { type: "scroll", nextScrollTop: Math.min(viewport.maxScrollTop, viewport.scrollTop + viewport.pageStep) };
	}
	if (matchesKeyFn(data, keyMap.pageUp)) {
		return { type: "scroll", nextScrollTop: Math.max(0, viewport.scrollTop - viewport.pageStep) };
	}
	if (matchesKeyFn(data, keyMap.home)) {
		return { type: "scroll", nextScrollTop: 0 };
	}
	if (matchesKeyFn(data, keyMap.end)) {
		return { type: "scroll", nextScrollTop: viewport.maxScrollTop };
	}
	return { type: "close" };
}

/**
 * Assemble the inner lines for `renderCenteredBox` along with the resolved
 * viewport state.
 *
 * @param {readonly string[]} formattedRows
 * @param {{
 *   terminalRows: number;
 *   scrollTop: number;
 *   returnMode: string;
 *   theme: { fg(color: string, text: string): string; bold(text: string): string };
 * }} options
 * @returns {{ lines: string[]; viewport: HelpViewport }}
 */
export function buildHelpDialogLines(formattedRows, options) {
	const { terminalRows, scrollTop, returnMode, theme } = options;
	const viewport = computeHelpViewport(formattedRows.length, terminalRows, scrollTop);
	const visible = formattedRows.slice(viewport.scrollTop, viewport.scrollTop + viewport.bodyCapacity);
	const title = theme.fg("accent", theme.bold("Hotkeys / keybindings"));
	const total = formattedRows.length;
	const start = visible.length > 0 ? viewport.scrollTop + 1 : 0;
	const end = viewport.scrollTop + visible.length;

	if (viewport.layout === "full") {
		return {
			lines: [title, "", ...visible, "", theme.fg("dim", `  press any key to return to ${returnMode}`)],
			viewport,
		};
	}

	if (viewport.layout === "scroll") {
		const topSlot = viewport.hiddenAbove > 0 ? theme.fg("dim", `  ↑ ${viewport.hiddenAbove} more`) : "";
		const bottomSlot = viewport.hiddenBelow > 0 ? theme.fg("dim", `  ↓ ${viewport.hiddenBelow} more`) : "";
		const footer = viewport.overflow
			? theme.fg("dim", `  ↑↓/j/k/PgUp/PgDn scroll (${start}–${end}/${total}) · any other key to return to ${returnMode}`)
			: theme.fg("dim", `  press any key to return to ${returnMode}`);
		return {
			lines: [title, topSlot, ...visible, bottomSlot, footer],
			viewport,
		};
	}

	if (viewport.layout === "compact") {
		const footer = viewport.overflow
			? theme.fg("dim", `  ↑↓/j/k scroll (${start}–${end}/${total}) · any key to return`)
			: theme.fg("dim", `  press any key to return to ${returnMode}`);
		return {
			lines: [title, ...visible, footer],
			viewport,
		};
	}

	return { lines: visible, viewport };
}
