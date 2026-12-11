# M2 工作笔记 · 收件箱与在场（**停在裁决点：仅侦察，未改生产代码**）

> 权威：`07-FINAL-DESIGN.md` §1 六原则 / §2 IA / §3.3 在场标记 / §4 S1 收件箱 · S8 真首启 / §5.2 在场三态 · §5.5 状态词典 /
> §6 失败态 / §7 最小契约 / §8.1 §8.2 §8.4 / §11 验收门槛。
> 活规格：`prototype/app.js`（`renderInbox` / `renderFirstRun` / `mark` / `threadPresence` / `actions.perm|approve|revise|conflict|steer|stop-run|later|firstrun-*`）
> 与 `prototype/data.js`（`STATUS` 词典、`INBOX` 七条、`RUNNING`）。
> 前置：M0（`feat/m0-hemostasis`）+ M1（`feat/m1-review-bench` @ `ed98aa4`）已完成；本分支 `feat/m2-inbox-presence` 从 `ed98aa4` 切出。
> **本轮状态**：按铁律「遇到设计与后端事实冲突：停下来，给出冲突证据和两个候选方案，等我确认，不要自行改设计」，
> 本轮只做现场盘点 + 契约核查 + 冲突举证，**未改动任何生产代码**；本文件是本轮唯一产出。

---

## 0. 现场盘点（保护现场）

- `git status`：工作区干净，仅 `.scratch/` 未跟踪（不入库）。HEAD = `ed98aa4`（M1 收尾，含 owner 裁决记录）。
- 会话前遗留改动（engine-availability / 引擎恢复横幅 / 执行韧性）已由 M0 封存为基线提交 `43f99be`，其后 M0/M1 全部叠加。
  **本轮零 revert / 零覆盖 / 零格式化**，与 M0/M1 同一纪律。
- 本次产出分支：`feat/m2-inbox-presence`；本轮只提交本侦察笔记（一个 commit），不提交任何代码改动。

## 1. 范围锁定（本次只做 M2）

做：收件箱（六类卡 + 「能不能不管」排序 + 就地完成）· 在场三态 · 「正在跑」单行条 · 简报 · 真首启 ·
保留项零回归（A1 置顶/重命名/删除、A5 自由空间与 folder、A6 多工作空间、A9 空线程 starter、A16 引擎恢复横幅）。
不做：M1 验收台增强 · M3 圆桌与资产 · M4 打磨 · M5 后端补洞。

**引用而非重建 M1 机制**（前置检查通过）：交付卡 `PlanDeliveryCard.tsx`（证据三件套 / 失败行动 / 冲突行动 / 放弃）·
五道 gate `lib/merge-gate.ts:resolveFullMergeGate` · 数字同源 `computeReviewTotals` ·
冲突前置检测 `GET /api/plans/:id/review`（`mergeReadiness.mainAhead/conflictFiles/conflictCheckSupported`）·
放弃交付 = `cancelPlan(cleanupWorktrees:true)`。收件箱交付卡只引用，不另建状态机。

---

## 2. 后端事实核查（逐项证据，决定每个卡能不能诚实上屏）

### 2.1 六类收件箱卡的数据可得性

