# Step 2B-3 交付报告 · 审批与全局待办迁移

**结论**：已完成 2B-3 审批与全局待办迁移。严格沿用 `inbox-kinds.ts`、`deriveInbox` 与 `card.id` 唯一事实源，将六类事项（`permission`、`plan`、`delivery`、`conflict`、`stalled`、`escape`）、后台运行插话/停止、离开 ≥30 分钟首次有阻塞的非抢焦点自动落地摘要条（`AwayLandingBanner`）、简报关闭、刷新重试、首启六条承诺与 `Mod+1` 全部迁入 `WorkspaceCommandPalette` + `TodoDrawer` + 会话内联决策卡（`.perm-surface`、`PlanApprovalCard`、`PlanProposalRejectedCard`、`PlanDeliveryCard`）。验证六类事项、异常路径（无 `channelId`、过期 `409`、聚焦卡切换不串失效态、防重复双击、跨区跳转不串草稿且返回恢复草稿与异步滚动位置、全量与部分接口刷新失败保留已知数据并告警可重试、后台 `SteerInline`/`StopInline` 失败可恢复、跨区子任务详情自动补拉计划元数据、仅后台运行鼠标可达）全部通过后，正式退出独立整页收件箱及无消费者的 `InboxView.tsx` / `InboxCardView.tsx`。依赖 2C 的全宽审阅与放弃弹窗继续走既有 `FullReviewSurface` / `ReviewDialogs` 可用路径。Web 类型检查、全量自动化测试（**71 Suites / 280 Tests 全过**）与隔离 Wave2 Daemon + Headless Chromium 实机验证均通过。

---

## 一、六类事项迁移矩阵（契约 3.6）

