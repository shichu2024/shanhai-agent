# 山海司（Shanhai）· Agent 工程平台 Runtime

以规格定义 Agent，以运行时执行 Agent，以证据认识 Agent，以演进治理 Agent，以本机门户操作 Agent。

核心验证链：**定义（Spec）→ 执行（Runtime）→ 证据（Trace）→ 评估（Evaluation）→ 验收（Acceptance）**，
TypeScript + SQLite（WAL）模块化单体，密钥零落盘（T3 发布安全）。

- 实现规格（唯一输入来源）：`docs/spec/A0–A6`
- 演进轨迹：第一阶段最小 Runtime → 第二阶段安全与版本治理（审批/Reviewed/灰度/记忆/演进）→ 第三阶段落盘面与发布扫描硬化 → 第四阶段 MCP 外部工具（青龙）→ 第五阶段证据存取/能力断言/洞察趋势 → 第六阶段山海门户（server + 初版 UI）→ 第七阶段门户界面重设计（现 UI）。各阶段设计与验收文档见 `docs/phase1` … `docs/phase7`。

## 快速开始

```bash
npm install
npm run build                                    # tsc 产出 dist/
cp config.example.json config.local.json         # 按需修改 baseUrl / 模型白名单（已入 .gitignore）；baseUrl 须为 https:// 端点，仅回环主机名的 http:// 放行；redaction.rules 省略即默认规则集（本地 rules 只增不减，见「发布安全」）
export SHANHAI_ANTHROPIC_AUTH_TOKEN=<你的密钥>    # T3：密钥仅环境变量注入，仓库只留占位
npm test                                         # 2580 项测试，statements 覆盖率 100.00%（vitest v8 工具链 v5 口径；25 条结构性不可达语句以 v8 ignore 注解移出分母，对应 24 行注解）、branches 97.96%（5737/5856，TASK-460 实测：基线 main `c183308` 97.88% = 5507/5626，覆盖 +230 / 分母 +230 / 未覆盖 ±0——第九阶段 9-1b 实验运行器（`modules/experimentRunner.ts` / `experimentArm.ts` / `independence.ts`（三个新文件）+ `experimentRun.ts` / `registry.ts` / `db.ts`）新增分支全覆盖，门值不动；此前 TASK-459 含返修 R1 实测：基线 main `79e263b` 97.84% = 5405/5524，覆盖 +102 / 分母 +102 / 未覆盖 ±0——第九阶段 9-1a 实验准入判据（`modules/admission.ts` / `modules/experimentRun.ts`（新文件）+ `db.ts` `experiment_run` 表）新增分支全覆盖，门值不动；此前 TASK-457 实测：基线 main `93399d7` 97.84% = 5405/5524，纯文档 + 探针批零 src 改动，与基线持平；此前 TASK-439 实测：基线 main `b57f36f` 97.67% = 4913/5030，覆盖 +2 / 分母 +2 / 未覆盖 ±0——`portal/chatService.ts` dispatch 对 created 回合（经生产写路径不可达，纵深保留）的出队跳过分支留痕，新增分支全覆盖，门值不动；此前 TASK-438 含复核返修 R2 实测：基线 main `b7b0115` 97.63% = 4864/4982，覆盖 +49 / 分母 +48 / 未覆盖 −1——第八阶段 8-3 工具 + 审批 + 演示（`providers/demoChat.ts`（新文件）、`portal/ui/chatView.ts` / `chatConversationPage.ts` / `chatData.ts` 首次使用指引分支 + 委托等待链接 + 显式刷新解除续跑中、`modules/toolExecutor.ts` Trace 预览字段）新增分支全覆盖，门值不动；此前 TASK-436 实测（含返修轮 1）：基线 main `6c9ea6f` 97.28% = 4223/4341，覆盖 +641 / 分母 +641 / 未覆盖 ±0——第八阶段 8-2 Chat 页（`portal/ui/` 五个新文件 `chatConversationPage` / `chatData` / `chatPage` / `chatView` / `sseParser` + 路由 / 导航 / 首页切换 + 任务页来源列 + 任务详情页续跑 202 新形态消费面）新增分支全覆盖，门值不动；此前 TASK-428 实测：基线 main `6926143` 97.17% = 4055/4173，覆盖 +168 / 分母 +168 / 未覆盖 ±0（含返修 R1）——第八阶段 8-1b 端点 + 流 + 关停（`portal/chatStream.ts`（新文件）+ SSE 尾读与 done 三条件、`/api/chat` 七端点、续跑前置与入口统一、会话分页 / 删除、closeAllConnections）新增分支全覆盖，门值不动；此前 TASK-424 实测：基线 main `7eb1cb5`（含 #137）97.06% = 3908/4026，覆盖 +147 / 分母 +147 / 未覆盖 ±0——第八阶段 8-1a 执行底座（`--no-recover` 与 startup 拆分、spawnRun 泛化、会话表与 ChatService；含反方返修 R1：spawn 同步抛错防护 + 早夭重试上限）新增分支全覆盖，门值不动；此前 TASK-417 返修并入后实测：基线 main `5a3ef44` 97.06% = 3908/4026，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0——`portal/ui/approvalsView.ts` 快照字节量条件式在 sink 本体加 `esc()`，不增分支，逐文件 `approvalsView.ts` 46/46 臂不变，无「已覆盖 → 未覆盖」回退；此前 TASK-422 实测：基线 main `88e5d3d` 97.05% = 3887/4005，覆盖 +21 / 分母 +21 / 未覆盖 ±0——第八阶段 8-0 任务级活性标记（owner 心跳 + 恢复扫描活性判据 + 门户无条件 startup）新增分支全覆盖，门值不动；此前 TASK-393 实测：基线 main `ba153c5` 97.03% = 3886/4005，覆盖 +1 / 分母 ±0 / 未覆盖 −1——补用例闭合 `portal/ui/agentsView.ts:140:binary-expr` 的 `?? '—'` 兜底臂（`tests/wp393-agents-view-mission-fallback.test.ts`），逐文件 `agentsView.ts` 70/71 → 71/71；此前 TASK-402 实测：基线 main `b08088e` 97.03% = 3886/4005，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0，返修 R1 后对返修前 PR 头 `ef8190a` 逐文件复核同为 ±0（`agentsView.ts` 新增一处 `esc()` 调用不增分支）；此前 TASK-401 实测：基线 main `6652002` 97.01% = 3866/3985，覆盖 +20 / 分母 +20 / 未覆盖 ±0；此前 TASK-378 实测：基线 main `bf1037f` 96.99% = 3867/3987，覆盖 −1 / 分母 −2 / 未覆盖 −1；此前 T3 终审延后项 TASK-405 实测：基线 main `5e26eee` 96.99% = 3867/3987，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0——`scripts/releaseScan.ts` 的日志控制字符转义与按名文本白名单补 7 项均不新增分支，`config.ts` 属覆盖率既有排除面；此前安全修复批 C TASK-400 实测：基线 main `24cfb5b` 96.99% = 3840/3959，覆盖 +27 / 分母 +28 / 未覆盖 +1；此前安全修复批 B TASK-399 实测 3840/3959：基线 main `2cfdc35` 96.93% = 3738/3856，覆盖 +102 / 分母 +103 / 未覆盖 +1；此前缺陷修复 TASK-397 实测 3738/3856：基线 main `40e218c` 96.88% = 3700/3819，覆盖 +38 / 分母 +37 / 未覆盖 −1；此前安全修复批 A TASK-398 实测 3700/3819：基线 main `0559338` 96.88% = 3698/3817，覆盖 +2 / 分母 +2 / 未覆盖 ±0；此前缺陷修复 TASK-375 实测 3698/3817；基线 main `27d62a3` 96.84% = 3682/3802，覆盖 +16 / 分母 +15 / 未覆盖 −1；branches 全局门值立自 TASK-364、第九十八批进档 ≥96.6、TASK-393 进档 ≥96.7，见「质量门注记」）
```

配置文件查找次序：`SHANHAI_CONFIG` 环境变量指定路径 → `./config.local.json`（无配置即拒绝启动，`src/config.ts`）。

环境变量速查：

| 变量 | 作用 |
|---|---|
| `SHANHAI_ANTHROPIC_AUTH_TOKEN` | 模型密钥（`authTokenEnv` 声明于 config） |
| `SHANHAI_CONFIG` | 配置文件路径覆盖 |
| `SHANHAI_DATA_DIR` | 数据目录（默认 `<repo>/data`） |
| `SHANHAI_PORTAL_PORT` | 门户端口（须为 1-65535 整数，非法值拒启动） |
| `SHANHAI_PORTAL_TOKEN` | 门户 Token 显式覆盖（显式 Token 不自动拉浏览器） |

## CLI 命令表

以 `src/cli.ts` usage() 为准；未知旗标一律 fail-fast（见下节）。

```bash
# Agent 版本环
shanhai agent register <spec.json> [--by <who>] [--from-candidate <candidateId>]
shanhai agent release <agentId> <versionId> [--no-pointer] [--by <who>]
shanhai agent review <agentId> <versionId> [--by <who>]          # Draft→Reviewed，diff 检视清单逐项确认
shanhai agent deprecate <agentId> <versionId> [--by <who>]
shanhai agent rollback <agentId> <versionId> [--by <who>]
shanhai agent canary set <agentId> <versionId> --weight N        # 灰度目标须 Released 且 ≠ current
shanhai agent canary clear <agentId>
shanhai agent promote <agentId>                                   # canary→current + 清零；判据为建议，决定权留人
shanhai agent report <agentId> [--since <RFC3339>]               # 分组通过率 + promote 判据 + 旁挂三单列
shanhai agent list <agentId>
shanhai agent show <agentId> [<versionId>]
shanhai agent card <agentId> [versionId]                          # Agent Card 只读派生导出；缺省当前指针版本
shanhai agent insight <agentId> [versionId] [--since <RFC3339>] [--json]   # 自我认知报告（只读现算）

# 任务执行
shanhai task create <agentId> <input.json> [--by <who>] [--draft|--reviewed]
shanhai task run <taskId> [--strategy native|prompt] [--resume] [--resumed-by approve-spawn|manual-resume] [--no-recover]   # --no-recover = 本次启动只做内置工具登记、跳过崩溃恢复扫描（门户拉起的回合 / 续跑子进程专用，恒带；D-46 口径 = 执行语义同构，恢复豁免为允许差异）
shanhai task cancel <taskId> [--by <who>] [--force]               # --force = abort 立即中止/跨进程登记
shanhai task get <taskId>

# 人工审批（L3 高风险工具）
shanhai approval list [--pending]
shanhai approval show <requestId>
shanhai approval approve <requestId> [--by <who>] [--detach]      # 只写 decision；默认前台 spawn resume
shanhai approval deny <requestId> [--by <who>] [--reason <text>]  # 任务级终局 → Cancelled(approval_denied)

# 工具登记与 MCP
shanhai tool register --file <def.json> [--by <who>]              # 登记/重登记工具；等级只升不降
shanhai tool list [--kind builtin|external] [--risk L0..L4]
shanhai tool show <toolId>
shanhai tool retire <toolId> [--by <who>]
shanhai tool mcp connect <name> [--yes] [--by <who>]              # 发现→确认清单→批量登记；--yes 全按缺省 L3

# 认知与演进
shanhai memory list [--agent <agentId>]                           # 白泽记忆；顺带惰性全量校正
shanhai evolution list                                            # 女娲演进候选；顺带惰性聚合
shanhai evolution show <candidateId>
shanhai evolution confirm <candidateId> [--proposed-change <text>]
shanhai evolution dismiss <candidateId>

# 证据与能力断言
shanhai evidence show <ref>                                       # ref=<kind>:<id>（task/trace_event/failure/memory，eval 预留位）
shanhai evidence task <taskId>                                    # 任务全链证据链（只读派生）
shanhai capability list [--agent <id>] [--kind capability|limitation] [--status candidate|active|retired]
shanhai capability add <agentId> --kind <capability|limitation> --statement <text|--statement-file <path>> [--evidence <ref,...>] [--by <who>]
shanhai capability confirm <capabilityId> [--by <who>]
shanhai capability retire <capabilityId> [--by <who>]
shanhai capability trend <agentId> [--since <RFC3339>] [--until <RFC3339>] [--bucket day|week]

# 举证查询
shanhai query t1 <taskId>                                         # T1：Trace → 生效 Spec 版本
shanhai query t2 <versionId>                                      # T2：版本 → 全部越权尝试与拦截点
shanhai query t2p <versionId>                                     # T2′：版本 → 全部 L3 审批请求及裁决

# 门户（见下节）
shanhai portal [--port N] [--host H] [--dataDir <dir>] [--no-open] [--print-url]

# 发布安全扫描
npm run release-scan                                              # 命中=1 / 干净=0 / 未扫描=2；豁免根自检加 --allow-exempted-root；本地 config.local.json 的 scan 段只增不减（见「发布安全」）
```

