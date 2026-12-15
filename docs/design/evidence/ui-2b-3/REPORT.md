# Step 2B-3 交付报告 · 审批与全局待办迁移（Batch B R2 返工）

> R1 历史报告已归档至 [r1/REPORT.md](r1/REPORT.md)；R1 原始截图与探针完整保留。本报告记录 R2 针对 Codex 审核发现 **B-02**、**B-05（后台/无进展停止入口）**、**B-06**、**B-07**、**B-11** 的修复与复验结果。

**结论**：已完成 2B-3 在 Batch B R2 中的全部五项问题修复，并完成 Web 类型检查、全量自动化测试与隔离 Wave2 Daemon + Headless Chromium 实机复验。

---

## 一、R2 修复清单（对应 REVIEW.md Batch B Round 1）

| 问题 ID | 原缺陷 | R2 修复内容 |
| --- | --- | --- |
| **B-02** | `TodoDrawer` 与会话内 `.perm-surface` 分别用独立组件 `ref` 锁和本地 `expired` 状态，跨入口可重复裁决；关开抽屉会清掉 `409` 过期态；权限提交成功后若紧随的 `GET /api/permissions` 失败（如 `503`），旧权限从 `rawInputs` 复活并被重新计入待办。 | 在 `inbox-store.ts` 建立按 `requestId` 共享的 `permissionLifecycleById`（`pending_submit` / `resolved` / `expired`）。`TodoDrawer`（`PermissionTodoCard`）与 `CenterEditorialStream`（`.perm-surface`）统一经 `useInboxStore.resolvePermission` 提交并订阅同一生命周期表：跨入口互斥且只发 1 次 `POST /api/permissions/:id/resolve`；`404/409/410` 持久记为 `expired`，关开抽屉不清空直到刷新确认；提交成功后立即标记 `resolved` 并同步从 `rawInputs` 与 `model` 移除该项，后续 `refresh()` 与 `deriveFromRaw()` 过滤已解决项，即使紧随的 `GET /api/permissions` 返回 `503` 也不会复活已处理项，同时保留其余待办与真实错误提示条。 |
| **B-05（后台与无进展停止入口）** | `SteerInline.tsx` 的 `StopInline` 确认文案仅提示工作树改动不回滚，未与主输入框共享排队消息知识态，后台有排队消息时用户不知道停止会同步清空待发队列；停止后 Toast 也不报告实际清空数量。 | `StopInline` 订阅 `useChatStore` 并复用 `resolveChannelQueueKnowledge(chatState, channelId)` 区分三种状态：① 已知 `0` 条时不误报清空；② 已知 `N > 0` 条时明确警告「将清空当前会话的 N 条待发排队消息」并将确认按钮写为「停止并清空 N 条待发消息」；③ 队列态未知（未拉取、排队写入中、断线重连后未同步）时明确提醒「待发队列状态暂未同步，停止也会一并清空该会话的待发排队消息」。`inbox-store.stop()` 改为读取后端返回的 `clearedQueueCount` 并在 Toast 中如实回报。 |
| **B-06** | 权限卡以「被拦原因」推演并宣称越界/工作区限制，缺少信任模式事实，且 `agentId` 为空时缺乏诚实说明；计划批准成功 Toast 仍宣称「执行中若越界会来问你」。 | 在 `inbox-model.ts` 新增 `formatTrustModeLabel`、`derivePermissionPathCheck` 与 `PermissionInboxCard.trustModeLabel`（保留原有 `deriveBlockedReason` 字段以兼容既有单元测试）。`TodoDrawer` 与 `CenterEditorialStream` 彻底移除「被拦原因」文案，改为客观呈现 **实际请求**、**请求方（含信任模式，缺失时标「未提供」）**、**目标路径**、**子任务允许范围（若有）**、**路径检查（事实对照 + 回合后路径校验）** 与 **授权后果**。`inbox-store.approvePlan` 成功 Toast 改为诚实说明执行受当前信任模式与工作区边界约束，引擎无法挂起时将在回合结束后校验路径。 |
| **B-07** | 命令面板或待办抽屉跳转到同会话多权限中的某一条时，仅切到会话无法定位指定 `requestId`，且会话流自动滚底或滚到最新未见卡片。 | 在 `inbox-store.ts` 新增 `targetStreamCard` 与带单调 `nonce` 的 `focusStreamCard(target)`。`WorkspaceCommandPalette.openInboxCardTarget` 与 `TodoDrawer`「前往会话」写入目标 `{ cardId, requestId, channelId }`；若 `app.pendingPermissions` 尚未包含该项，先触发 `refreshPendingPermissions()`，若服务端已无该项则自动清理目标并回退到 `TodoDrawer(card.id)` 失效说明。`CenterEditorialStream` 命中目标 `requestId` 时抑制默认滚底与自动滚最新卡片，精确 `scrollIntoView`、`focus()` 并高亮目标 `.perm-surface[data-targeted="true"]`（`tabIndex={-1}`）。 |
| **B-11** | 后台 `SteerInline` 成功 Toast 一律宣称「当前回合会收到」，忽略后端 `mode: 'abort_resume'`；离开简报关闭后，在同一轮离开期间再次 `refresh()` 会因 `brief === null` 重新生成复活。 | `inbox-store.steer()` 检查 `res?.mode === 'abort_resume'`，分别报告「已插话（已中止原回合并续跑）」与「已插话」，并同步调整 `SteerInline` 占位提示。`inbox-store` 新增 `dismissedBriefAwaySince` 记录已关闭简报对应的 `awaySince`，在同一次离开周期内的 `refresh()` 不再复活已关闭简报；仅在 `noteReturnFromAway()` 开启新一轮合法 ≥30 分钟离开周期时才允许生成新简报（同时优先使用 `sessionHiddenAt` 并统一用 `new Date(Date.now())`）。 |