| 事项 (`kind`) | 旧动作与入口 | 2B-3 新入口与落点 | 目标 ID (`card.id`) | 调用与参数 | 失败 / 异常与防误操作 | 返回位置 |
| --- | --- | --- | --- | --- | --- | --- |
| `permission`（阻塞，计入 `attentionCount`） | 独立收件箱 `InboxView` / `InboxCardView` 权限卡、会话内 `.perm-surface` | 侧栏 `#btn-sidebar-attend` / 窄窗或折叠标题 `HeaderAttendPill` → `WorkspaceCommandPalette`「待你处理 N」→ 定位对应会话内联 `.perm-surface`；无 `channelId` 或需全局查看时进 `TodoDrawer`（`Mod+1`）独立详情 | `permission:<requestId>` | `POST /api/permissions/:requestId/resolve`（`{ decision: 'deny' \| 'allow_once' \| 'allow_session' }`）；写后触发队列化 `inboxStore.refresh()` 同步计数 | 明确展示请求方、目标/允许路径、被拦原因与 A-03 一致的单次/本会话授权范围，唯一主强调为「仅允许本次」；同会话多请求独立裁决互不误清；`channelId: null` 严禁借用当前会话，显示「无关联会话 · 在此处理」；`404/409/410` 过期请求禁用按钮并给刷新；同步 `inFlightRef` 防双击重复提交 | 跨区/跨会话跳转后点击 `#btn-return-origin-session`「回原会话」恢复原工作区、会话、草稿与滚动位置；抽屉 `Esc` 退出并归还焦点 |
| `plan`（阻塞，计入 `attentionCount`） | 独立收件箱 `PlanCard`、会话内 `PlanApprovalCard` / `PlanProposalRejectedCard` | `WorkspaceCommandPalette`「待你处理 N」定位目标会话 `PlanApprovalCard`，或在 `TodoDrawer` 内 `PlanTodoCard` 就地审批 | `plan:<planId>` | `POST /api/plans/:planId/approve`（含可选 `{ baselineMode: 'clean_head' \| 'dirty_snapshot' }`）、`POST /api/plans/:planId/cancel`（`{ cleanupWorktrees: true }`）、`PATCH /api/channels/:id`（`autoApprovePlans`）、`POST /api/channels/:id/messages`（路径重叠仅发重规划指令） | 保留计划调整（预填原会话草稿不覆写已有草稿）、`409 DIRTY_WORKING_TREE` 基线二选一、自动批准复选框与取消二次确认；`PlanProposalRejectedCard` 明确声明不直接改计划、过期提案降级历史记录；过期状态 `404/409/410` 禁用并给刷新；同步防重复提交 | 「回原会话」恢复原工作区、会话、草稿与滚动位置；调整动作直达目标会话输入框 |
| `delivery`（阻塞，计入 `attentionCount`） | 独立收件箱 `DeliveryCard`、会话内 `PlanDeliveryCard` | `WorkspaceCommandPalette`「待你处理 N」定位目标会话 `PlanDeliveryCard`，或在 `TodoDrawer` 内 `DeliveryTodoCard` 就地进入审阅或放弃确认（与同计划 `conflict` 并存） | `delivery:<planId>` | `useReviewStore.openReview(planId, workspaceId, channelId)`（沿用 2C 前可用 `FullReviewSurface`）、`openDropDialog`（`DropDeliveryDialog`）、`openMergeDialog`（`MergeReceiptDialog`） | 展示改动统计、子任务完成比、验证结论与待决块；验证失败需显式勾选确认；存在冲突时门禁禁用合入；修复 `PlanDeliveryCard` 早返回后的条件 Hook 调用避免 `ready_to_merge → merged/cancelled` 崩溃；`inFlightRef` 防重复触发 | 审阅关闭或「回原会话」返回原会话并保留草稿与阅读位置 |
| `conflict`（阻塞，计入 `attentionCount`） | 独立收件箱 `ConflictCard`、会话内 `PlanDeliveryCard` 冲突条 | `WorkspaceCommandPalette`「待你处理 N」定位目标会话冲突条，或在 `TodoDrawer` 内 `ConflictTodoCard` 就地处理（同计划可与 `delivery:<planId>` 共存） | `conflict:<planId>` | `POST /api/channels/:channelId/messages`（发送含冲突文件列表的解冲突指令）、`openReview`（「看冲突」）、`openDropDialog`（「放弃交付…」） | 显示冲突文件与 `mainAhead`；有冲突时不自动合入；`channelId: null` 时隐藏发消息入口仅保留查看冲突与放弃确认；失败显示错误行可重试；同步 `inFlightRef` 防重复发送 | 「回原会话」或抽屉 `Esc` 返回原位置 |
| `stalled`（非阻塞，归「稍后查看」） | 独立收件箱「可以先不管」区无进展卡 + 后台运行条 | `WorkspaceCommandPalette`「稍后查看」/「后台运行」或 `Mod+1` 打开 `TodoDrawer`（侧栏仅后台运行时保留 `#btn-sidebar-activity` 鼠标入口，折叠/窄窗由 `HeaderAttendPill` 活动态承接） | `stalled:<runId>`（运行行 `run:<runId>`） | `POST /api/channels/:channelId/steer`（`SteerInline`）、`POST /api/channels/:channelId/abort`（`StopInline` 带后果确认）、`inboxStore.dismiss(card.id)`（「稍后」）、`openSubtask` / `openThread` | 不计入 `attentionCount`；展示最后输出时间与 `runId`；无 `channelId` 时显示「该运行没有关联可操作会话」并提供「刷新」与「查看子任务」，绝不借用当前会话；停止前明示「已产生的改动留在工作树，不会自动回滚」 | `Esc` 关闭 `TodoDrawer` 返回触发器；前往会话后可用「回原会话」返回 |
| `escape`（非阻塞，归「稍后查看」） | 独立收件箱「可以先不管」区越界已放行卡 | `WorkspaceCommandPalette`「稍后查看」或 `Mod+1` 打开 `TodoDrawer` 独立详情 `EscapeTodoCard` | `escape:<subtaskRunId>` | `openSubtask(subtaskId)`（「查看子任务」）、`openThread(channelId, workspaceId)`（「前往会话」）、`inboxStore.dismiss(card.id)`（「知道了」） | 仅当引擎 `capabilities.interactiveApproval === false`（如 `pi`）时生成；明确标注「事后事实」与「改动**已经发生**，子任务已判失败，未合入主分支」，绝不伪装成待授权审批 | `Esc` 关闭 `TodoDrawer`；进入子任务抽屉后 `Esc` 返回 |

