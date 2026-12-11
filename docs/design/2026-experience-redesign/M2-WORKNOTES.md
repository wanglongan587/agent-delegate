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

---

## 7. 执行记录（裁决后追加；本节为实现期记录）

> 裁决：owner 回复「全部按照推荐」= D1 A / D2 A / D3 A / D4 A / D5 A / D6 改。
> 分支：`feat/m2-inbox-presence`；提交：侦察 `eda121d` → 实现 `dbf3d2e` → 测试 `26c8915` → 文档/证据（本提交）。

### 7.1 落点（文件级）

| 能力 | 落点 |
| :-- | :-- |
| kind 注册表（承诺枚举 === kind 集合） | `client/lib/inbox-kinds.ts`（6 类：permission / plan / delivery / conflict / stalled / escape） |
| 纯推导（卡 / 排序 / 在场三态 / 正在跑 / 简报 / 20 分钟阈值） | `client/lib/inbox-model.ts`（+ `src/inbox-model.test.ts` 33 断言） |
| 数据层（跨工作区拉真实状态 + 就地完成动作 + 离开时长） | `client/stores/inbox-store.ts` |
| 收件箱 surface | `client/components/inbox/{InboxView,InboxCardView,SteerInline}.tsx` |
| 在场标记三态 | `client/components/ui/PresenceMark.tsx` + `styles/inbox.css`（`.mark--run/--done/--idle`；`.mark--attend` 沿用 M1） |
| 真首启 | `client/components/firstrun/FirstRunView.tsx` + `App.tsx`（`firstRunActive` 早于壳层渲染） |
| 侧栏收件箱入口 + 在场标记 + 修「工作树线程吞掉脉冲」 | `client/components/layout/LeftSidebar.tsx` |
| 权限卡主按钮（收件箱 + 线程统一） | `client/components/inbox/InboxCardView.tsx` + `stream/CenterEditorialStream.tsx`（D6） |
| 样式 | `client/styles/inbox.css`（`workbench.css` 增加 `@import`） |

**零后端改动**：REST / WS / MCP 全部向后兼容；M2 只读取既有端点
（`GET /api/permissions`（全状态，用于真实「叫你 N 次」计数）、`GET /api/plans`（按工作区）、`GET /api/plans/:id`、`/diff`、`/review`、
`GET /api/workspaces/:id/channels`、`GET /api/events`（尾部窗口）、`GET /api/driver-runs/:runId`（权威状态/startedAt/events））。
动作全部走既有契约：`POST /api/permissions/:id/resolve`、`POST /api/plans/:id/approve`、`/cancel`、`POST /api/channels/:id/messages`、`/steer`、`/abort`、`POST /api/workspaces/:id/channels`。

### 7.2 红 → 绿

- **单元红**：`evidence/m2-red/unit-red.log`（`inbox-kinds` / `inbox-model` 模块不存在 → 33 条断言无实现）。
- **E2E 红**：`evidence/m2-red/e2e-red.log` —— 对 M1 构建跑 M2 E2E，首条断言
  「真首启 · 首屏是真首启（不是带侧栏的工作台壳）」红，detail 即旧壳文本（含侧栏与「4/4 引擎可用」）。
- **绿**：单元 33/33；E2E `evidence/m2-green10/` **98/98**（最终冻结）+ `m2-green10-runner.log`。
  中间迭代 `m2-green` … `m2-green9` 全部保留（append-only），`m2-green10` 为权威。
- 绿的过程中修掉的真实缺陷（非测试调整）：
  ① `.inbox-view` 作为 `.main-stage` 的 flex item 未占满宽度 → 右侧大片空白（视觉走查发现）→ `flex: 1 1 auto; min-width: 0`；
  ② 离开时长被 `markActive()` 抹成 0（重复调用 / 页面转隐藏时写「现在」）→ 改为「冷启动读持久化值 + 会话内隐藏时刻」两个真实来源，无新信息时保留原判定；
  ③ 侧栏在场态与收件箱模型取并集（任何一侧报「在跑」都不隐藏），并修掉「工作树线程被图标占位、永远不显示脉冲」的缺口；
  ④ 真首启出现前会先渲染壳层（仅全新安装的加载期）→ 已登记为 M4 打磨项（见 §7.6）。

### 7.3 变异验证（3 处，全部变红后恢复）

| 变异 | 改坏内容 | 变红断言 | 证据 |
| :-- | :-- | :-- | :-- |
| A | 把守卫改回「拒绝收件箱」（`openReview` 在 inbox 视图直接拒绝） | 「收件箱 · 交付卡能进全宽审阅」 | `evidence/m2-mutation-a/`（runner.log + mutation.diff） |
| B | 把空 transcript 崩溃加回（渲染期假设最后一条消息存在） | 「真首启 · 意图落到线程（空 transcript 不崩溃）」（`TypeError: Cannot read properties of undefined (reading 'id')`） | `evidence/m2-mutation-b/` |
| C | 交付卡「合入 main…」去掉 `disabled` | 「交付卡 · 合入恒 disabled」 | `evidence/m2-mutation-c/` |

