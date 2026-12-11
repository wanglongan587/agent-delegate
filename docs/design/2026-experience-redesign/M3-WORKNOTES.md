# M3 工作笔记 · 圆桌与资产（**停在裁决点：仅侦察，未改生产代码**）

> 权威：`07-FINAL-DESIGN.md` §1 六原则 / §2 IA / §4 S5 圆桌 · S6 记忆与规则 · S7 设置 / §5.5 状态词典 /
> §7 最小契约 / §8.1 §8.2 §8.4 / §9 决策记录 / §11.1 #10 #18 / §12 风险 / §14 定稿声明。
> 活规格：`prototype/app.js`（`nextSpeaker` / `renderRoom` / `renderReqCard` / `renderHandoffCard` / `renderAssets` / 设置·引擎）
> 与 `prototype/data.js`（`THREADS.r1.speeches[].rebut|stance`、`RULES`、`ENGINES`、`TRUST`）。
> 前置：M0（`feat/m0-hemostasis`）+ M1（`feat/m1-review-bench`）+ M2（`feat/m2-inbox-presence` @ `ad92010`）已完成并复核。
> 本分支：`feat/m3-roundtable-assets`，从 `ad92010` 切出。
> **本轮状态**：按铁律「遇到设计与后端事实冲突：停下来，给出冲突证据和两个候选方案，等我确认，不要自行改设计」，
> 本轮只做现场盘点 + 前置检查 + 契约核查 + 冲突举证，**未改动任何生产代码**；本文件是本轮唯一产出。

---

## 0. 现场盘点（保护现场）

- `git status`：工作区干净，仅 `.scratch/` 未跟踪（**不是本轮的产物，不入库、不清理**）。
- `git diff --stat` / `git diff --cached --stat`：均为空 —— **无会话前遗留的未提交改动**。
  任务说明里提到的「24 个文件未提交改动（engine-availability / 恢复横幅 / 执行韧性）」已由 M0 封存为基线提交 `43f99be`，
  其后 M0/M1/M2 全部在其之上叠加（见 `IMPLEMENTATION-LEDGER.md` 基线说明与 `M2-WORKNOTES.md §0`）。
  **本轮零 revert / 零覆盖 / 零格式化**，与 M0–M2 同一纪律。
- 本次产出分支：`feat/m3-roundtable-assets`；本轮只提交本侦察笔记（一个 commit），不提交任何代码改动。

## 1. 范围锁定（本次只做 M3）

做：圆桌「下一位+理由」· 真点名 · 未回应推导 · 未决区块 · 需求卡 + 转交新建干净频道（可回到原发言）·
记忆与规则（可编辑 + 审计字段）· 引擎两条后果 chip · 保留项（A2 群成员管理与默认回复策略收进弹窗、A4 角色 CRUD、
信任档 radio 组、A8 引擎重新扫描/刷新）。
不做：调性 / 轮次安全阀 / 导演指令 UI（后端契约未就绪，禁止假开关）· M4 打磨 · M5 后端补洞。

## 2. 前置检查结论：`turn_started` 的 speakerId / reason **未提供**

| 事实 | 证据 |
| :-- | :-- |
| `agent.turn_started`（规范化 agent 事件）只有 `runId / sessionId / timestamp / adapterId / nativeSessionId`，**无 speakerId、无 reason** | `packages/shared/src/events/canonical-agent-event.ts:41-47` |
| 群聊真正携带「谁在说」的是 `group.turn_state`：`rosterAgentId`（= 发言者）+ `runId / sessionId / adapterId / messageId`，**无 reason** | `packages/shared/src/events/domain-events.ts:196-207`；发射点 `packages/daemon/src/group/group-service.ts:1596-1613`（started）/`:1628-1643`（completed）/`:1684-1700`（failed） |
| 真实路由理由**存在**，但在另一个事件里：`group.routing_decision` = `{ channelId, tier(L0/L1/L2/fallback), decision{ target, confidence, nextSpeakerIds, reason, isLeadFallback }, adapterId, latencyMs }` | `packages/shared/src/events/domain-events.ts:189-195`；`packages/shared/src/domain/channels.ts:191-199`；发射点 `group-service.ts:1421-1535`（L0 @所有人 / L0 @点名 / 默认回复者 / 默认回复者不可用回退 Lead / OpenMaus L1·L2） |
| 路由理由文本**全部是英文**，且 L1/L2 是模型自由文本：`'Explicit @everyone/@所有人 broadcast.'` / `'Explicit @mention routing.'` / `'Configured default responder member.'` / `'Configured default responder unavailable; fell back to Lead.'` / OpenMaus `reason`（模型输出） | `group-service.ts:1431-1436`、`:1455-1461`、`:1476-1482`、`:1497-1503`；`group-router.ts:227-262`（`sanitizeOpenMausDecision` 直接采用模型 `reason`） |
| 前端目前只把 `routing_decision` 存进**内存** `routingStatusByChannel[channelId].lastDecision`，**不落库、刷新即丢** | `packages/web/src/client/stores/chat-store.ts:967-981` |
| 事件可回放，但 `GET /api/events` **只支持 `after_seq` + `limit`（≤5000）**，无 `channelId` / `kind` 过滤（07 §7 里「系统日志」那一行需要的过滤契约仍未实现） | `packages/daemon/src/server/daemon-server.ts:485-516`；`packages/shared/src/api/daemon.ts:90-95` |

**结论**：按 07 §7「路由理由」行，**需要补最小契约**（先写契约测试再接前端）。两个可选落点见 §4 C2。

## 3. 后端事实核查（逐能力，决定每个元素能不能诚实上屏）

### 3.1 圆桌「下一位 + 理由」

