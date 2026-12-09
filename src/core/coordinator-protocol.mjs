/**
 * Protocol version of the View State Coordinator control socket (issue #108).
 *
 * Bumped whenever a coordinator release adds command kinds or changes the
 * envelope contract. A client built against version N refuses to talk to a
 * coordinator reporting < N — a pong WITHOUT the field counts as version 1
 * (the pre-#107 baseline) — and replaces the stale instance with a fresh one
 * (SIGTERM via the coordinator lease pid, then respawn) instead of feeding
 * it commands it cannot understand (`sync_foreground rejected (unknown_kind)`
 * used to strand every foreground state write on extension updates).
 *
 * Version 3 adds mark_holding / clear_holding (issue #145).
 *
 * Version 4 changes the sync_foreground decision contract (issue #320): a
 * projection strictly older than the view's recorded foregroundStamp is
 * rejected as stale_projection. A long-lived version-3 coordinator would keep
 * applying every projection wholesale, so it must be replaced, not served.
 */
export const COORDINATOR_PROTOCOL_VERSION = 4;