**其他已迁移能力核查**：
- **离开 ≥30 分钟首次有阻塞自动落地**：`inbox-store.ts` 保留 `ad:last-active-at` 与页面隐藏计时，达到 ≥30 分钟且 `attentionCount > 0` 时弹出主舞台顶部 `AwayLandingBanner`（不调用 `focus()`、不弹模态，严禁抢占正在编辑的输入框焦点）；点击「查看待办」收起横幅并打开 `TodoDrawer`（保留简报内容），点击「知道了」关闭横幅与简报。
- **目标失效与刷新重试**：命令面板或抽屉打开不存在/已处理的 `card.id` 时展示 `[data-testid="todo-stale-state"]` 失效说明与「刷新同步」按钮，绝不借用当前会话；`TodoDrawer` 聚焦详情按 `card.id` 隔离键避免切换卡片时泄漏上一条的失效或错误状态；`loadRawInputs` 在全部核心接口不可用时抛出真实错误，在部分核心接口（如仅 `/api/permissions` 503）失败时保留上次已知切片并在 `TodoDrawer` 展示 `[data-testid="todo-error-bar"]` 与「重试」按钮。
- **首启六条承诺与新建入口**：无阻塞项时 `TodoDrawer` 展示来自 `INBOX_PROMISES` 的六条承诺，顶栏保留「刷新」「新对话」「新圆桌」入口；`Mod+1` 打开 `TodoDrawer`；无待办时仍可通过搜索按钮 → 命令面板「待办与后台运行」鼠标抵达。
- **独立收件箱退场**：移除 `LeftSidebar` 常驻 `#sidebar-inbox`，删除无消费者的 `InboxView.tsx` 与 `InboxCardView.tsx`，`App.tsx` 将历史 `'inbox'` 视图安全回落至 `'workspaces'`，并移除 `.inbox-confirm` 外框以消除 3 层闭合边框嵌套。

---

## 二、改动文件清单（均在 2B-3 允许范围内）

- **新增组件与测试**：
  - `packages/web/src/client/components/inbox/TodoDrawer.tsx`（六类待办卡、按 `card.id` 隔离的单条聚焦详情、失效说明、后台运行 `SteerInline`/`StopInline`、跨区子任务计划补拉、简报、错误重试、首启六承诺、新对话/新圆桌）
  - `packages/web/src/client/components/inbox/SteerInline.tsx`（`SteerInline` / `StopInline` 同步防双击、失败捕获与行内告警恢复、保留草稿/确认态）
  - `packages/web/src/client/components/inbox/AwayLandingBanner.tsx`（离开 ≥30 分钟非抢焦点落地摘要条）
  - `packages/web/src/step2b3-inbox-approvals.test.tsx`（5 项端到端、组件与边界加固自动化回归测试）
- **删除无消费者旧组件**：
  - `packages/web/src/client/components/inbox/InboxView.tsx`
  - `packages/web/src/client/components/inbox/InboxCardView.tsx`