### 未知旗标 fail-fast（两级守卫）

- **顶层命令族**（`src/cliFlags.ts`）：`--` 开头且不属于该命令已知旗标集合 → 报错退出（含旗标名与支持清单），先于 Runtime 构造——不建库不写状态，零副作用。`--by` 为全命令通用值旗标。
- **portal 子命令**（`src/portal/server.ts`）：同样 fail-fast，且 portal 无位置参数面——多余位置参数也拒绝。
- 手误形态（如 `--resum`、`--print-ur`）不会被静默忽略，直接报错而非改变语义。

## 山海门户（本机操作台）

```bash
shanhai portal                          # 常驻本机操作台；缺省 127.0.0.1:7780
shanhai portal --port 18080 --host 0.0.0.0
shanhai portal --dataDir <dir>          # 数据目录：旗标 > SHANHAI_DATA_DIR > <repo>/data
shanhai portal --no-open                # 不自动拉起浏览器
shanhai portal --print-url              # 打印带 Token 的访问 URL 后退出（不启动服务、零副作用）
```

- **页面**：麒麟·对话（首页 `#/chat` + 会话页 `#/chat/:id`，第八阶段 8-2 起为默认落点）、任务（列表/详情，列表含「来源」列：对话 / 对话·演示 / 委托 / CLI）、审批（队列/详情）、观测（总控/能力矩阵/演进/证据）、Agent 目录与详情——hash 路由（`src/portal/ui/routes.ts`）。
- **对话入口 UI（第八阶段 8-2）**：`#/chat` 左侧会话列表 + 右侧输入区与 Agent 选择器（Agent 由用户显式选择；候选 = `GET /api/chat/bootstrap` 的已发布 Agent，`defaultAgentId` 非空则预选；无候选时显示设置指引）；`#/chat/:id` 消息流 = 用户消息 + 回合卡片（状态徽章 / 过程时间线：工具卡片默认折叠、无预览字段显示「预览不可得」/ 审批卡片三态 / 最终回复：纯文本 + 围栏代码块 / 链接区 / 失败说明去技术化）。新回合经 SSE（`fetch` + `ReadableStream`，Token 走请求头；`src/portal/ui/sseParser.ts` 解帧）流式渲染，断流退避重连（全量重放 + `eventId` 去重）；`done` 帧按 `taskStatus` 分支：终态渲染回复、`paused` 渲染审批卡片、非终态回落 3s 轮询 `GET /api/tasks/:id`（不把「流结束」显示为「回合结束」）。输入框占位与运行态文案统一为「回复在处理完成后一次显示」；同会话在途回合时发送框上方常驻「本条不含上一轮上下文」提示且发送框保持可用。「调度排队回合」为手动兜底（存在排队回合 ∧ 槽位占用 ∧ 本会话无运行中回合时出现）。
- **对话演示模式（第八阶段 8-3）**：配置 `providers.demo: { models: ["demo-chat"] }`（与 `providers.anthropic` 互斥，同时配置 / 两者皆无均 fail-fast）启用零密钥 `DemoChatProvider`（`src/providers/demoChat.ts`，strategy 固定 native、不进配置）：末条用户消息含「列出」或「文档」→ 调用 `docs-list`；含「委托」→ `task-delegate`（目标固定 `chat-worker-demo`，L3 审批）；其余回复样例文本；工具决策只看本轮 `message`，`historyBlock` 不作指令源。`chat.agentId`（门户缺省对话 Agent）与 `chat.historyTurns`（缺省 3，1–10）接线门户；三份样例 Spec 在 `specs/`（`chat-assistant.json` 生产 / `chat-assistant-demo.json` + `chat-worker-demo.json` 演示），注册与发布保持手动（页面指引按演示 / 生产分支提示所需文件，不自动注册）。门户以演示提供方启动时显示演示模式标识；对话页「刷新」或回合卡片「重试」为操作者显式刷新，会解除本地「续跑中」状态并重新读取审批状态（轮询刷新不解除）；委托等待挂起（子任务等待处置）的回合卡片提供「子任务详情」与「审批页」入口，审批与续跑仍在审批页 / 任务页完成，不在对话内编排。Trace 事件 `tool_call_requested` / `tool_call_executed` 自 8-3 起带 `argsPreview` / `resultPreview`（`JSON.stringify` 截断至 2048 字符 + `previewTruncated`，经脱敏管道），工具卡片折叠展示；8-3 之前的事件显示「预览不可得」。
- **Token 自动送达**：首次启动自动生成 Token（`data/portal/token`，POSIX 0600）；每次启动自动拉起默认浏览器，Token 经 URL fragment 带外注入，前端读取后即从地址栏抹除（`src/portal/browser.ts`）。显式 config/env Token 不拉起浏览器；`--no-open` 为逃生口。
- **新浏览器会话再取**：`shanhai portal --print-url` 只读解析既有 Token 构造访问 URL，打印后退出——粘贴到浏览器打开即自动保存并从地址栏抹除。从未首启（无 Token）时报错并指引先完成首启。
- **通配绑定与私网访问**：`--host 0.0.0.0`（或 `::`）时 Host 头校验放行回环形态与私网/链路本地字面 IP（10/8、172.16/12、192.168/16、169.254/16、fc00::/7、fe80::/10），公网域名与公网字面 IP 仍拒绝（防 DNS rebinding，`src/portal/auth.ts`）。
- **认证与写面**：所有 `/api/*` 要求 Bearer Token；POST 强制 `application/json`（违者 415），请求体上限 1 MiB（超限 413）。写操作全部经既有 Manager（零旁路），resume 走 detached 子进程。
- **崩溃恢复**：任何启动（CLI 命令 / 门户启动）都会把**无活性 owner** 的 Running 遗留终局化为 Failed(CrashRecovery)——执行进程进入 Running 时写入 owner 标记并每 10s 心跳（`task_record.ownerPid` / `ownerHeartbeatAt`，第八阶段 8-0），心跳 60s 内视为存活进程执行中，启动恢复扫描跳过并计入 `liveOwnerTasks`（不误杀在途任务；可容忍不超过约 1 分钟的休眠）。**owner 进程已退出时，60s 内的启动不恢复；60s 后的下一次启动恢复，或立即用门户显式崩溃恢复**（`POST /api/portal/crash-recovery`，强制语义：操作者确认进程已不存在，终局化全部 Running，含心跳新鲜者；响应回传恢复报告）。
- **冒烟脚本**：`node scripts/smoke-portal.mjs --form dist|tsx`（门户全链路端到端自证，含审批→resume→终态）。
- **纵深响应头**（TASK-398）：静态资产与全部 `/api/*` 响应（含错误响应）统一带 `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`（服务端单点设置，`src/portal/server.ts`）。CSP 是纵深不是替代——页面控制器写入 innerHTML 的路由参数与错误文案一律经 `esc()` 转义（`src/portal/ui/components.ts`）；`script-src` 不放宽。
- **对话入口 API（第八阶段 8-1b，UI 归 8-2、`chat.*` 配置归 8-3）**：`GET /api/chat/bootstrap`（页面引导：缺省 Agent、已发布 Agent 列表、provider、槽位忙 / 排队标志）；`POST /api/chat/messages`（发消息 → 202 `{ conversationId, turnId, taskId, taskStatus }`，Agent 解析 = 请求 `agentId` → 门户显式注入缺省 → 409 `chat_not_configured`）；`GET /api/chat/conversations?limit&offset`（limit 缺省 50、上限 200）与 `GET /api/chat/conversations/:id`（会话行 + 回合投影，回合的 `delegation` 为委托投影，见下文 8B-1b）；`POST /api/chat/conversations/:id/turns/:turnId/resume`（前置：Paused ∧ 无 pending ∧ 快照存在 ∧ 当前挂起点已批准 ∧ 槽位空闲，否则 409 / 429；同步 spawn 202 带 `pid` / `logFile`）；`POST /api/chat/conversations/:id/schedule`（手动兜底调度）；`GET /api/chat/conversations/:id/turns/:turnId/stream`（SSE：`event: trace` 原样信封、`event: done`、`event: error`、`: ping` 心跳；自第一条起全量重放，不实现 `Last-Event-ID`；done 须同时满足状态 ∈ {paused, 终态} ∧ 标记事件晚于最后一条 `task_resumed` ∧ 发送队列写毕）。错误码增补 `invalid_message` / `chat_not_configured` / `turn_not_resumable` / `approval_pending` / `portal_busy`（`src/portal/chatStream.ts`、`src/portal/api.ts`、`src/portal/errormap.ts`）。
- **续跑入口统一（8-1b）**：`POST /api/tasks/:id/resume` 对对话回合任务转发 `ChatService.resume`（占槽位、刷 executor、经前置校验；槽位占用 → 202 入队），非回合任务行为不变；CLI `approval approve` 默认前台 spawn 形态对回合任务拒绝并提示到门户对话页续跑（`--detach` 不受影响）。
- **多 Agent 对话 · 会话参与者与 @ 点对点（第八阶段 8B-1a）**：一个会话可挂多个对话形态 Agent。`GET /api/chat/bootstrap` 的 `agents[]` 每项带 `name` 与 `chatCompatible`（输入契约必填 `message` 字符串 ∧ 输出契约必填 `reply` 字符串；非对话 Agent 不进候选）；`POST /api/chat/conversations/:id/participants { agentId }` 添加参与者（仅接受对话形态 Agent，重复添加幂等，无删除端点）；会话详情带 `participants[]`，会话页显示参与者条（头像 = agentId 首字 + 名称 + 角色）与「添加参与者」入口。消息以 `@<agent-id>` 开头即点名该参与者（正则 `^@([a-z][a-z0-9-]{1,63})(?![A-Za-z0-9_-])`，与 `src/modules/chatCompat.ts` 的 `MENTION_SOURCE` 逐字一致；旧写法 `\b` 会把以连字符结尾的 ID（如 `agent-`）截成 `agent` 而点名另一个 Agent，含 `_` 或大写字母的写法整体不算点名）：该回合任务归被点 Agent、回复由它给出并署名；被点的 Agent 不是参与者或不支持对话 → `400 invalid_message`（白话文案），不建任务；不带 `@` 时由主 Agent 回应。历史块的助手条目带 Agent 标识（`[第N轮] 助手（<agentId>）：…`）。8B-1a 之前建立的会话打开即自动补记主 Agent 为参与者，行为不变。
- **多 Agent 对话 · 委托投影与子卡片（第八阶段 8B-1b）**：主 Agent 经 `task-delegate` 委托子任务后，会话详情的该回合带 `delegation`（根任务 Trace 里没有委托事件时为 `null`）：`childTaskIds` 为被委托的子任务清单，`children[]` 为其中每个子任务的 Agent、状态、失败类别、回答与审批请求（只读投影，`src/portal/chatDelegation.ts`）。会话页在该回合的过程时间线与回答之间显示子任务卡片：被委托 Agent 的署名与状态、它的过程时间线、它的回答、失败或取消说明，以及跳到子任务详情和审批页的链接；子任务自己的审批请求在卡片内只读展示，批准 / 驳回仍在审批页办理、续跑在子任务详情页办理。推流时子任务的事件帧与根回合的事件帧走同一条连接（`src/portal/chatStream.ts`，帧类型不变），前端按事件自带的 `taskId` 把它们分别放进子卡片和根时间线；同一拍内根帧先于子帧发出，所以不保证两个任务事件之间的先后次序。演示：对话演示模式下发送含「委托」的消息，`chat-assistant-demo` 会委托 `chat-worker-demo`——先出现审批卡片，批准后续跑，子卡片显示工作 Agent 的过程与回答，主回合随后给出最终回答。

