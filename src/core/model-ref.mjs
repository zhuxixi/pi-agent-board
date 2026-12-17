/**
 * Pure model reference matcher shared by runtime services and dashboard launch helpers.
 * Kept free of Pi package imports so detached runners and host-native bundles
 * never pull `@earendil-works/pi-coding-agent` into their module graph.
 */

/**
 * Whether a stored model reference resolves to a currently-available model.
 * Same rule as the dashboard launch picker: case-insensitive exact "provider/id".
 * A null/empty reference is trivially available (no constraint), and an
 * empty/unavailable model list must not block launches (the caller cannot judge
 * availability, so the conservative answer is allow — issue #90).
 * @param {string|null|undefined} modelRef
 * @param {Array<{ provider: string, id: string }>|undefined|null} availableModels
 * @returns {boolean}
 */
export function modelRefAvailable(modelRef, availableModels) {
	const ref = String(modelRef ?? "").trim().toLowerCase();
	if (!ref) return true;
	if (!availableModels || availableModels.length === 0) return true;
	return availableModels.some((model) => `${model.provider}/${model.id}`.toLowerCase() === ref);
}