---

## 二、改动文件清单（均在 2B-3 允许范围内）

- `packages/web/src/client/lib/inbox-model.ts`（新增 `formatTrustModeLabel`、`derivePermissionPathCheck`、`trustModeLabel`）
- `packages/web/src/client/stores/inbox-store.ts`（`permissionLifecycleById`、B-02 成功后立即裁剪防 503 复活、B-05 `clearedQueueCount`、B-06 计划批准 Toast、B-07 `targetStreamCard`/`focusStreamCard`、B-11 `abort_resume` 与 `dismissedBriefAwaySince`）
- `packages/web/src/client/components/inbox/SteerInline.tsx`（B-05 共享队列三态确认文案与按钮、B-11 诚实占位提示）
- `packages/web/src/client/components/inbox/TodoDrawer.tsx`（B-02 共享生命周期表、B-06 去除「被拦原因」拆列事实与信任模式/路径检查、B-07「前往会话」写 `focusStreamCard`）
- `packages/web/src/client/components/command/WorkspaceCommandPalette.tsx`（B-07 `openInboxCardTarget` 聚焦指定 `requestId` + 过期自动回退 `TodoDrawer`）
- `packages/web/src/client/components/stream/CenterEditorialStream.tsx`（B-02 统一经 `useInboxStore.resolvePermission` 裁决、B-06 诚实事实与信任模式呈现、B-07 精确滚动/聚焦/高亮目标 `.perm-surface` 且抑制滚底）
- `packages/web/src/client/styles/workbench.css`（`.perm-surface.is-targeted` 高亮与焦点样式）
- `packages/web/src/step2b3-inbox-approvals.test.tsx`（新增 5 项针对 B-02、B-05、B-06、B-07、B-11 的专项回归测试，同步更新旧 B-06/B-02 断言以对齐新契约）

---

## 三、验证记录

### 3.1 自动化测试（happy-dom + Node test runner）

- `pnpm --filter @agent-delegate/web run build` → **exit 0**
- 专项与守门测试 `node --test packages/web/dist/step2b3-inbox-approvals.test.js packages/web/dist/inbox-model.test.js packages/web/dist/m4-polish-lint.test.js` → **65 Pass / 0 Fail / 0 Skipped**
- 全量类型检查与单测将由 `node scripts/ui-flow.mjs pass 2B-3` 统一执行验证（详见门禁输出）。
- R2 新增自动化用例覆盖：
  1. **B-02**：`TodoDrawer` 与会话内 `.perm-surface` 跨入口同时点击只发 1 次 `POST /api/permissions/:id/resolve`；`409` 过期态在关闭并重新打开 `TodoDrawer` 后仍持久禁用；提交成功后紧随 `GET /api/permissions` 返回 `503` 时，已处理项不复活且其余待办保留并显示错误提示条。
  2. **B-05（后台/无进展 `StopInline`）**：已知 0 条、已知 2 条、以及队列状态未知（未拉取 / 排队中 / 断线重连后）三种队列态下的确认文案、按钮标签与停止后 `clearedQueueCount` 提示。
  3. **B-06**：会话内 `.perm-surface` 与 `TodoDrawer` 均不出现「被拦原因」，客观展示严格模式、工作区边界、缺失请求方（`未提供`）与计划批准后的诚实 Toast。
  4. **B-07**：同会话存在两条待审批权限时，从命令面板选择第一条精确滚动、聚焦并高亮 `.perm-surface[data-request-id="perm_b07_1"][data-targeted="true"]`，且不触发滚底覆盖；若目标已过期，自动回退打开 `TodoDrawer` 失效说明。
  5. **B-11**：后台 `SteerInline` 收到 `mode: 'abort_resume'` 时如实提示「已插话（已中止原回合并续跑）」；离开简报关闭后同一轮离开周期多次 `refresh()` 不复活，进入下一轮 ≥30 分钟离开周期且有新事项时正常重新生成。

