# Host-Unified Remote Pi Deployment Guide

This guide deploys `@zhuxixi/pi-agent-board` in `mode: "host-unified"` on a Linux workstation so that:

- Opening `/agent-board` directly on the workstation (pure local mode, without `AGENT_BOARD_REMOTE_URL`) displays and controls **all** sessions — both locally started sessions and remotely created sessions.
- A laptop connected over LAN or a double-loopback SSH relay tunnel sees and controls all workstation sessions with live SSE updates, cold-session PTY wake on attach, bidirectional Reply/Stop/Archive, direct-`cwd` remote host launches under `$HOME` / `allowedRoots`, and optional worktree launches for registered `workspaces`.
- The workstation reuses its native Node runtime, native `pi` CLI, and `~/.pi/agent` settings/models/extensions — no second Pi configuration or pinned older Pi version is required.

For the multi-tenant isolated deployment model (separate `pi-board-executor` user and pinned Node/Pi bundle), see [REMOTE_PILOT.md](REMOTE_PILOT.md).

## Security model and permission baseline

`host-unified` preserves a **hybrid dual-account privilege boundary**:

- `pi-agent-board-remote-api.service` runs as unprivileged system user `pi-board-api`. It exclusively owns the TLS private key and `api.sqlite`, binds only to `127.0.0.1:8443`, enforces TLS 1.3 mTLS and per-device SHA-256 certificate fingerprints, and **never** reads `/home/<user>` (even when `/home/<user>` is `0750`).
- `pi-agent-board-remote-executor.service` runs as your workstation login user (`<user>`). It inherits systemd's `0600` activation listener (`O_CLOEXEC`) on FD 3, manages `~/.pi/agent/agent-board` via native `createService()`, validates `allowedRoots` and Git repositories on the executor side, and never reads the TLS private key or `api.sqlite`.
- `systemd` reads `/etc/pi-agent-board-remote/worker.env` (`0600 root:root`) as root before dropping privileges to each unit's configured user, and `remote-executor.mjs` strips `AGENT_BOARD_REMOTE_WORKER_CONFIG` from `process.env` before spawning any Pi runner.

| Path | Owner | Mode | Purpose |
| --- | --- | --- | --- |
| `/opt/pi-agent-board-remote` (symlink -> release dir) | `root:root` | `0755` (`bin/node` `0755`) | Host-native bundle (`src/`, `runner/`, `deploy/`, `bin/node`, `ws`, `node-pty`, `@xterm/headless`) |
| `/etc/pi-agent-board-remote/` | `root:root` | `0750` | Config directory |
| `/etc/pi-agent-board-remote/worker.env` | `root:root` | `0600` | Single-line `AGENT_BOARD_REMOTE_WORKER_CONFIG` JSON |
| `/var/lib/pi-board-api/` and `tls/` | `pi-board-api:pi-board-api` | `0700` (files `0600`) | `api.sqlite`, CA chain, server cert and server private key |
| `/run/pi-agent-board-remote/executor.sock` | `pi-board-api:pi-board-api` | `0600` (dir `0755`) | systemd-activated API-to-executor Unix listener |
| `~/.local/state/pi-agent-board-remote/` | `<user>:<user>` | `0700` | `executor.sqlite` (SSE event log and idempotent `host_operations`) |
| `~/.pi/agent/agent-board/` | `<user>:<user>` | `0700` | Single source of truth shared with native local `/agent-board` |

## 1. Build and install the host-native bundle

Run on the Linux workstation from a clean Git checkout using your workstation's Node (`>=22`, e.g. `v24.x`). `--host-native` dereferences and copies `process.execPath` to `bin/node` (`0755`), installs only the three runtime packages (`ws`, `node-pty`, `@xterm/headless`) against that exact Node ABI, and skips installing a pinned second copy of Pi.

```bash
rev=$(git rev-parse HEAD)
release=/opt/pi-agent-board-remote-releases/$rev-host-native
node scripts/build-remote-bundle.mjs --host-native "dist/remote-host-native-$rev"

sudo install -d -m 0755 /opt/pi-agent-board-remote-releases
sudo mkdir "$release" || exit 1
sudo cp -a "dist/remote-host-native-$rev/." "$release"
sudo chown -R root:root "$release"
sudo chmod -R a+rX "$release"
sudo chmod 0755 "$release/bin/node"
sudo ln -sfnT "$release" /opt/pi-agent-board-remote

# Verify manifest and standalone Node execution as root/unprivileged user.
cat /opt/pi-agent-board-remote/manifest.json
/opt/pi-agent-board-remote/bin/node --version
```

