# Remote Pi pilot: laptop and 7700K

**Deployment evidence is pending for A10 and U01–U04 on 7700K.** Run A10 before the walkthroughs. Use a disposable repository and synthetic prompts. Save the evidence privately because transcripts, repository paths and session IDs can identify pilot work.

## Build and install on 7700K

Use a clean checkout of the reviewed Board commit, Linux with systemd and cgroup v2, a working `/dev/ptmx`, Git, `tar`, a native build toolchain for `node-pty`, and Node **22.23.4** with npm. Build on the target Linux architecture and libc so the Node binary and native `node-pty` module match the target. The build installs Pi **1.8.0**, checks Board TypeScript against that Pi, and retains the resolved npm lockfile in the release. Record the release manifest and any project toolchain versions (`git --version`, project compiler and test runner versions) alongside the evidence.

```bash
rev=$(git rev-parse HEAD)
release=/opt/pi-agent-board-remote-releases/$rev
node scripts/build-remote-bundle.mjs "dist/remote-$rev"
sudo install -d -m 0755 /opt/pi-agent-board-remote-releases
sudo mkdir "$release" || exit 1
sudo cp -a "dist/remote-$rev/." "$release"
sudo chown -R root:root "$release"
sudo ln -sfnT "$release" /opt/pi-agent-board-remote
bundle=/opt/pi-agent-board-remote
cat "$bundle/manifest.json"
"$bundle/bin/node" --version
"$bundle/bin/pi" --version
```

For a release replacement, first use the full shutdown in U02. Install the new release in its own directory, repoint the symlink and reinstall the reviewed units if changed. Keep both `/var/lib/pi-board-*` trees and the worker configuration. Start the socket, executor and API in that order. Take paired backups with the services stopped before replacing a bundle. `generation` identifies the paired stores. Keep it stable across ordinary release swaps and API restarts. The two stores and the handoff must agree on generation, and the handoff also checks `workerId`. A mismatch blocks startup. Restore a coherent pair with its matching configuration. Do not edit one SQLite generation to force a startup.

## Provision identities, workspaces and credentials

Run the following once as an operator. The executor owns the checkout, Pi config, Board state and execution DB. The API owns its separate DB and server TLS identity. The release is root-owned. Use a short Board-root path because Linux Unix socket paths are length limited.

```bash
sudo useradd --system --user-group --home-dir /var/lib/pi-board-api --shell /usr/sbin/nologin pi-board-api
sudo useradd --system --user-group --home-dir /var/lib/pi-board-executor --shell /usr/sbin/nologin pi-board-executor
sudo install -d -m 0700 -o pi-board-api -g pi-board-api /var/lib/pi-board-api /var/lib/pi-board-api/tls
sudo install -d -m 0700 -o pi-board-executor -g pi-board-executor \
  /var/lib/pi-board-executor /var/lib/pi-board-executor/pi /var/lib/pi-board-executor/repo
sudo -u pi-board-executor git -C /var/lib/pi-board-executor/repo init -b main
sudo -u pi-board-executor git -C /var/lib/pi-board-executor/repo \
  -c user.name=Pilot -c user.email=pilot@example.invalid commit --allow-empty -m 'Pilot base'
sudo install -m 0600 -o pi-board-executor -g pi-board-executor \
  "$bundle/deploy/pi-settings.json" /var/lib/pi-board-executor/pi/settings.json
```

Have the pilot CA issue a server identity with `serverAuth` and a DNS SAN matching the API name, and a separate laptop identity with `clientAuth`. Keep the CA signing key off both hosts. Securely transfer the CA chain, server certificate and server key for installation under `/var/lib/pi-board-api/tls/{ca.pem,server.pem,server.key}` with `pi-board-api:pi-board-api` ownership and `0600` mode. On the laptop, install the CA chain and client certificate/key at `~/.config/pi-board-pilot/{ca.pem,client.pem,client.key}` in a `0700` directory with `0600` files. Pass the **public** client certificate or its SHA-256 fingerprint to the worker operator out of band. Multiple fingerprints can share a principal during rotation. Remove the old grant and reload the configuration by restarting the API after verifying the new certificate. Do not paste private keys into `worker.env` or terminal transcripts.