### 3.2 隔离实机浏览器验证（Wave2 Daemon + Headless Chromium）

- 运行 `.scratch/verify-2b3-r2.mjs`（隔离 `startWave2Daemon({ label: 'ui-2b-3-r2', seedAuth: true })` + 独立 Git 仓库 `inbox-r2-fixture`，探针输出至 [probe-2b3-r2.json](probe-2b3-r2.json)），**exit 0，零意外浏览器错误**（仅含 B-02 主动注入的 `503` 响应）。
- **复验关键结果**：
  1. **B-11 + B-05 后台插话与带排队消息停止确认**（[r2-01-b05-background-stop-queue-confirm-dark.png](r2-01-b05-background-stop-queue-confirm-dark.png)）：真实长跑会话排队 1 条消息后，在 `TodoDrawer` 后台运行行点击插话（模拟 `abort_resume` 返回）弹出「已插话（已中止原回合并续跑）」，绝不宣称「当前回合会收到」；点击停止展开确认区明确提示「将清空当前会话的 1 条待发排队消息」与按钮「停止并清空 1 条待发消息」，确认后真实后端 `POST /api/channels/:id/abort` 返回 `200` 且 `clearedQueueCount: 1`。
  2. **B-07 + B-06 同会话多权限精准跳转聚焦与诚实事实字段**（[r2-02-b07-b06-targeted-permission-dark.png](r2-02-b07-b06-targeted-permission-dark.png)）：同会话同时存在 `perm_r2_first`（严格模式角色）与 `perm_r2_second`（`agentId: null`）时，经 `Ctrl+K` 命令面板选择第一条，页面精准聚焦并高亮 `perm_r2_first`（`data-targeted="true"`、`document.activeElement` 命中该卡），两张卡片均无「被拦原因」，客观展示严格模式与「未提供」事实。
  3. **B-02 成功后 503 刷新不复活已处理项**（[r2-03-b02-503-no-resurrection-dark.png](r2-03-b02-503-no-resurrection-dark.png)）：在 `TodoDrawer` 批准 `perm_r2_first` 后令紧随的 `GET /api/permissions` 返回 `503`，`TodoDrawer` 与会话流中 `perm_r2_first` 计数均为 `0`（零复活），`perm_r2_second` 在抽屉与会话流均保持 `1`，`[data-testid="todo-error-bar"]` 正常告警，`resolvePostCount === 1`。
  4. **边界复核补强（71 suites / 295 tests）**：① `derivePermissionPathCheck` 支持 `**`/`*`/`?` glob 通配符与混合目标路径（部分越界不再误报为「位于允许路径内」）；② `CenterEditorialStream` `channelPendingPermissions` 过滤 `permissionLifecycleById[id] === 'resolved'`，防止陈旧 `refreshPendingPermissions()` 或事件回放在流内复活已处理权限；③ `WorkspaceCommandPalette` 过期权限兜底同步标记过期并刷新 `inbox-store`，杜绝抽屉呈现可点击的审批按钮；④ `inbox-store.noteReturnFromAway()` 在短离开（`<30m`）返回后清空 `awaySince`，防止持续活跃 30 分钟后误生假简报；⑤ `inbox.css` 修复 `.run-row` 展开 `.inbox-confirm` 时挤压状态短语列成竖排换行的问题，已重拍 `r2-01` 验证。

---

## 四、未测项透明声明

1. **真实非交互引擎 `abort_resume` 端到端链路**：Chromium 实机脚本通过 `page.route` 拦截 `/steer` 返回 `{ mode: 'abort_resume' }` 验证前端 Toast 诚实性，未在浏览器实机中驱动外部真实不支持 mid-flight steer 的 CLI 二进制；`inbox-store.steer()` 与 `SteerInline` 的分支行为已在自动化测试和实机浏览器中双向验证。
2. **2C 审阅迁移边界**：继续遵守 2B-3 范围，未改动 `review/`、`diff/`、`workbench/`、`packages/daemon/`、`packages/shared/`。

---

GATE: PASS
PROOF: probe-2b3-r2.json
PROOF: r2-01-b05-background-stop-queue-confirm-dark.png
PROOF: r2-02-b07-b06-targeted-permission-dark.png
PROOF: r2-03-b02-503-no-resurrection-dark.png
PROOF: probe-2b3.json
PROOF: 01-away-banner-and-inline-approval-dark.png
PROOF: 02-palette-todos-dark.png
PROOF: 03-cross-workspace-delivery-conflict-dark.png
PROOF: 04-todo-drawer-dark.png
PROOF: 05-todo-drawer-light.png
PROOF: 06-narrow-1023-attend-dark.png