- **更新核心业务组件、Store 与样式**：
  - `packages/web/src/client/App.tsx`（挂载 `AwayLandingBanner` 与 `TodoDrawer`，修复部分工作区加载失败时的重复请求循环）
  - `packages/web/src/client/stores/inbox-store.ts`（抽屉/聚焦/落地横幅状态、`isExpiredOrStaleError`、并发 `refreshQueued` 防吞写后刷新、全量与部分接口失败错误传播且保留已知切片、跨区 `openSubtask` 补拉计划详情、`reset()` 清理去抖定时器）
  - `packages/web/src/client/stores/ui-actions.ts`、`packages/web/src/client/stores/types.ts`（`rememberNavigationOrigin` 记录 `scrollTop`、`consumePendingScrollRestore`、`Mod+1` 切至 `TodoDrawer`）
  - `packages/web/src/client/components/command/WorkspaceCommandPalette.tsx`、`packages/web/src/client/lib/palette-model.ts`（六类事项分组、无 `channelId`/失效 ID 进 `TodoDrawer` 防借用、仅跨会话跳转时记录返回点）
  - `packages/web/src/client/components/layout/LeftSidebar.tsx`、`packages/web/src/client/components/layout/StageHeader.tsx`（撤下 `#sidebar-inbox`，补齐仅后台运行/稍后/简报鼠标入口 `#btn-sidebar-activity` 与折叠/窄窗 `HeaderAttendPill`）
  - `packages/web/src/client/components/stream/CenterEditorialStream.tsx`（同会话多权限独立裁决与 409 过期禁用、A-03 一致授权说明、计划调整不覆写已有草稿、计划审批/取消同步防双击与写后待办刷新、异步消息加载后的滚动位置恢复、跨区跳转防草稿泄漏）
  - `packages/web/src/client/components/stream/PlanApprovalCard.tsx`、`PlanDeliveryCard.tsx`、`PlanProposalRejectedCard.tsx`（单主按钮、防双击、修复 `PlanDeliveryCard` 终态切换条件 Hook 顺序与子任务重跑失败捕获）
  - `packages/web/src/client/hooks/useStudioNavigation.ts`
  - `packages/web/src/client/styles/inbox.css`、`packages/web/src/client/styles/workbench.css`（消除 `.inbox-confirm` 三层闭合边框、卡片头部防窄窗溢出、数字 `tabular-nums`）
  - `packages/web/src/step2a1-navigation.test.tsx`（同步移除 `#sidebar-inbox` 后的导航断言）

---

## 三、验证记录

### 3.1 自动化测试（happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **71 Suites / 280 Tests: 280 Pass, 0 Fail, 0 Skipped**
- `step2b3-inbox-approvals.test.tsx` 覆盖：
  1. 六类事项全量验证（`permission`、`plan`、`delivery`、`conflict` 计入 `attentionCount`，`stalled`、`escape` 归「稍后查看」；同计划 `delivery` + `conflict` 共存；同会话 2 条权限独立裁决；`channelId: null` 严禁借用当前会话；`Mod+1` 打开抽屉、越界事后事实、`SteerInline` + `StopInline` 后果确认、`Esc` 关闭）。
  2. 异常路径（跨区跳转草稿零泄漏 + 点击「回原会话」恢复工作区/会话/原草稿/`scrollTop = 340`；无 `channelId` 进独立详情；`409` 过期请求禁用且不可重复点击；同步防双击只发 1 次写请求；已失效目标 ID 展示失效说明与刷新按钮）。
  3. 离开 ≥30 分钟首次有阻塞自动落地不抢输入焦点、简报关闭、仅后台运行侧栏鼠标入口可达、真实全量 `refresh()` 503 失败触发错误条与点击「重试」恢复。
  4. `PlanApprovalCard`（自动批准、要求调整、取消二次确认、脏工作树 `DIRTY_WORKING_TREE` 基线选择）、`PlanProposalRejectedCard`（只发重规划指令、`superseded` 降级历史记录）、`PlanDeliveryCard`（`ready_to_merge → merged → cancelled` 切换无 Hook 崩溃）。
  5. 边界加固回归（仅 `/api/permissions` 503 部分失败保留已知权限且暴露错误条可重试、`SteerInline`/`StopInline` 500 失败行内告警并保留草稿供重试、`TodoDrawer` 聚焦卡切换不泄漏 409 失效态、会话内 `PlanApprovalCard` 要求调整不覆写已有草稿且双击批准只发 1 次、跨区 `openSubtask` 补拉目标计划详情、异步消息到达后恢复原会话 `scrollTop`）。

### 3.2 隔离实机浏览器验证（Wave2 Daemon + Headless Chromium `159.0.8154.6`）