Confirm `manifest.json` reports `"mode": "host-native"`, `"pi": null`, and your workstation's actual `nodeVersion`.

## 2. Provision the API user and mTLS certificates

Create the dedicated `pi-board-api` system account (do **not** create `pi-board-executor` for host-unified mode) and generate a private CA, a server certificate with loopback SANs (`IP:127.0.0.1,DNS:localhost`), and one unique client certificate per remote device. Keep the CA private key (`ca.key`) offline or outside both runtime directories.

```bash
sudo useradd --system --user-group --home-dir /var/lib/pi-board-api --shell /usr/sbin/nologin pi-board-api
sudo install -d -m 0700 -o pi-board-api -g pi-board-api /var/lib/pi-board-api /var/lib/pi-board-api/tls
install -d -m 0700 "$HOME/.local/state/pi-agent-board-remote"

# Generate CA + server + first laptop certificate in a temporary 0700 directory.
cert_work=$(mktemp -d)
chmod 0700 "$cert_work"

openssl req -x509 -newkey ed25519 -nodes -days 3650 \
  -subj "/CN=pi-agent-board-ca" \
  -keyout "$cert_work/ca.key" -out "$cert_work/ca.pem"

cat > "$cert_work/server.ext" <<'EOF'
basicConstraints=CA:FALSE
keyUsage=digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:127.0.0.1,DNS:localhost
EOF

openssl req -newkey ed25519 -nodes -subj "/CN=127.0.0.1" \
  -keyout "$cert_work/server.key" -out "$cert_work/server.csr"
openssl x509 -req -in "$cert_work/server.csr" \
  -CA "$cert_work/ca.pem" -CAkey "$cert_work/ca.key" -CAcreateserial \
  -days 825 -extfile "$cert_work/server.ext" -out "$cert_work/server.pem"

cat > "$cert_work/client.ext" <<'EOF'
basicConstraints=CA:FALSE
keyUsage=digitalSignature
extendedKeyUsage=clientAuth
EOF

openssl req -newkey ed25519 -nodes -subj "/CN=laptop-primary" \
  -keyout "$cert_work/laptop.key" -out "$cert_work/laptop.csr"
openssl x509 -req -in "$cert_work/laptop.csr" \
  -CA "$cert_work/ca.pem" -CAkey "$cert_work/ca.key" -CAcreateserial \
  -days 825 -extfile "$cert_work/client.ext" -out "$cert_work/laptop.pem"

# Install server credentials for pi-board-api.
sudo install -m 0600 -o pi-board-api -g pi-board-api "$cert_work/ca.pem" /var/lib/pi-board-api/tls/ca.pem
sudo install -m 0600 -o pi-board-api -g pi-board-api "$cert_work/server.pem" /var/lib/pi-board-api/tls/server.pem
sudo install -m 0600 -o pi-board-api -g pi-board-api "$cert_work/server.key" /var/lib/pi-board-api/tls/server.key

# Record the laptop certificate SHA-256 fingerprint for grants[].
openssl x509 -in "$cert_work/laptop.pem" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':' | tr '[:upper:]' '[:lower:]'
```

Transfer `ca.pem`, `laptop.pem`, and `laptop.key` securely to the laptop (`~/.config/pi-board-remote/`, directory `0700`, files `0600`), move `ca.key` to offline storage, and delete `$cert_work`.

### Revoking a device certificate

Each device gets its own entry in `grants[]`. To revoke a lost or retired laptop:

1. Remove its entry from `grants[]` in `/etc/pi-agent-board-remote/worker.env`.
2. Restart only the API unit: `sudo systemctl restart pi-agent-board-remote-api.service`.

On startup, `remote-api` synchronizes `api.sqlite` against `worker.env`, revoking any removed fingerprint immediately without restarting running Pi sessions.

## 3. Configure `worker.env` and install systemd units

Back up your existing native Board state once before enabling the service:

```bash
cp -a "$HOME/.pi/agent/agent-board" "$HOME/.pi/agent/agent-board.backup.$(date +%Y%m%d-%H%M%S)"
```

