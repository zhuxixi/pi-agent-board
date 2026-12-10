# Pi Agent Board 远程会话设计

起草：letaicode-codex/gpt-6.2-sol（所选模型）· letaicode-codex/gpt-6.2-sol（实际运行模型）@ 2026-12-06T19:25:29+08:00
修订：letaicode-codex/gpt-6.2-sol（所选模型）· letaicode-codex/gpt-6.2-sol（实际运行模型）@ 2026-12-06T19:25:29+08:00
修订：letaicode-codex/gpt-6.2-sol（所选模型）· letaicode-codex/gpt-6.2-sol（实际运行模型）@ 2026-12-06T19:57:30+08:00
修订：letaicode-codex/gpt-6.2-sol（所选模型）· letaicode-codex/gpt-6.2-sol（实际运行模型）@ 2026-12-06T20:33:28+08:00
修订：letaicode-codex/gpt-6.2-sol（所选模型）· letaicode-codex/gpt-6.2-sol（实际运行模型）@ 2026-12-06T21:00:41+08:00
修订：kimi-coding/k3.1-pro（所选模型）· kimi-coding/k3.1-pro（实际运行模型）@ 2026-12-06T22:02:47+08:00

**状态**　架构草案，待使用方评审。第二轮独立复核发现 0 个阻塞项，本稿已纳入该轮的 3 项细化。PTY 执行方式已确定。本轮评审需确认网络传输、部署方式和试点如何处理对话框。