| 设计要求 | 真实信号 | 证据 | 结论 |
| :-- | :-- | :-- | :-- |
| 「下一位」由 transcript 推导：**被反驳且此后未回应**者优先，排除刚说完的人 | **生产 transcript 里没有「反驳」这个结构化概念**：全仓 grep `rebut/反驳/立场/stance/正方/反方` 在 `shared/` `daemon/` `web/` 非测试代码中**零命中**（唯一命中是测试 harness 造的 `[rebuttal:Author\|Quote]` 文本前缀，且 M0 已把它收口进系统日志） | `packages/daemon/test-harness/scenario-controller.mjs:809-817`；`packages/web/src/client/lib/internal-text.ts:26`；`packages/web/src/internal-text.test.ts:65` | ❌ **冲突 C1** |
| 立场标签（正方 / 反方 / 中立） | `RosterAgent` 无 stance 字段；`MessageMetadata` 无 stance/rebut 字段 | `packages/shared/src/domain/agents.ts:42-64`；`packages/shared/src/domain/channels.ts:124-149` | ❌ 不能上屏（无来源） |
| 「谁点名了谁」 | **用户消息**的 `metadata.mentionedAgentIds` 真实落库（`@名字` 或 `@id`，最长 token 优先，支持 `@"带空格的名字"`）；**agent 消息不落**该字段（relay 只在内存里解析 content） | `group-service.ts:1058-1085`、`:1128-1138`、`:1281-1298`；`packages/daemon/src/group/delta-envelope.ts:139-215`（`parseAgentMentions`）；agent 消息创建处 `delta-envelope.ts:1051` 无 mentionedAgentIds | ✅ 可推导「被点名且未回应」（仅用户点名） |
| 「刚说完的人」 | `group.turn_state.completed.rosterAgentId` + 该轮 `message.created`（`senderAgentId`） | `group-service.ts:1628-1643`；`packages/shared/src/domain/channels.ts:151-177` | ✅ 真实 |
| 真实路由理由 | `group.routing_decision.decision.reason`（英文；L0 为固定句、L1/L2 为模型句）+ `tier` + `isLeadFallback` | 见 §2 | ⚠️ **冲突 C2**（语言 / P5 / 刷新后恢复） |
| 「下一位」是**预测**还是**事实** | 路由只在**新消息到达**时触发（`runOpenMausCycle`），且 `@mention` relay 最多 3 跳；两次消息之间**不存在**"已决定的下一位" | `group-service.ts:1386-1552`（Step A/B）、`:1554-1712`（speakerQueue + relay） | ⚠️ 设计语义 = 预测（transcript 推导），真实理由只能描述**已发生**的路由 |
| 「点名」= 选人并给诚实理由 | 真实机制只有 L0 分支：消息里带 `@成员` → `nextSpeakerIds=[该成员]`，`reason='Explicit @mention routing.'`；**没有"只写队列不发消息"的契约** | `group-service.ts:1444-1466` | ⚠️ **冲突 C3** |

### 3.2 未回应 / 未决区块

- 「未回应」在生产里唯一可推导的真实定义 = **被用户 @点名、且此后该成员没有发过言**（`metadata.mentionedAgentIds` + 后续 `senderAgentId` 序列）。
  agent 之间的 @mention（relay）虽然真实存在，但**没有结构化落库**，前端只能解析正文（与 daemon 的 `parseAgentMentions` 同算法），属可实现但更脆弱的派生。
- 「未决」在生产里**没有任何持久化概念**（无表、无字段、无事件）。设计里的未决区块只能由上述未回应推导生成（真实），或来自需求卡（见 3.3）。

### 3.3 需求卡 + 转交

| 事实 | 证据 |
| :-- | :-- |
| `requirement_cards` 表**已存在**，列与设计高度吻合：`id / workspace_id / source_group_room_id / target_planner_channel_id / source_message_ids_json / title / background_goal / agreed_decisions_json / excluded_scope_json / related_code_paths_json / status(draft/confirmed/handed_off/archived) / created_at / updated_at` | `packages/daemon/src/db/migrations.ts:253-284` |
| **缺「未决」列**（设计要求五栏：背景 / 已敲定 / 排除范围 / **未决** / 相关路径） | 同上（无 `unresolved_json`） |
| **没有 repository、没有路由、没有服务、没有生成器**：`grep requirementCard` 在 daemon 非测试代码里只命中 migrations 与 `plans.requirementCardId`（两处写入点都写 `null`） | `packages/daemon/src/db/repositories/`（无 requirement-cards.ts）；`packages/daemon/src/planner/planner-mcp-tools.ts:350`、`packages/daemon/src/planner/dag-orchestrator.ts:3598`（均 `requirementCardId: null`） |
| `plans.requirement_card_id` 外键已就绪（`ON DELETE SET NULL`），说明"转交后由规划频道认领卡"的数据模型已定 | `migrations.ts:290` |
| 新建规划频道是现成能力（web `createChannel`，`type: 'planner'`） | `packages/web/src/client/stores/chat-store.ts:406`；`CenterEditorialStream.tsx:1074-1090` |
| 卡内容来源：`inspectedFiles` / `changedFiles`（消息 metadata，真实）、未回应推导（真实）、房间标题与首条用户消息（真实）；**「已敲定决策」「排除范围」在 transcript 里没有可靠结构化来源** | `packages/shared/src/domain/channels.ts:124-149`（metadata 字段清单） |

→ **冲突 C4**（生成器不存在 + 缺未决列）。

### 3.4 记忆与规则