Write `/etc/pi-agent-board-remote/worker.env` (`0600 root:root`). Adjust `workerId`, `workspaces`, `allowedRoots`, `piCommand`, and `grants`:

```bash
laptop_fp="<64-hex-sha256-fingerprint>"
host_user="$(id -un)"
host_home="$HOME"
host_pi="$(command -v pi)"

sudo install -d -m 0750 -o root -g root /etc/pi-agent-board-remote
{
  printf "AGENT_BOARD_REMOTE_WORKER_CONFIG='"
  jq -cn \
    --arg gen "host-unified-1" \
    --arg worker "$(hostname -s)" \
    --arg board "$host_home/.pi/agent/agent-board" \
    --arg execdb "$host_home/.local/state/pi-agent-board-remote/executor.sqlite" \
    --arg pi "$host_pi" \
    --arg repo "$host_home/git-repo/github/pi-agent-board" \
    --arg root1 "$host_home/git-repo" \
    --arg root2 "$host_home/workspace" \
    --arg fp "$laptop_fp" '{
      mode: "host-unified",
      generation: $gen,
      workerId: $worker,
      boardRoot: $board,
      apiDatabasePath: "/var/lib/pi-board-api/api.sqlite",
      executorDatabasePath: $execdb,
      executorSocketPath: "/run/pi-agent-board-remote/executor.sock",
      piCommand: $pi,
      maxWritersLimit: 16,
      allowedRoots: [$root1, $root2],
      api: { host: "127.0.0.1", port: 8443 },
      tls: {
        caPath: "/var/lib/pi-board-api/tls/ca.pem",
        certPath: "/var/lib/pi-board-api/tls/server.pem",
        keyPath: "/var/lib/pi-board-api/tls/server.key"
      },
      workspaces: [
        { id: "pi-agent-board", displayName: "pi-agent-board", baseCheckout: $repo, defaultBranch: "main", maxWriters: 8 }
      ],
      grants: [
        { certificateFingerprint: $fp, principalId: "laptop-primary", workspaceIds: ["pi-agent-board"], hostAccess: true }
      ]
    }' | tr -d '\n'
  printf "'\n"
} | sudo install -m 0600 -o root -g root /dev/stdin /etc/pi-agent-board-remote/worker.env
```

Install the socket unit, API unit, and rendered host-unified executor unit (installed as `pi-agent-board-remote-executor.service` so `pi-agent-board-remote-executor.socket` activates it):

```bash
bundle=/opt/pi-agent-board-remote
host_user="$(id -un)"
host_group="$(id -gn)"
host_home="$HOME"
host_path="$(dirname "$(command -v pi)"):$(dirname "$(command -v node)")"

sudo install -m 0644 "$bundle/deploy/pi-agent-board-remote-executor.socket" /etc/systemd/system/
sudo install -m 0644 "$bundle/deploy/pi-agent-board-remote-api.service" /etc/systemd/system/

sed \
  -e "s|__HOST_USER__|$host_user|g" \
  -e "s|__HOST_GROUP__|$host_group|g" \
  -e "s|__HOST_HOME__|$host_home|g" \
  -e "s|__HOST_PATH__|$host_path|g" \
  "$bundle/deploy/pi-agent-board-remote-executor-host-unified.service.template" \
  | sudo install -m 0644 /dev/stdin /etc/systemd/system/pi-agent-board-remote-executor.service

sudo systemctl daemon-reload
sudo systemctl enable --now pi-agent-board-remote-executor.socket
sudo systemctl start pi-agent-board-remote-executor.service
sudo systemctl enable --now pi-agent-board-remote-api.service

# Verify socket ownership/mode and loopback-only binding.
sudo stat -c '%U:%G %a %n' /run/pi-agent-board-remote/executor.sock
ss -tlnp | grep 8443
```

Expected output:
- `/run/pi-agent-board-remote/executor.sock` is owned by `pi-board-api:pi-board-api` with mode `600`.
- `ss -tlnp` shows only `127.0.0.1:8443` (never `0.0.0.0:8443` or `[::]:8443`).

### Host environment and provider keys (systemd drop-in)

`systemd` does not source interactive shell startup files (`~/.zshrc`, `~/.bashrc`, `~/.zshrc.d/*`). Without explicit environment wiring, remotely launched Pi sessions can miss provider API keys or workstation performance flags.