[GitHub 议题 #314](https://github.com/zhuxixi/pi-agent-board/issues/314) · [PTY 执行方式决策](decisions/0001-pty-first.md) · [现有架构调研](research/01-current-boundaries.md) · [PTY 生命周期调研](research/02-pty-lifecycle.md)

## 1. 首版范围

Board 在笔记本上运行，沿用用户的终端设置。工作站通过 Board 现有的伪终端（PTY）runner 运行交互式 Pi。首版支持一台已配置的执行工作站和由运维人员登记的多个工作区。工作区是项目分组，包含一个仓库和该仓库下的一个或多个会话。Board 显示工作区内的所有活跃会话，以及选中会话的最新助手回复预览、工具活动和有限范围的已保存对话。

用户操作流程必须与本地操作一致。在笔记本上打开 Board，选择工作区后看到该工作区下的所有活跃会话。选择任意会话并 Attach 进去，看到实时终端输出。如果 Pi 需要回答，在同一个 Attach 视图里原地回答。从 Board 创建新会话或排队追问。Detach 返回工作区列表而不丢失会话。笔记本断线期间，工作站继续执行。重连后，客户端可以重新找到同一个会话并刷新进度。

首版必须包含完整的远程终端 Attach，覆盖键盘输入、鼠标事件、终端尺寸调整、实时屏幕更新，以及通过现有 PTY attach 组件原地回答交互问题。这不是后续里程碑。自动同步工作副本和多工作站调度属于后续范围。现有本地会话继续走 Board 的本地执行路径。笔记本分别管理本地和远程会话条目的引用，远程条目以 `(workerId, sessionId)` 标识。

### 在强算力工作站上并行运行大量会话

笔记本是瘦客户端。多个 agent 会话在工作站上并发运行。试点验证同一工作区下至少 3 个并发会话，每个会话使用独立的 Git worktree 或独立工作副本。实际容量取决于工作站的 CPU、GPU 和内存。设计不预设固定上限，超过 3 个时记录实测吞吐和故障。

工作站不必与笔记本处于同一局域网。SSH 隧道（本地或远程端口转发）可以把笔记本连接到防火墙后的强算力工作站，必要时通过云中继。应用协议在隧道内走 TLS，SSH 提供额外的传输加密和端口可达性。试点包含一次隧道会话，验证转发端口端到端可用。

| 决策 | 理由 | 评审状态 |
| --- | --- | --- |
| 复用现有 PTY runner 和宿主内的 Board 扩展 | 可以复用会话历史、宿主所有权和结构化状态。Board 的 JSON runner 每轮都会启动 Pi。采用 Pi RPC 需要再做一套运行时集成。 | 方向已确定 |
| 在工作站的本地运行时之上提供会话 API | 进程 ID、文件、终端套接字和协调器的状态命令都留在工作站。网络调用方通过 API 获得明确的操作结果和重试规则。 | 待评审 |
| 首版用 HTTPS 提交命令，通过服务端发送事件（SSE）接收进度 | 试点需要一问一答的命令接口，以及从服务端流向客户端的进度更新。第 6 节按这一场景比较加密 WebSocket 和 gRPC。 | 待评审 |
| 由运维人员登记可写工作区 | 工作站根据稳定的工作区 ID 查找工作副本。试点为首个会话使用专用工作副本，并发会话使用独立 worktree。 | 待评审 |
| 首版即包含完整的远程终端 Attach | 通过经认证加密的通道复用现有 `PtyAttachComponent`。转发键盘、鼠标、尺寸调整和终端输出。交互问题在 Attach 视图内原地回答。 | 首版必需 |
| 工作区是含并发会话的项目分组 | 工作区列出其活跃会话。每个可写会话拥有自己的工作副本或 worktree。Board 按工作区分组，而不是按单个进程分组。 | 首版必需 |

## 2. 组件与部署

会话执行状态、本地进程身份、队列和已保存的对话都以工作站的记录为准。Board 根据客户端保存的状态显示界面，并单独跟踪连接。断线后，界面会标明当前显示的是上次确认的状态。执行状态的每次变化都以工作站的观测为依据。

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

使用带版本的 Linux 发布包固定 Pi、Board、Node.js、原生 `node-pty` 和项目工具链的版本。工作站发布包将 `@earendil-works/pi-coding-agent` 固定为 1.8.0，并使用 Node 22.23.4。发布清单记录 Board 修订版本、运行时版本和启动程序路径。只有启用宿主控制时才加载的集成代码，要使用发布包中的 Pi 1.8.0 做类型检查。现有客户端和本地扩展仍沿用各自的兼容构建方式。执行服务使用独立的 Board 根目录和 Pi 配置，从发布包加载 Board 扩展和获准使用的项目工具。API 账户拥有请求与事件数据库以及 TLS 密钥。执行账户拥有工作副本、Board 目录和执行回执。更换发布包时保留这两个账户各自的数据目录。

工作区映射到一个基础 Git 工作副本。每个可写会话在工作区下获得自己的 worktree 或独立克隆。Board 按工作区 ID 对会话分组。运维人员登记工作区根目录和允许的最大并发可写会话数。试点默认每个工作区允许 3 个并发会话。每个会话有唯一会话 ID 和自己的会话文件。工作区列表显示活跃会话及其当前状态。运维人员可以在远程 Attach 视图中打开任意会话。

用 systemd 分别托管 `pi-agent-board-remote-api.service` 和 `pi-agent-board-remote-executor.service`。每个服务单元都指向已安装发布包的入口，并使用自己的操作系统账户和控制组。PTY runner、Pi 和协调器都留在执行服务的控制组内。单独重启 API 服务时，执行服务继续运行，已交给它的工作可以完成。API 服务恢复后，用执行适配器的回执核对队列。需要完整关闭时，依次停止 API 服务、停止 API 到执行服务的 socket 单元以禁用套接字激活，再停止执行服务。检查执行服务控制组内的进程是否全部退出。确认原宿主已经退出后，把尚未结束的运行标为中断，并保留已保存的对话。用户明确提出请求后才开始下一轮运行。

以 `createService()` 和现有的有归属 PTY 宿主启动及恢复流程为基础，为已预留条目 ID 的远程会话新增 PTY 专用启动入口。确认宿主归属且宿主控制连接就绪后，才提交首条提示词。PTY 预检或启动失败时，工作站会报告明确错误。原有看板仍可使用现有的回退路径。工作站根据登记的运行环境和工作区确定模型与工作目录。客户端从工作站报告的工作区 ID 与能力中选择。 [Board 服务与任务派发](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L2189-L2247) · [有归属的宿主启动流程](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L417-L515)

## 3. 会话操作与恢复

### 3.1 创建与重试

API 分配会话 ID（即预留的 Board 会话条目 ID），以及首条提示词对应的运行 ID。API 在同一事务中提交两个 ID、请求指纹和入队的提示词，之后才返回回执或联系执行适配器。所有写操作共用唯一键 `(workerGeneration, principalId, requestId)`。用操作类型、目标和归一化后的请求内容计算指纹。重试的键和指纹一致时，返回原先记录的 ID 与最新已知结果。指纹不同则返回 `409 request_conflict`。返回已保存的结果前，重新检查工作区权限。客户端在发送前保存请求键和工作站世代标识，以便在重连或重启后找回丢失的回执。

首次受理创建请求的事务同时预留工作副本。预留前解析并检查登记的工作副本，启动前再由执行适配器复核。只要工作副本仍被占用，竞争的创建请求就会收到 `409 workspace_busy`。启动、恢复和归档期间都适用这条规则。试点使用专门为 Board 预留的工作副本。第 3.4 节的归档操作会释放工作副本，并保存已有对话。

执行适配器在会话条目锁内初始化预留的会话，或补齐上次缺失的初始化记录，同时保留已有状态和会话历史。它复用现有的宿主租约，确保该会话条目只有一个身份匹配且归属明确的宿主。先将 Pi 启动到空闲状态，再走与追问相同的受控路径提交首条提示词。现有的会话条目创建和协调器命令去重都发生在网络请求处理之后。 [创建会话条目](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/store.mjs#L473-L521) · [协调器与宿主归属](https://github.com/zhuxixi/pi-agent-board/issues/91)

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

### 3.2 追问与停止确认

为每条提示词分配工作站运行 ID，并绑定到当前受管宿主实例。一次运行涵盖一条用户提示词及 Pi 随后执行的工作，包括 Pi 的自动重试。现有宿主状态会把 `currentRunId` 设为空，新的远程操作状态单独保存运行身份。API 负责持久化先进先出的队列。工作站创建的远程会话只从这条路径接收提示词。宿主内的扩展和服务的状态核对仍提供预览和运行观测。对工作站管理的远程会话条目，跳过现有的 `agent_end` 终态分类及追问队列投递，并让所有空闲宿主清理入口都排除这些条目。工作站根据带运行 ID 的状态管理派发、取消和空闲判定，跟踪到 `agent_settled` 为止。执行适配器确认宿主就绪并记录上一轮结果后，才提交下一条提示词。派发操作前，先将其标为交接中。这个状态变更与提示词受理、归档受理使用同一套串行事务。 [宿主状态生成](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L1017-L1045) · [现有追问行为](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L2258-L2341)

API 用稳定的操作 ID 把任务交给执行适配器。执行适配器先按该 ID 记录认领，再启动宿主、提交提示词或请求取消。重复交接返回已有回执。即使 API 停止服务，执行适配器也会在自己的持久存储中记录对应的宿主实例、提交证据和结束时的观测。恢复时，若完整的执行记录确认该操作还未被认领，可以用相同的操作 ID 重试此次交接。执行适配器通过唯一认领和串行执行处理并发到达的交接。若已有认领，则查询同一个仍在运行的 Pi 实例及持久化观测。核实原宿主仍在运行后，继续管理该宿主。证据不足以确定提示词是否已提交时，记录 `outcome_unknown` 并暂停自动投递，等运维人员处理。迟到的观测仍更新原操作 ID 和运行 ID。网络超时或确认丢失后，原有认领继续有效。执行适配器确认没有尚可执行的挂起交接后，运维人员可在工作站本地把结果不明的操作关闭，并保留其未决结果。如需先让宿主退出才能确认，就先停止受管宿主并核实它确已退出。把恢复操作记在原回执上。用户需要替换提示词时，应发起新请求。

在宿主内的 Board 扩展中加入只供工作站使用的本地控制路径。每个宿主实例同一时间只受理一条待处理提示词。在 Pi 进程中验证宿主归属和空闲就绪状态，在调用 `pi.sendUserMessage()` 前绑定运行 ID，并保留提交和结束观测，直到执行适配器确认已持久保存。自动重试期间维持绑定，等 Pi 完成这一轮且执行适配器记录结果后再解除。`submitted` 记录 Pi 扩展 API 已被调用。运行是否开始及如何结束，由另外的观测报告。在限定时间内没观测到运行开始时，报告提交被拒绝或结果不明。

客户端用具体的 `runId` 指定要停止的运行。宿主处理程序在同一个回调中核对当前宿主实例和运行，两者都匹配才调用 Pi 的取消 API（`ctx.abort()`）。用带运行 ID 的 `agent_settled` 观测确认实际结果。`aborted: true` 表示这一轮已经中止。自然完成时保留实际结果。远程路径把 `agent_end` 当作进度事件，因为 Pi 仍可能重试或继续运行。收到停止回执后，可以持续显示 `stop requested`（已请求停止），直到取得运行已结束的证据。在限定时间内无法观测到结果时，显示结果不明。之后到达的匹配观测仍可补齐结果。如果宿主消失，把未结束的运行标为 `interrupted`，并保留提交结果中的不确定性。试点还要检查受支持的对话框打开时能否取消。 [现有停止入口](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/runtime/service.mjs#L2349-L2362) · [现有 runner 中断逻辑](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/runner/pty-runner.mjs#L2041-L2053)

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

### 3.3 进度与重连

每个会话的事件流游标由持久化的世代标识和单调递增的序号组成。工作站将 Board 状态和观测到的运行结果整理为会话快照，在同一个数据库事务中保存每次发布的更新、序号和对应快照。首次订阅发送序号为 `S` 的快照，再发送序号大于 `S` 的更新。实时流读取同一批已提交的记录，可以在有写入时被唤醒，也可以轮询数据库。两种方式都以数据库记录为唯一事件来源。

重连时，如果客户端有与游标匹配的缓存状态，就从上次已应用的游标继续。游标绑定工作站世代、会话 ID 和序号。客户端缺少基准快照、游标指向另一条流、序号领先于工作站或已超出历史保留范围时，先发新快照。生成快照与选择待回放的事件时，读取同一份已提交的状态。客户端略过重复更新，发现缺口就请求新快照。新快照恢复当前运行、队列、待回答的问题和最新预览。另设经身份验证的读取操作，返回最近一段已保存的消息。即使进度历史过期，这段对话仍可保留。API 输出经清理的文本字段，并移除终端控制序列。 [现有会话条目状态生成](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/events.mjs#L334-L354) · [现有终端流边界](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/terminal-attach-protocol.mjs#L358-L395)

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

| 故障场景 | 应有行为 |
| --- | --- |
| 笔记本断开连接 | 工作站继续运行任务和处理队列。笔记本标明状态待更新，直到重连后确认当前状态。网络恢复后远程 Attach 通道自动重连。 |
| API 进程重启 | 恢复请求记录和持久化的游标。按原会话和运行 ID 关联仍在运行的执行适配器所保存的回执与宿主观测。恢复接收入队请求前，先按这些 ID 核对处理中的请求。为重启前已 Attach 的会话重建远程 Attach 通道。 |
| 宿主内的 Pi 或 PTY runner 丢失 | 在工作站上核实宿主归属并确认进程已经退出。显示运行已中断，保留已保存历史，并清除当时打开的对话框状态。保留未派发的队列项供运维人员查看，并标明须明确重新提交。解决先前的不确定性、替代宿主就绪后，用户可以明确发出追问来恢复会话，由此开始一个新运行 ID。远程 Attach 视图显示明确的重连或重启提示。 |
| 提交可能已经送到另一进程 | 查找匹配操作、宿主实例和运行的执行适配器持久化记录或实时观测。证据无法确认结果时，记录 `outcome_unknown`。问题解决前暂停该会话的自动投递。 |
| 更换持久卷或从备份恢复 | 按第 2 节完整关闭服务，包括禁用套接字激活，并检查执行服务控制组内的进程是否已经全部退出。离线恢复流程在重新受理请求前设置新的工作站世代标识，并挂起从备份继承的未结束操作，等待人工恢复。启动时确认 API 服务和执行服务使用同一世代。笔记本作废旧快照，保留旧的未决请求供人工检查，并重新取得基准快照。工作站拒绝旧世代的写操作。普通服务重启沿用当前世代。 |

### 远程终端 Attach 传输

首版通过经认证、加密的网络通道承载现有 PTY attach 协议。笔记本上的 `PtyAttachComponent` 连接到远程 attach 端点，而不是本地 Unix socket。端点按会话和宿主实例划分。通道转发现有消息类型：`hello`、`input`、`resize`、`interrupt`、`subscribe_terminal`、`detach`、`terminate`、`editor_state` 和终端输出帧。客户端使用相同的 `createTerminalAttachClient` 状态机和快照/订阅逻辑。唯一变化是传输层：组件打开到工作站 attach 端点的 WebSocket（或等效安全通道），而不是本地 socket 路径。

attach 端点验证客户端证书并授权会话。工作站把远程连接映射到本地宿主 socket。终端输出帧从 runner 流向笔记本。键盘输入、鼠标事件和尺寸调整命令从笔记本流向 runner。Pi 提出的交互问题出现在 Attach 视图中。用户通过与本地会话相同的键盘或鼠标交互作答。Detach 关闭网络通道并返回工作区列表。宿主和会话继续运行。

attach 端点与会话 API 分离。它承载原始终端帧，而不是结构化 JSON。会话 API 处理创建、追问、停止、归档和进度。attach 端点处理交互式终端。两者使用相同的客户端证书和工作区授权。attach 端点绑定到会话和宿主实例。网络断开后重连会重新建立通道，并从最后的终端游标恢复。 [现有 Attach 客户端](https://github.com/zhuxixi/pi-agent-board/blob/928b114c6742878427a04d1d4196c001c416c6dd/src/core/terminal-attach-client.mjs#L1-L120)

### 3.4 归档并释放工作副本

归档操作关闭该会话的远程 Attach 通道，并将客户端返回工作区列表。会话仍可在 Board 历史记录中查看。用户可以从笔记本 Board 归档会话。API 按串行事务处理归档受理、追问受理和派发。验证权限并查找已有回执后，按顺序检查以下条件。存在需要在工作站本地处理的未决操作时，返回 `409 recovery_required`。有活跃运行或仍可能执行的交接时，返回 `409 session_busy`。还有待派发的提示词时，若缺少显式确认，则返回 `409 queued_follow_ups`。确认字段为 `discardQueued: true`。用户确认后，只取消工作站能够证明尚未交接的提示词。将会话设为 `archiving` 的事务同时记录取消结果。从此刻起，API 阻止该会话启动新运行，并保留对工作副本的预留。

归档过程中，执行适配器在启动宿主和提交提示词所用的同一把会话条目锁内，持久化一道归档屏障。此后该会话的宿主启动和迟到的提示词交接都会被拦住。执行适配器沿用现有生命周期流程关闭空闲宿主，并持久记录 runner 和 Pi 的退出证据。无法确认关闭结果时，维持 `archiving` 状态和工作副本预留，并记录诊断信息。API 重启后会继续核对同一个操作。执行适配器确认屏障生效且宿主退出后，在一次事务中将会话标为 `archived`，同时释放工作副本。重试归档会返回同一回执，后来会话的预留仍然有效。归档后的会话可以在 Board 的历史记录中查看。用户可以用新的请求 ID 在已释放的工作副本上创建另一个会话。

## 4. Board 与工作站之间的 v1 协议

路径、进程身份和执行配置均由工作站本地解析。每次请求都携带经过验证的身份。写操作的 `Idempotency-Key` 请求头中的 UUID，就是回执和操作查询使用的 `requestId`。`Board-Worker-Generation` 请求头携带从工作区列表取得的当前世代标识。写操作和操作查询都必须带上这一请求头。世代不匹配时返回 `409 stale_worker_generation`。

| 方法与路由 | 输入与响应 |
| --- | --- |
| `GET /v1/workspaces` | 返回工作站的身份与世代标识，以及调用者有权使用的工作区 ID、显示名称和已启用能力。 |
| `POST /v1/sessions` | 接收 `workspaceId` 和 `prompt`。提交包含 `requestId`、`sessionId`、`runId` 和操作状态的回执。首次写入返回 `202`，重试时返回同一组 ID 和当前状态。 |
| `GET /v1/sessions` 和 `GET /v1/sessions/{sessionId}` | 返回获准访问的会话摘要或完整状态快照。列表默认返回当前会话，可通过 `includeArchived=true` 查询历史。快照包含会话状态、活跃运行及其阶段、队列状态、最新工具活动和助手回复预览、待回答问题及游标。 |
| `GET /v1/sessions/{sessionId}/transcript` | 返回最近保存的 20 条用户和助手消息，每条设有大小上限，按时间从早到晚排序。有截断时明确标记。 |
| `GET /v1/sessions/{sessionId}/events?after=<cursor>` | 返回 `text/event-stream`。游标为可选参数，调用方原样传递。每个事件携带游标 `id`、`sessionId` 以及该序号对应的状态。事件类型为 `snapshot` 和 `session_updated`。心跳使用注释行，游标保持原值。 |
| `POST /v1/sessions/{sessionId}/follow-ups` | 接收 `prompt`。确认原宿主丢失后，用户可带上 `resumeInterrupted: true` 明确请求继续。返回包含新运行 ID 和队列状态的回执。工具对话框仍在等待回答时返回 `409 needs_answer`，恢复事项尚未解决时返回 `409 recovery_required`。 |
| `POST /v1/sessions/{sessionId}/stop` | 接收期望停止的 `runId`，返回请求回执。快照和操作结果反映观测到的最终状态。 |
| `POST /v1/sessions/{sessionId}/archive` | 可带上 `discardQueued: true` 作为确认。受理向 `archiving` 的状态转换后返回回执。存在尚未交接的提示词且缺少确认时，返回 `409 queued_follow_ups`。按第 3.4 节的规则释放工作副本。 |
| `GET /v1/operations/{requestId}` | 在调用方的授权范围内返回操作类型、相关 ID 和当前结果。回执丢失后，客户端可以用保存的世代标识与请求键查找。 |
| `GET /v1/sessions/{sessionId}/attach` | 升级为 WebSocket（或等效安全通道），承载现有 PTY attach 协议。验证客户端证书并授权会话。转发键盘、鼠标、尺寸调整和终端输出帧。交互问题在 Attach 视图内回答。 |
| `GET /v1/workspaces/{workspaceId}/sessions` | 列出工作区内的活跃会话。返回会话 ID、名称、当前状态和最新助手回复预览。Board 按工作区分组。 |

回执状态区分已记录或排队、动作已提交、结果已观测、请求被拒绝和 `outcome_unknown`。运行有独立的身份和阶段。协议为越权访问工作区或会话、目标已失效、协议版本不支持，以及工作站无法启动 PTY 运行时等情况定义稳定的错误。兼容性由路由版本和报告的能力决定。客户端接受新增字段，遇到不支持的流数据时重新获取快照。协议主版本不兼容时须使用匹配的客户端。

试点在工作站当前世代的整个生命周期内保存请求历史，缩减已结束请求的内容后，继续保留操作键、指纹、ID 和结果。每个会话的进度最多保留 7 天和 1,000 条更新，先达到的限制为准。输入、输出和流缓冲均设上限。处理缓慢的客户端可在重连后从游标恢复。笔记本将未决写请求和最后一次应用的游标写入私有本地存储。确认收到回执后，清除已保存的提示词内容。

API 将事务日志、队列和进度视图写入本地 SQLite。试点可使用固定版本 Node 22 提供的 `node:sqlite`。执行适配器拥有独立的执行回执存储。它核对所管理的宿主并持续收集观测，这些工作独立于 API 和笔记本的连接。Board 协调器继续把自己的状态写入本地记录，Pi 负责会话历史。工作站专用依赖仅通过工作站的入口加载，本地 Board CLI 继续支持原有 Node 版本。

## 5. 安全与运维

试点采用带双向身份验证的 TLS 1.3。Board 根据配置的信任根验证工作站证书链和主机名。工作站验证客户端证书，并将允许名单中的证书指纹映射到稳定的授权主体。每次执行命令、读取数据和订阅事件流，都依据该主体已登记的工作区授权检查权限。重试和重连继续使用同一套授权。监听服务绑定在供笔记本连接的私有网络接口上。后续新增的传输方式沿用这套基线。 [TLS 1.3](https://www.rfc-editor.org/rfc/rfc8446) · [gRPC 身份验证](https://grpc.io/docs/guides/auth/)

通过独立渠道发放凭据，并在相应客户端或 API 账户下，以受限权限保存私钥。证书轮换期间，允许同一授权主体同时使用新旧证书。移除证书或工作区授权后，关闭受影响的订阅并阻止后续请求，已建立的连接也适用。这项策略约束 API 访问。已受理的运行继续遵循正常生命周期。只有工作站的 API 服务对网络开放监听。API 到执行服务的套接字目录由 systemd 管理。systemd 通过 `pi-agent-board-remote-executor.socket` 提供一个归 API 账户所有、权限为 `0600` 的 Unix 套接字。执行服务从 systemd 接收监听文件描述符，并阻止 runner 和 Pi 子进程继承它。在应用账户中，只有 API 账户能以客户端身份连接。每个受管 PTY 实例单独使用一条限执行环境访问的本地控制通道。执行服务核对通道与宿主实例的绑定，再接收该实例的命令或观测。这些检查用于防止同一执行信任域内的过期消息被送到错误实例。Pi 和获准使用的工具共用执行账户。

应把工具访问已授权工作副本视为高权限操作。试点假定一名受信任的操作人员、一份登记的工作副本，以及一组获准使用的项目工具。让执行账户只具备访问专用 Board 状态、工作副本和有限权限 Pi 模型服务凭据所需的权限。API 的工作区授权决定客户端能调用哪些会话操作。Pi 工具的文件系统访问受执行账户的操作系统权限约束。笔记本的凭据留在笔记本上，执行账户无法访问 API 的 TLS 密钥和请求数据库。应保护持久化目录与备份。提示词、工具输出和会话历史保存在应用数据中，服务诊断只记录操作 ID、事件类型和错误码。对请求内容、连接、队列受理和进度保留分别设置资源上限。

## 6. 传输方案比较

各方案都采用带身份验证的 TLS，并遵守同一套工作区授权、命令 ID、回放规则和重启语义。选型影响接口形式和部署成本。

| 候选方案 | 与试点的适配性 | 需要评估的成本 |
| --- | --- | --- |
| HTTPS 提交 JSON 命令，SSE 推送更新 | 命令采用常规请求和响应，进度单向推送。可用带版本的 JSON 契约和明确的恢复游标。 | 需要 SSE 客户端和事件流生命周期管理。 |
| 基于 TLS 的 WebSocket | 一条双向连接适合后续需要频繁输入或传输终端数据的场景。 | 在同一连接上，需要自行关联命令和响应，并定义多路复用及重连规则。 |
| 基于 TLS 的 gRPC | Protobuf 模式和生成的客户端提供带类型的公开契约。单请求单响应调用与服务端流可覆盖拟议操作。 | 增加 HTTP/2 依赖，以及模式生成工具和兼容规则。回放与持久化请求身份仍由服务实现。 |

试点的命令和进度路径提议使用 HTTPS 加 SSE。远程 Attach 的终端通道使用基于 TLS 的 WebSocket。上文的服务保证同样适用于任何 gRPC 实现。如果日后需要为第二种语言生成客户端桩代码，或远程 Attach 设计确认需要双向流，再重新评估选型。 [gRPC 服务与流式通信概念](https://grpc.io/docs/what-is-grpc/core-concepts/)

### SSH 隧道作为网络路径

工作站可能位于防火墙或 NAT 之后。SSH 隧道可以通过云中继（腾讯云、GCP、AWS 或任何 SSH 主机）把工作站的 HTTPS 端口暴露给笔记本。笔记本连接到转发后的本地端口。应用协议（HTTPS + SSE + WebSocket）在隧道内运行。SSH 自带加密和主机密钥验证。试点包含一次隧道会话，验证转发端口端到端可用。隧道是部署细节，协议不变。 [SSH 端口转发](https://man.openbsd.org/ssh.1)

## 7. 用户流程与验收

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

### 自动化验收

下表列出的测试文件是计划新增的实现产物。测试使用临时状态和工作区夹具，单独运行并跟踪所启动的进程，确保测试结束后可以清理。按测试性质纳入仓库现有的单元测试阶段或串行进程测试阶段。实现阶段以 `npm run verify` 为验收门槛。调研中记录的 6 个测试覆盖的是已有本地行为。 [已运行的本地测试](research/02-pty-lifecycle.md#local-verification)

| ID | 测试层级与拟用命令 | 通过条件 |
| --- | --- | --- |
| A01 | 单元测试 · `node --test test/remote-contract.test.mjs` | 请求解析会检查路由版本、ID、大小限制和请求内容。写操作请求头、回执和查询使用同一个 UUID。拒绝旧世代的写操作。等价请求的指纹一致，操作、目标或请求内容变化时指纹随之变化。 |
| A02 | 集成测试 · `node --test test/remote-worker.integration.test.mjs` | 并发重复创建或响应丢失后的重试，均沿用原会话 ID、运行 ID，且最多只有一个受管宿主。请求内容冲突、工作副本已有预留或工作副本已失效时，在启动前拒绝。补齐缺失的初始化记录并保留已有状态。PTY 不可用或宿主没有就绪时，在首条提示词交接前返回明确错误，JSON 启动次数为 0。 |
| A03 | 集成测试 · `node --test test/remote-worker.integration.test.mjs` | 分别在 API 提交、执行适配器认领和提示词提交后中断交接。找回已知回执，挂起结果不明的操作，将迟到回执归入原运行。验证先进先出投递、超时报告、恢复，以及宿主丢失后通过新运行 ID 明确继续会话。验证未完成恢复时返回 `409 recovery_required`，对话框待回答时拒绝请求并返回 `409 needs_answer`。从备份恢复两份临时存储，验证只有执行服务以匹配世代启动后才接收新世代的操作，恢复出来的旧操作保持挂起，并拒绝旧世代写请求。 |
| A04 | 集成测试 · `node --test test/remote-hosted-control.integration.test.mjs` | 默认测试套件通过注入 Pi 上下文和生命周期事件来驱动宿主控制实现。确认自动续行期间触发 `agent_end` 时，运行仍保持活跃，并跳过旧路径的队列投递、终态分类和空闲宿主清理。针对已结束运行或其他宿主实例的停止请求应保留当前运行。分别验证提交、中止后结束、自然结束，以及在限定时间内无法确认结果的情况。 |
| A05 | 集成测试 · `node --test test/remote-progress.integration.test.mjs` | 订阅过程中产生的更新在快照之后到达。重连按顺序回放仍保留的更新。遇到重复更新、历史过期或游标不匹配时，可以恢复到最新状态。心跳前后游标相同。缓冲占满后，接收缓慢的订阅端可以重连。进度过期后仍能读取有限范围的最近对话，送到渲染端的预览和对话文本已清除终端控制序列。 |
| A06 | 集成测试 · `node --test test/remote-transport.integration.test.mjs` | 用本地测试证书和临时工作区验证对端身份及工作区权限。轮换期间两张证书映射到同一个授权主体。撤销证书或工作区权限会阻止后续请求，并关闭受影响的事件流。诊断记录不含测试提示词和工具文本。 |
| A07 | 集成测试 · `node --test test/dashboard-remote.test.mjs` | 断线时保留选中的远程条目，并标明上次确认的状态有待更新。界面区分已排队、`needs_answer`、`recovery_required`、结果不明和已观测结果。匹配的回执会清除已保存的提示词。工作站世代变化会使缓存状态失效，未决请求仍可查看。验证本地和远程操作的路由，以及归档后的历史。 |
| A08 | 构建与冒烟检查 · `node --test test/remote-bundle.test.mjs` 和 `npm run pack:dry` | 在临时安装目录中检查声明的入口、systemd 单元和扩展路径。按发布包固定的 Pi 版本对宿主控制集成做类型检查。发布清单指定 Pi 1.8.0。本地入口在受支持的版本基线上可独立于工作站依赖启动。 |
| A09 | 集成测试 · `node --test test/remote-worker.integration.test.mjs` | 有活跃运行或仍可执行的交接时返回 `session_busy`，有未决操作时返回 `recovery_required`，有未派发提示词且缺少确认时返回 `queued_follow_ups`。获得确认后，归档事务将这些提示词标为已取消。无法确认宿主退出时，维持 `archiving`、保留预留并记录诊断。覆盖与派发并发、持久化归档屏障后收到迟到交接、`archiving` 期间重启、回执丢失后重试等场景。旧会话记录仍可读，工作站核实退出并释放工作副本之后，第二个会话才可预留该工作副本。验证归档会关闭远程 Attach 通道并将客户端返回工作区列表。 |
| A10 | 试点必做集成测试 · `PI_BOARD_REMOTE_REAL_PI=1 node --test --test-concurrency=1 test/remote-hosted-control.real.test.mjs` | 通过已安装执行服务的预留会话条目 PTY 专用入口，调用现有 runner 并启动真实的 Pi 1.8.0。确认受管宿主已启动且宿主控制通道已就绪后才发送首条提示词，随后验证提示词绑定、自动续行、取消和结束。于 U01–U03 前运行。显式运行时，发布包缺失、版本不匹配或 PTY 不可用都应使测试失败。 |

| A11 | 集成测试 · `node --test test/remote-attach-relay.integration.test.mjs` | 经授权的 Attach 通道保持快照到实时输出的顺序，原样转发键盘、鼠标和尺寸调整，支持原地作答，拒绝未授权会话，断线后可恢复，并在归档时关闭通道、返回工作区列表。 |

#### 测试接入点

- **A01–A03：** 请求解析、指纹计算、队列及恢复决策使用纯逻辑。工作副本解析、SQLite 事务、宿主启动和进程间通信（IPC）由适配器完成。测试注入时钟、启动程序和提交、认领、投递处的同步卡点，按实际观测到的阶段触发重启。
- **A04：** 运行及宿主身份核对、状态归约与 Pi 输入输出分离。注入提示词投递和取消回调，驱动宿主扩展真实注册的生命周期处理逻辑。
- **A05–A07：** 游标验证、文本清理、客户端状态归约和授权决策独立于真实套接字和渲染。在临时数据库保存进度，使用本地回环 TLS 监听地址。通过后端接口向看板提供受控的快照、回执和连接状态变化。
- **A08–A09：** 从临时安装目录检查发布包路径与类型解析。在归档受理、屏障持久化、宿主退出确认处设置同步卡点，验收预留事务时控制这些阶段的顺序。
- **A10：** 在 7700K 上，从与发布包中 Board 修订版本相同的工作副本运行测试文件，并将 `PI_BOARD_REMOTE_BUNDLE_DIR` 指向已安装的试点发布包。测试使用临时状态、专用测试工作副本和隔离的套接字，从发布包启动执行服务。测试客户端通过执行服务的带类型接口提供预留的会话 ID。本地回环上的模型服务夹具按确定性规则提供合成 Pi 响应，可控制等待和重试，无需真实模型服务凭据。在夹具检查点暂停宿主就绪，确认卡点解除前首条提示词都未提交。该测试经过执行服务到 runner 的真实启动路径。A04 继续纳入标准测试阶段。

### 双机验收

在笔记本和 7700K 安装同一份已评审的 Board 构建，准备好试点证书和专用工作副本，并通过 A10 后执行这些检查。确认正在运行的服务和宿主内扩展报告的修订版本及组件版本与发布清单一致。工作站提供给运维人员的诊断信息包括实际观测到的 `node-pty` 后端、宿主实例 ID 和运行 ID。

| ID | 步骤 | 通过条件 |
| --- | --- | --- |
| U01 | 在笔记本上打开一个含三个活跃会话的工作区。选择其中一个并 Attach，看到实时终端输出。在该会话中触发一个问题并在 Attach 视图中回答。Detach 返回工作区列表。运行期间断开连接，重连后排队追问，在它运行期间请求停止。结束后归档会话，从历史列表打开旧对话，再在同一工作副本新建会话。 | Board 按工作区分组活跃会话。远程 Attach 显示实时输出并允许原地回答。Detach 保留会话。断线重连恢复同一会话。归档保留历史，工作站确认释放工作副本后才允许新建会话。 |
| U02 | 确认 API 到执行服务的套接字归 API 账户所有，权限为 `0600`，并检查执行服务启动的 PTY 子进程没有继承监听文件描述符。记录宿主和运行 ID，再单独重启 `pi-agent-board-remote-api.service`。另做一次运行，记录执行服务的 `ControlGroup`，可用 `systemctl show` 查询。按第 2 节完整关闭，确认三个单元均为 inactive，且记录的控制组已移除或其 `cgroup.events` 中的 `populated 0` 表示已无进程。使用相同持久化目录启动 socket、执行服务和 API 单元，再明确发出恢复请求。 | 宿主控制使用独立通道。只重启 API 时，同一个受管宿主和活跃运行都保留。完整重启后，旧运行显示为已中断，对话仍可读。只有用户明确请求，才启动新运行。 |
| U03 | 触发一个真实且受支持的提问工具，在对话框仍打开时从笔记本请求停止。观测 Pi 的结束事件和工作站报告。 | 笔记本显示 `Needs answer` 和待回答的问题。记录对话框能否取消，并核实界面展示的结果。如果无法观测到取消结果，先保留对话框停止支持的待定状态，等待范围决策。 |

| U04 | 并发与隧道走查 | 在同一工作区启动 3 个可写会话，各自使用独立 worktree，并同时保持可见。再通过 SSH 转发端口完整跑通一次会话并记录结果。 | 活跃会话按工作区分组，每个会话只写自己的工作副本，隧道中的会话端到端可用，协议语义不变。 |

## 8. 设计交接

在 Plannotator 评审拟议的传输与凭据方案、试点中对话框显示和停止的行为，以及单独重启 API 与完整重启运行时各自的边界。设计批准后，再排定各实现议题的顺序。先验证宿主内 Pi 的就绪与取消事件，以及预留会话条目的启动路径。然后实现持久化操作处理与进度流，接着实现带身份验证的传输和笔记本客户端。使用验收编号 A01–A10 和 U01–U03 对照设计与实现。