| 设计要求 | 真实情况 | 证据 |
| :-- | :-- | :-- |
| 规则**条目**列表（文本 / 来源 / 谁在用 / 本轮是否注入 / 启用 / 最后修改时间 · 修改者 · 影响回合数）+ 编辑 / 停用 / 启用 / 新增 | **不存在规则实体**。生产只有三份**整篇 Markdown 文档**：① 工作区记忆 ② 角色备忘 ③ AGENTS.md / CLAUDE.md（作为 repo doc 参与记忆同步） | `packages/shared/src/domain/workspace.ts:58-66`（`WorkspaceMemory{workspaceId,filePath,contentMarkdown,syncedRepoDocPath,updatedAt}`）；`packages/shared/src/domain/agents.ts:107-114`（`AgentMemo{rosterAgentId,filePath,contentMarkdown,updatedAt}`）；`packages/daemon/src/services/workspace-service.ts:76`（`AUTO_DISCOVERED_REPO_DOCS = ['AGENTS.md','CLAUDE.md']`） |
| 可编辑 | ✅ 真实契约已有：`GET/PUT /api/workspaces/:id/memory`、`POST /api/workspaces/:id/memory/sync`、`GET/PUT /api/roster-agents/:id/memo`（1 MiB 上限） | `packages/daemon/src/server/m3-routes.ts:187-212`、`:284-300`；`packages/shared/src/api/workspaces.ts:151-180`；`packages/shared/src/api/roster.ts:96` |
| 保存后「下一轮起生效」 | ✅ 真实：每轮 run 按 `workspace.memoryPath` / `agent.memoPath` 现读文件注入 overlay prompt | `packages/daemon/src/server/driver-run-service.ts:757-767`；`packages/daemon/src/overlay/prompt-assembler.ts:81-128` |
| 最后修改时间 | ✅ 真实：`WorkspaceMemory.updatedAt` / `AgentMemo.updatedAt` | 同上 schema |
| **修改者** | ❌ 无字段、无事件载荷（`workspace.memory_updated` 只带 `{memory, action}`；`roster_agent.memo_updated` 只带 `{memo}`） | `packages/shared/src/events/domain-events.ts:69-73`、`:84-85` |
| **本轮是否注入 / 影响过 N 个回合** | ❌ **注入不落库**：prompt-assembler 只按路径读文件，没有任何 per-turn 注入记录；`turn_fs_snapshots` 是文件系统快照，与 prompt 注入无关 | `packages/daemon/src/overlay/prompt-assembler.ts`（无持久化）；`packages/daemon/src/db/repositories/turn-snapshots.ts:1-60` |
| 停用 / 启用 / 新增 | ❌ 无契约（记忆是整篇文档；没有 enabled 位；`Skill.enabled` 是技能的不是规则的） | `packages/shared/src/domain/agents.ts:93-101` |
| 「谁在用」 | ⚠️ 可**真实推导**但不是"记录"：工作区记忆 → 该工作区所有启用角色（每轮都注入）；角色备忘 → 该角色本人 | `driver-run-service.ts:757-767` |
| 现有 UI | **完全没有记忆/备忘界面**（web 只有 `lib/workspace-memory.ts` 纯函数，且 `appendWorkspaceMemoryConclusion` 无调用方 —— 07 §8.4 已注明） | `packages/web/src/client/lib/workspace-memory.ts`；`grep memory packages/web/src/client/**/*.tsx` 无组件 |

→ **冲突 C5**。

### 3.5 引擎两条后果 chip（本轮最严重的诚实性冲突）

| 设计文本（07 §4 S7 / prototype `ENGINES`） | 后端事实 | 证据 |
| :-- | :-- | :-- |
| chip1「能否挂起等你裁决」 | ✅ **有真实探测字段**：`capabilities.interactiveApproval`（claude-code / codex / opencode = `true`；pi = `false`；codex-exec 与 opencode-run **回退形态** = `false`），随 doctor 报告下发 | `packages/shared/src/drivers/capabilities.ts:13-54`；`packages/shared/src/drivers/doctor.ts:25-37`（`AdapterDoctorStatus.capabilities`）；`packages/daemon/src/doctor/model-probe-service.ts:578-590`（无驱动时的回退能力） |
| chip2「越界时会发生什么」：CC/CX/OC = **"越界时停下来问你"**；pi = **"越界已放行，验收时由你发现"** | ❌ **两半都不准**：① **超出子任务 `allowPaths` 的越界从不事前拦截** —— `evaluatePermissionPolicy` **根本不读** `ctx.allowPaths`（该字段只出现在类型定义与 `getStartupToolPolicy`），注释明写 `sandbox_smart` "without … pre-execution `allowPaths` interception"；② **四个引擎全部**在回合结束后做 `verifyAllowPaths` → 命中即 `failed('failed','error', 'Out-of-scope …')` → dag-orchestrator 把该 run 与子任务判 `failed`、落 `outOfScopePaths`、工作树保留、未进集成；③ 事前 `ask` 只针对：工作区之外路径 / `daemon_token` / `strict` 档全部工具 / OpenCode `external_directory` / `readOnly` 越界；④ **pi 完全不走 policy**：pi 以 `--no-mcp` 隔离启动（`pi-driver.ts:192-193`）且能力位 `mcpStreamableHttp/mcpStdio = false`（`capabilities.ts:34-39`），因此拿不到 MCP 权限服务器（claude-code 正是通过它做 policy 裁决：`claude-code-driver.ts:42/69/409` → `mcp-permission-server.ts:778`）；pi-driver 自身无 `evaluatePermissionPolicy` 调用，`resolvePermission` 是 no-op。所以 pi 不是"把 ask 降级为 deny"，而是**根本没有执行前裁决** | `packages/daemon/src/drivers/core/permission-policy.ts:22`、`:288-310`（`finalizeDecision` 的 ask→deny 降级）、`:318-321`（注释）、`:505-540`（三档矩阵）、`:546-600`（`getStartupToolPolicy`）；`claude-code-driver.ts:1399`、`codex-driver.ts:1538`、`opencode-driver.ts:1427`、`pi-driver.ts:946-975`（四引擎回合后校验）；`packages/daemon/src/planner/dag-orchestrator.ts:1577-1640`（越界 → failed + `outOfScopePaths`）；`pi-driver.ts:1007-1013`（"Pi never suspends on permissions"）；`grep evaluatePermissionPolicy` 命中仅 codex / opencode / mcp-permission-server |
| 额度条 | ✅ 真实：`quota.primary/secondary.usedPercent`（doctor / driversModels / runtimeStatus 三处来源） | `packages/shared/src/drivers/quota.ts:10-36`；`EnginesView.tsx:81-83`、`:279-287` |
| 引擎卡数据源 | ⚠️ `EnginesView` 优先用 `driversModels.engines`（`ModelProbeEngineEntry` **不含 capabilities**），回退才用 `doctorReport.adapters`（含 capabilities）→ 渲染 chip 必须**按 adapterId 关联 doctor 报告**；doctor 未扫描时**不能画 chip**（不猜） | `packages/shared/src/drivers/doctor.ts:86-107`（`ModelProbeEngineEntry` 无 capabilities）；`packages/web/src/client/components/settings/EnginesView.tsx:88-116` |
| A8 重新扫描 / 刷新运行态 | ✅ 现成（`handleScanAll` / `handleRefreshQuota`），保留即可 | `EnginesView.tsx:45-77`、`:160-183` |
| A12「运行态总览」裸指标行 | 仍在（`WebSocket / 并发 / 轮次 / Token`） | `EnginesView.tsx:205-247`；台账 §二 #17 记为 M4 |