恢复后重跑 **98/98**（`m2-green10`）。
**变异 A 顺带暴露一条 E2E 假断言**：「待批准计划没有执行动作」原先用「该线程没有正在跑的行」判定，
而规划者提出计划那一回合本身会在跑 → 改为真实不变量（plan detail 无 run + 无该计划子任务出现在「正在跑」+ 无权限请求指向它）。
这条修正已写进 E2E，并在此登记（避免后人把断言改回脆弱形式）。

### 7.4 全量测试（最终构建）

- shared 65/65 · desktop 4/4 · web **176/176** · daemon **829 pass / 0 fail / 2 skip**（`evidence/m2-unit-all.log`）。
- `tests/e2e`：**275/276**（`evidence/m2-e2e-tier.log`）。唯一失败 = T4-12 capstone（daemon/CLI-only，与 M2 的纯前端改动无关）
  在整套并发下 flaky；**单独重跑 tier4 12/12 全绿**（`evidence/m2-e2e-tier4-retry.log`）。
- `e2e-wave2`：**16/18**（`evidence/m2-wave2.log`）—— 2 条为 M0/M1 已记录的基线 P1（create-pr `git push` exit 3221225477）。
- browser-smoke **PASS**（`m2-browser-smoke.log`）· executor-recovery **PASS**（`m2-executor-recovery.log`，4 项 checks）·
  execution-resilience gate **PASS**（`m2-resilience.log`）。
- M2 E2E 运行期 `pageerror = 0`、`console.error = 0`。

### 7.5 视觉走查（analyze_image 逐张，六项：层级 / 对齐间距 / 字阶 / 色彩语义 / 动效动机 / 无死白裁切）

- `01-first-run.png`（真首启）：无侧栏 / 无顶栏 / 无仓库 / 无引擎数；三句承诺 + 6 条「只在这些时候叫你」枚举清晰；
  主按钮（选择项目文件夹）与三个次级出口层级分明；无裁切溢出。
  模型指末位按钮疑似错字「先进人工作台」→ 核对源码为「先进入工作台」（模型误读字形，已登记不修改）。
- `inbox-1440.png`（修复后）：卡片通栏占满主内容区（修复前右侧大片空白已消除）；三区层级自上而下递减；
  交付卡「全宽审阅（钴蓝）/ 合入 main…（禁用）/ 合入必须进全宽审阅（琥珀原因）」因果同源可读；
  冲突卡三行动主次与危险度梯度清楚；越界卡如实写「已判失败 / 未进入集成工作树 / 未合入」；「正在跑」为单行条。
- `inbox-900.png`（窄屏）：舞台占满宽、侧栏让位；长分支名与长句自然换行无溢出；交付卡底行较紧但 `flex-wrap` 兜底；「正在跑」仍单行。
- 四档视口几何断言（无横向溢出 / 卡与页头不裁切 / 无竖排 / 正文列 ≥560px / 900 舞台占满宽）全部由 E2E 断言兜底。
- 动效动机：仅在场脉冲（唯一循环动画，reduced-motion 退化）+ 卡入场 opacity/transform（`@starting-style`）；无其他动效。

### 7.6 遗留（登记，不阻塞 M2）

| 编号 | 事项 | 归属 |
| :-- | :-- | :-- |
| M2-P3-1 | 8px 在场标记的「琥珀缺口」与「脉冲环」在小尺寸下辨识度偏弱（沿用 M1 `.mark--attend` 实现） | M4 打磨 |
| M2-P3-2 | 侧栏底部「1 运行中」蓝点与在场标记的中性色不一致（基线既有元素） | M4（§8.2 #17 同区） |
| M2-P3-3 | 全新安装的加载期会先渲染壳层再切真首启（约 100–300ms） | M4（初始加载期隐藏壳层） |
| M2-P3-4 | 「无进展」的 20 分钟阈值只有单测（注入 `now`）覆盖；E2E 只验证「有输出时不误报」（无法在 E2E 里等 20 分钟） | 登记 |
| M2-P3-5 | 事件尾部窗口 2000 条 + 最多探测 12 个活跃 run；超出窗口的 run 不显示（诚实降级，不猜） | 登记 |
| M2-P3-6 | `tests/e2e` T4-12 在整套并发下 flaky（daemon/CLI-only，与 M2 无关；单独重跑绿） | 登记 |