The field consumed by both guarded CLIs is `AGENT_BOARD_REMOTE_WORKER_CONFIG`: a single JSON value in a systemd `EnvironmentFile`. On 7700K use `jq` to generate it (`client-public.pem` is the public laptop cert). Bind to a specific private-network address for direct U01–U03 or use the loopback profile for a tunnel-only deployment. Limit the direct listener to the pilot network with the host firewall.

```bash
fingerprint=$(openssl x509 -in client-public.pem -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':')
read -r -p 'Worker private IP (or 127.0.0.1 for tunnel-only): ' listen_ip
sudo install -d -m 0750 /etc/pi-agent-board-remote
{
  printf "AGENT_BOARD_REMOTE_WORKER_CONFIG='"
  jq -cn --arg host "$listen_ip" --arg fp "$fingerprint" '{
    generation:"pilot-1", workerId:"7700k-pilot",
    boardRoot:"/var/lib/pi-board-executor/board",
    apiDatabasePath:"/var/lib/pi-board-api/api.sqlite",
    executorDatabasePath:"/var/lib/pi-board-executor/executor.sqlite",
    api:{host:$host,port:8443}, executorSocketPath:"/run/pi-agent-board-remote/executor.sock",
    tls:{caPath:"/var/lib/pi-board-api/tls/ca.pem",certPath:"/var/lib/pi-board-api/tls/server.pem",keyPath:"/var/lib/pi-board-api/tls/server.key"},
    workspaces:[{id:"pilot",baseCheckout:"/var/lib/pi-board-executor/repo",defaultBranch:"main",maxWriters:3}],
    grants:[{certificateFingerprint:$fp,principalId:"laptop-pilot",workspaceIds:["pilot"]}]
  }' | tr -d '\n'
  printf "'\n"
} | sudo install -m 0600 /dev/stdin /etc/pi-agent-board-remote/worker.env
```