→ **冲突 C6**（必须改文案，否则对 3 个引擎说假话）。

### 3.6 保留项现状（M3 会触碰的）

| # | 保留项 | 现状 | 证据 |
| :-- | :-- | :-- | :-- |
| A2 | 群成员管理 + 默认回复策略 | 成员增删 + 角色-in-room + **默认回复策略（auto / lead / 指定成员）已在弹窗内**；但线程头部仍渲染 `Auto` 胶囊（07 §8.4 A2 要求移除） | `packages/web/src/client/components/modals/RoomMembersModal.tsx:73-115`；`CenterEditorialStream.tsx:1252-1262`、`:1281-1287` |
| A4 | 角色新建 / 停用·启用 / 删除 / 保存 | ✅ 现成（5 字段：角色名称 / 绑定 CLI 引擎 / 默认模型 / 推理强度 / 系统提示词） | `packages/web/src/client/components/settings/RosterView.tsx:145-180`、`:298-310`、`:320-420` |
| 信任档 radio 组 | ❌ **当前没有任何信任档 UI**：创建与保存都硬编码 `defaultTrustMode: 'sandbox_smart'`（台账 #15 记的"信任档 select"与代码不符，无 select） | `RosterView.tsx:154`、`:171`；`packages/shared/src/domain/enums.ts:7-8`（`TRUST_MODES = ['strict','sandbox_smart','full_trust']`） |
| 角色备忘字段 | ❌ RosterView 无备忘字段，但契约已有（`GET/PUT /api/roster-agents/:id/memo`） | `RosterView.tsx:320-420`；`m3-routes.ts:284-300` |
| 圆桌默认立场 | ❌ 无字段（见 3.1） | `packages/shared/src/domain/agents.ts:42-64` |

→ **冲突 C7**（信任档 3 档 vs 设计 4 档）、**冲突 C8**（立场 / 备忘字段范围）。

### 3.7 与 M3 相关的其它既有事实

- 圆桌不是一个独立 surface：群聊是 `channels.type='group'`，渲染在 `CenterEditorialStream` 的 group 分支（头部已有「成员 (N)」入口 + 系统日志 + 证据台）。M3 的「下一位+理由」应作为**群聊头部下方的队列条**（原型 `queue-bar`），不新建 surface、不动 IA。
- 侧栏当前 surface 只有 `inbox | workspaces | settings`（M2 加了 inbox）；07 §2 IA 里的「记忆与规则」需要新增一个 surface（或并入设置）。**属实现期选择，不构成冲突**（两个候选：独立 surface / 设置内标签；推荐独立 surface，因为 §2 IA 与原型都把它当一级入口）。
- 事件回放窗口：M2 已把尾部窗口提到 5000（API 上限）。路由决策若要"刷新后仍可见"，只能靠尾部扫描或补契约（见 C2）。

---

## 4. 冲突清单（需 owner 裁决；每条含证据 + 两个候选 + 我的推荐）

### C1 · 「被反驳且未回应」在生产 transcript 里**没有任何来源**（硬冲突）

- 证据：见 §3.1 —— `rebut / 反驳 / stance / 立场` 在 shared / daemon / web 非测试代码零命中；`[rebuttal:…]` 只存在于测试 harness 且已被 M0 收口。
- 与本次目标的冲突：目标 ① 明确「下一位由 transcript 推导（**被反驳**且此后未回应者优先）」；完成定义要求断言「下一位≠最后发言者」（这一条可满足）＋「理由可完整阅读」（可满足），但**理由的语义来源**必须真实。
- 候选：
  - **A（推荐）把"未回应"重定义为生产里真实存在的信号**：优先级 = ① 被**用户 @点名**且此后未发言（`metadata.mentionedAgentIds` + 后续 `senderAgentId`，真实落库）② agent 正文 @mention 未回应（前端复用 daemon 同算法解析，标注为"正文点名"）③ 都没有 → 轮转（排除刚说完的人）。理由文案只复述派生到的事实（"X 点名了 Y，Y 此后还没有发言" / "房间里没有未回应的点名，轮到 Y 补充"）。**不引入"反驳"概念，不上屏立场标签**（无来源）。
  - **B 补最小契约做真"反驳"**：`MessageMetadata` 增 `rebutsAgentId`（daemon 在 group prompt 里要求结构化标记 + 解析），使"被反驳未回应"可推导。代价：动 group 提示词与解析（07 §12 风险区；§14 明确把"圆桌回应链的 daemon 支持"列为**仍开放**项），超出 M3 范围锁定。