### 7.7 契约缺口诚实处理（不画假入口）

- **计划需修订**（D1=A）：后端无 `revising` 状态、`propose_plan` 也不允许对已启动计划提修订 → 不上屏；
  首启承诺枚举由 kind 注册表派生（6 类），断言「承诺集合 === kind 集合」结构性成立。M5 最小契约建议：
  `plan.status='revising'` 或 `POST /api/plans/:id/request-revision` + planner 修订提案路径 + 修订 diff 端点。
- **无进展**（D2=A）：无 `stalled/currentAction/elapsed` 契约 → 用持久化事件 + `GET /api/driver-runs/:runId` 权威状态推导，
  拿不到最近输出时间就不显示。
- **pi 越界已放行**（D3=A）：用真实 `SubtaskRun.outOfScopePaths`（只对 `adapterId='pi'`），文案按事实改写（已判失败 / 未合入）。
- **权限卡「为什么被拦」**（D4=A）：策略原因未持久化 → 仅在「目标路径可比较且全部在允许路径之外」时显示派生原因，否则不写原因行。
- **系统通知**（D5=A）：无能力 → 只做应用内简报与提示，不画系统通知开关。
- **计划期重叠检测**：未实现 → 计划卡不写「允许路径不重叠（已校验）」。

### 7.8 独立复核（reviewer 只读 → 修复 → 复核结论落盘）

首轮 reviewer（subagent 只读，无 shell，结论基于冻结证据原文 + 当前源码逐行核对）：
**未发现「声称改了但没改」**；发现 4 条 P2 + 6 条 P3，其中两条属「对用户说假话」级别。处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| P2-1 | 收件箱交付卡缺 M1 已有的空-diff 兜底，可能闪现 `+0 −0` 假数字 | ✅ 修复：`loadRawInputs` 对 `ready_to_merge` 计划做同样的 5×400ms 有界重试（与 `review-store` 同源） |
| P2-2 | 越界卡写死「已判失败 / 未合入」，续跑成功或子任务被取消后会说假话 | ✅ 修复：只在该 run 仍是该子任务**最新一次** run 且子任务状态仍为 `failed` 时上卡；新增 3 条单测（续跑成功 / 已取消 / 仍失败） |
| P2-3 | 「交付卡能进全宽审阅」的截图冻结在加载态，且无数字同源断言 | ✅ 修复：E2E 等 `#review-totals` 出现 `+N −M` 后再断言「全宽审阅与收件箱卡同一组数字」并重拍截图（`m2-green11`） |
| P2-4 | 交付卡在没有任何验证命令跑过时写「验证通过」（M1 继承缺陷，被复制到收件箱） | ✅ 修复：新增 `merge-gate.verifySummaryLabel`（未跑过验证 → 「尚未运行验证命令」），收件箱与线程交付卡**同源**；M1 E2E 145/145 回归通过 |
| P3-1 | 「为什么被拦」在真实数据下多为绝对路径 → 长期不可计算 | ✅ 修复：模型新增 `repoPathByWorkspaceId`，把工作区内绝对路径还原为仓库相对路径后再比较；不可还原仍不下结论（新增 2 条单测） |
| P3-2 | 简报「N 个交付在你离开期间完成」以 `plan.updatedAt` 判定，口径偏强 | ✅ 修复：措辞降级为「你离开期间有 N 个交付待你验收」 |
| P3-3 | M2-PR §七 指向不存在的 §9.6 | ✅ 修复：本轮复核记录落盘为台账 §9.6 |
| P3-4 | 事件尾部窗口 2000 条在高并发下可能把活跃 run 的 `turn_started` 挤出去（静默少条） | 🔧 缓解：窗口提到 API 上限 5000；仍登记为 M2-P3-5（根治需按 run 维度查询活跃 run，属 M5 契约） |
| P3-5 | 几何断言未覆盖「正在跑」条与简报区 | ✅ 修复：四档视口断言扩展到 `.run-row` 与 `.inbox-brief` |
| P3-6 | 「本次共叫你 N 次」E2E 只校验格式；越界卡「（启动期收口）」语义不明；顶栏 `v4` 徽标与侧栏蓝点属 M4 | ✅ 修复：E2E 改为按 API 实算值断言；删除「（启动期收口）」；M4 项已在台账 §9.2 / §7.6 登记 |

修复后回归：**M2 E2E 99/99**（`evidence/m2-green11/`）· **M1 E2E 145/145**（`evidence/m2-m1-regression/`，验证 verify 标签同源改动无回归）·
web 单测 **182/182**。P2 全部清零；P3 除 P3-4（需 M5 契约）外全部修复或登记。

**复核结论：OK with notes → 修复后无 P1/P2 遗留。**