- 隔离环境：`startWave2Daemon({ label: 'ui-2b-3', seedAuth: true })` + 两个独立 Git 仓库 `alpha-auth-repo` 与 `beta-cache-repo`，完整探针见 [probe-2b3.json](probe-2b3.json)，**零 `pageerror` / 零 `console.error` / 零水平溢出**。
- **实机验证项**（全部由真实 Wave2 Daemon API 与 Git 仓库驱动，无前端假数据）：
  - **离开 45 分钟自动落地与会话内联权限**（[01-away-banner-and-inline-approval-dark.png](01-away-banner-and-inline-approval-dark.png)）：持久化 `ad:last-active-at` 为 45 分钟前，加载后自动展示 `#away-landing-banner`（「离开 45 分钟后返回 · 你离开期间有 1 个交付待你验收 · 5 件事在等你」），焦点仍留在 `#composer-input`；侧栏无 `#sidebar-inbox`，顶部 `#btn-sidebar-attend` 显示 `待处理 5`；会话内仅渲染当前会话权限（1 条），不借用无 `channelId` 孤立权限；唯一主强调按钮为「仅允许本次」，授权范围文案与 A-03 一致。
  - **命令面板全局待办与孤立权限详情**（[02-palette-todos-dark.png](02-palette-todos-dark.png)）：点击 `待处理 5` 置顶展示 `待你处理 5`（2 条权限、1 条计划、1 条跨区交付、1 条跨区冲突）、`后台运行`（3 条）与 `稍后查看`（Pi 越界记录）；点击「无关联会话」权限项进入 `TodoDrawer` 独立详情并显示 `[data-testid="todo-no-channel-badge"]`，底层会话保持 `alpha-auth-repo / 严格权限裁决` 不被借用。
  - **跨工作区交付与冲突共存 + 回原会话草稿零串话**（[03-cross-workspace-delivery-conflict-dark.png](03-cross-workspace-delivery-conflict-dark.png)）：从命令面板跳至 `beta-cache-repo / 跨区缓存交付`，目标会话输入框为空（`targetChannelDraft === ""`，零草稿泄漏），同页展示真实 `+1 −2` 交付摘要与真实 `src/cache.ts` 与 `main` 冲突提示；点击「回原会话」恢复 `alpha-auth-repo / 严格权限裁决` 与原草稿「跨区跳转前保留的实机草稿」。
  - **全局待办抽屉双主题与就地操作**（[04-todo-drawer-dark.png](04-todo-drawer-dark.png)、[05-todo-drawer-light.png](05-todo-drawer-light.png)）：`Ctrl+1` 打开 `TodoDrawer`，双主题清晰呈现阻塞区、后台运行区与稍后查看区（Pi 越界卡明示「事后事实」「已经发生」）；对「后台长跑监控」执行真实行内插话与带后果确认停止（`.inbox-confirm` 无外框，`borderTopWidth === "0px"`）；对「严格权限裁决」点击「仅允许本次」后实时刷新收敛为 `待处理 4`（剩余 1 条孤立权限）；`Esc` 关闭抽屉。
  - **1023px 窄窗承接**（[06-narrow-1023-attend-dark.png](06-narrow-1023-attend-dark.png)）：缩至 `1023×768`，标题栏 `HeaderAttendPill` 稳定承接 `待处理 4`，原草稿保留，零水平溢出。

---

## 四、未测项透明声明

1. **真实静等 20 分钟无输出 (`stalled`)**：Wave2 实机脚本未真实等待 20 分钟时钟推进以触发 `inbox-model.ts` 中 `STALLED_THRESHOLD_MS = 20 * 60 * 1000` 阈值；`stalled` 卡片派生（`deriveInbox`）、归入「稍后查看」不计入 `attentionCount`、无 `channelId` 降级提示以及在 `TodoDrawer` 中的插话/停止/稍后关闭均已在 `step2b3-inbox-approvals.test.tsx` 与 `inbox-model.test.ts` 中通过自动化行为测试验证，后台运行的真实 `SteerInline` / `StopInline` API 已在 Wave2 实机验证通过。
2. **2C 审阅迁移边界**：按 2B-3 任务卡约束，依赖 2C 的全宽审阅与放弃弹窗本轮继续复用 `FullReviewSurface` 与 `ReviewDialogs` 可用旧路径，不在本步改动 `review/`、`diff/` 或 `workbench/`。

---

GATE: PASS
PROOF: probe-2b3.json
PROOF: 01-away-banner-and-inline-approval-dark.png
PROOF: 02-palette-todos-dark.png
PROOF: 03-cross-workspace-delivery-conflict-dark.png
PROOF: 04-todo-drawer-dark.png
PROOF: 05-todo-drawer-light.png
PROOF: 06-narrow-1023-attend-dark.png
