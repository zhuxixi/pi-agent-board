# #315 补齐两条终端测试的 CI 失败日志

Drafted: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T14:28:18+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T14:39:59+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T14:59:29+08:00
Revised: letaicode-codex/gpt-6.2-sol (selected) · letaicode-codex/gpt-6.2-sol (physical) @ 2026-12-06T15:05:07+08:00

## 30 秒读懂

**这轮先补日志，让下次失败时知道该查哪里。** 12 月 2 日，主分支的 Node 22 作业只有这两条测试失败，Node 24 当轮通过。本机单独重跑两条都过了，根因还要靠 CI 的失败现场来定位。[那次 CI](https://github.com/zhuxixi/pi-agent-board/actions/runs/46812775975) · [本机对照](research/01-node22-serial-coverage-comparison.md)

- **D2 等不到终端第一屏。** 新日志会汇总测试程序输出、转发和界面显示三处已有的线索，帮助定位卡在哪一段。
- **Delayed-B 在检查画面前就退出了。** 新日志会带出测试程序记录的具体错误。
- **这轮能缩短排查时间。** 下一步是用失败记录找到原因并修复，再观察 Node 22 和 24 连续多轮的结果。如果 12 月 2 日那次只消掉这两条失败，其余结果照旧，那一轮就能通过。长期能少挂多少，还需要修复后的数据。
- **改动只涉及测试，主要风险是读结果时卡住或漏报。** 会模拟失败，确认测试仍判失败、原错误还在、新日志有大小上限，再用 Node 22 和 24 验证正常运行。

审批只需要判断是否同意先补日志、拿到证据再修。技术细节供实现和验收时查阅。

## 实现目标

让 CI 下一次失败时，从现有测试的失败信息中拿到足够证据，决定下一步查哪一段。`21A delayed-B` 要显示场景捕获的具体异常。`20B D2` 要显示超时当刻子进程、runner 和界面观察器各自已观察到什么。两条用例的普通运行与覆盖率运行共用诊断路径。

在 `072d18e` 上，本机 Node 22 的两项定向对照均通过。历史 CI 中，D2 在普通串行运行和开启覆盖率的串行运行里都出现过 F0 首帧超时。`delayed-B` 的 CI 日志只显示子进程退出码 1 和实验功能警告，无法直接区分基线、完整帧证明或其他阶段的异常。详见[调研 01](research/01-node22-serial-coverage-comparison.md)和[主分支失败作业](https://github.com/zhuxixi/pi-agent-board/actions/runs/46812775975/job/143226891559)。本切片的验收口径是可诊断性。`#315` 保持开启，后续根据真实红样本另行验证根因与修法。

## D1 · 等输出管道关闭，再报告 21A 场景异常

`test-support/pty-attach-timing-scenario.ts` 的 `withTrial` 已将错误栈放在 `trials[0].error`，CLI 输出结果文件和 stdout JSON。两份目标测试的 `runCli` 当前都在 `exit` 事件解析 stdout。此时父进程可能还没读完子进程的输出，D2 的摘要也会因此丢失。两份 `runCli` 共用新增的 `test-support/attach-evidence-diagnostics.mjs` 中的 `collectScenarioResult(child)`。该函数为已创建且有独立 stdout/stderr 管道的子进程收集 UTF-8 输出，等 `close` 后按原规则解析 stdout 最后一条非空行，返回 `{ code, signal, parsed, stderr }`。子进程无法启动时以原错误拒绝。两个调用方继续管理自己的进程启动、参数和临时目录。

同一模块提供纯函数 `describeDelayedBFailure(result)`。仅在 `delayed-B` 退出码失败时构造消息，其中 `trial.error` 是**日志标签**，取值来自已有 JSON 的 `trials[0].error`。保留起始错误行和栈，编码为 JSON 字符串以转义换行和控制字符。场景未生成有效结果或错误字段为空时写 `trial.error=unavailable`。消息同时带退出码、存在时的信号、已有的 stderr 尾部。日志中的错误值连同截断标记最多 2 KiB UTF-8，预算包含 JSON 转义后的字节，按完整字符截断。场景结果 JSON 沿用现有结构。

原有 `r.code === 0` 决定证据收集是否成功。后续界面内容、钩子、光标和虚拟时钟边界等断言保持原语义。覆盖率和普通模式使用相同的错误格式。

## D2 · 首帧超时摘要

`test-support/pty-attach-20b-scenario.ts` 的 `runDSingle` 使用 `waitFor` 等待 `kind === "frame"` 且投影行与 F0 字面内容完全一致。新增窄接缝 `waitForD2SeedCommit`，接收现有 F0 等待回调、准确的等待标签和保存诊断的回调。接缝恰调用一次等待回调。只有该回调抛出 `Error` 且 `.message` 为现有 `timed out waiting for: ${label}` 时，才同步尽力采集诊断。随后原样重抛同一个异常对象，由现有 `catch` 和 `finally` 处理。采集异常被隔离，保留 `status: "unavailable"` 的固定标记，并继续处理原失败。其他阶段和异常仍经过原有错误路径。

在进入 `finally` 关闭 TUI、向 runner 发退出指令或删除临时目录前，取一次快照。采集使用当前 trial 的已有捕获点。快照字段按以下来源生成：

| 来源 | 摘要字段 |
| --- | --- |
| fixture 的 `host.eventsPath` | `child.readStatus`，是否看到 `start`，是否看到 `stdout-write` 的 `frame === "F0"`，是否看到与该 F0 事件 `writeIndex` 相同的 `stdout-write-flushed`。缺文件、读取失败、只有部分可解析内容分别标记。 |
| runner 的 `P.screenLogPath(host.root, host.viewId)` | `runner.readStatus` 与读取的字节数，是否在可读内容中看到第一个非空 F0 字面行。它是 runner 写过目标内容的正向线索。 |
| 现有 `capture.txLines` / `capture.rxLines` | 由已发送 `hello` 且 `clientId` 以 `ui-` 开头的记录选定本 trial 的 UI socket id 集合。统计这些 id 上收到的 `hello`、`snapshot_begin`、`snapshot_end`、`output` 和 `view_proof` 条数，只输出计数。没有识别到 UI socket 则标记 `unavailable`。 |
| `side.observer` 与 `side.requestRenderLog` | 截至失败时的 render 请求数、observer write 数、`kind === "frame"` 的观测数，以及与当前 F0 等待谓词一致的帧数。可选输入缺失时显式标记 `unavailable`。 |

文件读取每个最多 64 KiB 前缀，截断或解析失败标为 `partial`。传输捕获按 chunk 尝试解析 JSON 行，可漏掉跨 chunk 分割的消息。所有标记和计数只表示在该采样点观察到的证据，`false` 或 `0` 不证明某事件从未发生。`screen.log` 标记也不表示 UI 收到完整画面。现有观察与捕获数据只在失败路径汇总，采集过程中不增加 socket 监听、轮询或定时器。

`waitForD2SeedCommit`、`collectD2SeedTimeoutEvidence` 和 `summarizeD2SeedTimeout` 从 `test-support/pty-attach-20b-scenario.ts` 导出。`collectD2SeedTimeoutEvidence` 是薄 I/O 层，读取所属 trial 的两个文件并传入纯函数 `summarizeD2SeedTimeout(input)`。仅在目标超时为失败的 iteration 记录附 `f0TimeoutEvidence`，并在该轮的 `summary.json` 和 `iterations.jsonl` 中保留。`runD` 每轮先记录后按原条件中止，现有 `iterations` 已携带该轮。`attach-evidence-diagnostics.mjs` 中的纯函数 `describeD2Failure(result)` 从解析后的 `trials[0].iterations` 读取第一条该字段存在的记录，将其附在现有 `infrastructureErrors` 摘要之后。场景未输出有效 JSON、结果缺少 `trials` 或 `iterations`、或未采到 `f0TimeoutEvidence` 时，沿用已有失败摘要和 stderr 尾部，省略首帧快照字段。`test/pty-attach-20b.test.mjs` 仅在 D2 的退出码失败分支调用此函数。新增摘要使用固定键、状态、数值和布尔值，序列化后至多 2 KiB，超限写固定的状态标记。原始错误仍可见。成功运行只走原有取证路径。

## 验收

新增测试集中在 `test/attach-evidence-diagnostics.test.mjs`。该文件直接导入 20B 场景模块，依仓库规则进入串行 process 相位。A1–A4 的定向命令可单独运行该文件。实现计划将验收项绑定到具体测试。合成负例通过测试调用接缝，常规 CLI 沿用已有参数和环境配置。

| ID | 自动化层级 | 命令 | 通过标准 |
| --- | --- | --- | --- |
| A1 | 单元，`describeDelayedBFailure` | `node --test test/attach-evidence-diagnostics.test.mjs` | 输入模拟 CI 的退出 1、警告与结构化 `trial.error`，诊断出现原始等待标签和栈。缺失、无效 JSON 对应的 `null`、空错误字段及信号都有可读退路。对长字符串、Unicode、换行和控制字符验证 2 KiB 字节上限、首行保留和截断标记。 |
| A2 | 单元，D2 汇总与 I/O | 同 A1 | 从相关 F0 写入和回调、指定 UI 客户端与合成观察中提取计数。验证排除其他 socket 和 F1、缺失或不可读文件、部分 JSONL 与超长文件、无证据与零计数的区别，以及固定摘要的 2 KiB 上限。使用独立临时目录覆盖文件读取，保留状态而省略原始载荷。 |
| A3 | 单元与静态接线，D2 受控超时 | 同 A1 | 用同一错误消息的拒绝回调验证采集恰一次、原错误原样重抛、采集故障保留状态，成功和其他失败的采集次数为零。静态检查真实 F0 调用、清理前采集与 `f0TimeoutEvidence` 的三个独立落点（返回的 iteration、`summary.json`、`iterations.jsonl`）。将合成的失败记录送入 `describeD2Failure`，验证摘要与原错误同时可见。另以 `parsed: null`、缺少 `trials`、缺少 `iterations` 和无快照记录为负例，验证格式化器保留现有失败摘要和 stderr 尾部。 |
| A4 | 单元、集成与静态接线，两条 CLI 的受控失败 | 同 A1 | 用事件与流替身按 `exit`、最后一段 JSON、`close` 的顺序送入 `collectScenarioResult`，验证在 `close` 前未返回、完整 JSON 可读，覆盖启动失败的拒绝以及有信号或无效 JSON 的结果。另用真实合成子进程分别输出预制的 21A 和 D2 失败 JSON、退出 1。验证两个真实消息格式化函数各自拿到对应证据。静态检查两份真实 `runCli` 均调用同一收集函数，各自退出码失败分支使用相应的格式化函数。 |
| A5 | 自动化集成与仓库验证 | Node 22 串行运行 `node --test --test-concurrency=1 --test-name-pattern='^step 20B D2:' test/pty-attach-20b.test.mjs` 和 `node --test --test-concurrency=1 --test-name-pattern='^step 21A delayed-B CONTRACT:' test/pty-attach-timing.test.mjs`。另在 Node 22 普通与 c8 环境重跑同两条目标测试。完整验证使用 `npm run verify`。 | 目标用例均实际运行且通过，D2 完整跑完 30 轮，delayed-B 的边界断言成功。测试无额外诊断输出。汇报完整验证退出码及已有失败，仓库覆盖率沿用既有阈值。 |

定向 c8 命令沿用调研 01 的 `c8 --no-check-coverage --reports-dir <tmp> --temp-directory <tmp> node --test …`，仅定向探针关闭阈值检查，验证实际 V8 文件覆盖到 runner 与 scenario。若完整验证因同一偶发失败退出，则记录为失败和有诊断的观察样本，不能以定向通过代替完整结果。

## 交付边界

变更集中在 `test/` 和 `test-support/`，复用仓库现有的两条测试。CI、生产逻辑、超时、重试、跳过策略、覆盖率阈值和其他签名沿用现有约定。采集依赖场景走到自己的错误处理和 stdout 输出。进程被外部杀死、网络包不足以解析、或操作系统无法提供文件时，按当前证据与缺失状态报告。

合并后的真实观察单独记录。首次复现时优先用 `trial.error` 或 D2 快照定位下一调查点。后续没有真实失败时汇报观察窗口与样本数，根因状态仍开放。受控验收可证明诊断通路，即使 CI 暂未再复现。