- 影响：A → 圆桌「下一位+理由」可做且诚实；07 §11.2 #19「圆桌里存在一条到结束都没被回应的反驳」在 A 下改为「…没被回应的点名」（走查项措辞需同步）。B → 需 owner 批准动提示词。

### C2 · 真实路由理由是**英文自由文本**，且刷新后丢失（前置检查的契约落点）

- 证据：见 §2（reason 全英文；L1/L2 为模型句；前端只存内存；`GET /api/events` 无 channelId/kind 过滤）。
- 与设计原则的冲突：P5（内部视角不许上屏）+ 全中文 UI + 「理由可完整阅读」；07 §7 要求 `turn_started` 带 `speakerId` + `reason`。
- 候选：
  - **A（推荐）补最小契约（先写契约测试）**：① `group.routing_decision` 的 `decision` 增**可选** `reasonCode`（枚举：`everyone_mention / agent_mention / default_responder / default_responder_unavailable / router_model / lead_fallback`），**保留原 `reason` 字段不动**（向后兼容）；② `group.turn_state` 增**可选** `speakerId` + `reasonCode` + `reason`（满足 07 §7「turn_started 带 speakerId/reason」的语义落点，speakerId 与既有 `rosterAgentId` 同值）；③ 前端用 `status-dict` 式中文词典渲染 code，模型原话作为**次级「路由器原话」**（英文、mono、标注来源，不参与白名单 lint 的豁免范围需登记）。零提示词改动、零破坏性。
  - **B 零后端改动**：前端组合既有 `routing_decision` + `turn_state`，理由只显示**中文 code 派生文案**（按 tier + 是否 leadFallback + 是否 @ 点名推导），**不上屏英文原话**；刷新后从 5000 条事件尾部扫描恢复最近一次决策（超窗则不显示）。
- 影响：A → 「真实路由理由」完整可读且中文，但需要 daemon 改动 + 契约测试（与 M1 同一纪律）；B → 零后端改动，但丢掉模型原话、且恢复依赖尾部窗口（高并发下可能超窗 → 诚实不显示）。

### C3 · 「点名」在生产里没有"只写队列"的机制（假开关风险）

- 证据：路由只在新消息到达时触发；L0 @mention 分支是唯一"指定下一位"的真实机制（`group-service.ts:1444-1466`）。
- 候选：
  - **A（推荐）点名 = 预填 `@成员` 到输入框（不自动发送）**；队列条如实显示「你正在点名 X —— 发出这条消息后由 X 先说」；消息发出后由真实 L0 路由决定（reasonCode=`agent_mention`），队列条转为真实路由结果。零后端改动、零假状态。
  - **B 点名 = 立即发一条真实消息**（如「@X 请先说」）：路由真实，但会往 transcript 注入一条不是你原文的消息。
  - **C 新增 `POST /api/channels/:id/route`（指定下一位、不发消息）**：改后端队列语义，风险高、07 §7 未列。
- 影响：A → 「点名=选人并给诚实理由」成立（理由 = "你点名了 X"，且仅在真实路由生效后才是事实）；B/C 需 owner 批准。

### C4 · 需求卡：表在、代码不在、生成器不存在、缺「未决」列

- 证据：见 §3.3。
- 候选：
  - **A（推荐）确定性真实派生 + 转交契约（无 LLM）**：
    契约增量（先写契约测试）：`POST /api/channels/:id/requirement-cards`（创建 draft）、`GET /api/channels/:id/requirement-cards`、`POST /api/requirement-cards/:id/handoff`（新建干净 planner 频道 + `status='handed_off'` + 写 `target_planner_channel_id` + 把卡作为该频道首条内容）；迁移新增 `unresolved_json`（V10）。
    内容来源（全部真实）：**背景目标** = 房间标题 + 首条用户消息原文；**未决** = C1 的未回应推导；**相关路径** = 消息 `metadata.inspectedFiles ∪ changedFiles`；**已敲定决策 / 排除范围** = **无可靠结构化来源 → 留空并如实写「本轮未能从对话中确定」**（不编造）。
    完成定义「需求卡生成后证据台不再写"未生成"」可验证；转交落到新频道且可返回（卡片带「回到圆桌原发言」）。
  - **B LLM 提炼**：新增 daemon 能力（调一个已登录引擎产出结构化卡 + 失败态）。代价：提示词 / 成本 / 失败态 / 契约面大；07 §7 未规定生成器；属 M5 量级。
  - **C 不上屏需求卡**（登记 M5）→ 与本次目标 ② 直接冲突。
- 影响：A 的卡会**如实带两个空栏**（已敲定 / 排除范围），需要 owner 接受"卡是半空的但每字都真"；B 需要 owner 批准新增后端能力。

### C5 · 记忆与规则：设计要「规则条目 + 三个审计字段 + 停用/启用/新增」，生产只有三份整篇文档

- 证据：见 §3.4（无规则实体 / 无 enabled / 无修改者 / 注入不落库 / 无"影响回合数" / 无"本轮是否注入" / 无任何 UI）。
- 07 自身的开放项：§12.6「"影响过 N 个回合"计数口径（按注入次数还是按回合数）」**尚未定义**；§9 决策记录只钉死了"三个审计字段 vs 完整版本历史"，没有说这三个字段今天就有契约。
- 候选：
  - **A（推荐）诚实降级上屏**：新增「记忆与规则」surface，**条目 = 三份真实文档**（工作区记忆 / 各角色备忘 / AGENTS.md 同步状态）。
    可编辑（既有 PUT 契约，1 MiB 上限，保存后「下一轮起生效」= 真实）；审计字段**只显示真实存在的**：**最后修改时间**（`updatedAt`，真实）、**谁在用**（推导：工作区记忆 → 该工作区启用角色；备忘 → 该角色本人）、**来源**（真实路径/来源类型）；
    **修改者 / 影响回合数 / 本轮是否注入 → 不上屏**（无契约，不假装）；**停用 / 启用 / 新增 → 不画**（无契约）。
    完成定义「规则编辑后审计字段更新」在 A 下 = 编辑保存后「最后修改时间」真实更新（可断言）。
    登记 M5 最小契约建议：规则实体（`workspace_rules`）+ 每回合注入记录（`turn_context_injections`）+ `updatedBy`。
  - **B 补规则实体契约**：新表 + CRUD + 注入 prompt-assembler + 每回合注入记录 → 动所有回合的提示词组装，回归面覆盖全部驱动；超出 M3。
  - **C 不上屏**（与目标 ③ 冲突）。
