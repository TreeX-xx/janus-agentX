---
{
  "schema": "harness-note/2",
  "id": "f44b4764-36d8-4472-bc3b-97d6fa39b5e9",
  "kind": "decision",
  "lifecycle": "implemented",
  "created": "2026-12-08T06:22:06.506Z",
  "updated": "2026-12-08T07:04:12.120Z",
  "module": "note://62b44166-82f0-41ff-838d-e2b02388ed06/86c2d794-3be5-4807-b0fb-1f63c1baa910"
}
---

# Harness 响应、工具调用与会话恢复

## 评审基线

独立 CLI 基于 `4df4c44`，桌面 JanusX 基于构建清单 `1dbc7002`，其共享核心使用 `d61fe001`。两者都已有流式增量、工具审批、文件哈希、checkpoint、纠偏及上下文压缩。评审保留这些能力，衡量每个成功任务的总轮次、工具输入及响应延迟。

空工作区、固定模型标识、SDK 网络边界模拟、相同文本结束事件。工具定义按实际序列化 JSON 的 o200k_base 编码计数，请求体按 UTF-8 字节计数。模拟回报的 usage 不计作线上账单。

| 请求或配置 | 工具数 | 定义 token | 首请求字节 | 模型轮次 |
|---|---:|---:|---:|---:|
| 请用一句话解释 TCP | 22 | 4365 | 25473 | 1 |
| 同上，增加 24 个 MCP 工具 | 46 | 7020 | 37577 | 1 |
| 同上，显式空白名单 | 0 | 0 | 3762 | 1 |
| 请解释如何修复这个报错 | 28 | 5020 | 28524 | 2 |

空白名单使请求体缩小 85%，提示中仍出现无法调用的 todo、ask 和工程流程。提问中出现“请…修复”会被恢复逻辑解释为尚待执行的写操作。独立引擎同批先写后读时读到旧值，桌面引擎按相邻只读分组能读到新值。工具创建文件成功后中断下一次模型请求，文件存在、内存有完成记录，恢复的会话却只有用户消息。会话存储还会逐轮同步重写整份快照。

CLI 创建会话时逐个连接 MCP 服务并列出工具。两个本地服务各返回 12 个工具、各延迟 150 ms，七次会话创建的中位数从 3 ms 增至 434 ms。声明 50 KiB 的工具结果上限在单行 65536 字节时保留了全部输入，模拟 MCP 工具的模型侧结果为 65575 字节。只实现 Chat Completions 的模拟端点收到 Responses 请求并返回 404。普通 400 错误仅因含有 context 就产生第二次请求。上述边界另做回放，原有 12 个测试文件、131 项测试通过。

## 设计依据与验收

| 范围 | 实现方向及复核条件 |
|---|---|
| 用户授权 | 咨询只回答，仓库分析只读，明确委托执行才补做修改。保持明确命令、显式工具白名单和 WorkflowX 任务约束。覆盖中英文解释、实际执行和后续轮次。 |
| 调度 | 保持模型调用的依赖顺序，仅相邻的独立读取并行。每个调用按 ID 配对，取消、steering、最后询问的既有语义可回归。 |
| 恢复 | 工具完成时保存可追溯的回执。取消、模型错误或重开会话时仍能看到已完成操作。未知结果通过文件哈希、checkpoint 或命令记录核实。兼容旧快照，采用追加持久化。 |
| 场景 | 问答、翻译和写作直接回答，提到具体文件时提供读取。代码分析使用搜索、分段读取、目录、Git diff。开发按需开放编辑、验证与长命令，发布动作按意图启用。外部文档按连接器发现能力。无人值守入口按调用方权限限制并返回结构化结果，避免提供真人问答工具。 |
| MCP | 普通会话启动独立于握手，按任务选择或搜索服务和工具，发现可复用并支持取消、离线和关闭。常用工作区工具直接可调用。 |
| 结果预算 | 所有模型可见结果采用统一上限，兼顾 UTF-8、token 预算、单行、结构化数据及工具自己的续读提示。详情和模型视图各自保留合适的信息。 |
| 传输 | 明确区分 Chat Completions 与 Responses，结构化判别上下文溢出、无效参数、限流与中断。支持增量时仅复用同一供应商、配置与未改变的前缀。 |
| 测量 | 固定模型、推理力度与仓库快照，分别测冷/热启动、首个可见事件 P50/P95、就绪至执行等待、模型轮数、缓存与未缓存输入及成功率。离线测试验证协议和状态，真实模型才能验证线上账单和任务质量。 |