Pi uses `PI_CODING_AGENT_DIR=/var/lib/pi-board-executor/pi` from the executor unit. Its `settings.json` loads the installed Board extension and selects `read`, `bash`, `edit`, and `write`. For U01 and U03, add the Pi pin's `examples/extensions/question.ts` to `extensions` in that settings file after reviewing it. Its path is `/opt/pi-agent-board-remote/node_modules/@earendil-works/pi-coding-agent/examples/extensions/question.ts`. Pi and the approved tools run as the executor identity. Worktrees separate writes during the walkthrough without imposing OS-level containment between sessions. Use a trusted base checkout and approved tool configuration. Set the pilot provider/model in Pi settings and provision its auth separately in the executor's private Pi config (for example, run `pi /login` as that identity with the executor unit's `HOME`, `PATH` and `PI_CODING_AGENT_DIR`). Verify the selected model supports tool calls. A10 uses its own temporary Pi config and loopback model.

One workspace allows three concurrent writers. Each successful Create reserves and provisions a fresh Git worktree under `board/remote-worktrees/pilot/<sessionId>` from `main`. Start three sessions through the Board and record their resulting paths. The operator does not register three paths or precreate the worktrees.

```bash
sudo install -m 0644 "$bundle"/deploy/pi-agent-board-remote-* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start pi-agent-board-remote-executor.socket
sudo systemctl start pi-agent-board-remote-executor.service
sudo systemctl start pi-agent-board-remote-api.service
sudo journalctl -u pi-agent-board-remote-api -u pi-agent-board-remote-executor -n 30 --no-pager
```

## A10 — real Pi gate (pending)

From the matching checkout on 7700K with the release installed, run as an unprivileged user with `systemd-socket-activate`, Git and PTY access. Leave any live pilot state untouched. The gate uses its own temporary repo, Board root, Pi configuration, executor socket and loopback model. It holds Pi at a `session_start` checkpoint before the Board opens hosted control, expects zero prompts there, and checks real Pi retry, targeted abort and natural settlement. Save the TAP output and versions. An enabled failure blocks the manual walkthroughs.

```bash
PI_BOARD_REMOTE_REAL_PI=1 PI_BOARD_REMOTE_BUNDLE_DIR=/opt/pi-agent-board-remote \
  node --test --test-concurrency=1 test/remote-hosted-control.real.test.mjs
```

## Laptop setup

Use the corresponding Board checkout as a Pi extension. With the following environment loaded, run `pi -e /path/to/board/src/index.ts`, then `/agent-board`. Replace `board-pilot.example.net` with the chosen server SAN. `api` is an evidence helper for the same certificate-scoped API used by the Board. Keep the same request ID if retrying a specific mutation after a lost response and look up its receipt before issuing anything new.

```bash
pilot_creds="$HOME/.config/pi-board-pilot"
export AGENT_BOARD_REMOTE_URL=https://board-pilot.example.net:8443
export AGENT_BOARD_REMOTE_CA_FILE="$pilot_creds/ca.pem"
export AGENT_BOARD_REMOTE_CERT_FILE="$pilot_creds/client.pem"
export AGENT_BOARD_REMOTE_KEY_FILE="$pilot_creds/client.key"
api() {
  local route=$1
  shift
  curl --fail-with-body -sS --cacert "$AGENT_BOARD_REMOTE_CA_FILE" \
    --cert "$AGENT_BOARD_REMOTE_CERT_FILE" --key "$AGENT_BOARD_REMOTE_KEY_FILE" \
    "$@" "$AGENT_BOARD_REMOTE_URL/v1/$route"
}
api workspaces | jq .
```

To start remotely, press `i`, enter a prompt, and press Enter to open the launch dialog. Use Down to reach the workspace field and Enter to open its picker, then choose `pilot`. Set the action to **Start in background**, return to the prompt field and press Enter to launch. The workspace selection determines remote dispatch. In the list, use `→` to Attach, `Ctrl+\` to detach, `Space` then `r` to reply, `Ctrl+s` for a targeted Stop, and `x`, `y` to request archive. Capture the session ID via `api workspaces/pilot/sessions`. Use this command to record the host ID and observed runs for any session:

```bash
api "sessions/$sid" | jq '{session, cursor, host: .snapshot.queue.hostInstanceId,
  runs: [.snapshot.queue.entries[]? | {kind, runId, state, code}],
  settlements: [.snapshot.queue.observations[]? | select(.kind=="agent_settled") | {hostInstanceId, runId, aborted:.payload.aborted}]}'
```

## U01 — lifecycle from the laptop (pending)

1. List `pilot` with the API and in the launch picker. Start three sessions in the workspace. In the target session prompt, ask Pi to call the `question` tool to ask “Choose red or blue?” with those two options. Attach to the target, select **blue** in place and verify the tool result and subsequent output. Record the other two session IDs as well.
2. Detach, verify the target remains in the workspace, and use Reply to start another turn with `Run bash: echo u01-start; sleep 45; echo u01-end`. Attach and wait for `u01-start`, then disconnect the laptop network briefly. Restore it while the turn is still active and verify the Attach view reconnects or reopen it from the workspace list. Compare host/run IDs across the drop. Detach again.
3. While that turn is active, queue `Run bash: echo u01-follow-up; sleep 60` through Reply. Observe a queued receipt, wait for the new run to start, and press `Ctrl+s` while it is active. Match the Stop and `agent_settled.aborted` evidence to the follow-up run. Wait for settlement before archiving.
4. Archive the target, then fetch the archived catalog and saved history. Wait for the archived state before launching a second session in `pilot`. Its fresh session ID and worktree prove the writer slot was released. Keep the other two sessions registered through this step.

```bash
api 'sessions?includeArchived=true' | jq --arg sid "$sid" '.sessions[] | select(.sessionId==$sid)'
api "sessions/$sid/transcript" | jq .
```

## U02 — process boundary and restart (pending)

On 7700K, run these commands while a laptop-started `sleep 90` tool turn is active. Substitute the recorded session ID. Compare `/proc` socket targets by inode because descriptor numbers can be reused. Inspect the coordinator too if one is active.

```bash
api_unit=pi-agent-board-remote-api.service
exec_unit=pi-agent-board-remote-executor.service
sock_unit=pi-agent-board-remote-executor.socket
sock=/run/pi-agent-board-remote/executor.sock
sudo stat -c '%U:%G %a %n' "$sock"
test "$(sudo stat -c '%U:%G %a' "$sock")" = 'pi-board-api:pi-board-api 600' || exit 1
exec_pid=$(systemctl show -p MainPID --value "$exec_unit")
listener=$(sudo readlink "/proc/$exec_pid/fd/3")
sudo readlink "/proc/$exec_pid/fd/3"
sudo -u pi-board-executor test ! -w "$sock" || exit 1
api_cg=$(systemctl show -p ControlGroup --value "$api_unit")
exec_cg=$(systemctl show -p ControlGroup --value "$exec_unit")
test -n "$api_cg" && test -n "$exec_cg" && test "$api_cg" != "$exec_cg" || exit 1
board=/var/lib/pi-board-executor/board
read -r -p 'Active pilot session ID: ' sid
sudo jq '{instanceId, runnerPid, childPid}' "$board/views/$sid/host.json"
for pid in $(sudo jq -r '.runnerPid,.childPid' "$board/views/$sid/host.json"); do
  sudo cat "/proc/$pid/cgroup"
  sudo grep -Fx "0::$exec_cg" "/proc/$pid/cgroup" || exit 1
  if sudo ls -l "/proc/$pid/fd" | grep -F -- " -> $listener"; then
    echo "FAIL: inherited executor listener in PID $pid" >&2
    exit 1
  fi