- 影响：A 需要 owner 接受"审计三字段只落地一个（时间）、停用/启用/新增不画"；B 需要 owner 批准动 prompt-assembler。

### C6 · 引擎后果 chip：设计文本与后端事实**两半都不符**（诚实性红线）

- 证据：见 §3.5（四引擎全部回合后 `verifyAllowPaths`；policy 不读 `allowPaths`；pi 完全不走 policy；`interactiveApproval` 是真实探测字段）。
- 候选：
  - **A（推荐）按事实改写两条 chip**（需 owner 接受文案与 07 原文不同 —— 这是事实修正，不是新增能力）：
    - chip1「能否挂起裁决」= `capabilities.interactiveApproval` 探测值：能挂起等你裁决 / **不能挂起（需要你裁决的操作不会停下来问你）**；doctor 未扫描 → 不画 chip（不猜）。
    - chip2「越界时会发生什么」= 统一事实：**"超出子任务允许路径的改动不会在执行前被拦；回合结束后校验，判该子任务失败，改动留在该子任务工作树、未合入"**；对能挂起的引擎补一句"工作区之外 / 高危操作会先停下来问你"，对 pi 补"该引擎没有执行前裁决"。
    - 实现细节（版本 / 模型 / 推理强度 / 路径 / 备注 / 额度窗口 / 探测时间）进折叠详情；A8 两个按钮原样保留。
  - **B 照 07 原文上屏** → 会对 3 个引擎说假话（"越界时停下来问你"），违反「回执只说真话」与 P6。**不推荐**。
  - **C 先补后端"allowPaths 事前拦截"契约**（改 policy + 四引擎回归）→ 属 M5，且会改变现有执行语义。
- 影响：A 需要 owner 明确接受；pi 的措辞与 M2 已落地的「越界已放行」卡（基于真实 `outOfScopePaths`）保持同源、不冲突。

### C7 · 信任档：设计四档 vs 后端三档；且当前**根本没有信任档 UI**

- 证据：`TRUST_MODES = ['strict','sandbox_smart','full_trust']`（3 档）；`readOnly` 是**每次 run 的上下文标志**（`driver-run-service` / policy `ctx.readOnly`），不是角色或工作区档位；RosterView 创建/保存硬编码 `sandbox_smart`（`:154`、`:171`）；台账 #15 记的"信任档 select"在代码里不存在。
- 候选：
  - **A（推荐）新增 3 档 radio 组**（名称 + 后果 + 适用场景），后果文案只写 policy 真实行为：
    `strict` = 每个工具都要你批准；`sandbox_smart` = 工作区内的读写直接放行，工作区之外 / 敏感文件 / OpenCode 外部目录停下来问你；`full_trust` = 除硬性禁止项（.git 元数据、daemon_token、歧义路径）外全部放行。
    **不画「只读」档**（无对应角色档位；只读由任务/子任务决定）。这是设计 mandated 改动 + 事实修正。
  - **B 画四档**（把「只读」作为第四档）→ 无对应 `TrustMode` 值：要么写入非法值，要么变成假开关。**不可行**，除非新增契约（把 readOnly 提升为角色档位）。
  - **C 不做**（保留硬编码）→ 与目标 ⑤「信任档 radio 组」冲突。
- 影响：A 会**改变现有行为**（此前所有角色被强制写成 `sandbox_smart`；保存时若用户选 strict，行为随之改变）—— 这是设计 mandated 的"让用户能选"，需 owner 确认接受。

### C8 · 角色工坊：备忘字段可补（契约已有），圆桌默认立场不能画（无契约）

- 证据：备忘契约已有（`GET/PUT /api/roster-agents/:id/memo`），RosterView 无该字段；`RosterAgent` 无 stance。
- 候选：
  - **A（推荐）** M3 补**备忘字段**（人设 / 备忘两个字段，符合 §4 S7）+ 信任档 radio（C7-A）；**不画圆桌默认立场**（无契约 → 禁止假开关；登记 M5）；圆桌发言上的正方/反方/中立标签因此**不上屏**。
  - **B 新增 stance 契约**（roster_agents 加列 + 注入 group prompt + 圆桌标签）→ 动提示词，M5。
- 影响：A 与 C1-A 自洽（圆桌不出现立场标签）。

---

## 5. 裁决请求（回复编号即可；「按推荐」= C1 A / C2 A / C3 A / C4 A / C5 A / C6 A / C7 A / C8 A）

