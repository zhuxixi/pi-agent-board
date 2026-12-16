import { ApiProblem } from "./protocol.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Certificate-to-principal authorization over metadata stored in the API ledger.
 * No session files, prompts, or terminal data are read by this module.
 */
export function createAuthorizer({ store }) {
	if (!store?.getGrant || !store?.putGrant || !store?.listGrants || !store?.deleteGrant) {
		throw new TypeError("An API grant store is required");
	}
	const listeners = new Set();

	function grant({ certificateFingerprint, principalId, workspaceIds, hostAccess = false }) {
		const fingerprint = normalizeFingerprint(certificateFingerprint);
		if (typeof principalId !== "string" || !principalId || principalId.length > 128) {
			throw new TypeError("principalId must be a non-empty bounded string");
		}
		if (!Array.isArray(workspaceIds) || workspaceIds.some((id) => typeof id !== "string" || !id || id.length > 128)) {
			throw new TypeError("workspaceIds must be an array of bounded strings");
		}
		if (typeof hostAccess !== "boolean") {
			throw new TypeError("hostAccess must be a boolean");
		}
		return store.putGrant({
			certificateFingerprint: fingerprint,
			principalId,
			workspaceIds: [...new Set(workspaceIds)].sort(),
			hostAccess,
		});
	}

	function hasHostAccess(certificateFingerprint) {
		const fingerprint = normalizeFingerprint(certificateFingerprint);
		return store.getGrant(fingerprint)?.hostAccess === true;
	}

	function authorize({ certificateFingerprint, workspaceId, sessionId } = {}) {
		// sessionId is part of the transport authorization context. The HTTP layer
		// resolves it to trusted worker metadata and rechecks its workspace here.
		void sessionId;
		const fingerprint = normalizeFingerprint(certificateFingerprint);
		const grant = store.getGrant(fingerprint);
		if (!grant || (workspaceId !== undefined && grant.hostAccess !== true && !grant.workspaceIds.includes(workspaceId))) deny();
		return {
			principalId: grant.principalId,
			certificateFingerprint: fingerprint,
			...(grant.hostAccess === true ? { hostAccess: true } : {}),
		};
	}

	function revoke(fingerprintOrGrant) {
		const selector = typeof fingerprintOrGrant === "string"
			? { certificateFingerprint: fingerprintOrGrant }
			: fingerprintOrGrant ?? {};
		const fingerprint = selector.certificateFingerprint ?? selector.fingerprint;
		const grants = fingerprint !== undefined
			? [store.getGrant(normalizeFingerprint(fingerprint))].filter(Boolean)
			: store.listGrants(selector.principalId === undefined ? {} : { principalId: selector.principalId });
		const revoked = [];
		for (const current of grants) {
			if (selector.principalId !== undefined && current.principalId !== selector.principalId) continue;
			const workspaceId = selector.workspaceId;
			if (workspaceId !== undefined && !current.hostAccess && !current.workspaceIds.includes(workspaceId)) continue;
			let globalRevoke = workspaceId === undefined;
			if (workspaceId === undefined) {
				store.deleteGrant(current.certificateFingerprint);
			} else {
				const workspaceIds = current.workspaceIds.filter((id) => id !== workspaceId);
				if (current.hostAccess) {
					// Narrowing a hostAccess grant drops host-wide visibility and emits a
					// global revocation notice so open host-local streams and sockets close.
					globalRevoke = true;
				}
				if (workspaceIds.length) store.putGrant({ ...current, workspaceIds, hostAccess: false });
				else {
					store.deleteGrant(current.certificateFingerprint);
					globalRevoke = true;
				}
			}
			const notice = {
				certificateFingerprint: current.certificateFingerprint,
				principalId: current.principalId,
				...(!globalRevoke && workspaceId !== undefined && { workspaceId }),
			};
			revoked.push(notice);
			for (const listener of listeners) listener(notice);
		}
		return revoked;
	}

	return {
		grant,
		authorize,
		hasHostAccess,
		workspaceIds(certificateFingerprint) {
			const fingerprint = normalizeFingerprint(certificateFingerprint);
			return store.getGrant(fingerprint)?.workspaceIds ?? [];
		},
		revoke,
		onRevocation(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

function normalizeFingerprint(value) {
	if (typeof value !== "string") throw new ApiProblem(403, "forbidden", "forbidden");
	const normalized = value.replaceAll(":", "").toLowerCase();
	if (!SHA256_RE.test(normalized)) deny();
	return normalized;
}

function deny() {
	throw new ApiProblem(403, "forbidden", "forbidden");
}