- **多 Agent 对话 · 委托的对话内编排与路由说明（第八阶段 8B-2）**：子任务的审批可以直接在会话页的子卡片里批准 / 驳回；批准后点「续跑子回合」，子任务作为独立进程运行，与主回合共用同一个执行槽位和队列（槽位忙时同样排队显示「续跑已排队」）。子回合结束后，根回合卡片提示「续跑主回合」，主回合带着子任务的结果继续并给出回答；子任务被驳回或取消时子卡片如实说明，主回合仍可续跑。续跑端点（`POST /api/chat/conversations/:id/turns/:turnId/resume`）增可选请求体 `{ "target": "child" | "root" }`：不带请求体时按状态自动选择目标（只有一个等待续跑的子任务 → 子任务；否则回到主回合，与此前行为一致），判不出唯一目标时返回 409 `resume_target_ambiguous`，不做猜测。回合与子任务卡片带 `queued` / `resuming` 两个字段，分别表示「在队列中」与「已出队、正在启动」，页面据此显示排队或启动中。路由 Agent（声明了 `task-delegate` 的 Agent）能委托给谁，取自它已发布 Spec 里的静态白名单，会话页参与者区会显示「可委托给 …」；往会话里添加参与者不会扩大这份名单。演示：`chat-assistant-demo` 委托 `chat-worker-demo`，子任务中途有一次审批（演示用审批级工具 `work-confirm`，批准后不产生任何副作用）——发送含「委托」的消息 → 批准主回合的委托请求 → 子卡片出现审批 → 在子卡片批准并续跑子回合 → 续跑主回合 → 主回合回复里带子任务的结果摘要。
- **畸形地址**：`/api/*` 路径参数的百分号编码非法（如 `/api/tasks/%E0%A4%A`）→ `400 invalid_path_encoding` 结构化拒绝（不落 500）；前端 hash 路由遇到同类地址按「未找到视图」渲染并原样转义展示，不停留在「加载中」。

### 信任模型与部署形态

门户 = **单用户操作台**：Bearer Token 鉴权 + Host 头校验；模型输出、工具结果、MCP server 返回内容为**不可信方**，本机同用户进程、自装 MCP server 可执行文件、自己的 config / CLI 输入为**可信方**（出处：`docs/phase6/01-山海门户完整交互门户设计-V0.2.md` §6 安全边界论证；`docs/phase4/01-第四阶段设计文档-初稿-方案设计师.md` §9 安全边界专节与 §14.4-5）。两种受支持部署形态的暴露面不同：

| 形态 | 暴露面 | 结论 |
|---|---|---|
| **回环（缺省 `127.0.0.1`）** | 数据目录 `dataDir` 整体（门户 Token / 库 / trace / resume 日志）沿用系统缺省落盘权限（Token 文件 POSIX 0600、其余按进程 umask；Windows 上权限位不生效、继承宽 ACL）；Token 不轮换且首启打印到启动终端；无 Token 猜解限速 | **单用户形态下为接受风险** |
| **私网通配（`--host 0.0.0.0` 或具体私网地址）** | 无 TLS——Bearer Token 与全部数据**明文**经过局域网；弱显式 Token（`portal.token` / `SHANHAI_PORTAL_TOKEN`，无最小熵校验）可被同网段对手在线猜解（无限速 / 锁定）；多用户机器上 `dataDir` 落盘权限暴露面成立 | **仅限可信局域网；该形态下显式 Token 须为高熵长随机值**（缺省自动生成的 256-bit Token 即满足） |

## 优化循环说明（谁在何时按什么规则立批，数据在哪看）

本仓库的质量门（见下「质量门」）不是一次性达成的，而是由一条**每日优化循环**持续棘轮推进；阶段特性（第六至第八阶段）走同一条循环的变体。谁在何时按什么规则立批：

| 环节 | 谁 | 何时 / 触发 | 规则（硬约束） | 产物 |
|---|---|---|---|---|
| 每日巡检 | 项目负责人（人） | 每个工作日 | 看 `npm test` 门值余量、负载敏感用例、未闭合的 P2/P3 遗留项与反方备案，决定当日是否立批与批次的范围 | Multica 任务（TASK-n） |
| 初始方案 | 方案设计师（Agent） | 立批后 | 读码实测为据（行号 / 用例数 / 覆盖率逐项核对）、沿用既有裁决与封闭集章程、给出 DoD 与改动面 | `docs/phase*/0X-…-方案设计师.md` 或 issue 内方案 |
| 对抗审查（三角色对抗设计：方案设计师 / 反方审查官 / 综合决策官） | 反方审查官（Agent） | 方案落稿后 | 输出 P0–P3 分级审查报告：可行性 / 覆盖门成本 / 兼容性 / 安全面 / 测试可信度；交付后再做一次交付复核（本批即由交付评论结尾的 mention 唤醒） | `docs/phase*/0X-审查报告-反方审查官.md` 或 issue 评论 |
| 裁决 | 综合决策官（Agent） | 审查报告后 | 逐条裁决（采纳 / 驳回 / 延后并登记备案），形成最终方案；执行官不得擅自改目标 | `docs/phase*/0X-终审方案-综合决策官.md` 或 issue 评论 |
| 实现与交付 | 开发执行官（Agent） | 最终方案落定后 | TDD 先红后绿（红证据入归档）、改动面限定、逐项需求覆盖、Edge 走查截图、全量 `npm test` 与门值不降 | 单 PR 到 main + 交付评论（PR / commit / 红绿证据 / 门值前后 / 择一清单） |
| 终审合入 | 项目负责人（人） | 交付复核通过后 | 以反方复核结论为据合入；范围外发现只记录不随批处置 | 合并 commit（`Merge pull request #N`） |

- **立批规则**：批次 = 一个可独立合并与验证的用户可见行为切片；「先蓄量后进档」——覆盖率门只在实测余量足够时上浮棘轮（门值轨迹见 `vitest.config.ts` 注释与下「质量门注记」），不为过门放宽断言、不删测试、不加 `v8 ignore`（新增须逐条说明）。
- **数据在哪看**：
  - 门户任务页来源列（「来源」列，`GET /api/tasks` 附加键 `sources`）——每条任务来自**对话**（门户对话入口的回合）/ **对话·演示** / **委托**（父任务经 `task-delegate` 派生）/ **CLI**（含测试与脚本）；回合的 Trace、证据链与审批在任务详情页与对话会话页可追溯。
  - Multica：任务（立批 / 裁决 / 交付评论）、PR 链接与状态；GitHub：PR 与合并记录。
  - 仓库：`docs/phase*/` 下的方案 / 审查 / 终审文档，`vitest.config.ts` 的门值棘轮注释，本 README 的「质量门」表。

## 模块地图（src/）

| 模块 | 文件 | 规格 |
|---|---|---|
| SpecValidator | `modules/specValidator.ts` + `modules/contractSchema.ts` | A1 §4 两层校验、A2 §6 子集 |
| Registry（Agent + Tool） | `modules/registry.ts` | A1 §5/§7、A5 §1–§2、A2 附录 A |
| TaskManager | `modules/taskManager.ts` | A3 状态机 + 审计边界 |
| ModelGateway | `modules/modelGateway.ts` + `providers/` | A2 §2/§7 预算/attempt/usage |
| ToolExecutor | `modules/toolExecutor.ts` | A2 §3–§5/§8 闸门与拦截 |
| StateManager | `modules/stateManager.ts` | A3 §6 崩溃恢复 + A6 §6.1 索引对账 |
| TraceRecorder | `modules/traceRecorder.ts` | A6 §2–§3 信封与 JSONL |
| FailureRecorder | `modules/recorders.ts` | A4 §1–§2 封闭分类与物化口径 |
| Approval | `modules/approval.ts` | L3 人工审批与超时判定 |
| Memory / Evolution | `modules/memory.ts` + `modules/evolution.ts` | A1 §2.1/§2.3 持久化记忆与演进治理 |
| EvidenceStore | `modules/evidenceStore.ts` | 证据只读派生存取 |
| CapabilityRegistry | `modules/capabilityRegistry.ts` + `modules/trend.ts` + `modules/insight.ts` | 能力/限制断言、趋势、自我认知 |
| Redaction | `modules/redaction.ts` | A6 §8 Trace 写入时脱敏 |
| MCP 接入 | `mcp/client.ts` + `mcp/connect.ts` + `mcp/bridge.ts` | 第四阶段外部工具 |
| Portal | `portal/server.ts` + `portal/api.ts` + `portal/ui/` | 第六/七阶段本机操作台 |

## 发布安全（T3，用户硬性规则）

线上/发布产物不得包含任何模型与密钥：配置一律 `config.example.json` 模板 + 环境变量注入；
MCP server 凭据唯一通道为 `envRefs` 环境变量引用占位（`${VAR}`），值永不落配置/库/Trace；MCP 子进程环境**不继承门户 Token**（`SHANHAI_PORTAL_TOKEN`），见下方「MCP 桥健壮性」；
`ModelGateway` 无配置即拒绝启动；`npm run release-scan` 零命中方为通过。

T3 扫描门与脱敏管道的规则同源（`src/scripts/releaseScan.ts` `DEFAULT_SCAN_CONFIG.secretPatterns` → `SECRET_PATTERNS` → `modules/redaction.ts` 默认规则集；清单只增不减，新规则追加在尾部）。TASK-399（安全修复批 B）口径：

