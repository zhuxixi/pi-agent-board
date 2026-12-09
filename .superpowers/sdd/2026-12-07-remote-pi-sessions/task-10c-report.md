# Task 10C — pilot bundle and two-machine validation (#314)

## Implementation and files

- `package.json` adds only `remoteWorkerBundle`, with exact worker dependency and toolchain pins. Local scripts, dependency ranges, extension registration, and the lockfile are unchanged.
- `scripts/build-remote-bundle.mjs` stages a release from the committed Board revision, rejects an existing destination, installs the pinned packages and Node runtime, checks the Board against Pi 1.8.0's actual types, and writes the versioned manifest and explicit Pi launcher. `--stage-only` is a network-free A08 test mode, not an installable release.
- `deploy/pi-agent-board-remote-{api,executor}.service` and `deploy/pi-agent-board-remote-executor.socket` wire the guarded entry points to separate service users, state directories and cgroups. The system instance owns the socket directory; only `pi-board-api` can connect to the mode-0600 socket. `deploy/pi-settings.json` loads the installed Board extension and configures the approved Pi tools.
- `test/remote-bundle.test.mjs` stages and inspects the manifest, units, and extension. It runs both staged entry points with no config and with a JSON fixture shaped like the runbook's worker config. It traces the local entry's imports, rejecting SQLite and worker-only modules while loading the normal local Pi installation.
- `test/remote-hosted-control.real.test.mjs` and `test-support/remote-loopback-provider.mjs` add the opt-in A10 gate against the installed executor and real Pi, with a temporary home, worktree, Board root and activation/host sockets. The fixture holds startup before hosted control opens, issues a deterministic retry, waits for targeted stop and `agent_settled.aborted`, then checks a separate run settles naturally. It never needs live provider credentials.
- `docs/REMOTE_PILOT.md` covers build/replacement, provisioning, one three-writer workspace, A10 and U01–U04, including archive/history, API-only restart, full cgroup shutdown, open-dialog observations, and SSH forwarding.

## RED / GREEN evidence

| Command | Result |
| --- | --- |
| `node --test test/remote-bundle.test.mjs` before the builder existed | RED: `MODULE_NOT_FOUND` for `scripts/build-remote-bundle.mjs`; 1 passed, 1 failed (`.task-10c-red.log`). |
| `node --test test/remote-bundle.test.mjs && npm run typecheck && npm run pack:dry` after the resumed review | GREEN: 2 passed, 0 failed; `tsc --noEmit` exited 0; dry pack reported 370 files (`.task-10c-resumed-green.log`). |
| `node scripts/build-remote-bundle.mjs dist/10c-smoke` during initial implementation | Installed 125 packages, passed `tsc --noEmit` against the worker's Pi pin, pruned development dependencies (`.task-10c-build.log`). The resulting `dist/10c-smoke/bin/pi --version` printed `1.8.0`. This smoke preceded the committed-source archive hardening; the final A08 used the staged builder path. |
| `node --test --test-concurrency=1 test/remote-executor.integration.test.mjs test/remote-hosted-control.integration.test.mjs test/remote-hosted-control.real.test.mjs test/remote-workspace-registry.test.mjs` in the previous run | 41 passed, 0 failed, 1 skipped (A10) (`.task-10c-focused.log`). Existing executor coverage includes wrong socket mode/owner, peer and DB generation mismatch, no listener inheritance, and API restart without replacing the PTY host. No runtime/config/registry source changed in the resumed run. |

The local import gate passed on Node 22.23.4, within the repository's Node 22/24 CI baseline. An exploratory Node 20.20.2 check failed because the already-installed local Pi 1.1.0 imports `node:fs.globSync`; that Pi declares Node >=22.19.0. This slice does not change local Pi or Node compatibility.

### Earlier broad verification (not repeated on resume)

- `npm run verify` exited 1. Typecheck and all 3 perf tests passed. The inherited `AGENT_BOARD_WARM_HOST_TTL_MS=7200000` caused warm-host sweep A8–A11 failures; the stuck test process was terminated. Unit totals were 1,605 passed, 4 failed, 7 skipped. Process totals were 688 passed, 2 failed, 3 skipped: frame-witness quarantine timed out in `startHost`; warm-host pruning expected `stopping` but observed `alive`. No leaked coordinators were reported. Coverage and packaging were not reached by that chain.
- `env -u AGENT_BOARD_WARM_HOST_TTL_MS timeout 300s npm run verify` passed typecheck, the 3 perf tests, and the unit phase (1,609 passed, 0 failed, 7 skipped). The guard exited 124 during the serial process phase, before coverage and packaging. These warm-host and timing results are separate from the subsequent focused green chain.

## Self-review and concerns

- Units take the same `AGENT_BOARD_REMOTE_WORKER_CONFIG` JSON from the documented systemd environment file. The executor uses the existing `piCommand` default and its release-local PATH plus separate `PI_CODING_AGENT_DIR`; no fictional settings were added to the worker loader. The unit does not expose a network socket for the executor. The API is the only production network listener.
- Both database paths and the Board data remain outside the release. `workerId` and the shared generation are checked by the existing handoff and stores. The launcher, environment, unit paths, and runbook agree on the release symlink and durable state roots. No production logic or local extension code was modified.
- U02 explicitly checks the mode/owner and service cgroups, and compares the listener's inode against the runner/Pi's FDs. The host/channel boundary has automated coverage with the production CLIs and a fixture child, but systemd units running under separate production identities have not been exercised on 7700K.
- **Manual A10 and U01–U04: pending on 7700K; not run.** Real-Pi event ordering, dialog cancellation behavior, unit shutdown under the deployment identities, tunnel operation, and capacity are not claimed as verified. A deployment build needs Linux tools, registry access and a target-compatible Node/native PTY toolchain.