done
sudo find "$board/remote-control" -type s -ls
sudo systemctl restart "$api_unit"
test "$(systemctl show -p MainPID --value "$exec_unit")" = "$exec_pid"
```

Expect `pi-board-api:pi-board-api 600`, no inherited inode, and executor-owned per-host control sockets. The API and executor have different `ControlGroup` values. Reattach after the API restart and verify the same host and run IDs, output and eventual settlement. Both `pi-agent-board-remote-api.service` and `pi-agent-board-remote-executor.service` configure `Restart=on-failure`: if the executor crashes or disconnects during a recovery pass and leaves admission in `outcome_unknown`, the API stops admitting new writes, drains in-flight `503 outcome_unknown` responses, and exits with status `1` so systemd starts a replacement API that reconciles cleanly on startup once the executor is back. Planned full shutdowns via `systemctl stop` send `SIGTERM` (exit `0`) and do not trigger automatic restarts. For the full shutdown, start a separate turn and capture the executor cgroup before stopping anything.

```bash
cg=$(systemctl show -p ControlGroup --value "$exec_unit")
test -n "$cg" && test "$cg" != / || exit 1
sudo systemd-cgls "$cg"
sudo systemctl stop "$api_unit"
sudo systemctl stop "$sock_unit"
sudo systemctl stop "$exec_unit"
for unit in "$api_unit" "$sock_unit" "$exec_unit"; do
  test "$(systemctl show -p ActiveState --value "$unit")" = inactive || exit 1
done
events="/sys/fs/cgroup$cg/cgroup.events"
if sudo test -e "$events"; then
  sudo cat "$events"
  sudo grep -qx 'populated 0' "$events" || exit 1
else
  sudo test ! -d "/sys/fs/cgroup$cg" || exit 1
  printf 'Executor cgroup removed: %s\n' "$cg"
fi
sudo systemctl start "$sock_unit"
sudo systemctl start "$exec_unit"
sudo systemctl start "$api_unit"
```

Verify the old run reports interrupted and its saved transcript remains readable. No turn should dispatch on its own. From the laptop, explicitly resume the same session once recovery permits it. The Board API provides the resume flag; send it via the helper to capture the receipt and new run ID.

```bash
generation=$(api workspaces | jq -er .generation)
request_id=$(uuidgen)
api "sessions/$sid/follow-ups" -H "Board-Worker-Generation: $generation" \
  -H "Idempotency-Key: $request_id" -H 'Content-Type: application/json' \
  --data '{"prompt":"Resume the pilot and report the previous context.","resumeInterrupted":true}' | jq .