1. **Keep LLM provider API keys in `~/.pi/agent/auth.json` (`0600`)** rather than relying solely on shell exports, so both interactive terminals and systemd-launched Pi runners see the exact same providers.
2. **Add a persistent systemd drop-in** (not overwritten by future unit upgrades) for workstation tuning and any extension-only keys kept in a `0600` file owned by your login user:
   ```ini
   # /etc/systemd/system/pi-agent-board-remote-executor.service.d/10-host-env.conf
   [Service]
   Environment=FFF_ENABLE_HOME_SCAN=0
   Environment=AGENT_BOARD_WARM_HOST_TTL_MS=2700000
   Environment=AGENT_BOARD_MAX_WARM_HOSTS=50
   # Optional 0600 file for non-auth.json extension/tool API keys:
   EnvironmentFile=-/home/<user>/.config/pi-agent-board-remote/executor-keys.env
   ```
   - `FFF_ENABLE_HOME_SCAN=0` avoids scanning all of `$HOME` when cold-starting Pi sessions whose `cwd` is `$HOME`.
   - `AGENT_BOARD_WARM_HOST_TTL_MS` (default 10 min) and `AGENT_BOARD_MAX_WARM_HOSTS` keep frequently attached sessions warm longer, avoiding repeated cold starts over remote links.
   - Apply with `sudo systemctl daemon-reload && sudo systemctl restart pi-agent-board-remote-executor.service`.

## 4. Double-loopback SSH relay tunnel

To reach the workstation from outside the LAN without opening any public HTTPS port on either the workstation or the relay host:

1. Generate a **dedicated** Ed25519 tunnel key on the workstation (never reuse your interactive login key):
   ```bash
   install -d -m 0700 "$HOME/.config/pi-board-tunnel"
   ssh-keygen -t ed25519 -N "" -C "pi-board-tunnel" -f "$HOME/.config/pi-board-tunnel/id_ed25519"
   ```
2. On the relay host, add the workstation's public key to `~/.ssh/authorized_keys` with strict reverse-listen restriction (and add a separate laptop tunnel key with `permitopen` only):
   ```text
   # Workstation key (reverse tunnel -R only, OpenSSH >= 7.8; locks out shell and -L):
   restrict,port-forwarding,command="/bin/false",permitlisten="127.0.0.1:18443",permitopen="none" ssh-ed25519 AAAA... pi-board-workstation-tunnel
   # Laptop key (local forward -L only; locks out shell and -R):
   restrict,port-forwarding,command="/bin/false",permitopen="127.0.0.1:18443",permitlisten="none" ssh-ed25519 AAAA... pi-board-laptop-tunnel
   ```
   > Security hardening note: verify the relay host's `/etc/ssh/sshd_config` keeps `GatewayPorts no` (so `-R 127.0.0.1:18443:...` binds strictly to loopback) and evaluate disabling `PasswordAuthentication` on the relay host in favor of key-only authentication.
3. Seed the relay host key in `~/.ssh/known_hosts` once so `StrictHostKeyChecking=yes` succeeds:
   ```bash
   ssh -o BatchMode=yes -i "$HOME/.config/pi-board-tunnel/id_ed25519" -o StrictHostKeyChecking=accept-new relay-user@relay-host true || true
   ```
4. Render and enable `deploy/pi-agent-board-remote-tunnel.service.template`:
   ```bash
   sed \
     -e "s|__TUNNEL_USER__|$(id -un)|g" \
     -e "s|__TUNNEL_GROUP__|$(id -gn)|g" \
     -e "s|__TUNNEL_IDENTITY_FILE__|$HOME/.config/pi-board-tunnel/id_ed25519|g" \
     -e "s|__RELAY_USER__|relay-user|g" \
     -e "s|__RELAY_HOST__|relay-host|g" \
     -e "s|__RELAY_PORT__|18443|g" \
     -e "s|__LOCAL_API_PORT__|8443|g" \
     /opt/pi-agent-board-remote/deploy/pi-agent-board-remote-tunnel.service.template \
     | sudo install -m 0644 /dev/stdin /etc/systemd/system/pi-agent-board-remote-tunnel.service

   sudo systemctl daemon-reload
   sudo systemctl enable --now pi-agent-board-remote-tunnel.service
   ```
5. On the relay host, confirm `ss -tlnp | grep 18443` binds exclusively to `127.0.0.1:18443`.

