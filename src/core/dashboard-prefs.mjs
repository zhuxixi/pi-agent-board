/** Dashboard-only display and launch preferences; never changes session state. */
import { join } from "node:path";
import { atomicWriteJson, readJson } from "./atomic.mjs";
import { GROUP_ORDER } from "./types.mjs";

const PREFS_FILE = "dashboard-prefs.json";

/**
 * Keep only known section states, in display order, without duplicates.
 * @param {unknown} value
 * @returns {import("./types.mjs").SemanticState[]}
 */
export function normalizeFoldedSections(value) {
	if (!Array.isArray(value)) return [];
	return GROUP_ORDER.filter((state) => value.includes(state));
}

/**
 * Normalize a persisted Start-session target id (`__local__`, `__remote_host__`,
 * or a remote workspace id).
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeLastLaunchTarget(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/** @param {string} root */
function readPrefsObject(root) {
	const raw = readJson(join(root, PREFS_FILE), null);
	return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

/** @param {string} root @returns {import("./types.mjs").SemanticState[]} */
export function readFoldedSections(root) {
	return normalizeFoldedSections(readPrefsObject(root)?.foldedSections);
}

/** @param {string} root @returns {string | null} */
export function readLastLaunchTarget(root) {
	return normalizeLastLaunchTarget(readPrefsObject(root)?.lastLaunchTarget);
}

/**
 * @param {string} root
 * @param {Iterable<import("./types.mjs").SemanticState>} states
 */
export function saveFoldedSections(root, states) {
	const existing = readPrefsObject(root);
	const lastLaunchTarget = normalizeLastLaunchTarget(existing?.lastLaunchTarget);
	atomicWriteJson(join(root, PREFS_FILE), {
		version: 1,
		foldedSections: normalizeFoldedSections([...states]),
		...(lastLaunchTarget ? { lastLaunchTarget } : {}),
	});
}

/**
 * @param {string} root
 * @param {string | null | undefined} target
 */
export function saveLastLaunchTarget(root, target) {
	const existing = readPrefsObject(root);
	const foldedSections = normalizeFoldedSections(existing?.foldedSections);
	const normalized = normalizeLastLaunchTarget(target);
	atomicWriteJson(join(root, PREFS_FILE), {
		version: 1,
		foldedSections,
		...(normalized ? { lastLaunchTarget: normalized } : {}),
	});
}