- **密钥规则清单（F-05）**：既有 7 族（OpenAI sk- / Anthropic sk-ant- / AWS AKIA / GitHub gh[pous] / Slack xox / Google AIza / PEM 私钥）+ 新增 10 族——`github_pat_` / `ghr_` / Stripe `sk_live_` / `npm_` / JWT（`eyJ` 头.载荷.签名）/ PGP 私钥块 / `Authorization: Bearer` 凭据头 / bigmodel 形态（`<32hex id>.<16 位 secret>`，`config.example.json` 实际使用的提供方）/ 门户 Token（64 hex）/ 通用 32 hex。规则锚定形态边界：裸 32 / 64 hex 与 sha256 / 提交哈希不可区分，hex 两族须带键名语境方命中——键名为 key / secret / token / password / passwd / auth 本词或以其结尾（后缀匹配，覆盖 `apiKey` / `clientSecret` / `accessToken` / `API_KEY` 等拼接与大小写形态），32–63 位归通用族、≥64 位归门户 Token 族；Bearer 头排除「字母词连字符拼接 + 连续 0 尾段」的人类可读占位标识（如 `test-token-0000…`），其余含连字符 / 等号 / 点的令牌（UUID / 混排 / 词-词-非零数字）照常命中，键名与方案词大小写不敏感（`AUTHORIZATION: BEARER` 同命中）。脱敏管道不可削：模型输出 / 工具结果 / MCP 返回含上述任一形态 → Trace、库、记忆内均为 `[REDACTED:secret-N]`。已知残余（原始文本正则扫描的固有边界，如实登记）：JSON `\uXXXX` 转义后的凭据、跨行拆分的令牌、`sk_test_` / `rk_live_` / AWS 会话键（`ASIA` 等）不在清单内。
- **UTF-16 / UTF-32 文本解码扫描（F-06；返修 R1）**：全路径统一先判 BOM——带 BOM 即文本确证：4 字节 UTF-32 BOM（`FF FE 00 00` / `00 00 FE FF`）优先于 2 字节 UTF-16 BOM（`FF FE` / `FE FF`）判定，按对应编码解码后扫描（并保留 UTF-8 宽松视图并扫，防「伪 BOM 前缀 + UTF-8 载荷」逃逸），不计二进制残余；该判定位于权重扩展名 / 魔数 / safetensors 嗅探之后，不吞既有权重命中。按扩展名判定为文本的文件另做 NUL 探测：无 BOM 但含 NUL 走解码扫描（UTF-8 宽松 + UTF-16LE / BE + UTF-32LE / BE 并扫，任一序命中即报告）。按名文本白名单补常见文本扩展名（`.py` `.tsx` `.csv` `.xml` `.svg` `.toml` `.bat` `.cmd` `.psm1` `.go` `.jsx` `.rs` `.java` `.rb` `.php` `.vue`；TASK-405 再补 `.c` `.h` `.kt` `.swift` `.properties` `.tf` `.scss`——原「白名单外常见文本扩展名在无 BOM 宽字符文本下计二进制残余」的已接受风险随之收口，白名单外扩展名的二进制探测分支不变）；固有二进制扩展名（`.pyc` / `.class` / `.woff` 等）不收，仍走二进制探测。PowerShell 5.1 `>` 重定向产出的 UTF-16LE 文本不再因扩展名逃逸；UTF-16 编码 JSON 的 `envRefs` 字面值位同样进入 credential_ref 规则族。已知残余（裁定接受风险）：白名单外扩展名且无 BOM 的 UTF-16 文本仍计「二进制残余」（可观测、未扫描）；无 BOM 的 UTF-32 在白名单外扩展名上不在覆盖范围。
- **本地 scan 段只增不减（F-07）**：`config.local.json` 的 `scan` 段不再整体覆盖默认——`secretPatterns` / `weightExtensions` / `weightMagics` / `exemptions` 与默认清单**追加合并**（按值去重），本地无法删减默认项（`secretPatterns: []` 即默认清单照扫）；`sniffSafetensors` 本地置 false 不生效；豁免条目 `reason` 去空白后为空即丢弃（无理由的豁免不允许）；形状非法的条目 / 字段、未识别字段（拼写错误）均 stderr 告警；配置损坏（非法 JSON / `scan` 段非对象）仍退默认并告警。「本地 scan 追加」行（`密钥规则 +N / 豁免 +M`，有权重清单追加时续 `扩展名 +K / 魔数 +J`）仅在本段产生实际影响时输出（追加数非零、有条目被丢弃、`sniffSafetensors` 被忽略、存在未识别字段），并逐条列出被追加的密钥规则名称与豁免（路径 + `reason`）——照抄 `config.example.json` 模板不产生 `+0 / +0` 噪声行；本地 `weightMagics` 条目须为 0–255 整数。保留面（裁定背书）：本地豁免带任意非空 `reason` 即可追加并生效，其可观测性依赖逐条输出与 stderr 告警。
- **运行时脱敏规则只增不减（TASK-405）**：`config.local.json` 的 `redaction.rules` 不再整体替换默认规则集——与默认规则集**追加合并**（按 `ruleId` 去重），本地无法删减默认密钥族；照抄 `config.example.json`（模板不再带 `rules`，省略即默认规则集 = 密钥族 + email）的运行时按默认规则集全量脱敏。与默认集同 `ruleId` 的本地条目不生效并 stderr 告警（默认优先，防借同 ID 换 `pattern` 削弱；要收紧请用新 `ruleId` 追加）；本地条目之间 `ruleId` 重复保留首个并告警；`rules: []` 不生效并告警一次（空规则集不再支持）；`rules` 省略或为 `null` 视同省略；`rules` 不是数组则 `ConfigError` 拒绝启动（fail-fast，不降级运行——与 `providers` / `portal` / `mcpServers` 畸形配置同口径）。有追加时 stderr 输出一行 `本地 redaction 追加 N 条：<ruleId 列表>`，零追加且无丢弃时不输出。作用域仅配置文件路径（`src/config.ts`）：程序化注入 `RuntimeOptions.redaction` 与各模块构造函数缺省规则集不变。既有处理不动（已登记，是否改为 fail-fast 另案评估）：条目形状非法（缺 `ruleId` / `pattern`）静默过滤、非法正则运行期跳过。
- **扫描输出日志可信度（TASK-405）**：配置来源的本地值（`scan` 段豁免路径 / `reason` / 密钥规则名 / 未识别字段名，以及被扫描 JSON 配置中 `credential_ref` 明细的 `envRefs` 键名与键路径）拼入 `release-scan` 的输出与告警行前转义控制字符（C0 / DEL / C1 / 行段分隔符 → `\uXXXX` 可见形态；含扫描执行异常行——其消息内嵌本地非法正则源；`src/config.ts` 的本地 redaction 告警共用）——含换行的本地值不得在扫描输出里伪造一行（如伪造「零命中：通过」）。exit 码本不可伪造；文件名与命中片段取自扫描面而非配置，不在本项范围。
- **有意行为登记（挂起 → 恢复）**：任务挂起（L3 审批 / 委托等待）后恢复时，对话上下文取自已脱敏的 `pause_snapshot.contextJson`——工具结果 / MCP 返回中的凭据（全部密钥规则族，含本批新增 10 族）在恢复后的上下文中为 `[REDACTED:secret-N]` 占位符而非原文。属设计意图（凭据不落库，A6 §8 / 第四阶段 §4.2）：需跨审批步骤使用的凭据应经环境变量引用（`envRefs`）在执行时注入，不得依赖对话上下文透传。**配置面不存在放宽路径（TASK-405）**：`config.local.json` 的 `redaction.rules` 只增不减，连 `email` 规则也无法去掉；恢复语义是占位符回灌，需跨审批步骤使用邮箱地址的流程在配置面无解，只剩程序化注入（`RuntimeOptions.redaction`）。以用例钉死（TASK-405，`tests/wp405-3-resume-redacted-context.test.ts`）：工具结果 / MCP 返回 / 模型输出（挂起批次待执行调用的 args）三载体 × 11 族，断言恢复后模型实际收到的上下文与工具实现收到的 args。
- **L2 受控字段闸门严格类型校验（F-04，TASK-400）**：Spec 声明为 L2 的受控字段不做任何隐式转换——`paramRanges` 的参数值非有限数值（数字字符串 / 科学计数法 / 带空白 / 数组 / 对象 / null / 布尔 / NaN / ±Infinity）即拒（`param_out_of_range`），`targetWhitelist` 的 `target` 非字符串即拒、**缺省即拒**（`target_not_whitelisted`）；拒绝走既有结构化路径（`policy_denied` 留痕 + 连续拦截计数），工具实现不被调用。拒绝文案只给参数名与类型，不回显入参原文。范围参数**缺键无值可校，照常放行**（缺省即拒仅针对目标白名单）。严格化仅作用于 Spec 声明 L2 的受控字段：`paramRanges` 维持 L2-only；内置委托原语（`task-delegate` 的 `agentId`）与非 L2 声明路径维持既有 `String()` 归一与缺省跳过（委托下游有 Released 指针校验）。`contractSchema.validateInstance` 同型收口：声明了 `minimum` / `maximum` 的节点，实例值须为有限数值（此前未声明 `type` 的节点上 `"101"` / `[101]` 可绕过数值界）。
- **Provider 传输（F-08，TASK-400）**：模型端点一律**不跟随重定向**——`/v1/messages` 取回 301 / 302 / 303 / 307 / 308 即显式拒绝（`ProviderError`，`code=redirect_refused`，不可重试；同源 / 跨源不区分），请求体与凭据头（`x-api-key` / `authorization`）不离开本进程。配置端点返回重定向属配置错误，请把 `baseUrl` 改为端点的最终地址。`providers.anthropic.baseUrl` 须为 `https://` 端点，否则配置加载即 `ConfigError` 拒绝启动；**仅回环主机名的 `http://` 端点放行**——`localhost`、`127.0.0.0/8`、`[::1]`（本地推理端点与测试夹具的合法形态），其余协议（`ftp:` / `file:` / `ws:` 等）与无法解析的值一律拒。拒绝文案只回显协议与主机，不回显路径与查询串。
- **MCP 桥健壮性（F-02 / F-03 / F-19 部分，TASK-401）**：① 调用桥连接单飞——同一 server 的并发 / 重试调用复用同一个进行中的连接，握手只进行一次；连接在握手完成前不入连接表，握手失败或连接级失败（spawn 失败 / server 意外退出）即摘除，下次调用重建（工具级失败不摘连接）。**一次逻辑调用只 spawn 1 个子进程的成文条件**：`(maxAttempts − 1) × toolTimeoutMs < 握手超时 + 关闭宽限（3s）`——生产缺省 2 × 30s = 60s < 63s 成立；超出部分会再 spawn（仍有界、仍回收）。握手仍在途时调用先结束，子进程由握手超时兜底回收（生产缺省 30s × 3 下调用结束即存活 0；调用方超时远小于握手超时时，调用结束时子进程可短暂存活至 60s + 宽限）。② 崩溃后重建：server 退出后在途请求立即以「意外退出」结构化失败，后续调用重新 spawn——**成功重连**，不再每次走满 attempt 超时。server 已退出而父侧尚未观测到的窗口内，向已死管道写请求的 stdin 写失败同走连接级错误通道——结构化失败，不是宿主进程未捕获异常。③ `close()`：子进程已退出即直接落定（不等不会到来的 exit 事件）；在途请求经连接级错误通道结构化失败；调用桥 `close()` 先回收在途握手的子进程并等回收落定，之后调用桥终局（后续调用结构化拒绝、不再建连）；`runtime.close` 仍不等待它。④ 握手内建超时：`McpClient.connect` 的握手上限缺省 **60000ms**（`DEFAULT_MCP_CONNECT_TIMEOUT_MS`，仅调用方内部选项可覆盖，**不新增用户配置项**），到期按连接失败处理并回收子进程——`tool mcp connect` 与运行时调用桥同用缺省；它与 `toolTimeoutMs` 相互独立（后者只约束调用方单次 attempt 的等待，超时后握手不取消、由单飞共享）。挂死型 server 的一次调用因此约 63s 终局（此前为 3 × 30s 后 `Tool(timeout)`）：末次 attempt 的 subClass 为 `execution_failed`、消息「MCP 握手超时」。⑤ 环境隔离：MCP 子进程环境**不继承门户 Token** `SHANHAI_PORTAL_TOKEN`（键比较大小写不敏感；对继承面与 `envRefs` 注入面整体生效——引用键名与之同名同样不落地）；`envRefs` 机制不变（引用什么值就解析什么值、按给定键名落地），其余父进程环境变量照常继承——模型服务密钥等环境变量的继承属本机信任模型内行为，本条只作声明、不改动。
- **门户回归网补强（R1–R4，TASK-402）**：① 错误码面同步：`UI_ERROR_TEXT` 补 `invalid_path_encoding`（路径参数畸形编码 → 400）与 `payload_too_large`（请求体超限 → 413）两码文案（面向最终用户、不含技术概念）——此前缺失时未知码兜底会把服务端 code 直显给用户（前端请求路径恒经 `encodeURIComponent`、请求体远小于 1 MiB，正常使用不可达）；码面守卫由测试侧硬编码清单改为派生比对：`errormap.ts` 的 `STATUS_BY_CODE` 全部键须在 `UI_ERROR_TEXT` 有文案（新增结构化码而漏补即红门；条目对账兜住带引号键等非「标识符: 数字,」形态），不经该表的直发码保留显式清单。② innerHTML 转义静态守卫（`tests/wp402-1-ui-innerhtml-escape-guard.test.ts`，守卫自备词法级扫描器、不新增依赖）：`src/portal/ui` 下 HTML 模板插值必须经 `esc()` / 编码函数 / 视图函数调用，其余逐条登记例外并与实测精确对账（缺失 / 陈旧 / 计数不符 / 理由结构不成立均红）；innerHTML 赋值右侧只能是模板 / 字符串字面量或视图函数调用的整体（其后同一行或换行续接均红）；已知局限：非模板拼串构 HTML 经视图函数入参进入 sink 时词法层不可见（直接赋给 innerHTML 会被拦）；既有 sink `taskDetailView.ts` 事件流 `callNo` / `attemptNo` 与 `agentsView.ts` 趋势柱 title 属性的 `rateLabel`（类型为 string）随本批在视图本体转义，不得登记为例外。③ 事件驱动路径（重试 → renderError、点击 → feedback）在 CI 内断言 RAW=0。④ 纵深头：403 `host_forbidden` 与 413 `payload_too_large` 两类绕过 errormap 的响应钉死三头 + nosniff；「路由前拒绝不触达写面」改在带任务 / 审批单的夹具上以全库快照前后比对，并以合法 taskId 的同一 POST 使快照变化作对照。除两码文案外无用户可见行为变化；CSP、`server.ts` 纵深头实现与 `api.ts` 的 `decodePathId()` 不动。
- **门户 UI 守卫加固第二期（TASK-417）**：① 数值插值转义口径统一——此前登记为 `NUM` 例外的 33 处数值插值（计数 / 长度 / 算术结果：`agentsView.ts` 16 / `tasksView.ts` 8 / `observeOverviewView.ts` 4 / `taskDetailView.ts` 4 / `observeEvidenceView.ts` 1）一律在 sink 本体经既有的 `esc()`，与「sink 本体不依赖来源自律」同口径（正常数值产物逐字不变；服务端经类型系统缝隙送字符串时以转义文本呈现），`NUM` 例外清零、守卫不再保留 `NUM` 分支；返修补入 `approvalsView.ts` 快照字节量条件式（`formatThousands` 对非数值原样透传）的 sink 本体 `esc()`，「仅因数值格式化调用而通过」的钉死清单清零。② 静态守卫可维护性：`LIT` / `WRAPPED` 两类由机器可证的条件式折进通过判定（分支须恰为一个模板字面量整体或恰为一次转义 / 视图函数调用，`esc(x) + y`、`` `t` + y `` 不算），例外表降为须人工核对的清单（165 条 / 172 处 → 91 条 / 98 处：`CONST` 12 / `KEY` 9 / `LOCAL` 62 / `CONTAINER` 8 / `PARAM` 7）；返修把「恰为一次调用」口径对齐到主路径——视图函数插值 `${xHtml(a) + b}`、`${xHtml(a).length}` 此前只看被调名即放行，现与 `esc` / 编码函数同判；`LOCAL` 的机器核验由「同文件存在同名 const / let」加固为「插值所绑定声明（同文件内最近在前声明，不给行号则核全部）的初始化式须含模板 / `esc(` / `Html(` / 引号字面量，且同文件内无同名形参（遮蔽）」——证明力止于形态，来源仍由评审核对；换行续接字符集补 `^` `<` `>` `in` `instanceof`（整词匹配）。③ R4「路由前拒绝不触达写面」在 `TaskManager.cancel` / `ApprovalManager.approve` / `deny` 三处写面入口挂计数桩并断言 0 次——全库快照不变只证「无持久化效果」，被拒后回滚的写同样让快照不变；快照比对保留；三处入口各有非恒真对照（合法取消 / 合法批准 / 合法驳回各 0 → 1；对不存在审批单的 approve 入口 +1 而快照不变）。已知局限（决策官裁决延后）：`splitTernary` 不跳过正则字面量（`c ? /a:b/.test(s) : esc(x)` 误红，多红方向）；守卫的手写词法解析后续批评估拆到 `tests/helpers`；`for (const NAME of` 头部绑定不在 `LOCAL` 核验内。无用户可见行为变化；`server.ts` / `api.ts` / CSP / 覆盖率配置不动。

