/**
 * Test partition (issue #306). Pure functions only — no I/O, no env reads.
 *
 * The process class is defined by five source-level families (spec D2). This
 * predicate is the single definition; scripts/run-tests.mjs and the
 * consistency guard both consume it.
 */
const PROCESS_FAMILIES = [
	/(?:^|[^a-z])pty-runner\.mjs/,
	/(?:^|[^a-z])job-runner\.mjs/,
	/(?:^|[^a-z])state-coordinator\.mjs/,
	/[a-z0-9-]+-scenario\.ts/,
	/ensure-coordinator-helper\.mjs/,
	/"--test"/,
	/from\s+"\.\.\/src\/ui\/pty-attach/,
];

/** @param {string} source */
export function hasProcessCallSite(source) {
	return PROCESS_FAMILIES.some((re) => re.test(source));
}

/** @param {string} relPath @param {string} source @returns {"process" | "unit"} */
export function classifyTestFile(relPath, source) {
	if (!relPath.endsWith(".test.mjs")) return "unit";
	return hasProcessCallSite(source) ? "process" : "unit";
}

/** @param {string} nodeVersion @returns {boolean} — the flag is treated as Node 21+ (repo ruling, 2026-09-20) */
export function supportsTestConcurrency(nodeVersion) {
	const m = /^v?(\d+)\./.exec(String(nodeVersion ?? ""));
	return m !== null && Number(m[1]) > 20;
}

/**
 * @param {string} nodeVersion
 * @param {string[]} files
 * @returns {{args: string[], warning: string | null}}
 */
export function buildPhaseArgs(nodeVersion, files) {
	if (supportsTestConcurrency(nodeVersion)) {
		return { args: ["--test", "--test-concurrency=1", ...files], warning: null };
	}
	return {
		args: ["--test", ...files],
		warning: "run-tests: Node < 21 has no --test-concurrency; the process phase runs concurrently on this machine (CI is unaffected)",
	};
}

/** @param {{code: number | null}[]} results @returns {number} */
export function aggregatePhaseResults(results) {
	return results.some((r) => r.code !== 0) ? 1 : 0;
}
