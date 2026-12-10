# Remote Pi sessions with Pi Agent Board

Drafted: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T19:25:29+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T19:25:29+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T19:57:30+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T20:33:28+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T21:00:41+08:00
Revised: kimi-coding/k3.1-pro (selected) · kimi-coding/k3.1-pro (physical) @ 2026-12-06T21:59:58+08:00

**Status** — Architecture draft for operator review. The second independent review found no blocking gaps, and this revision incorporates its three refinements. The PTY runtime is the accepted direction. The network transport, deployment profile, and pilot dialog behavior are proposals for this review.

[GitHub issue #314](https://github.com/zhuxixi/pi-agent-board/issues/314) · [PTY execution decision](decisions/0001-pty-first.md) · [Current architecture research](research/01-current-boundaries.md) · [PTY lifecycle research](research/02-pty-lifecycle.md)

## 1. First release

Run Board on the laptop with the user's terminal settings. Run interactive Pi through Board's existing pseudo-terminal (PTY) runner on the workstation. The first release supports one configured worker and operator-registered workspaces. A workspace is a project group with a repository and one or more sessions. The Board shows active sessions within a workspace and the latest assistant preview, tool activity, and a bounded view of saved conversation for the selected session.

The user workflow must feel like local operation. Open Board on the laptop. Select a workspace and see every active session under it. Choose any session and attach to see live terminal output. If Pi needs an answer, interact through the same attach view and answer in place. Start new sessions or queue follow-ups from the Board. Detach and return to the workspace list without losing the session. After a laptop disconnect, the worker keeps running and the client can rediscover the same session and refresh its progress.

The first release requires full remote terminal Attach, including keyboard input, mouse events, terminal resize, live screen updates, and interactive answers through the existing PTY attach component. It is not a follow-up milestone. Automatic checkout synchronization and multi-worker scheduling are follow-up scopes. Existing local rows continue to use Board's local execution path. The laptop keeps separate references for local rows and remote rows using `(workerId, sessionId)` for remote identity.

### Many parallel sessions on strong workstations

The laptop is a thin client. Multiple agent sessions run concurrently on the workstation. The pilot verifies at least 3 concurrent sessions under one workspace, each in its own Git worktree or independent checkout. The real capacity depends on the workstation's CPU, GPU, and memory. The design does not assume a fixed limit. Record observed throughput and failures when scaling beyond three.

The workstation need not be on the laptop's local network. An SSH tunnel (local or remote forwarding) can connect the laptop to a strong workstation behind a firewall, through a cloud relay if needed. The application protocol runs over TLS inside the tunnel; SSH adds transport encryption and port reachability. The pilot includes one tunnel-based session to verify end-to-end operation through a forwarded port.

| Decision | Reason | Review status |
| --- | --- | --- |
| Reuse the existing PTY runner and hosted Board extension | Reuses session history, host ownership, and structured status. Board's JSON runner launches Pi per run. Pi RPC would require another runtime integration. | Accepted direction |
| Expose a session API above the workstation's local runtime | Keeps process IDs, files, terminal sockets, and the coordinator's state commands on the workstation. Network callers get operations with explicit outcomes and retry rules. | Proposed |
| Start with HTTPS commands and a server-sent events (SSE) feed | The pilot needs request/response commands and a server-to-client progress stream. Section 6 compares secure WebSocket and gRPC against that workload. | Proposed |
| Keep writable workspaces registered by the operator | A stable workspace ID resolves on the worker. The pilot uses a dedicated checkout for the first session and independent worktrees for concurrent sessions. | Proposed |
| Full remote terminal Attach in the first release | Reuse the existing `PtyAttachComponent` over an authenticated, encrypted transport. Forward keyboard, mouse, resize, and terminal output. Interactive questions are answered through the attach view. | Required for the first release |
| Workspace as a project group with concurrent sessions | A workspace lists its active sessions. Each write-capable session owns its own checkout or worktree. The Board groups by workspace, not by individual process. | Required for the first release |

## 2. Components and deployment

The workstation is authoritative for session execution, local process identity, the queue, and the saved conversation. Board renders from a client-side view of that state and tracks connectivity separately. A disconnect marks the last known view stale. Each change to the execution state comes from a worker observation.

```mermaid
flowchart LR
    subgraph Laptop["Laptop"]
        Board["Pi Agent Board"]
        Cache["Local terminal preferences and last known session state"]
        Board --- Cache
    end
    subgraph Worker["Remote workstation (7700K)"]
        Supervisor["Runtime supervisor"]
        subgraph GatewayRole["API identity"]
            API["Worker session API"]
            Ledger["Persistent request records and retained progress"]
            API --- Ledger
        end
        subgraph ExecutionRole["Execution identity"]
            Adapter["Worker-local Board adapter"]
            Receipts["Persistent execution receipts"]
            Runner["Existing PTY runner"]
            Pi["PTY-hosted interactive Pi and Board extension"]
            Coordinator["Existing View State Coordinator"]
            BoardStore["Persistent Board state and Pi session files"]
            Checkout["Registered Git checkout"]
            Adapter --- Receipts
            Adapter -->|Launch and lifecycle operations| Runner
            Runner <-->|PTY input and output| Pi
            Adapter <-->|Dedicated per-host control channel| Pi
            Pi -->|Project lifecycle and tool updates| Coordinator
            Coordinator -->|Materialize Board state| BoardStore
            Adapter -->|Read and reconcile local state| BoardStore
            Pi -->|Save conversation| BoardStore
            Pi -->|Run project tools| Checkout
        end
        API <-->|API-only local socket| Adapter
        Supervisor -.-> API
        Supervisor -.-> Adapter
    end
    Board <-->|Authenticated HTTPS and progress stream| API
```

Use a versioned Linux release bundle with fixed Pi, Board, Node.js, native `node-pty`, and project toolchain versions. The worker bundle locks `@earendil-works/pi-coding-agent` to 1.8.0 and uses Node 22.23.4. Record the Board revision, runtime versions, and launcher paths in the release manifest. Type-check the opt-in hosted-control integration against the Pi 1.8.0 package used in that bundle. Keep the existing client and local extension build on its normal compatibility path. Give the execution service a dedicated Board root and Pi configuration that loads the Board extension from the bundle and the approved project tools. The API identity owns its request and event database and TLS keys. The execution identity owns the checkout, Board directory, and execution receipts. Keep both data directories when replacing the release bundle.

A workspace maps to a base Git checkout. Each write-capable session gets its own worktree or independent clone under the workspace. The Board groups sessions by workspace ID. The operator registers the workspace root and the maximum number of concurrent write-capable sessions. The default pilot allows three concurrent sessions per workspace. Each session has a unique session ID and its own session file. The workspace list shows active sessions with their current state. The operator can open any session in a remote Attach view.

Use two independently supervised systemd services named `pi-agent-board-remote-api.service` and `pi-agent-board-remote-executor.service`. Each unit points to its entry point in the installed bundle and uses its own OS identity and control group. Keep the PTY runner, Pi, and coordinator in the executor control group. Restarting the API unit leaves the executor unit running. Work already handed to it can finish. The API reconciles its queue against the adapter's receipts when it returns. For a full shutdown, stop the API service, stop the API-to-executor socket unit to disable activation, and stop the executor service. Verify that the executor control group has emptied. After verifying the owned host is gone, report any unfinished run as interrupted and retain its saved conversation. A subsequent run requires an explicit user request.

### Remote terminal Attach transport

The first release carries the existing PTY attach protocol over an authenticated, encrypted network channel. The laptop's `PtyAttachComponent` connects to a remote attach endpoint instead of a local Unix socket. The endpoint is per session and per host instance. The transport forwards the existing message types: `hello`, `input`, `resize`, `interrupt`, `subscribe_terminal`, `detach`, `terminate`, `editor_state`, and terminal output frames. The client uses the same `createTerminalAttachClient` state machine and snapshot/subscribe logic. The only change is the transport: the component opens a WebSocket (or equivalent secure channel) to the worker's attach endpoint instead of a local socket path.

The attach endpoint authenticates the client certificate and authorizes the session. The worker maps the remote connection to the local host socket. Terminal output frames flow from the runner to the laptop. Keyboard input, mouse events, and resize commands flow from the laptop to the runner. Interactive questions from Pi appear in the attach view. The user answers through the same keyboard or mouse interaction as a local session. Detach closes the network channel and returns to the workspace list. The host and session continue running.

The attach endpoint is separate from the session API. It carries raw terminal frames, not structured JSON. The session API handles create, follow-up, stop, archive, and progress. The attach endpoint handles the interactive terminal. Both use the same client certificate and workspace authorization. The attach endpoint is scoped to the session and host instance. A reconnect after a network drop re-establishes the channel and resumes from the last terminal cursor. [Existing attach client](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/terminal-attach-client.mjs#L1-L120)

Start from `createService()` and the existing owned PTY launch and recovery paths. Add a PTY-only entry point for reserved remote view IDs and wait for an owned host plus a ready hosted-control connection before dispatching the first prompt. A failed PTY preflight or launch is visible as a worker error. The legacy dashboard can still select its existing fallback. The worker resolves model and working directory from the registered runtime and workspace. The client selects from reported workspace IDs and capabilities. [Board service and dispatch](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L2189-L2247) · [Owned launch](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L417-L515)

## 3. Session operations and recovery

### 3.1 Create and retry

The API allocates a session ID (the reserved Board view ID) and a run ID for the initial prompt. In one transaction it commits both IDs, the fingerprint, and the queued prompt before returning a receipt or contacting the adapter. All mutations share a unique key `(workerGeneration, principalId, requestId)`. Fingerprint the operation kind, target, and normalized payload. A retry with the same key and fingerprint returns the recorded IDs and latest known outcome. A different fingerprint returns `409 request_conflict`. Check workspace permission again before returning any stored result. The client saves the key and generation before sending so it can resolve a lost receipt after reconnecting or restarting.

Acquire a checkout reservation in the transaction that first admits a create. Resolve and check the configured checkout before reservation, and have the execution adapter verify it again before launch. A competing create returns `409 workspace_busy` while the checkout has a reservation, including during startup, recovery, and archiving. The pilot uses a dedicated checkout reserved for Board. The archive operation in §3.4 releases the reservation while preserving the saved conversation.

The adapter uses a per-view lock to initialize or repair an incomplete reserved view without replacing existing state or session history. It reuses the existing host lease to ensure one matching owned host for the view. Start Pi idle and submit the first prompt through the controlled path used for follow-ups. Existing view creation and coordinator command deduplication operate below the network request boundary. [View creation](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/store.mjs#L473-L521) · [Coordinator and host ownership](https://github.com/zhuxixi/pi-agent-board/issues/91)

```mermaid
sequenceDiagram
    participant B as Laptop Board
    box Remote workstation (7700K)
        participant W as Worker service
        participant R as PTY runner
        participant P as Hosted Pi and Board extension
    end
    B->>W: Create with workspace ID, request ID and prompt
    W->>W: Commit request, session and initial run IDs
    W--xB: Create receipt is lost
    W->>R: Ensure the owned host for the reserved session
    R->>P: Start Pi in its pseudo-terminal
    P-->>W: Report the owned host ready
    W->>P: Submit the initial prompt with its reserved run ID
    B->>W: Retry create with the same request ID
    W-->>B: Return the original operation and session IDs
    B->>W: Subscribe to session progress
    W-->>B: Send snapshot and subsequent progress updates
```

### 3.2 Follow-up and observed stop

Give each prompt a worker run ID and bind it to the current owned host instance. One run covers a user prompt and the resulting Pi work, including its automatic retries. The existing hosted projection sets `currentRunId` to null. The new remote operation state carries the run identity separately. The API owns the durable first-in, first-out queue. A worker-created remote view admits prompts exclusively through this path. The hosted extension and service reconciliation still supply previews and runtime observations. For worker-owned remote views, bypass the existing `agent_end` terminal classification and follow-up drain, and exclude the view from all warm-host sweep entry points. The worker's keyed run state governs dispatch, cancellation, and idle decisions through `agent_settled`. Dispatch the next prompt after the adapter confirms readiness and records settlement for the preceding run. Before handing off an operation, mark it as in flight in the same serialized API transactions that govern prompt admission and archiving. [Hosted state projection](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L1017-L1045) · [Current follow-up behavior](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L2258-L2341)

The API hands operations to the adapter by stable operation ID. The adapter records its claim under that ID before launching a host, submitting a prompt, or requesting cancellation. A repeated handoff returns the existing receipt. The adapter records the matching host instance, submission evidence, and terminal observations in its own durable store, including while the API is down. On recovery, retry an identical handoff when the intact adapter store confirms it has no claim for that operation. The adapter's unique claim and serialized execution still guard a handoff that arrives concurrently. For an existing claim, query the matching live Pi instance and durable observations. Adopt a verified live host for the reserved view. If the evidence cannot resolve whether a prompt was submitted, record `outcome_unknown` and freeze automatic delivery until the operator resolves the case. A late observation updates the same operation and run IDs. Network timeouts and missing acknowledgements leave the original claim in force. A worker-local recovery action can close an uncertain item as unresolved after the adapter has verified that no pending handoff can still execute it. If that check needs the host to exit, the operator first stops the owned host and verifies its exit. Record the recovery action against the original receipt and require the user to submit a new request for any replacement prompt.

Extend the hosted Board extension with a worker-only local control path. Admit one pending prompt per hosted instance. In the Pi process, verify host ownership and idle readiness, bind the run ID before calling `pi.sendUserMessage()`, and retain the corresponding submission and settlement observations until the adapter confirms persistence. Keep that binding through automatic retries and release it once Pi settles and the adapter records the outcome. `submitted` records invocation of the Pi extension API. Separate observations report whether the run started and how it settled. Use a bounded start deadline to surface a rejected or unresolved submission when no run is observed.

The client targets a specific `runId` for stop. In the same callback, the hosted handler checks the current host instance and active run and invokes Pi's cancellation API (`ctx.abort()`) only when they match. Use the keyed `agent_settled` observation to confirm the resulting outcome. `aborted: true` confirms an aborted run. A natural completion keeps its own outcome. The remote path treats `agent_end` as progress because Pi can still retry or continue. An acknowledgement can leave `stop requested` displayed until there is evidence of settlement. A bounded observation deadline exposes an unresolved result, and a later matching observation can resolve it. If the host disappears, report `interrupted` for the unfinished run and preserve uncertainty about any unconfirmed submission. The pilot checks cancellation with the supported dialog open. [Current stop entry point](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L2349-L2362) · [Current runner interrupt](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/runner/pty-runner.mjs#L2041-L2053)

```mermaid
sequenceDiagram
    participant B as Laptop Board
    box Remote workstation (7700K)
        participant W as Worker service and local adapter
        participant P as Hosted Pi and Board extension
    end
    B->>W: Queue a follow-up with a request ID
    W-->>B: Return the queued operation and run ID
    P-->>W: Report the previous run settled
    W->>P: Submit the queued prompt with its run ID
    P-->>W: Report submission and active run ID
    B->>W: Request stop for that run ID
    W-->>B: Acknowledge the recorded stop request
    W->>P: Request cancellation for the host instance and run ID
    alt The target run is still active on that instance
        P->>P: Invoke Pi cancellation
        P-->>W: Report the observed result when the run settles
        W-->>B: Publish the run result
    else The active run or host instance has changed
        P-->>W: Reject the stale request
        W-->>B: Publish rejection and current run state
    end
```

### 3.3 Progress and reconnect

Give each session a stream cursor with a persistent generation and a monotonically increasing sequence. The worker projects Board state and observed run results into a session snapshot. It stores each published update, its sequence, and the corresponding snapshot in one database transaction. The initial subscription supplies a snapshot at sequence `S` followed by updates with sequence greater than `S`. The live stream reads those same committed records. It can wake on writes or poll the database without introducing a second source of events.

Resume from the last applied cursor on reconnect when the client has the matching cached state. Bind the cursor to the worker generation, session ID, and sequence. Start with a fresh snapshot when the client has no baseline or the cursor targets a different stream, is ahead of the worker, or has fallen outside retained history. Snapshot capture and replay selection read the same committed state. The client discards duplicate updates and requests a fresh snapshot after a gap. A fresh snapshot restores the current run, queue, pending question, and latest previews. A separate authenticated read returns a bounded tail of saved messages. This tail can outlive the progress history. The API exposes sanitized text fields and discards terminal control sequences. [Current row projection](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/events.mjs#L334-L354) · [Current terminal stream boundary](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/terminal-attach-protocol.mjs#L358-L395)

```mermaid
sequenceDiagram
    participant B as Laptop Board
    box Remote workstation (7700K)
        participant W as Worker service
        participant R as PTY runner
        participant P as Hosted Pi and Board extension
    end
    Note over B,W: The laptop disconnects after applying cursor S
    Note over R,P: The owned PTY host and Pi keep running
    P-->>W: Publish worker-local observations
    W->>W: Commit session updates independent of subscribers
    B->>W: Reconnect and list sessions
    W-->>B: Return the same session ID and current summary
    B->>W: Subscribe with the last applied cursor S
    alt The cursor can be replayed
        W-->>B: Replay retained updates after S and continue the feed
    else A new snapshot is required
        W-->>B: Send the current snapshot and its new baseline cursor
        W-->>B: Continue the feed from that cursor
    end
```

| Failure boundary | Required behavior |
| --- | --- |
| Laptop loses its connection | Continue work and push queue processing on the worker. Show a stale marker on the laptop until a connection confirms current state. The remote Attach channel reconnects automatically when the network recovers. |
| API process restarts | Recover the request records and persisted cursor. Join the surviving adapter's receipts and host observations back to their original session and run IDs. Reconcile inflight requests with those IDs before resuming queue admission. Re-establish remote Attach channels for sessions that were attached before the restart. |
| Hosted Pi or PTY runner is lost | Verify ownership and process death on the workstation. Show the interrupted run, retain its saved history, and clear its live dialog. Keep undispatched queue entries available for operator inspection and mark them as requiring deliberate resubmission. Resume with an explicit follow-up and a new run ID once earlier uncertainty is resolved and a replacement host is ready. The remote Attach view shows a clear reconnect or restart prompt. |
| Submission may have crossed a process boundary | Query the durable or live adapter observations for the matching operation, host instance, and run. Record `outcome_unknown` if the evidence cannot establish the result. Hold automatic delivery for that session until resolved. |
| The persistent volume is replaced or restored from backup | Perform the full shutdown from §2, including disabling socket activation, and verify the executor control group has emptied. The offline restore procedure sets a new worker generation before enabling admission and places inherited nonterminal operations under an operator recovery hold. Startup checks that the API and executor agree on the active generation. The laptop invalidates its old snapshots, retains unresolved old requests for operator review, and obtains a fresh baseline. The worker rejects old-generation mutations. An ordinary service restart keeps the active generation. |

### 3.4 Archive and release the checkout

The archive operation closes the remote Attach channel for the session and returns the client to the workspace list. The session remains readable in Board history. The user can archive a session from the laptop Board. The API serializes archive admission with follow-up admission and dispatch. After authorization and receipt lookup, evaluate the admission checks in order. Return `409 recovery_required` for an unresolved operation that needs worker-local recovery. Return `409 session_busy` if a run is active or a handoff could still execute. Return `409 queued_follow_ups` if undispatched prompts remain and `discardQueued: true` was omitted. With confirmation, cancel only prompts that the worker can prove were never handed off. Record their cancellation in the transaction that sets the session to `archiving`. From that point, the API blocks further runs on the session and retains the checkout reservation.

As part of the archive operation, the adapter persists a session fence under the same per-view lock used by launch and prompt submission. The fence blocks new host starts and delayed prompt handoffs for that session. The adapter shuts down the idle owned host through the existing lifecycle path and records durable evidence that its runner and Pi have exited. If it cannot verify shutdown, keep `archiving` and its reservation pending with a diagnostic. The API reconciles the same operation after restart. Once the adapter confirms the fence and exit, a single transaction marks the session `archived` and releases the checkout. An archive retry returns the same receipt without changing the reservation of a later session. The session remains readable in Board history. The user can create a new session on the freed checkout with a new request ID.

## 4. Board-to-worker protocol v1

The worker resolves paths, process identities, and execution settings locally. Every request carries an authenticated identity. For mutations, the UUID in the `Idempotency-Key` header is the `requestId` returned in receipts and used for operation lookup. The `Board-Worker-Generation` header carries the active generation learned from the workspace listing. Require it for mutations and operation lookup. Reject a mismatched generation with `409 stale_worker_generation`.

| Method and route | Input and response |
| --- | --- |
| `GET /v1/workspaces` | Return worker identity and generation, plus allowed workspace IDs, display names, and enabled capabilities. |
| `POST /v1/sessions` | Accept `workspaceId` and `prompt`. Commit a receipt containing `requestId`, `sessionId`, `runId`, and operation state. Return `202` for a new record and the same IDs with current state on retry. |
| `GET /v1/sessions` and `GET /v1/sessions/{sessionId}` | Return authorized session summaries or a full projected snapshot. The list defaults to current sessions and accepts `includeArchived=true` for history. The snapshot contains session status, the active run and its phase, the queue state, the latest tool and assistant preview, any pending question, and its cursor. |
| `GET /v1/sessions/{sessionId}/transcript` | Return the latest 20 saved user and assistant message entries, individually size bounded and ordered oldest first. Indicate truncation. |
| `GET /v1/sessions/{sessionId}/events?after=<cursor>` | Return `text/event-stream`. The optional cursor is opaque to callers. Each event carries its cursor as `id`, its `sessionId`, and the projected state at that sequence. Event types are `snapshot` and `session_updated`. Send heartbeat comments with no cursor change. |
| `POST /v1/sessions/{sessionId}/follow-ups` | Accept `prompt` and optional `resumeInterrupted: true` for an explicit resumption after verified host loss. Return a receipt with its new run ID and queue state. Reject a live tool dialog with `409 needs_answer`, or unresolved recovery with `409 recovery_required`. |
| `POST /v1/sessions/{sessionId}/stop` | Accept the expected `runId`. Return a receipt for the request. The snapshot and operation result report the observed outcome. |
| `POST /v1/sessions/{sessionId}/archive` | Accept an optional `discardQueued: true` confirmation. Return a receipt after admitting the transition to `archiving`. Return `409 queued_follow_ups` if unhanded-off prompts remain and the confirmation is missing. Apply the release rule in §3.4. |
| `GET /v1/operations/{requestId}` | Return the operation kind, matching identifiers, and current result within the caller's authorization scope. The client can resolve a lost acknowledgement against its saved generation and key. |
| `GET /v1/sessions/{sessionId}/attach` | Upgrade to a WebSocket (or equivalent secure channel) carrying the existing PTY attach protocol. Authenticate the client certificate and authorize the session. Forward keyboard, mouse, resize, and terminal output frames. Interactive questions are answered through the attach view. |
| `GET /v1/workspaces/{workspaceId}/sessions` | List active sessions within the workspace. Return session IDs, names, current state, and the latest assistant preview. The Board groups by workspace. |

Receipt status distinguishes a recorded or queued operation, a submitted action, an observed result, a rejection, and `outcome_unknown`. A run has a separate identity and phase. The protocol defines stable errors for unauthorized workspace/session access, stale targets, unsupported protocol versions, and a worker unable to start its PTY runtime. Route version and reported capabilities govern compatibility. Clients accept additive fields and obtain a new snapshot after unsupported stream data. Incompatible major versions require a matching client.

For the pilot, persist request history for the lifetime of the worker generation, retaining the operation key, fingerprint, IDs, and result after shrinking completed payloads. Expire progress after seven days or after 1,000 retained updates per session, whichever comes first. Apply bounded input and output sizes and cap stream buffering. Recover slow streams from a cursor when they reconnect. The laptop persists unresolved mutations and the last applied cursor in private local storage. It clears saved prompt payloads once their receipt is known.

Use SQLite on local storage for the API's transaction log, queue, and progress projection. The pilot can use `node:sqlite` on its pinned Node 22 build. The adapter owns a separate execution receipt store. It reconciles owned hosts and collects observations independently of API and laptop connectivity. The Board coordinator continues to materialize its own local records, and Pi owns its session history. Load worker-only dependencies in the worker entry points so the local Board CLI retains its supported Node versions.

## 5. Security and operations

Use TLS 1.3 with mutual authentication for the pilot. Board verifies the workstation certificate chain and hostname against the configured trust root. The worker verifies client certificates and maps an allowlisted certificate fingerprint to a stable principal. Authorize every command, read, and stream against that principal's registered workspace grants. Use the same grants for retries and reconnects. Keep the listener on the private interface used by the laptop. Use the same baseline for any future transport. [TLS 1.3](https://www.rfc-editor.org/rfc/rfc8446) · [gRPC authentication](https://grpc.io/docs/guides/auth/)

Provision credentials out of band and store private keys with restricted permissions under the corresponding client or API identity. Allow overlapping certificates for a principal during rotation. Removing a certificate or workspace grant closes the affected subscriptions and blocks further requests, including requests on existing connections. This policy applies to access to the API. The status of an already admitted run follows its normal lifecycle. Only the worker API exposes a network listener. For API-to-executor requests, systemd owns the socket directory and provisions `pi-agent-board-remote-executor.socket` with a Unix socket owned by the API account and mode `0600`. The executor receives the listening descriptor from systemd and keeps it out of runner and Pi subprocesses. The API is the only application identity allowed to connect as a client. Hosted control uses a separate, execution-only local channel for each owned PTY instance. The executor checks the channel and the host instance binding before accepting commands or observations for that instance. These instance checks prevent stale routing within a single execution trust domain. Pi and its approved tools share the execution identity.

Treat tool access to an authorized checkout as a privileged operation. The pilot assumes one trusted operator, a registered checkout, and approved project tools. Give the execution identity access to its dedicated Board state, checkout, and narrowly scoped Pi provider credentials. The API's workspace grants govern which session operations a client can invoke. Filesystem access by Pi tools is governed by the execution identity's OS permissions. Keep laptop credentials on the laptop and keep the API's TLS keys and request database outside the execution identity's access. Protect the persistent directories and backups. Keep prompts, tool output, and conversation history in the application data and limit service diagnostics to operation IDs, event types, and failure codes. Apply resource limits to payloads, connections, queue admission, and progress retention.

## 6. Transport comparison

All candidates use authenticated TLS and the same workspace authorization, command IDs, replay rules, and restart semantics. The choice changes the service interface and deployment footprint.

| Candidate | Fit for the pilot | Cost to evaluate |
| --- | --- | --- |
| HTTPS with JSON commands and SSE updates | Ordinary request/response commands and one-way progress. Works with a versioned JSON contract and an explicit resume cursor. | Requires an SSE client and stream lifecycle handling. |
| WebSocket over TLS | A single bidirectional channel would suit a future extension with frequent input or terminal traffic. | Requires command correlation and an application-level multiplexing and reconnect contract in one connection. |
| gRPC over TLS | Protobuf schemas and generated clients give a typed public contract. Unary commands and server streaming fit the proposed operations. | Adds an HTTP/2 dependency and the tooling and compatibility rules for generated schemas. The service still implements replay and durable request identity. |

Propose HTTPS with SSE for the pilot's command and progress paths. Use WebSocket over TLS for the remote Attach terminal channel. The service guarantees above define what a gRPC transport would have to preserve. Revisit the choice if a second language client needs generated stubs or if the remote Attach design establishes a bidirectional streaming requirement. [gRPC service and streaming concepts](https://grpc.io/docs/what-is-grpc/core-concepts/)

### SSH tunnel as a network path

The workstation may sit behind a firewall or NAT. An SSH tunnel can expose the worker's HTTPS port to the laptop through a cloud relay (Tencent Cloud, GCP, AWS, or any SSH host). The laptop connects to the forwarded local port. The application protocol (HTTPS + SSE + WebSocket) runs inside the tunnel. SSH adds its own encryption and host key verification. The pilot includes one tunnel-based session to verify that a forwarded port works end to end. The tunnel is a deployment detail; the protocol does not change. [SSH port forwarding](https://man.openbsd.org/ssh.1)

## 7. User workflow and acceptance

```mermaid
flowchart LR
    Pick["Select 7700K and the registered checkout"] --> Start["Start a remote Pi session"]
    Start --> Watch["Watch assistant previews and tool activity"]
    Watch --> Sleep["Disconnect the laptop during the run"]
    Sleep --> Return["Reopen Board and find the same session"]
    Return --> Follow["Queue a follow-up and observe delivery"]
    Follow --> Stop["Request stop for the active run and observe the outcome"]
    Watch --> Question["Show Needs answer and the pending question"]
    Question --> Stop
    Stop -->|Confirmed settled| Archive["Archive the idle session"]
    Archive -->|Worker confirms release| Start
```

### Automated acceptance

The named test files are proposed implementation artifacts. Use temporary state and workspace fixtures. Keep launched test processes isolated and tracked for teardown. Include the new tests in the repository's existing unit and serial process phases as appropriate. The implementation gate is `npm run verify`. The six tests recorded during research exercise existing local behavior. [Observed local tests](research/02-pty-lifecycle.md#local-verification)

| ID | Layer and proposed command | Pass condition |
| --- | --- | --- |
| A01 | Unit · `node --test test/remote-contract.test.mjs` | Request parsers validate route version, IDs, size bounds, and payloads. The same UUID identifies the mutation header, receipt, and lookup. Admission rejects stale generations. Fingerprints remain stable for equivalent requests and change with the operation, target, or payload. |
| A02 | Integration · `node --test test/remote-worker.integration.test.mjs` | A concurrent duplicate create or retry after a lost response keeps the original session and run IDs and at most one owned host. Conflicting payloads, a second checkout reservation, and an invalidated checkout fail before launch. Repair incomplete bootstrap without overwriting saved state. PTY unavailability or missing hosted readiness yields an explicit error before the first prompt, with zero JSON launches. |
| A03 | Integration · `node --test test/remote-worker.integration.test.mjs` | Interrupt handoffs after API commit, adapter claim, and prompt submission. Recover known receipts, hold uncertain operations, and apply a late receipt to its original run. Verify FIFO delivery, deadline reporting, recovery, and explicit resumption with a new run ID after host loss. Verify `409 recovery_required` before recovery and `409 needs_answer` while a dialog blocks admission. Restore both temporary stores and check that admission accepts the new generation only after matching executor startup, holds recovered work, and rejects an old-generation mutation. |
| A04 | Integration · `node --test test/remote-hosted-control.integration.test.mjs` | Drive the hosted control implementation with an injected Pi context and lifecycle events in the default suite. Verify that `agent_end` during an automatic continuation leaves the run active and bypasses legacy drain, classification, and sweep. A stop targeting a settled run or a different host instance leaves the current run active. Check distinct submission, aborted settlement, natural completion, and bounded unresolved outcomes. |
| A05 | Integration · `node --test test/remote-progress.integration.test.mjs` | Updates during subscription arrive after the snapshot. Reconnect replays retained updates in order. Duplicate updates, expiry, and mismatched cursors converge on the latest state. A heartbeat leaves the cursor unchanged. A slow subscriber can reconnect after the buffer fills. A bounded transcript tail remains readable after progress expires, and preview and transcript text sent to the renderer omit terminal control sequences. |
| A06 | Integration · `node --test test/remote-transport.integration.test.mjs` | Verify peer identities and workspace permissions using local test certificates and temporary workspaces. Both certificates map to the same principal during rotation. Certificate or workspace revocation blocks subsequent requests and closes affected open feeds. Diagnostic records omit synthetic prompt and tool text. |
| A07 | Integration · `node --test test/dashboard-remote.test.mjs` | Disconnect keeps the selected remote row and marks its last confirmed state stale. The UI distinguishes queued, `needs_answer`, `recovery_required`, unknown, and observed outcomes. A matched receipt clears the persisted prompt. A generation change invalidates the cached view while keeping unresolved requests visible. Verify local and remote action routing and archive history. |
| A08 | Build and smoke check · `node --test test/remote-bundle.test.mjs` and `npm run pack:dry` | Check the declared entry points, systemd units, and extension paths from a temporary install. Type-check the opt-in bridge against the bundle's Pi pin. The manifest specifies Pi 1.8.0. The local startup still works on the supported baseline independently of the worker dependencies. |
| A09 | Integration · `node --test test/remote-worker.integration.test.mjs` | Assert `session_busy` for an active run or a handoff that can still execute, `recovery_required` for unresolved operations, and `queued_follow_ups` when undispatched prompts remain without confirmation. With confirmation, verify the archive transaction marks those prompts cancelled. If shutdown cannot be verified, keep `archiving`, retain the reservation, and record a diagnostic. Exercise dispatch races, a delayed handoff after fencing, restart during `archiving`, and retry after a lost receipt. The old transcript remains readable and a second session can reserve the checkout only after verified exit and release. Verify that archiving closes the remote Attach channel and returns the client to the workspace list. |
| A10 | Required pilot integration · `PI_BOARD_REMOTE_REAL_PI=1 node --test --test-concurrency=1 test/remote-hosted-control.real.test.mjs` | Drive the installed executor through the reserved-view PTY-only entry point to the existing runner and real Pi 1.8.0. Confirm the owned host and hosted-control readiness gate before the first prompt, then verify prompt binding, automatic continuation, cancellation, and settlement. Run before U01–U03. An explicit run fails on a missing or mismatched bundle or unusable PTY. |

| A11 | Integration · `node --test test/remote-attach-relay.integration.test.mjs` | An authorized attach channel preserves snapshot→live ordering, forwards keyboard/mouse/resize unchanged, supports in-place answers, refuses unauthorized sessions, resumes after a drop, and closes back to the workspace list on archive. |

#### Test seams

- **A01–A03:** Keep request parsing, fingerprinting, and queue and recovery decisions pure. Put checkout resolution, SQLite transactions, host launch, and IPC behind adapters. Inject a clock, a launcher, and barriers at commit, claim, and submit so restart scenarios depend on observed stages.
- **A04:** Keep the run/host comparison and state reducer independent of Pi I/O. Inject prompt and cancellation callbacks and drive the same lifecycle handlers the hosted extension registers.
- **A05–A07:** Separate cursor validation, text sanitization, client state reduction, and authorization decisions from live sockets and rendering. Use a real temporary progress store and a loopback TLS listener. Feed the dashboard controlled snapshots, receipts, and connection transitions through the backend interface.
- **A08–A09:** Check release paths and type resolution from a temporary installation. Use barriers around archive admission, fence persistence, and host exit confirmation to verify the reservation transaction independently of real process timing.
- **A10:** On 7700K, use the test file from the checkout matching the bundle's Board revision and point `PI_BOARD_REMOTE_BUNDLE_DIR` to the installed pilot bundle. The fixture starts its executor from that bundle with temporary state, a dedicated test checkout, and isolated sockets. A local test client supplies a reserved session ID through the executor's typed handoff. A deterministic loopback provider supplies synthetic Pi responses and a controllable wait or retry without live provider credentials. Hold hosted readiness at a fixture checkpoint and verify that the first prompt is withheld until it clears. This test covers the actual executor-to-runner launch path. A04 remains in the standard test phases.

### Two-machine acceptance

Run these checks after installing the same reviewed Board build on the laptop and 7700K, provisioning pilot certificates and a dedicated checkout, and passing A10. Confirm the running services and hosted extension report the revision and versions in the release manifest. The worker's operator-facing diagnostics expose the observed `node-pty` backend, host instance ID, and run ID for the pilot session.

| ID | Steps | Pass condition |
| --- | --- | --- |
| U01 | From the laptop, open a workspace with three active sessions. Select one and Attach to see live terminal output. Trigger a question in that session and answer it in the Attach view. Detach and return to the workspace list. Disconnect during a run, reconnect, queue a follow-up, and request stop during its active run. After settlement, archive the session, open its saved transcript from history, and start a second session in the same checkout. | The Board groups active sessions by workspace. Remote Attach shows live output and allows in-place answers. Detach preserves the session. Disconnect/reconnect recovers the same session. Archiving preserves history and enables the new session only after the worker confirms the checkout release. |
| U02 | Confirm the API-to-executor socket belongs to the API account with mode `0600`, and verify the executor’s PTY subprocesses did not inherit its listener. Record the host and run IDs, then restart `pi-agent-board-remote-api.service`. In a separate run, capture the executor `ControlGroup` via `systemctl show`. Perform the full shutdown from §2 and verify all three units are inactive and that the captured cgroup is removed or its `cgroup.events` reports `populated 0`. Start the socket, executor, and API units against the same persistent directories and explicitly resume. | Hosted control uses its own channel. An API-only restart preserves the same owned host and active run. A full restart reports the old run interrupted, retains the conversation, and starts a new run only on explicit request. |
| U03 | Trigger a real supported question tool and request stop from the laptop while the dialog is open. Observe Pi's settlement and the worker's report. | The laptop shows `Needs answer` and the pending prompt. Record whether the dialog permits cancellation and verify the displayed outcome. If cancellation cannot be observed, keep dialog stop support pending for a scope decision. |

| U04 | Concurrency and tunnel walkthrough | Start three write-capable sessions in one workspace with distinct worktrees and keep them all visible. Run one full session over an SSH forwarded port and record its behavior. | Active sessions are grouped by workspace, each writes only in its own worktree, and the tunnel session works end to end with unchanged protocol semantics. |

## 8. Design handoff

Review the proposed transport and credential setup, the pilot's display-and-stop behavior for dialogs, and the API-process versus runtime restart boundary in Plannotator. Sequence the implementation issues after design approval. First prove the hosted Pi readiness and cancellation hooks and reserved-view launch. Then implement durable operation handling and progress, followed by authenticated transport and the laptop client. Use acceptance IDs A01–A10 and U01–U03 to link the work back to this design.