| 编号 | 议题 | 候选 | 我的推荐 |
| :-- | :-- | :-- | :-- |
| **C1** | 「被反驳未回应」无来源 | A 用真实点名信号重定义"未回应"（不引入反驳/立场）／ B 补 `rebutsAgentId` 契约（动 group 提示词） | **A** |
| **C2** | 路由理由英文 + 刷新丢失 + `turn_started` 无 speakerId/reason | A 补最小契约（`reasonCode` + `turn_state.speakerId/reasonCode/reason`，向后兼容，先写契约测试）／ B 零后端（中文 code 派生 + 尾部扫描恢复，丢掉模型原话） | **A** |
| **C3** | 点名没有"只写队列"机制 | A 预填 `@成员` 到输入框（真实 L0 路由生效）／ B 立即发一条真实消息／ C 新增 route 契约 | **A** |
| **C4** | 需求卡无代码/无生成器/缺未决列 | A 确定性真实派生 + 转交契约 + V10 加 `unresolved_json`（已敲定/排除范围如实留空）／ B LLM 提炼（新后端能力）／ C 不上屏 | **A** |
| **C5** | 记忆与规则无规则实体/无审计三字段/无停用启用新增 | A 三份真实文档可编辑 + 只显示真实审计字段（时间/来源/谁在用），不画修改者·影响回合数·注入·停用启用新增／ B 补规则实体 + 注入记录契约（动 prompt-assembler）／ C 不上屏 | **A** |
| **C6** | 引擎后果 chip 与事实不符 | A 按事实改写两条 chip（需接受文案与 07 原文不同）／ B 照 07 原文（对 3 个引擎说假话）／ C 先补 allowPaths 事前拦截契约 | **A** |
| **C7** | 信任档 3 档 vs 设计 4 档，且当前无 UI | A 新增 3 档 radio 组（不画只读档，行为随之可变）／ B 画四档（无对应值，不可执行）／ C 不做 | **A** |
| **C8** | 角色工坊备忘 / 圆桌默认立场 | A 补备忘字段 + 不画立场（立场登记 M5）／ B 新增 stance 契约 | **A** |

> 若全部按推荐：本次交付范围 = 圆桌队列条（下一位+理由，点名=预填）· 未回应标记与未决区块 · 需求卡（真实派生 + 转交新建干净频道 + 回到原发言）·
> 记忆与规则 surface（三份文档可编辑 + 真实审计字段）· 引擎两条后果 chip（按事实）· 信任档 3 档 radio 组 · 备忘字段 · 移除线程头 `Auto` 胶囊（A2）。
> **契约增量**（先写契约测试）：C2-A（`reasonCode` + `turn_state.speakerId/reasonCode/reason`）、C4-A（requirement-cards 三路由 + V10 `unresolved_json`）。
> **不上屏**（禁止假开关）：调性 / 轮次安全阀 / 导演指令 / 圆桌立场标签 / 规则停用启用新增 / 修改者 / 影响回合数 / 本轮是否注入 / 信任档「只读」。

## 6. 不受裁决影响、裁决后即可同批实现的部分

1. 群聊头部下方「下一位 + 理由」队列条骨架（几何：理由 `scrollWidth ≤ clientWidth` 不截断；四档视口；`--sig-attend` 不进队列条）。
2. 未回应标记（中性 chip + 斜体）与未决区块（仅在有真实未回应时出现）。
3. 需求卡渲染（五栏 + 未决 + 相关路径 + 「转交规划（新建干净频道）」+ 已转交态）与新频道里的「回到圆桌原发言」。
4. 「记忆与规则」surface 骨架（条目 = 三份文档；编辑 / 保存 / 取消；保存后提示「下一轮起生效」；技能与 MCP 折叠只读并标注「本轮不做管理」）。
5. 引擎卡重构：身份 + 一句话能力 + 额度条 + 两条后果 chip + 折叠详情（版本 / 模型 / 推理强度 / 路径 / 备注 / 探测时间）；A8 两按钮保留；A12「运行态总览」留 M4。
6. 保留项零回归：A2（成员管理 + 默认回复策略；移除头部 `Auto` 胶囊）· A4（角色 CRUD）· A8 · A1/A3/A5/A6/A9/A13/A14/A15/A16/A17/A18 由全量测试确认。
7. 验收载体：`tests/e2e-wave2/m3-roundtable-assets.mjs`（红 → 绿 → 变异；断言查 DOM/几何；四档 900/1280/1440/1920；console/pageerror=0；截图走 `AD_SHOT_DIR` 只增不改）+ web 单测（下一位推导 / 未回应 / 需求卡派生 / 引擎 chip 文案）+ 契约测试（C2-A / C4-A）+ 台账 M3 列 + 独立 reviewer 只读复核。

## 7. 本轮未做（等裁决）

未写任何生产代码 / 测试 / 截图；未触碰 `IMPLEMENTATION-LEDGER.md`（M3 列待裁决后随实现一起核销）；
未创建任何证据目录（避免在裁决前产生需要冻结的证据）。

---

## 8. 执行记录（裁决后追加）

> 裁决：owner 回复「全部按推荐」= C1 A / C2 A / C3 A / C4 A / C5 A / C6 A / C7 A / C8 A。
> 分支：`feat/m3-roundtable-assets`；提交：侦察 `a13d56c` → 实现 `c2aed76` → 措辞修正 `e5ed186` → 文档/证据（本提交）。

### 8.1 落点（文件级）

| 能力 | 落点 |
| :-- | :-- |
| 路由理由契约（C2-A） | `shared/src/domain/channels.ts`（`GROUP_ROUTING_REASON_CODES` + `decision.reasonCode`）；`shared/src/events/domain-events.ts`（`turn_state` 增 `speakerId/reasonCode/reason`）；`daemon/src/group/group-service.ts` + `group-router.ts`（发射） |
| 需求卡契约（C4-A） | `shared/src/domain/requirement-card.ts`、`shared/src/api/requirement-cards.ts`；`daemon/src/db/migrations.ts`（V10）、`db/repositories/requirement-cards.ts`、`group/requirement-card-service.ts`、`server/m4-routes.ts`（3 路由）、`cli/m5-serve-config.ts`（接线） |
| mention 同源（C1-A） | `shared/src/domain/mentions.ts`（逐字迁移）；`daemon/src/group/delta-envelope.ts` 改为重新导出 |
| 圆桌推导（C1-A/C3-A） | `web/src/client/lib/room-model.ts`（下一位 / 未回应 / 未决 / 理由词典） |
| 圆桌 UI | `components/room/{RoomQueueBar,RoomRequirementCard,RoomProductsPanel}.tsx`；`stream/CenterEditorialStream.tsx`（队列条 / 未回应 chip / 未决 / 卡 / 交接单 / 移除 Auto 胶囊 / 点名预填）；`stores/room-store.ts` |
| 记忆与规则（C5-A） | `components/assets/MemoryRulesView.tsx` + `styles/assets.css`；侧栏入口 `LeftSidebar.tsx`；`App.tsx` 新增 `assets` surface |
| 引擎后果 chip（C6-A） | `lib/engine-consequences.ts`；`settings/EnginesView.tsx`（chip + 额度条 + 折叠详情） |
| 角色工坊（C7-A/C8-A） | `settings/RosterView.tsx`（3 档信任 radio + 备忘字段 + 表单不再被无关 store 更新冲掉） |