## 5. Laptop setup

Open the laptop-side local forward (using a dedicated laptop tunnel key restricted to `permitopen="127.0.0.1:18443"`):

```bash
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:8443:127.0.0.1:18443 relay-user@relay-host
```

Export the client mTLS environment variables before starting Pi on the laptop:

```bash
creds="$HOME/.config/pi-board-remote"
export AGENT_BOARD_REMOTE_URL=https://127.0.0.1:8443
export AGENT_BOARD_REMOTE_CA_FILE="$creds/ca.pem"
export AGENT_BOARD_REMOTE_CERT_FILE="$creds/laptop.pem"
export AGENT_BOARD_REMOTE_KEY_FILE="$creds/laptop.key"
# Optional short host tag displayed on remote groups and attach banners (defaults to workerId):
export AGENT_BOARD_REMOTE_LABEL="7700K"

# Smoke check before launching /agent-board:
curl --fail-with-body -sS --cacert "$AGENT_BOARD_REMOTE_CA_FILE" \
  --cert "$AGENT_BOARD_REMOTE_CERT_FILE" --key "$AGENT_BOARD_REMOTE_KEY_FILE" \
  "$AGENT_BOARD_REMOTE_URL/v1/workspaces" | jq .
```

In the laptop's `/agent-board` launch dialog, **Local (this machine)** is the default initial target and the last confirmed target is remembered across reopens. Selecting the remote workstation target (`<host> (remote host)`) launches sessions directly in the chosen remote `cwd` (without creating a Git worktree), while selecting a registered workspace creates an isolated worktree under `remote-worktrees/`. In the list view, remote folders show `[<host>]` (from `AGENT_BOARD_REMOTE_LABEL` or `workerId`), remote rows display the `⇄` badge, and `/` filter supports `remote:true` / `local:true` to narrow mixed boards.

## 6. Operations, limits, and instant rollback

- **SSE stream limit (`MAX_STREAMS = 64`)**: `remote-api` caps concurrent SSE streams at 64. Keep active (unarchived) workstation sessions below 64 by archiving finished sessions periodically; excess streams return `429 connection_limit`.
- **Preserved worktrees**: Archiving a remotely created session stops its host/runner, marks `meta.archived = true`, and releases its writer slot without deleting the worktree directory on disk, so uncommitted edits are never lost. Inspect or remove finished worktrees manually from the base repo with `git worktree list` and `git worktree remove <path>`.
- **Instant rollback to pure-local mode**: Host-unified remote daemons do not alter `~/.pi/agent/agent-board` session formats. Stopping the remote units restores 100% pure-local behavior immediately:
  ```bash
  sudo systemctl stop pi-agent-board-remote-tunnel.service 2>/dev/null || true
  sudo systemctl stop pi-agent-board-remote-api.service pi-agent-board-remote-executor.service pi-agent-board-remote-executor.socket
  ```

## 7. Real-machine verification checklist (`U1`–`U5`)

| Check | Verification | Pass criteria |
| --- | --- | --- |
| **U1** | Open native `/agent-board` on the workstation (without `AGENT_BOARD_REMOTE_URL`) and inspect local + remotely created sessions. | Both appear together; remotely created worktree rows show `⌥` and `↗`; local Attach, Reply, Stop, and Archive succeed directly. |
| **U2** | Connect from laptop and inspect a freshly created workstation local session and an exited cold session, then press Enter to attach. | All workstation sessions stream live over SSE; cold sessions wake within 15s and accept interactive terminal input. |
| **U3** | Leave uncommitted edits in a workstation repo, start a remote session on the same repo from the laptop, then test remote archive and workstation local archive. | Remote session writes inside `remote-worktrees/`, leaving workstation edits untouched; dirty worktree files survive archive; local archive frees the writer slot for subsequent remote creates. |
| **U4** | Run through the double-loopback SSH relay tunnel, inspect `ss -tlnp` on both workstation and relay, then drop and restore the tunnel. | Zero public listeners on either host; laptop marks cached rows `stale` during outage and resyncs cleanly on reconnect. |
| **U5** | Verify Pi version, models, and extensions inside a remotely created session match native workstation `pi`; then remove the test device grant and restart `remote-api`. | Native workstation Pi environment is active; revoked certificate receives immediate `403` and existing streams disconnect. |