## 质量门（当前基线）

| 项 | 基线 | 口径 |
|---|---|---|
| 测试 | 2580/2580 全绿、skipped 0（TASK-460 实测，基线 main `c183308` 2578；此前 TASK-459 含返修 R1 实测 2518，基线 main `79e263b`；此前 TASK-457 实测 2440/2440，基线 main `93399d7`；此前 TASK-439 实测 2281/2281——基线 main `b57f36f` 2275） | `npm test`（vitest run）；测试期临时目录收口到本次运行专属根并在结束后整根删除（TASK-351，机制见 `tests/globalSetup.ts`，契约锚 `tests/tmpHygiene.test.ts`）；测试树直建棘轮为 token 级 + 显式白名单（TASK-356，`tests/tempDirRatchet.test.ts`）；忽略提示面守卫（`v8 ignore` / `istanbul ignore` / `c8 ignore` / `node:coverage ignore` 四族）钉死行数与形态并交叉核对跨行写法（TASK-364，`tests/v8IgnoreRatchet.test.ts`） |
| 覆盖率 | statements 100.00%（7603/7603；TASK-460 实测——基线 main `c183308` 为 7323/7323，第九阶段 9-1b 实验运行器：`modules/experimentRunner.ts`（新文件）+144、`modules/experimentArm.ts`（新文件）+65、`modules/independence.ts`（新文件）+32、既有文件改动（`modules/experimentRun.ts` 空对照 / 中断收尾 / 独立性列 +11、`modules/registry.ts` `dryRunSpec` / 来源列 / `--eval-id` 门禁 +12、`db.ts` `kind` 与独立性列、来源列 +16）合计 +280，共 +280 语句全部覆盖；此前 TASK-459 含返修 R1 实测——基线 main `79e263b` 为 7182/7182，第九阶段 9-1a：`modules/admission.ts`（新文件）+89、`modules/experimentRun.ts`（新文件）+49、`db.ts` `experiment_run` 表与索引 +3，共 +141 语句全部覆盖；此前 TASK-457 实测——基线 main `93399d7` 为 7182/7182，纯文档 + 探针批零 src 改动，与基线持平；此前 TASK-439 实测——基线 main `b57f36f` 为 6660/6660，`portal/chatService.ts` dispatch 对 created 回合的出队跳过留痕 +2 语句全部覆盖；此前 TASK-438 含复核返修实测——基线 main `b7b0115` 为 6576/6576，第八阶段 8-3：`providers/demoChat.ts`（新文件）+34、既有文件改动（`portal/ui/chatView.ts` / `chatConversationPage.ts` / `chatData.ts` / `modules/toolExecutor.ts`）合计 +7，复核返修 R1（`portal/chatStream.ts` 慢消费者背压 + `modules/traceRecorder.ts` 预览脱敏后二次约束）+28、复核返修 R2（`portal/chatStream.ts` 超长行分块定位 + 单行上限）+15，共 +84 语句全部覆盖；此前 TASK-428 实测——基线 main `6926143`（含 #140）为 5494/5494，第八阶段 8-1b：`portal/chatStream.ts`（新文件）+121、既有文件改动（`portal/chatService.ts` resume 前置与结构化返回 +40、`portal/api.ts` 七端点与旧入口收口 +72、`modules/conversation.ts` 分页与删除 +10、`modules/approval.ts` latestForTask +3、`portal/server.ts` / `portal/errormap.ts` 等 +19）合计 +153，共 +274 语句全部覆盖（含返修 R1：tick 兜底 / 坏行跳过 / 截断复位 +14）；此前 TASK-424 实测——基线 main `7eb1cb5`（含 #137）为 5235/5235，第八阶段 8-1a 执行底座：`portal/chatService.ts`（新文件）+207、`modules/conversation.ts`（新文件）+33、既有文件改动（`portal/resume.ts` spawnRun 泛化 / 参数构造 / 子进程环境、`runtime.ts` startup 拆分、`db.ts` 会话表、`modules/registry.ts` 只读查询等）合计 +19，共 +259 语句全部覆盖；此前 TASK-417 返修并入后实测——基线 main `5a3ef44` 为 5235/5235，`portal/ui/approvalsView.ts` 一处插值加 `esc()` 不增减语句；此前 TASK-422 实测——基线 main `88e5d3d` 为 5191/5191，第八阶段 8-0 任务级活性标记：`modules/stateManager.ts` 活性判定 + 标记前复核 + 显式恢复强制口 +28、`modules/taskManager.ts` owner 写入 / 心跳 +13、`portal/server.ts` 无条件 startup +1、`db.ts` 增列 +2，共 +44 语句全部覆盖；此前 TASK-402 实测——基线 main `b08088e` 为 5191/5191，`portal/ui/{errors,taskDetailView,agentsView}.ts` 三文件改动不增减语句（文案表新增两键、事件流两列与趋势柱 title 属性共三处插值改经 `esc()`；含返修 R1）；此前 TASK-401 实测——基线 main `6652002` 为 5141/5141，`mcp/bridge.ts` 调用桥单飞 / 失败摘除 / close 回收 +25、`mcp/client.ts` 握手超时 / close 判据 / 在途请求失败 / 环境隔离 +22 与返修的 stdin 写失败转发 +3，共 +50 语句全部覆盖；此前 TASK-378 实测 5141/5141——`portal/ui` 三文件改动不增减语句；数字为 T3 终审延后项 TASK-405 实测——基线 main `5e26eee` 为 5138/5138，`scripts/releaseScan.ts` 日志控制字符转义 `escapeControlChars` +3 语句全部覆盖（`config.ts` 的本地 redaction 追加合并不在覆盖率口径内——该文件属既有排除面）；此前安全修复批 C TASK-400 实测 5138/5138——基线 main `24cfb5b` 为 5126/5126，`modules/toolExecutor.ts` L2 受控字段严格类型校验 + `modules/contractSchema.ts` 数值界同型收口共 +12 语句全部覆盖；此前安全修复批 B TASK-399 实测 5126/5126——基线 main `2cfdc35` 为 4975/4975，`scripts/releaseScan.ts` 密钥规则清单 +10 族 + 全路径 BOM / NUL 探测与 UTF-16 / UTF-32 解码扫描 + 按名文本白名单扩面 + 本地 scan 段追加合并与逐条可观测输出（含返修 R1 / R2）共 +151 语句全部覆盖；此前缺陷修复 TASK-397 实测 4975/4975——基线 main `40e218c` 为 4938/4938，`portal/ui` 任务页空值 / 形状守卫残留收口 `tasksPage.ts` 154→162 / `taskDetailPage.ts` 143→172 共 +37 语句全部覆盖；此前安全修复批 A TASK-398 实测 4938/4938——基线 main `0559338` 为 4922/4922，畸形编码结构化拒绝收口 `api.ts` 158→164 / `server.ts` 162→166 / `routes.ts` 55→61 共 +16 语句全部覆盖；此前缺陷修复 TASK-375 实测 4922/4922——基线 main `27d62a3` 为 4907/4907、`portal/ui` 任务接口空体守卫 +15 语句全部覆盖；此前基线 main `60122ac` 经第九十八批 TASK-391 进档复核；分母自第七十七批 `29ef661` 起至 TASK-375 前保持 4907 不变）。第七十七批：api.ts cancel 前置 409 `invalid_state`（+3 语句，全部覆盖）+ TASK_STATUSES / 可取消集改 import `ui/taskFilters` 单声明源，分母 4904→4907；branches 97.96%（5737/5856，TASK-460 实测：基线 main `c183308` 97.88% = 5507/5626，覆盖 +230 / 分母 +230 / 未覆盖 ±0——第九阶段 9-1b 新增分支全覆盖（逐文件 `experimentRunner.ts` 119/119、`experimentArm.ts` 44/44、`independence.ts` 25/25、`experimentRun.ts` 36/36 → 57/57；`registry.ts` 180/185 → 197/202，未覆盖 5 臂为既有），门值不动；此前 TASK-459 实测：基线 main `79e263b` 97.84% = 5405/5524，覆盖 +63 / 分母 +63 / 未覆盖 ±0——第九阶段 9-1a 新增分支全覆盖（逐文件 `admission.ts` 47/47、`experimentRun.ts` 16/16），门值不动；此前 TASK-457 实测：基线 main `93399d7` 97.84% = 5405/5524，零 src 改动，与基线持平；此前 TASK-438 含复核返修 R2 实测：基线 main `b7b0115` 97.63% = 4864/4982，覆盖 +49 / 分母 +48 / 未覆盖 −1——第八阶段 8-3（含复核返修 R1 / R2：`chatStream.ts` 尾读上限 / 背压超时 / 心跳背压 / 超长行分块定位与单行上限）新增分支全覆盖（逐文件 `demoChat.ts` / `chatView.ts` / `chatConversationPage.ts` / `chatData.ts` 全臂覆盖；`toolExecutor.ts` 108/112 → 109/113，未覆盖 4 臂为既有），门值不动；此前 TASK-428 实测：基线 main `6926143` 97.17% = 4055/4173，覆盖 +168 / 分母 +168 / 未覆盖 ±0（含返修 R1）——第八阶段 8-1b 新增分支全覆盖（逐文件 `chatStream.ts` 60/60、`chatService.ts` 148/148、`conversation.ts` 30/30、`api.ts` 179/186、`errormap.ts` 22/22），门值不动；此前 TASK-417 返修并入后实测：基线 main `5a3ef44` 97.06% = 3908/4026，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0——`portal/ui/approvalsView.ts` 快照字节量条件式在 sink 本体加 `esc()`，不增分支，逐文件 `approvalsView.ts` 46/46 臂不变，无「已覆盖 → 未覆盖」回退；此前 TASK-422 实测：基线 main `88e5d3d` 97.05% = 3887/4005，覆盖 +21 / 分母 +21 / 未覆盖 ±0——第八阶段 8-0 新增分支全覆盖（逐文件 `stateManager.ts` 12/13 → 28/29、`taskManager.ts` 195/217 → 199/221、`runtime.ts` 10/10 → 11/11），门值不动；此前 TASK-393 实测：基线 main `ba153c5` 97.03% = 3886/4005，覆盖 +1 / 分母 ±0 / 未覆盖 −1——补用例闭合 `portal/ui/agentsView.ts:140:binary-expr` 的 `?? '—'` 兜底臂（`tests/wp393-agents-view-mission-fallback.test.ts`），逐文件 `agentsView.ts` 70/71 → 71/71，无「已覆盖 → 未覆盖」回退；门值 96.6 → 96.7 进档，余量按新门 14 条路径（≈0.35pp，过门下限 covered 3873；全篇余量统一按「covered − ⌈门值 × 分母⌉」计），未覆盖 119→118 条（A 104 / B 13 / C 1，基线 `ba153c5` 逐位置重核）；此前 TASK-402 实测：基线 main `b08088e` 97.03% = 3886/4005，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0，返修 R1 后对返修前 PR 头 `ef8190a` 逐文件复核同为 ±0（`agentsView.ts` 新增一处 `esc()` 调用不增分支）；此前 TASK-401 实测：基线 main `6652002` 97.01% = 3866/3985，覆盖 +20 / 分母 +20 / 未覆盖 ±0；此前 TASK-378 实测：基线 main `bf1037f` 96.99% = 3867/3987，覆盖 −1 / 分母 −2 / 未覆盖 −1——第 3 项删除 `observeData.ts` 同刻 tie-breaker 使分母 −4 / 分子 −3（含 1 条 V8 下不可达臂出分母），第 4 项续跑日志 `content` 形状判定两页各「新增 2 臂 − 移除 `??` 回退 2 臂」净 ±0，第 5 项续跑应答 `taskId` 非空判定两页各 +1 臂且全覆盖；逐文件 `tasksPage.ts` 136/141 → 137/142、`taskDetailPage.ts` 136/140 → 137/141、`observeData.ts` 31/33 → 28/29；未覆盖 120 → 119 条（台账口径 A 104 / B 13 / C 2：C 类 `observeData.ts:96:cond-expr` 出分母）；此前 T3 终审延后项 TASK-405 实测：基线 main `5e26eee` 96.99% = 3867/3987，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0——`scripts/releaseScan.ts` 的日志控制字符转义与按名文本白名单补 7 项均不新增分支，`config.ts` 属覆盖率既有排除面；此前安全修复批 C TASK-400 实测：基线 main `24cfb5b` 96.99% = 3840/3959，覆盖 +27 / 分母 +28 / 未覆盖 +1——`modules/toolExecutor.ts` 90/93 → 109/113、`modules/contractSchema.ts` 180/180 → 188/188，改动行上的分支臂 40/40 全覆盖，未覆盖 +1 为 `toolExecutor.ts:274` 目标参数 `in args` 判定的假臂（L2 严格化后仅非 L2 声明路径可达）；此前安全修复批 B TASK-399 实测 3840/3959：基线 main `2cfdc35` 96.93% = 3738/3856，覆盖 +102 / 分母 +103 / 未覆盖 +1——`scripts/releaseScan.ts` 新增分支全覆盖，未覆盖 +1 为汇总行 off 臂（F-07 后本地关嗅探不生效、默认 true 不变量下不可达的防御臂）；此前缺陷修复 TASK-397 实测 3738/3856：基线 main `40e218c` 96.88% = 3700/3819，覆盖 +38 / 分母 +37 / 未覆盖 −1——逐文件 `tasksPage.ts` 123/128 → 136/141、`taskDetailPage.ts` 111/116 → 136/140、`taskDetailView.ts` 84/84 不变；未覆盖 −1 为被改写的续跑日志读取语句移出旧逻辑死臂 1 条（TASK-376 登记的 `taskDetailPage.ts:94:cond-expr` 真臂，`40e218c` 树位于 `:115`）；此前安全修复批 A TASK-398 实测 3700/3819：基线 main `0559338` 96.88% = 3698/3817，覆盖 +2 / 分母 +2 / 未覆盖 ±0——`routes.ts` 详情路由解码守卫新增 2 臂全覆盖，逐文件 `routes.ts` 45/45 → 47/47，`api.ts` 125/132 与 `server.ts` 129/130 臂数不变；此前缺陷修复 TASK-375 实测：基线 main `27d62a3` 96.84% = 3682/3802，覆盖 +16 / 分母 +15 / 未覆盖 −1——改动行新臂 25 条全覆盖，减被替换旧臂中已覆盖的 9 条即覆盖 +16；被替换旧臂共 10 条，含随重构移出分母的旧 `taskDetailPage.ts:26` 回退臂 1 条未覆盖臂，即分母 +15；逐文件 `tasksPage.ts` 119/124 → 123/128、`taskDetailPage.ts` 99/105 → 111/116；基线 `60122ac` 口径：TASK-363 基线 `340df82` 实测 91.66% = 3485/3802，TASK-371 第九十一批 portal/ui 接口失败族加固 +23 条路径——19 条目标 + 4 条连带，只加测试、零 src 改动；TASK-374 第九十二批 portal/ui shape 族加固 +38 条路径——35 条目标 + 3 条连带，只加测试、零 src 改动；TASK-376 第九十三批 portal/ui 第三期收口加固 +51 条路径——53 条目标中 51 条闭合、2 条未闭合（1 条逻辑死臂 + 1 条 V8 下不可达，均须改 src），只加测试、零 src 改动；TASK-385 第九十五批 modules C 类 branches 加固 +49 条路径——47 条目标 + 2 条连带，只加测试、零 src 改动；TASK-386 第九十六批纯配置+文档批，实测与第九十五批持平；TASK-390 第九十七批 mcp / portal（非 ui）/ runtime / scripts / 根级 C 类 branches 加固 +36 条路径——目标 41 条中闭合 36 条，未闭合 5 条经终审裁决 4 条由 C 改列 A、1 条保留 C 并标注平台条件不可达，零连带，只加测试、零 src 改动；TASK-391 第九十八批纯配置+文档批，实测与第九十七批持平；TASK-375 产品缺陷修复 · portal/ui 任务接口 200 + 空体应答空值解引用（改 src：`tasksPage.ts` / `taskDetailPage.ts` 两文件 + 入库产物 `public/app.js` 重建，+15 语句全部覆盖；branches 覆盖 +16 / 分母 +15 / 未覆盖 −1，臂口径见本格前文，门值不动）；TASK-398 第一百零一批安全修复批 A · 门户前端 DOM XSS 转义 + CSP 纵深响应头 + 畸形编码结构化拒绝（改 src：`portal/ui/{taskDetailPage,approvalDetailPage,agentsPage,observeEvolutionDetailPage,routes}.ts`、`portal/api.ts`、`portal/errormap.ts`、`portal/server.ts` + 入库产物 `public/app.js` 重建，+16 语句全部覆盖；branches 覆盖 +2 / 分母 +2 / 未覆盖 ±0，门值不动）；TASK-397 产品缺陷修复 · portal/ui 任务页空值 / 形状守卫残留收口（改 src：`portal/ui/{tasksPage,taskDetailPage}.ts` 两文件 + 入库产物 `public/app.js` 重建，+37 语句全部覆盖；branches 覆盖 +38 / 分母 +37 / 未覆盖 −1，臂口径见本格前文，门值不动）；TASK-399 安全修复批 B · T3 发布门与脱敏规则 F-05 / F-06 / F-07（改 src：`scripts/releaseScan.ts` 单文件，+151 语句全部覆盖；branches 覆盖 +102 / 分母 +103 / 未覆盖 +1，臂口径见本格前文，门值不动）；TASK-400 安全修复批 C · L2 受控字段闸门与 Provider 传输 F-04 / F-08 / F-23（改 src：`modules/toolExecutor.ts`、`modules/contractSchema.ts`、`providers/anthropic.ts`、`config.ts`、`modules/capabilityRegistry.ts` 五文件，+12 语句全部覆盖；branches 覆盖 +27 / 分母 +28 / 未覆盖 +1，臂口径见本格前文，门值不动）；TASK-405 T3 终审延后项 · 运行时脱敏规则只增不减 + 扫描输出日志可信度 + 按名文本白名单补 7 项（改 src：`config.ts`、`scripts/releaseScan.ts` 两文件 + 模板 `config.example.json` 去掉 `redaction.rules`，+3 语句全部覆盖；branches 覆盖 ±0 / 分母 ±0 / 未覆盖 ±0，门值不动）；TASK-401 MCP 桥健壮性 · F-02 / F-03 / F-19 部分（改 src：`mcp/bridge.ts`、`mcp/client.ts` 两文件，+50 语句全部覆盖；branches 覆盖 +20 / 分母 +20 / 未覆盖 ±0，臂口径见本格前文，门值不动）；TASK-402 第一百零五批安全修复批 A 回归网补强 · 错误码面同步 / innerHTML 转义静态守卫 / 纵深头断言 / 写面夹具（改 src：`portal/ui/{errors,taskDetailView,agentsView}.ts` 三文件 + 入库产物 `public/app.js` 重建，语句数 ±0 全部覆盖；branches 覆盖 ±0 / 分母 ±0 / 未覆盖 ±0，含返修 R1，臂口径见本格前文，门值不动）；TASK-378 产品缺陷修复 · portal/ui src 侧收口（改 src：`portal/ui/{tasksPage,taskDetailPage,observeData}.ts` 三文件 + 入库产物 `public/app.js` 重建，语句数 ±0 全部覆盖；branches 覆盖 −1 / 分母 −2 / 未覆盖 −1，臂口径见本格前文，门值不动）） | vitest v8（vitest 5 工具链）text 报表——工具链升级后按同套件定义重锚；全局门 statements ≥99.95 + branches ≥96.7（TASK-364 开门 91.5，TASK-384 第九十四批进档 94.4，TASK-386 第九十六批进档 95.7，TASK-391 第九十八批进档 96.6，TASK-393 进档）+ 逐文件地板 statements 80 / branches 73（glob `src/**/*.ts`，执法源文件 88 个 = 全部报告文件，零例外，`types.ts` 例外已回收；TASK-393）；新代码过门规则：不计余量时等价于「新增代码自身 branches 覆盖率 ≥ 当前门值」（防御分支计入分母），余量仅作波动保险、不供新代码消耗；扩忽略提示（四族）须在 PR 内逐条说明；棘轮轨迹、分母口径、逐文件口径与历史注记见下方「质量门注记」 |
| 类型 | `tsc` 0 错 | `npm run build` |
| T3 扫描 | 零命中 | `npm run release-scan` |