| kind | 真实信号 | 证据（file:line） | 结论 |
| :-- | :-- | :-- | :-- |
| **权限** | `GET /api/permissions?status=pending`（跨频道）；字段 `toolName / category / description / targetPaths / command / channelId / subtaskId / agentId / adapterId / createdAt`；就地完成 = `POST /api/permissions/:requestId/resolve`（`allow_once`/`allow_session`/`deny`） | `shared/src/api/permissions.ts:26-68`；`shared/src/domain/enums.ts:24-26`；`web/.../stores/app-store.ts:1248-1262`（全局 pending 列表已在维护） | ✅ 可做 |
| **计划** | `plan.status = 'awaiting_approval'`；跨工作区 `GET /api/plans?status=…`；批准 = `POST /api/plans/:id/approve`；要求调整 = `POST /api/channels/:id/messages`；取消 = `POST /api/plans/:id/cancel`（A13） | `shared/src/domain/enums.ts:84-94`；`daemon/src/server/m5-plan-routes.ts:170-186`；`shared/src/api/plans.ts:36-46` | ✅ 可做 |
| **计划需修订** | **不存在**：计划状态枚举无 `revising`；`propose_plan` 在频道已有「已启动的活跃计划」时**直接报错**（不允许对运行中的计划提修订）；`previousPlanId` 只在「未启动的待批准计划被重新提案取代」时写入 | `shared/src/domain/enums.ts:84-94`；`daemon/src/planner/planner-mcp-tools.ts:265-278`（拒绝）、`:83-90`（`isUnstartedAwaitingApprovalPlan`）、`:315-341`（`previousPlanId` 来源） | ❌ **冲突 C1** |
| **交付** | `plan.status = 'ready_to_merge'` + M1 交付卡 / gate / totals / 全宽审阅入口 | `web/.../stream/PlanDeliveryCard.tsx`；`web/.../lib/merge-gate.ts`；`web/.../stores/review-store.ts` | ✅ 可做（主按钮=全宽审阅；`合入 main…` 恒 disabled + 写明「合入必须进全宽审阅」） |
| **冲突** | `GET /api/plans/:id/review` → `mergeReadiness.conflictFiles`（`git merge-tree` 前置检测，M1 契约，不触碰工作树）；行动：让 agent 解 = `postMessage`（M1 已有 `askAgentResolveConflict`）· 看冲突 = 全宽审阅 · 放弃 = 取消计划 + 回收工作树 | `shared/src/api/plans.ts:186-202`；`daemon/src/server/m5-hunk-review.test.ts`；`PlanDeliveryCard.tsx`（`askAgentResolveConflict`） | ✅ 可做 |
| **无进展** | **无 `stalled` / `currentAction` / `elapsed` 契约**（07 §7 明列为「需要的最小契约」，M1 已登记留 M5）。可从**持久化事件**推导：`events_log` 存 `seq_id / workspace_id / channel_id / run_id / created_at / payload`；`GET /api/driver-runs/:runId` 返回权威 `status / startedAt / finishedAt / events[]` | `shared/src/api/daemon.ts:133-141`（`runtimeStatus` 只有计数）；`daemon/src/server/m5-routes.ts:857-858`（driver-runs 只有单 run 详情，无列表）；`daemon/src/db/migrations.ts:58-69`；`shared/src/events/bus.ts:137-147`；`shared/src/api/driver-runs.ts:65-79` | ⚠️ **冲突 C2**（可诚实推导，但与 §7 的「契约」路径不同） |
| **pi 越界已放行** | 真实信号存在且已持久化：`SubtaskRun.outOfScopePaths` + `adapterId`（已进 `PlanDetailResponse.runs`）。Pi **永不挂起**（`interactiveApproval = false`）；越界由**回合后** `verifyAllowPaths` 发现 → 该 run 判 `failed`、子任务判 `failed`、`outOfScopePaths` 落库；**子任务工作树保留**（清理只在启动失效回滚时发生），越界改动**未合入集成工作树** | `shared/src/domain/plans.ts:179-197`；`daemon/src/planner/dag-orchestrator.ts:1577-1640`（失败 + 落库）、`:1006`（仅回滚清理）；`daemon/src/drivers/pi/pi-driver.ts:946-975`（回合后校验）、`:1007-1010`（「Pi never suspends on permissions」） | ⚠️ **冲突 C3**（信号真实，但**设计前提与事实不符**：不是「只能在验收时发现」，而是「事后校验已发现并判失败」） |

### 2.2 「正在跑」单行条（agent · 进行时一句话 · 线程 · 计时 · 插话/停止）

- 真实来源：① `events_log` 尾部扫描找活跃 run（`agent.turn_started` 无终态）→ ② `GET /api/driver-runs/:runId` 取权威 `status/startedAt/events`；
  ③ 子任务侧另有 `plan detail.runs`（`status='running'` + `startedAt`）与 `chat-store.liveStreamsByRunId`（WS 实时，`RunStreamBuffer` 含 `toolCalls/startedAt/channelId/subtaskId/planId`）。
- **「进行时一句话」无 `currentAction` 契约** → 只能从最近一次 `tool_call_started` / `text_delta` 事件派生，措辞必须只复述派生到的事实，不得编造。
- 插话 = `POST /api/channels/:id/steer`（真实）；停止 = `POST /api/channels/:id/abort`（真实）。
- 跨工作区聚合需要为**所有**工作区加载 channels（`GET /api/workspaces/:workspaceId/channels`，`m4-routes.ts:101`）+ plans；当前 plan-store/chat-store 只按选中工作区加载。