```

## U03 — stop with a tool dialog open (pending)

Start a new turn asking for the `question` tool to display a choice. Attach and leave it unanswered. Record the pending prompt and `Needs answer` projection from the list. Detach without answering and use `Ctrl+s` for that run. Inspect its stop receipt, `agent_settled` for the same IDs, and whether the dialog closed. If stop only acknowledges, or the dialog still needs input, record the actual behavior and keep dialog stop support pending for a scope decision. Record any eventual action used to clear the dialog separately from Stop evidence.

## U04 — three concurrent worktrees and an SSH tunnel (pending)

Archive previous pilot sessions to free the writer slots. Launch three prompts in `pilot` in quick succession. Use distinct values `u04-a`, `u04-b`, `u04-c` in this prompt: “Run bash in the current checkout: `printf '%s\n' 'u04-a' > pilot-marker; pwd; sleep 90; cat pilot-marker`. Stay in this worktree.” Capture all three sessions and their active host/run IDs while the sleeps overlap. On 7700K, compare marker files and Git status against the session IDs, and confirm the base checkout has no marker.

```bash
sudo -u pi-board-executor git -C /var/lib/pi-board-executor/repo worktree list
read -r -a ids -p 'Enter the three recorded session IDs separated by spaces: '
test "${#ids[@]}" = 3
for id in "${ids[@]}"; do
  wt="/var/lib/pi-board-executor/board/remote-worktrees/pilot/$id"
  sudo -u pi-board-executor git -C "$wt" status --short
  sudo cat "$wt/pilot-marker"
done
sudo test ! -e /var/lib/pi-board-executor/repo/pilot-marker
```

For the tunnel session, free a slot by archiving a completed session. On the laptop start the forward in a dedicated terminal. Use the API's configured bind address as `<worker-bind-IP>` (`127.0.0.1` for tunnel-only). Use the worker SSH login separately from the service identities.

```bash
read -r -p 'API bind address on 7700K: ' worker_bind_ip
ssh -N -o ExitOnForwardFailure=yes -L "127.0.0.1:18443:$worker_bind_ip:8443" operator@7700k
```

Use the same certificate SAN as the URL host and temporarily map that host to `127.0.0.1` on the laptop (for example, a temporary `/etc/hosts` entry for the dedicated pilot name). Keep certificate and hostname verification enabled. In the laptop environment export `AGENT_BOARD_REMOTE_URL=https://board-pilot.example.net:18443`; verify `api workspaces`, then launch Pi with that environment. Perform Create → Attach → answer → detach and reattach → follow-up → targeted Stop → settle → archive → transcript through the tunnel. Record the same IDs and outcomes as direct access, then close the forward and remove the temporary name mapping.

## Evidence to record

| Check | 7700K result | Required evidence |
| --- | --- | --- |
| A10 | Pending | TAP, Board revision, Node/Pi versions, node-pty backend/version, session/host/run IDs |
| U01 | Pending | Workspace/checkout IDs, answer output, reconnect IDs, follow-up and aborted settlement, archive/history, second session |
| U02 | Pending | Unit identities/cgroups, mode/owner and listener inode, before/after IDs, empty/removed cgroup, interrupted history and explicit resume |
| U03 | Pending | Tool/version, prompt, receipt, actual dialog and settlement behavior |
| U04 | Pending | Three overlapping runs, per-worktree marker evidence, tunneled end-to-end session, observed capacity |

For each run record timestamp, worker and laptop Board revisions, worker Node/Pi and project toolchain versions, worker OS/architecture, and the observed PTY backend. To confirm node-pty on the worker, record Pi's TTY (`ps -o pid,tty,args -p <childPid>`) and the native `pty.node` mapping (`sudo grep '/node-pty/.*\.node' /proc/<runnerPid>/maps`). Capture CPU, RSS and attach responsiveness during the three-session overlap (`systemd-cgtop` or `systemctl show -p CPUUsageNSec -p MemoryCurrent pi-agent-board-remote-executor.service`). Note load, any provider throttling, timeout or reconnect, and the number of concurrent writers actually observed.