### 质量门注记

- **棘轮轨迹**：全局门 ≥99.95，棘轮 95.5→95.55→96.1→96.2→96.6→96.8→97.0→97.2→97.4→98.6→98.9→99.1→99.7→99.95
- **branches 轨迹**：TASK-364 第九十批开 branches 全局门 ≥91.5（基线 `340df82` 实测 91.66% = 3485/3802，余量 6 条路径；317 条未覆盖分支路径按可达性分类 A 93 / B 13 / C 211，结构性缺口 A + B 已量化有界）；TASK-371 第九十一批 C 类 branches 加固 · portal/ui 接口失败族：实测 92.26% = 3508/3802（基线 `aee9547` 91.66% = 3485/3802 + 23 条路径：19 条目标 + 4 条连带，只加测试、零 src 改动），门值不动（本批不进档），余量 6→29 条路径，未覆盖 294 条（A 93 / B 13 / C 188，分类总数不变仅标注闭合）；TASK-374 第九十二批 C 类 branches 加固 · portal/ui shape 族：实测 93.26% = 3546/3802（基线 `fb88d71` 92.26% = 3508/3802 + 38 条路径：35 条目标 + 3 条连带，只加测试、零 src 改动；目标 36 条中 `taskDetailPage.ts:26` 回退后视图抛 TypeError，不改 src 不可测，未闭合），门值不动（本批不进档），余量 29→67 条路径，未覆盖 256 条（A 91 / B 13 / C 152；A 类 2 条连带闭合——`observeEvolutionView.ts:40/94` 枚举标签兜底经「应答字段非字符串 → 控制器回退空串」防御链可达，改类口径待决策官确认）；TASK-376 第九十三批 C 类 branches 加固 · portal/ui 第三期收口：实测 94.60% = 3597/3802（基线 `e98df91` 93.26% = 3546/3802 + 51 条路径：目标 53 条中 51 条闭合，只加测试、零 src 改动；未闭合 2 条均须改 src 才可测——`taskDetailPage.ts:94:cond-expr` 真臂位于 `res.ok` 假臂内，为逻辑死臂；`observeData.ts:96:cond-expr` 内层「任务在前」臂在 V8 下不可达（引擎实现相关：V8 排序恒以 (靠后, 靠前) 调用比较器），残余 3 条的 src 侧收口另立 TASK-378），门值不动（本批不进档），余量 67→118 条路径，未覆盖 205 条（A 90 / B 13 / C 102；终审裁决 `agentsView.ts:140:binary-expr` 由 A 改列 C——应答缺 `declared.mission` 键即得 `undefined`，HTTP 消费边界之后的视图兜底，补用例延后）；**TASK-384 第九十四批 branches 棘轮进档 91.5→94.4**（基线 `7bf16ba` 实测 94.60% = 3597/3802 与第九十三批持平，余量 7 条路径（≈0.21pp，过门下限 covered 3590）；纯配置+文档批，零 src/tests 改动）；**TASK-385 第九十五批 C 类 branches 加固 · modules**：实测 95.89% = 3646/3802（基线 `fd4efc1` 94.60% = 3597/3802 + 49 条路径 = 47 条目标 + 2 条连带，未闭合 9 条经终审裁决由 C 改列 A；只加测试、零 src 改动），门值不动（本批不进档），余量 7→56 条路径，未覆盖 156 条（A 98 / B 13 / C 45；分类总数 317 = A 99 / B 13 / C 205，其中 A 类 1 条 `stateManager.ts:52:if` 于本批连带闭合）；**TASK-386 第九十六批 branches 棘轮进档 94.4→95.7**（基线 `bfd7449` 实测 95.89% = 3646/3802 与第九十五批持平，余量 7 条路径（≈0.19pp，过门下限 covered 3639）；纯配置+文档批，零 src/tests 改动）；**TASK-390 第九十七批 C 类 branches 加固 · 第三梯队（mcp / portal 非 ui / runtime / scripts / 根级）**：实测 96.84% = 3682/3802（基线 `03a8306` 95.89% = 3646/3802 + 36 条路径：目标 41 条 / 37 位置（行级口径）中闭合 36 条 / 33 位置，零连带；未闭合 5 条经终审裁决 4 条由 C 改列 A、1 条保留 C 并标注平台条件不可达；只加测试、零 src 改动），门值不动（本批不进档），余量 7→43 条路径，未覆盖 120 条（A 102 / B 13 / C 5；分类总数 317 = A 103 / B 13 / C 201）；**TASK-391 第九十八批 branches 棘轮进档 95.7→96.6**（基线 `60122ac` 实测 96.84% = 3682/3802 与第九十七批持平，余量 9 条路径（≈0.24pp，过门下限 covered 3673）；纯配置+文档批，零 src/tests 改动）；**TASK-375 产品缺陷修复 · portal/ui 任务接口 200 + 空体应答**（非加固批，改 src：实测 96.88% = 3698/3817，基线 `27d62a3` 96.84% = 3682/3802，覆盖 +16 / 分母 +15 / 未覆盖 −1——改动行新臂 25 条全覆盖，减被替换旧臂中已覆盖的 9 条即覆盖 +16；被替换旧臂共 10 条，含随重构移出分母的旧 `taskDetailPage.ts:26` 回退臂 1 条未覆盖臂，即分母 +15；逐文件 `tasksPage.ts` 119/124 → 123/128、`taskDetailPage.ts` 99/105 → 111/116；门值不动，余量 9→10 条路径（全篇余量统一按「covered − ⌈门值 × 分母⌉」计），未覆盖 119 条（A 102 / B 13 / C 4））；**TASK-398 第一百零一批安全修复批 A · 门户前端 DOM XSS + CSP 纵深 + 畸形编码结构化拒绝**（非加固批，改 src：实测 96.88% = 3700/3819，基线 `0559338` 96.88% = 3698/3817，覆盖 +2 / 分母 +2 / 未覆盖 ±0——`routes.ts` 详情路由解码守卫 `id === null` 真 / 假两臂全覆盖；门值不动，余量 10 条路径不变，未覆盖 119 条（A 102 / B 13 / C 4）不变）；**TASK-397 产品缺陷修复 · portal/ui 任务页空值 / 形状守卫残留收口**（非加固批，改 src：实测 96.93% = 3738/3856，基线 `40e218c` 96.88% = 3700/3819，覆盖 +38 / 分母 +37 / 未覆盖 −1——逐文件 `tasksPage.ts` 123/128 → 136/141（覆盖 +13 / 分母 +13 / 未覆盖 ±0）、`taskDetailPage.ts` 111/116 → 136/140（覆盖 +25 / 分母 +24 / 未覆盖 −1）、`taskDetailView.ts` 84/84 不变；新增守卫臂全部覆盖；未覆盖 −1 为被改写的续跑日志读取语句移出旧逻辑死臂 1 条（本轨迹 TASK-376 段登记的 `taskDetailPage.ts:94:cond-expr` 真臂，`40e218c` 树位于 `:115`；经决策官终审核定属 C 类，C 类 4 → 3）；门值不动，余量 13 条路径（≈0.34pp，过门下限 covered 3725；全篇余量统一按「covered − ⌈门值 × 分母⌉」计，前值 3700/3819 经决策官终审核定为 10，原记载 11 已订正），未覆盖 119→118 条 = A 102 / B 13 / C 3（经决策官终审核定））；**TASK-399 第一百零二批安全修复批 B · T3 发布门与脱敏规则（F-05 / F-06 / F-07）**（非加固批，改 src：实测 96.99% = 3840/3959，基线 `2cfdc35` 96.93% = 3738/3856，覆盖 +102 / 分母 +103 / 未覆盖 +1——`scripts/releaseScan.ts` 新增分支全覆盖；未覆盖 +1 为汇总行 `sniffSafetensors ? 'on' : 'off'` 的 off 臂（F-07 后本地置 false 不生效、默认 true 不变量下不可达的防御臂，归 A 类）；返修 R1 / R2（同分支追加提交）：全路径 BOM 判定（UTF-32 优先于 UTF-16）+ 按名文本白名单 +16 扩展名 + 追加行按实际影响输出并逐条列出追加豁免 / 规则 + weightMagics 整数校验，再 +38 语句全部覆盖、branches 覆盖 +27 / 分母 +27 / 未覆盖 ±0（新增分支 27/27 全覆盖）；门值不动，余量 13→15 条路径（≈0.38pp，过门下限 covered 3825），未覆盖 118→119 条（A 103 / B 13 / C 3））；**TASK-378 产品缺陷修复 · portal/ui src 侧收口（续跑日志失败口径 / 续跑日志与续跑应答形状 / observeData 冗余 tie-breaker）**（非加固批，改 src：实测 97.01% = 3866/3985，基线 `bf1037f` 96.99% = 3867/3987，覆盖 −1 / 分母 −2 / 未覆盖 −1——逐文件 `tasksPage.ts` 136/141 → 137/142（覆盖 +1 / 分母 +1 / 未覆盖 ±0）、`taskDetailPage.ts` 136/140 → 137/141（覆盖 +1 / 分母 +1 / 未覆盖 ±0）、`observeData.ts` 31/33 → 28/29（覆盖 −3 / 分母 −4 / 未覆盖 −1）；`tasksPage.ts` / `taskDetailPage.ts` 的新增判定臂全部由新用例 `tests/task378-ui-src-cleanup.test.ts` 覆盖，无「已覆盖 → 未覆盖」回退；未覆盖 −1 为删除冗余 tie-breaker 移出的 `observeData.ts:96:cond-expr` 内层「任务在前」臂（本轨迹 TASK-376 段登记的 V8 下不可达臂，v9 缺口清单列为 C 类未覆盖，C 类 3 → 2）；门值不动，余量 15→16 条路径（全篇余量统一按「covered − ⌈门值 × 分母⌉」计），未覆盖 120→119 条（台账口径 A 104 / B 13 / C 2））；**TASK-401 第一百零四批 MCP 桥健壮性 · F-02 / F-03 / F-19 部分**（非加固批，改 src：实测 97.03% = 3886/4005，基线 `6652002` 97.01% = 3866/3985，覆盖 +20 / 分母 +20 / 未覆盖 ±0——逐文件 `mcp/bridge.ts` 24/24 → 34/34（+10 臂全覆盖）、`mcp/client.ts` 57/60 → 67/70（+10 臂全覆盖，3 条未覆盖臂为基线既有：stdio 子进程 `error` / `exit` 回调与 in-proc 应答分发里 `listener?.(...)` 的空引用臂）；无「已覆盖 → 未覆盖」回退；门值不动，余量 16→17 条路径（全篇余量统一按「covered − ⌈门值 × 分母⌉」计），未覆盖 119 条不变（台账口径 A 104 / B 13 / C 2））；**TASK-402 第一百零五批安全修复批 A 回归网补强 · 错误码面同步 / innerHTML 转义静态守卫 / 纵深头断言 / 写面夹具**（非加固批，改 src：实测 97.03% = 3886/4005，基线 `b08088e` 97.03% = 3886/4005，覆盖 ±0 / 分母 ±0 / 未覆盖 ±0——`portal/ui/errors.ts` 文案表新增两键、`portal/ui/taskDetailView.ts` 事件流两列插值改经既有的 `esc()`，返修 R1 另在 `portal/ui/agentsView.ts` 趋势柱 title 属性补一处 `esc()` 调用，三文件语句与分支臂数均不变，逐文件臂计数与基线逐一致（对返修前 PR 头 `ef8190a` 亦逐文件一致）；新增守卫与回归用例全在 tests 侧；门值不动，余量 17 条路径不变，未覆盖 119 条不变（台账口径 A 104 / B 13 / C 2））；**TASK-393 branches 收口配置批 · 进档 96.6→96.7 + 逐文件 branches 地板 + `types.ts` 例外回收**（配置 + 文档 + 1 条用例，零 src 改动：实测 97.05% = 3887/4005，基线 `ba153c5` 97.03% = 3886/4005，覆盖 +1 / 分母 ±0 / 未覆盖 −1——逐文件 `agentsView.ts` 70/71 → 71/71，无「已覆盖 → 未覆盖」回退；未覆盖 −1 为 `portal/ui/agentsView.ts:140:binary-expr` 的 `?? '—'` 右臂（本轨迹 TASK-376 段改列 C 的补用例延后项，新用例 `tests/wp393-agents-view-mission-fallback.test.ts` 闭合，C 类 2 → 1，余 `mcp/client.ts:127:binary-expr`（原 `:110`）平台条件不可达）；基线 `ba153c5` 对 v10 缺口清单逐位置重核：未覆盖 119 条 = A 104 / B 13 / C 2（与台账口径一致）；开工实测余量：门 96.6 为 17 条、96.7 为 13 条、96.8 为 9 条，补用例后 96.7 为 14 条（≈0.35pp，过门下限 covered 3873）、96.8 为 10 条；按「余量 ≥7 条（≥9 优先）进一档」进 96.7，96.8 留后续批次）；**逐文件 branches 门（TASK-393 落地）**：地板 73 = 最低含分支文件 `src/modules/agentCard.ts` 19/26 = 73.08% 的截断显示值（基线 `ba153c5` 实测；vitest 逐文件执法比较两位小数截断后的 pct，地板设 73.08 即红），叠在逐文件条目 `{ perFile: { statements: 80, branches: 73 } }`，零例外、不设例外清单；红绿实证：地板 74 → 红（`ERROR: Coverage for branches (73.07%) does not meet per-file threshold (74%) for src/modules/agentCard.ts`，exit=1），地板 73 → 绿（exit=0）；lines / functions 不设防
- **分母口径**：TASK-316 head 184bcca 锚点时 4903/4904：分母 4926→4904 恰 −22：TASK-283 裁定结构性不可达的 22 条语句以 `/* v8 ignore next */` 注解移出分母（调用方守卫先行 7 / 竞速窗口 9 / 漂移窗口 4 / 设计不可达防御 2；连同 TASK-315 试点 3 条累计 25 条），covered 4903 不变；仅余 `src/types.ts:13` 单独口径 1 条留分母；执行环境若实测 ±1 条（如 4902 或 4904 条）属同族波动族
- **逐文件地板口径**：
  - 口径见 `vitest.config.ts`（include `src/**/*.ts`，排除 cli/config/experiment/providers 适配层）
  - 逐文件地板备案例外 `src/types.ts`（类型定义文件）——**已随 TASK-393 回收**（唯一可执行语句经第七十批契约测试覆盖，基线 `ba153c5` 实测 1/1，结构性失真已消），并入主地板；contractSchema 例外已随 TASK-244 用例补齐回收，并入主地板。现行零例外、不设例外清单
  - 逐文件地板全树递归兜底 `src/**/*.ts`（TASK-393 由 `src/**/!(types).ts` 收敛）——src 全树任意深度 `.ts` 文件（含未来新建顶层目录，TASK-246；六目录内递归为 TASK-245）自动落入主地板 statements 80 / branches 73，执法源文件 88 个（= 全部报告文件；收敛前 87 个，差恰为并入的 `src/types.ts`，基线 `ba153c5` picomatch 实测集合差为 0）
  - 名义豁免面披露（TASK-393 闭合）：原 `!(types)` 形态豁免任意目录下名为 `types.ts` 的文件，且主名以 `types` 为前缀的文件（如 `typesX.ts`）同样逃门（picomatch 实测）；收敛为 `src/**/*.ts` 后两者均受逐文件地板执法（临时探针 `src/typesProbeX.ts`：收敛前 exit=0 逃门、收敛后 `ERROR: Coverage for statements (0%) does not meet per-file threshold (80%)` exit=1）。`src/providers/types.ts` 属 coverage 排除面，不在报告文件内，不受本门执法（不变）
  - 逐文件地板两列：statements 80 + branches 73（TASK-393 起叠加，地板取最低含分支文件截断显示值，见上「branches 轨迹」）；全局 branches 门对全部报告文件聚合执法