### 2.3 简报

- 离开检测：`visibilitychange` + 本地时间戳（客户端真实状态）；「期间有产出」= 离开窗口内真实收到的事件（WS 全局游标订阅，`ws-client.ts:406`）。
- **系统通知能力不存在**：desktop 依赖只有 `tauri` + `tauri-plugin-dialog`（`packages/desktop/src-tauri/Cargo.toml:14-18`），无 notification 插件；浏览器 `Notification` API 需授权流程 → **冲突 C5**。

### 2.4 真首启

- 触发条件已有字段：`app-store.initialDataLoaded && workspaces.length === 0`（`stores/types.ts:175`；现状是侧栏文案 + 右上角「导入」，`LeftSidebar.tsx:734-737`）。
- 「选择项目文件夹」：desktop 走 `pickLocalFolder()`（Tauri `pick_local_folder`；`tauri-plugin-dialog` 已在依赖内）；**浏览器内返回 `null`**（`lib/desktop-bridge.ts:102-112`）→ 浏览器只能走「粘贴路径」= `importWorkspace({ path })`（`app-store.ts:1032`）。
- 「我们发现了什么」全部有真实来源：doctor（`refreshDoctor`）· 工作区 kind `git/folder/virtual`（A5）· 技能扫描（`scanLocalSkills`）· AGENTS.md 注入规则。
- 意图入口 → 新建空线程 / 空圆桌：`createChannel`（`chat-store.ts:406`；`LeftSidebar.tsx:250`（planner）/`:296`（group）两条现成路径）；空 transcript 不崩溃需专门断言。
- **承诺枚举必须与收件箱 kind 集合同源**（单一注册表），否则 §11.1 #12 与本次完成定义无法结构性成立。

### 2.5 在场三态

- 现状：侧栏只有「进行中脉冲」（`LeftSidebar.tsx:551-561`，条件 = `activeRunIdsByChannel` 非空或子任务 `running`，**是真实状态、并非无条件**）；缺「需要你（琥珀缺口）」「已完成（灰点）」两态；
  且**工作树线程被 `GitBranch` 图标占位，永远不显示脉冲**（presence 缺口，需修）。
- 「需要你」可由收件箱卡所属线程推导；「已完成」= 无活跃 run 且无需要你。
- 侧栏「收件箱」入口 + `attend-count` 需新增（现状无 inbox surface：`StudioActiveView = 'workspaces' | 'settings'`）。

### 2.6 权限卡「为什么被拦」（设计要求字段）

- `PermissionRequest` / DTO **不持久化策略原因**：`reason` 是 `resolutionReason`（解决后才填），创建时的 `PermissionPolicyDecision.reason` 未落库
  （`shared/src/domain/permissions.ts:89`；`shared/src/api/permissions.ts:26-48`；`drivers/core/permission-broker.ts:43`）。
- 可派生的事实：目标路径是否落在所属子任务 `allowPaths` 内（需 plan detail 关联 `subtaskId`）；类别 / 命令 / 影响范围（`targetPaths`、`command`）。
- 线程内现有权限卡主按钮是 **「本会话允许」**（`CenterEditorialStream.tsx:1938-1953`），与 07 §4 S1 / §11.2 #18「默认选择是仅允许本次」相反 → 属设计 mandated 改动（K6 三选一保留），需改现有断言。

---

## 3. 冲突清单（需 owner 裁决；每条含证据 + 两个候选 + 我的推荐）

### C1 · 「计划需修订」在当前后端**不存在任何真实信号**（硬冲突）

- 证据：状态枚举无 `revising`（`enums.ts:84-94`）；`propose_plan` 在频道已有已启动活跃计划时报错（`planner-mcp-tools.ts:265-278`）；
  `previousPlanId` 仅来自「未启动的待批准计划被重新提案取代」（`:83-90`、`:315-341`）——那是「你还没批准时规划者又提了一版」，**不是**「计划被现实推翻」。
  M1 已按同一事实登记：`无进展` 与 `计划需修订` daemon 无契约 → 不画假入口，留 M5（`M1-WORKNOTES.md §1`、`M1-PR.md §七`）。