Pi 将编程和只读工具分别组合，顺序工具构成执行屏障，并以追加 JSONL 持久化。Codex 延迟发现长尾工具，在进入模型历史时统一截断输出，并在前缀与非输入设置一致时复用响应。长尾工具多一个发现步骤的成本需要和成功任务总轮数一起衡量。[Pi 工具集](https://github.com/earendil-works/pi/blob/67ebaa97bd652f58c05c95e925783443cfd284ad/packages/coding-agent/src/core/tools/index.ts#L164-L179) · [Pi 调度](https://github.com/earendil-works/pi/blob/67ebaa97bd652f58c05c95e925783443cfd284ad/packages/agent/src/agent-loop.ts#L518-L532) · [Pi 持久化](https://github.com/earendil-works/pi/blob/67ebaa97bd652f58c05c95e925783443cfd284ad/packages/coding-agent/src/core/session-manager.ts#L1200-L1217) · [Codex 工具发现](https://github.com/openai/codex/blob/a288a05db820a4e4fa414141f69f8c1a3902d6b4/codex-rs/core/src/tools/handlers/tool_search.rs#L76-L110) · [Codex 结果预算](https://github.com/openai/codex/blob/a288a05db820a4e4fa414141f69f8c1a3902d6b4/codex-rs/core/src/context_manager/history.rs#L890-L901) · [Codex 增量传输](https://github.com/openai/codex/blob/a288a05db820a4e4fa414141f69f8c1a3902d6b4/codex-rs/core/src/client.rs#L1853-L1887)

## 已实现的行为与逐项复查

| 项目 | 复查结论 | 验证入口 |
|---|---|---|
| 指令与场景 | 默认 auto 区分对话、仓库只读和执行。咨询里出现“修复”不会触发追加写入请求。只读模式支持分段读取、搜索、目录和 Git 取证。含明确执行步骤的混合委托仍可调用开发工具。宿主白名单、WorkflowX 和审批继续限制执行。CLI 显式 read 或 chat 跨工作流切换生效。 | cli 的 harness-routing、janus-agent 的 chat-turn、chat-turn-maintenance 和 chat-local-tools，以及 chat-core 的 smoke |
| 提示与 Schema | 每次请求以实际可用工具生成系统提示。纯问答提供零个工具，无交互端收起 ask_user，未提供 todo_write 时不追加待办提醒。工作区里编辑文件不再顺带开放 Git 发布。调用任务程序仍可指定自己的工具集合。 | harness-routing 检查发给 SDK 的工具名和提示，transport-wire 检查实际 HTTP 路径，离线基准检查首包 |
| 调度与取消 | 相邻只读调用可同时执行。写入、命令和外部调用隔开前后两组，runLast 的交互在批末进行。按调用传递 AbortSignal，取消 MCP 调用后同一会话可继续工作。 | agent-core 的 janus-agent-loop、runtime-tool-adapter、既有 steering 与 runtime 测试，以及 node-hosts 的 mcp |
| 崩溃恢复 | CLI 在副作用前写入 started，在结束时用同一 turnId 和 callId 替换为最终回执。进程退出留下 started 时恢复提示要求核实目标。流式取消或后续请求出错时已完成的写入保留。文件存储串行追加，兼容旧 JSON 快照、断行及重开。普通 TUI 启动打开空对话，原会话继续出现在切换器里。 | tui-conversations 的两个实际创建文件用例从另一个存储实例读取回执，另测旧快照、损坏尾行及排队保存。TUI 改动卡按实际回执显示路径、diff 和可选 checkpoint |
| MCP 加载 | 会话创建只读取用户配置。mcp_search 可限定服务，在同次搜索中并行连接至多三个服务，共享同一服务的在途握手。每次最多开放六个匹配工具，下一次推理即可按其真实 schema 调用。固定白名单可仅预热命名服务。活动连接断开后移除其旧工具，下次显式发现重新握手。调用沿用绑定工作区、network 风险和宿主审批。 | harness-routing 启动真实 stdio 服务，从发现到执行共三次推理。mcp 测试验证缓存、未选服务保持 idle、拒绝审批、取消、断线与关闭 |
| 输出预算 | 先投影运行时结果，再按 UTF-8 字节、行数和估算 token 设限。当前上下文剩余额度分给同批结果，截断提示计入额度。原始工具详情留给 UI 和审计。单行 65,536 字节复测为 40,000 字节，MCP 模型视图为 39,997 字节。 | output-budget、runtime-tool-adapter、上下文预算套件，以及独立与桌面引擎的同批先写后读和大输出回放 |
| 协议与重试 | 官方 OpenAI 地址默认 Responses，其他兼容地址默认 Chat Completions。可用提供商配置 protocol 或两种 CLI 入口的 --protocol 覆盖。按状态码、错误代码及窄错误文本判别窗口耗尽。普通参数 400、鉴权失败和取消没有压缩重试。429/5xx 沿用已有的有限重试，产生可见进度后避免重放。 | transport-wire、vercel-stream-adapter、chat-compaction、chat-turn 中工具已完成后溢出的恢复用例 |
| 增量传输 | 仅在 CLI 提供商显式设置 incrementalResponses 为 true 且选择 Responses 时启用存储响应。状态只活在一次 sendTurn 内。模型、推理力度、工具集和用户及助手消息前缀完全匹配时才发送差量。压缩、换工具或新对话采用完整输入。服务端明确返回 previous_response_not_found 且尚无可见进度时，只重发当前推理。 | transport-wire 使用真实 SDK 与模拟 HTTP，验证第二次请求仅含 function_call_output、前缀被编辑、设置变化、另一个 turn、失效 ID 回退 |
| 工程验证工作流 | CLI 的独立评估入口先从固定验收项生成测试计划，由宿主真正执行，再向评估轮提供结果。Note 文件监听在挂上监听后补扫一次，后续扫描串行并采用同一份快照比较和推进游标。 | CLI 的 harness-mode、workflowx，harness-node 的 review-tests 和 watcher，janus-agent 的 workflowx-executor |

CLI 的普通交互默认选择 auto。强制只读可运行 `janus chat --tool-profile read -- "分析仓库中的认证逻辑"`。只支持 Chat Completions 的服务可通过 `--protocol chat-completions` 指明协议。MCP 发现需要一次额外的模型决策，适合数量多、使用频率低的连接器。以宿主白名单提供的工具可直接调用。文件回执提供本地会话恢复，内存存储、磁盘写入失败以及机器掉电后的持久性需由部署端另行保障。

## 固定回放结果

Node 24.20.0，同一台机器，同一份 README，推理力度 medium。每个版本每种场景新建 20 个会话，共 160 次。模型 HTTP 替身输出固定文本或一个真实工作区读取调用。MCP 两个独立 stdio 进程各暴露 12 个定义并在列举时等待 150 ms。所有 160 个回放均达成固定断言，读取场景另检查真实 workspace.read 完成回执。下表的时间从创建会话到首个文本、推理或工具事件，单位毫秒。短任务的进程热身和操作系统调度会影响小数位。

| 请求 | 首包工具数 | 工具定义 token | 首包字节 | 推理轮次 | 首个可见事件 P50 / P95 |
|---|---:|---:|---:|---:|---|
| 一句话解释 TCP | 22 → 0 | 4365 → 0 | 25473 → 814 | 1 → 1 | 1.90 / 4.49 → 1.05 / 3.84 |
| 解释如何修复报错 | 28 → 0 | 5020 → 0 | 28524 → 822 | 2 → 1 | 1.30 / 3.88 → 0.71 / 1.06 |
| 相同 TCP 问题，配置 24 个 MCP 工具 | 46 → 0 | 7020 → 0 | 37577 → 814 | 1 → 1 | 443.63 / 450.53 → 0.60 / 0.81 |
| 实际读取 README.md | 22 → 9 | 4365 → 1519 | 25459 → 8724 | 2 → 2 | 1.48 / 2.86 → 0.97 / 2.30 |

MCP 配置场景的会话创建 P50 / P95 从 439.62 / 447.41 降至 0.36 / 0.56 ms。真实读取的工具就绪到派发 P50 / P95 从 0.07 / 0.15 变为 0.05 / 0.07 ms。无 MCP 的 TCP 会话创建 P95 从 2.46 变为 2.63 ms，单独看创建阶段没有稳定收益。工具定义 token 按实际 HTTP 请求的 tools 数组计算，空数组记零。不含系统提示、消息或推理输出。请求体缩小的百分比不代表整轮账单降幅。

构建后运行 `node scripts/bench-harness.mjs . 20`，第一个参数也可指向已构建的历史 checkout。设置 `JANUS_BENCH_SCHEMA_DIR` 可导出四份固定样例的工具定义供 o200k_base 计数。复测真实端点时保留同一模型、努力等级、仓库快照、服务集及成功断言，分别报告冷、热会话。SDK 报告缓存命中时，用各轮 promptTokens 减 cachedInputTokens 求和，再按成功任务计费。供应商没有提供缓存字段时将其标为未知。此轮未接入真实用户凭据，线上首字、计费和开放式任务质量仍需线上样本。

## 验证记录

在 xdo 中由 Main Agent 逐项复查并运行对应测试。最终执行 `npm run build`、`npm run typecheck` 和 `TMPDIR=/private/tmp npm test`。八个 workspace 共 122 个测试文件，1,216 项通过，2 项由原套件跳过。macOS 使用规范化的临时目录路径，使固定工作树和 Node 测试权限目标一致。Note 语料核验为 71 份 v2 文档、0 个错误。单仓索引有 9 条既有读侧诊断，来自未绑定到该索引的相关仓库。桌面固定包接入、对照全量测试和宿主差异记录在 JanusX 的 Agent 模块。[桌面接入记录](../../../../JanusX/.agents/notes/agent/janus-agent-chat-alignment.md)