### 8.2 红 → 绿

- **单元/契约红**：`evidence/m3-red/shared-red.log`（缺 9 个导出符号）、`daemon-red.log`（缺模块/repo/路由依赖）、`web-unit-red.log`（缺 `room-model` / `engine-consequences`）。
- **E2E 红**：把 shared/daemon/web 源码回退到 M2（`ad92010`）后跑 M3 E2E —— `evidence/m3-red/e2e-red.log`（`#room-queue` 永不出现，与 M0/M2 的红同形）。
- **绿**：M3 E2E **128/128**（`evidence/m3-green8/`，最终冻结）；中间迭代 `m3-green1..7` 全部保留（append-only）。
- 绿的过程中修掉的**真实缺陷**（非测试调整）：
  1. 新增 hooks 放在早期 return 之后 → React error #310（hooks 顺序）→ 全部移到早期 return 之前；
  2. 队列条在成员列表加载期写「没有可以轮到的下一位」（假话）→ 改为「正在读取房间成员…」；
  3. `RoomProductsPanel` 失败后无限重试（请求风暴）→ 只在「从未取过」时请求一次 + 错误态上屏；
  4. 需求卡响应体缺 `cards` 数组时 store 崩溃 → 统一做形状校验并转错误态；
  5. 规划频道无转交卡时也去查卡（多余请求，破坏 phase3-ux「发送前零请求」断言）→ 仅在真的收到过载体消息时才查；
  6. RosterView 表单被无关 store 更新冲掉（driversModels 迟到 / WS 事件）→ 重置 effect 只依赖选中角色 id；
  7. 信任档/引擎详情出现「沙箱」措辞 → 违反基线红线（browser-smoke / codex-* / m2-stream-settings）→ 改用「工作区内放行」。

### 8.3 变异验证（4 处，全部变红后恢复）

| 变异 | 改坏内容 | 变红断言 | 证据 |
| :-- | :-- | :-- | :-- |
| A | `deriveNextSpeaker` 改回静态队列（永远返回第一位成员） | 「圆桌 · 下一位 ≠ 最后发言者」 | `evidence/m3-mutation-a/` |
| B | 队列条理由改回 `nowrap + ellipsis + overflow hidden` | 「视口 900 · 理由未被 nowrap/ellipsis 截断」 | `evidence/m3-mutation-b/` |
| C | 引擎 chip 照 07 设计原文（「越界时停下来问你」/「越界已放行」） | 「引擎 · claude-code chip2 写明越界不会在执行前被拦 + 回合后校验判失败」 | `evidence/m3-mutation-c/` |
| D | 需求卡编造「已敲定决策 / 排除范围」 | 「需求卡 · 已敲定/排除范围如实为空（不编造）」 | `evidence/m3-mutation-d/` |

### 8.4 全量测试（最终构建）

- shared 83/83 · desktop 4/4 · web 197/197 · daemon 838 pass / 0 fail / 2 skip。
- `tests/e2e`：**276/276**（`evidence/m3-e2e-tier.log`）。
- e2e-wave2 套件：**16/18**（2 = 基线 P1 `git push` exit 3221225477）。
- browser-smoke **PASS** · resilience gate **PASS** · M1 E2E **145/145** · M2 E2E **99/99**。
- 基线对照（证明非 M3 回归）：`file-workbench-e2e` 在基线上以**同形**失败；`executor-recovery` 在基线上同样 flaky（2/3）。
- M3 E2E 运行期 `pageerror = 0`、`console.error = 0`。

### 8.5 走查（可判定部分 + 截图冻结）

- 断言兜底：字阶 ≥13px · 间距 4/8px 栅格 · 语义色白名单（`--sig-attend` 只在「需要你」选择器、`--sig-add` ≤3 语义）·
  动效只动 opacity/transform/grid-template-rows · 循环动画只允许在场脉冲 · 无 >200px 纵向死白 · 四档视口无横向溢出 ·
  页头无裁切 · 正文列 ≥560px（≥1280 档）· 900 档舞台占满宽 · 理由 `scrollWidth ≤ clientWidth` 且无 nowrap/ellipsis。
- 截图：`m3-green4/`（圆桌 7 张关键态 + 四档 + 深色 3 张；记忆与规则四档 + 深色）。
- **诚实缺口**：本轮视觉模型（analyze_image）不可用，**未做人眼逐张走查**；截图已冻结，建议 owner 或下一轮补看（登记为 M3-P3-5）。

### 8.6 独立复核

首轮 reviewer（subagent 只读）结论：**存在「声称改了但没改」** —— 2 条 P1 + 3 条 P2 + 6 条 P3。
逐条处置见 `IMPLEMENTATION-LEDGER.md §10.7`（P1-1 chip 裁切 / P1-2 完全信任文案 / P2-1 真实路由理由未上屏 /
P2-2 备忘保存被旧值覆盖 / P2-3 伪审计字段「谁在用」/ P3-1 预测标注 / P3-2 点名与草稿绑定 / P3-3 名册未就绪 / P3-5 E2E 缺口）。
修复提交：`c99c379`；修复后 M3 E2E **128/128**（`evidence/m3-green8/`）、变异 a3/b3/c3/d3 全部变红、全量套件重跑通过。