- 与本次目标的冲突：目标 ① 要求六类卡含「计划需修订」，完成定义要求「承诺集合 === kind 集合（含计划需修订）」。
- 候选：
  - **A（推荐）M2 不上屏该 kind**；首启承诺枚举由**实际 kind 注册表**派生（结构性相等，断言可查）；台账登记为 M5 契约项（附最小契约建议：`plan.status='revising'` 或 `POST /api/plans/:id/request-revision` + planner 修订提案路径 + 修订 diff 端点）。
  - **B 提前做 M5 最小契约**（新增状态/端点 + 迁移 + 契约测试 + planner 侧修订路径），M2 前端随之落地。代价：超出「M2 不做 M5」的范围锁定，且要动 planner 提示词/路由（07 §12 风险项）。
- 影响：A → 本次交付的 kind 集合 = 权限 / 计划 / 交付 / 冲突 / 无进展（+ 越界已放行，若 C3 选 A），承诺文案随之少一项；**需要 owner 明确接受**。

### C2 · 「无进展」无契约，但可从持久化事件诚实推导

- 证据见 §2.1「无进展」行。推导链：尾部事件扫描找活跃 run → `GET /api/driver-runs/:runId` 权威 `status/startedAt/events` → 最近事件 `timestamp` 与 now 的差 ≥ 20 分钟 → 「已 N 分钟无输出」。
- 诚实边界（必须写进文案与台账）：① 「输出」= 规范化 agent 事件（工具调用/文本增量），单个长工具调用期间会被判为无输出（与 07 §6「agent 20 分钟无输出」定义一致）；
  ② 事件尾部窗口需确认 `events_log` 保留期与扫描成本（实现期核实，超窗则**不显示**而不是猜）；③ 若 run 起点不在窗口内 → 不显示。
- 候选：
  - **A（推荐）按上述真实推导实现**，文案只说「已 N 分钟没有输出」；不新增后端契约。
  - **B 等 M5 契约**（`subtask` 事件补 `currentAction / elapsed / stalled`），M2 该 kind 暂不上屏。
  - C 不上屏（与 C1 的 A 同构，但会丢掉 07 §6 已定稿的失败态一行）。
- 影响：A → 「正在跑」条与无进展卡同源；B/C → 承诺枚举再少一项。

### C3 · pi「越界已放行」的设计前提与后端事实不符

- 设计前提（07 §6 / §7 末行 / §12.1）：`pi` 不能挂起 → 越界**只能**在验收时由你发现，需要事件标 `autoAllowed: true`。
- 后端事实：越界由回合后 `verifyAllowPaths` 发现 → run `failed`、子任务 `failed`、`outOfScopePaths` 落库、工作树保留、改动未进集成（§2.1 末行证据）。
  即「已放行」为真，「只能验收时发现」为假；且**不需要**新事件字段。
- 候选：
  - **A（推荐）用真实 `outOfScopePaths`（+ `adapterId`）做该卡**，文案按事实改写：越界改动已放行并留在该子任务工作树；该引擎（Pi）不支持挂起裁决，所以执行前没有问你；
    事后校验已发现并把该子任务判为失败；未进入集成工作树、未合入。按钮：「看这个文件」→ 打开该子任务 diff / 子任务抽屉（A3，真实端点 `GET /api/subtasks/:id/diff`）·「知道了」。
    归类：可先不管（不琥珀），与 07 §6 一致。
  - **B 不上屏**：把越界完全交给「子任务失败」失败态与交付卡承载（信息不丢，但失去「为什么没问你」的解释）。
- 影响：A 需 owner 接受**文案与设计原文不同**（这是事实修正，不是新增能力）；B → 承诺枚举再少一项。

### C4 · 权限卡「为什么被拦」无持久化原因

- 证据见 §2.6。候选：
  - **A（推荐）只在可计算时显示派生原因**（目标路径 ∩ 子任务 `allowPaths` 为空 → 「目标路径不在本子任务允许路径内」），不可计算时**不写原因行**（不编造）；其余字段（做什么 / 命令 / 目标路径 / 所属子任务允许路径 / 影响范围）全部真实。
  - **B 持久化策略原因**（`permission_requests` 加列 + DTO 可选字段 + 契约测试）——属后端增量（M5 范畴），可与 C1-B 一起做。

### C5 · 「只有需要你允许系统通知」无能力

- 证据见 §2.3。候选：
  - **A（推荐）M2 只做应用内简报 + 应用内提示**（不申请系统通知权限、不画系统通知开关）；台账登记系统通知为后续项。
  - **B 接浏览器 `Notification` API（无新依赖，但需授权流程）或 `tauri-plugin-notification`（新依赖，违反「禁止引入新依赖」）**。