- **忽略提示面口径**（TASK-364）：src 内忽略提示面（`v8 ignore` / `istanbul ignore` / `c8 ignore` / `node:coverage ignore` 四族，本工具链均执行）合计 24 行、全部为 `v8 ignore next` 形态（对应移出语句 25 条；`modules/taskManager.ts` 14 行），由 `tests/v8IgnoreRatchet.test.ts` 钉死（多红少红；行数下降随批下调常量，提高常量即视为新增提示，须在 PR 内逐条说明理由）
- **历史注记**：
  - TASK-356 基线锚 5bcce1e 亲跑（并入 main 后的合并树）：第八十六批测试稳定性专项第三期（直建棘轮由「调用形态匹配」扩面为「token 级 + 显式白名单」并登记 TASK-351 的 `globalSetup.ts` / `tmpHygiene.test.ts`、5 处 `mkdirSync` 直建泄漏改经 `makeTempDir`、5 处子进程固定等待补 pid 等待、`recovery` rt2 四处 try/finally；棘轮用例 2→4 即 +2；main 侧 1153→1154；src 零改动，分母 4907 不变）
  - TASK-351 基线锚 5bcce1e 亲跑（PR #114 合入 main 后）：测试临时目录收口（`tests/globalSetup.ts` 将 TEMP/TMP 重定向到 `shanhai-vitest-<pid>-` 专属根、结束整根删除、启动时清 pid 已不存在的陈旧根；本批 +3 用例——契约测试 `tmpHygiene` +2、直建棘轮豁免面断言 `tempDirRatchet` +1；TASK-350 +11；main 侧 1150→1153；src 零改动，分母 4907 不变）
  - TASK-341 基线锚 b15cde2 亲跑：第七十九批契约收口（wp339 +1 等价断言、wp328 +1 禁 DOM 绊线，用例 1137→1139；`UI_ERROR_TEXT` 新增 `invalid_state` 键为对象字面量非语句，分母 4907 不变）
  - TASK-339 基线锚 29ef661 亲跑：第七十七批修复（终态 / created 任务 cancel 前置 409 `invalid_state`，api.ts 新增 3 语句全覆盖；服务端状态白名单与可取消集改 import `ui/taskFilters` 单声明源，字面量副本删除，分母 4904→4907）
  - TASK-328 基线锚 21deca4 亲跑：第七十三批全状态集同源化（observeOverviewView 本地 SEVEN / tasksView 内联七元组收敛至 `SEVEN_STATUSES`，可取消集单声明 `CANCELLABLE_STATUSES`；ui 树仅新增测试期同步守卫与源扫描守卫，分母 4904 不变）
  - TASK-327 head eb31767 锚点：第七十二批终态判定同源化（delegation / taskManager 两处值导入 `TERMINAL_STATUSES`，内联判定归零、分母不变；portal 详情页为受同步守卫约束的同口径复刻）
  - TASK-326 head b4e9f57 锚点：第七十批 PR #100 TERMINAL_STATUSES 契约测试补齐后满覆盖

## 假设 #4 实验

```bash
npm run experiment   # 3 类 Spec × 10 任务 × 策略 A/B，报告输出至 experiments/reports/
```

制品（Specs + 任务集）冻结于启动前 Git 哈希（11 号 §2.2 制品冻结裁定）。

## 许可证

本项目以 [Apache License 2.0](LICENSE) 授权发布。