### C6 · 线程内权限卡主按钮与设计相反（**不是冲突，是设计 mandated 改动，需确认**）

- 现状主按钮 = 「本会话允许」（`CenterEditorialStream.tsx:1938-1953`）；07 §4 S1 与 §11.2 #18 要求默认选择 = 「仅允许本次」。
- 建议：收件箱卡与线程卡**统一**为「仅允许本次」为主按钮；K6「权限三选一」保留不变；需逐条列出受影响的旧断言。

---

## 4. 不受裁决影响、裁决后即可同批实现的部分

1. 收件箱 surface（`StudioActiveView` 增 `inbox` + 侧栏入口 + `attend-count`）+ 「能不能不管」排序 + 就地完成不跳转。
2. 权限卡（真实字段 + 三选一 + 主按钮仅允许本次）、计划卡（批准 / 要求调整 / 取消计划 A13）、交付卡（引用 M1：全宽审阅主按钮 + 合入恒 disabled + 写明必须进全宽审阅）、冲突卡（引用 M1 review 契约 + 三行动）。
3. 在场三态（脉冲 / 灰点 / 琥珀缺口）+ 侧栏 presence 缺口修复（工作树线程不再吞掉脉冲）+ 「只有琥珀允许打断」。
4. 「正在跑」单行条（真实活跃 run + 计时 + 插话/停止；措辞只复述派生事实）。
5. 真首启骨架：无侧栏 / 无仓库 / 无引擎数 → 三承诺（由 kind 注册表派生）+ 选择文件夹（desktop）/ 粘贴路径（浏览器）→ 发现清单（doctor / kind / 技能 / AGENTS.md）→ 三意图入口 → 新建空线程 / 空圆桌（空 transcript 不崩溃）。
6. 保留项零回归：A1 置顶/重命名/删除 · A5 自由空间与 folder（含去 Git 化词汇）· A6 多工作空间 · A9 空线程 starter · A16 引擎恢复横幅 · A17 文件树 · A3 子任务抽屉。
7. 验收载体：`tests/e2e-wave2/m2-inbox-presence.mjs`（红 → 绿 → 变异，断言查 DOM/几何，四档 900/1280/1440/1920，console/pageerror=0，截图走 `AD_SHOT_DIR` 只增不改）+ web 单测 + 台账 M2 列 + 独立 reviewer 只读复核。

## 5. 裁决请求（回复编号即可；「按推荐」= D1 A / D2 A / D3 A / D4 A / D5 A / D6 改）

| 编号 | 议题 | 候选 | 我的推荐 |
| :-- | :-- | :-- | :-- |
| **D1** | 计划需修订（C1） | A 不上屏（承诺枚举由实际 kind 派生，登记 M5 契约建议）／ B 提前做 M5 最小契约 | **A**（B 超出本次范围锁定且触及 planner 路由） |
| **D2** | 无进展（C2） | A 持久化事件 + driver-run 详情真实推导（附诚实边界）／ B 等 M5 契约／ C 不上屏 | **A** |
| **D3** | pi 越界已放行（C3） | A 用真实 `outOfScopePaths`，文案按事实改写／ B 不上屏 | **A**（需你接受文案与 07 原文不同） |
| **D4** | 权限卡「为什么被拦」（C4） | A 只在可计算时显示派生原因，否则不写／ B 持久化策略原因（后端增量） | **A** |
| **D5** | 系统通知（C5） | A 只做应用内简报与提示／ B 接 Notification API 或 Tauri 插件 | **A** |
| **D6** | 权限卡主按钮（C6） | 改为「仅允许本次」为主（收件箱 + 线程统一）／ 保持现状 | **改**（07 §4 S1 + §11.2 #18） |

> 若 D1 选 A：本次交付的 kind 集合 = 权限 / 计划 / 交付 / 冲突 / 无进展（+ 越界已放行），首启承诺枚举随之派生，
> **与你本次目标「含计划需修订」不一致**，需要你明确确认接受（或改选 D1-B）。

## 6. 本轮未做（等裁决）

未写任何生产代码 / 测试 / 截图；未触碰 `IMPLEMENTATION-LEDGER.md`（M2 列待裁决后随实现一起核销）；
未创建任何证据目录（避免在裁决前产生需要冻结的证据）。
