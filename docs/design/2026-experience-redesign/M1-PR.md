# M1 验收台 · PR 说明（feat/m1-review-bench）

> 基线：`feat/m0-hemostasis`（M0 已完成并三轮复核）。本 PR 只做 M1，不做 M2–M5。
> 权威：`07-FINAL-DESIGN.md`。活规格：`prototype/`。台账：`IMPLEMENTATION-LEDGER.md §八`。笔记：`M1-WORKNOTES.md`。

## 一、改动清单（37 文件，+4953 −147；按里程碑切分 8 个 commit）

### 后端最小契约（07 §7，先写契约测试）
- `shared/domain/plan-diff-parse.ts`（+test）：共享解析器 `parsePlanDiffToScopedDiff` / `hunkLineStats` / `extractRejectedHunksPatch` / base64url `encodeHunkId`/`decodeHunkId`（web/daemon hunk 身份一致）。
- `shared/api/plans.ts`：`SetHunkDecisionRequest`（含 viaBulk）/ `PlanReviewStateResponse`（decisions + bulkAccepted + mergeReadiness）/ `MergePlanResponse` 增量 `skippedHunkCount`/`retainedIntegrationWorktreePath`（可选默认，向后兼容）。
- `daemon/db/migrations.ts`：V8 `plan_hunk_decisions` + V9 `via_bulk`。
- `daemon/db/repositories/plan-hunk-decisions.ts`：upsert/delete/listByPlan/hasBulkAccepted。
- `daemon/planner/plan-service.ts`：`setHunkDecision`（仅 ready 可写、404 未知键）/ `getPlanReviewState`（merge-tree 冲突前置检测）/ `mergePlan` 被拒 hunk 跳过 + 工作树保留 + 409 ORPHANED/UNSUPPORTED。
- `daemon/planner/worktree-manager.ts`：`getMergeReadiness` / `buildDeliveryCommitWithSkippedHunks`（临时 detached worktree reverse-apply）/ merge 支持 deliveryHeadSha + retainIntegrationWorktree。
- `daemon/server/m5-plan-routes.ts`：`POST /api/plans/:id/hunks/:hunkId/decision` + `GET /api/plans/:id/review`。
- `daemon/server/m5-hunk-review.test.ts`：契约测试（写回/404/409/跳过/保留/冲突/失配/不支持/bulk 持久化/无决定零回归）。

### 前端验收台（07 §4 S3/S4）
- `web/client/stores/review-store.ts`：全宽审阅数据层（detail-first + 有界重试 + 空 diff 不缓存 + planId 竞态守卫 + 服务端 bulkAccepted）。
- `web/client/lib/merge-gate.ts`（+test）：五道 gate + computeReviewTotals（数字同源）+ fileDecisionState + countVerifyFailures + truncated 道。
- `web/client/components/review/`：FullReviewSurface / ReviewFileBlock / ReviewDiffLines / MergeReceiptDialog / DropDeliveryDialog / ReviewDialogs。
- `web/client/components/stream/PlanDeliveryCard.tsx`：线程交付卡（证据三件套 + 逐失败子任务行动 + 冲突行动 + gate + 三态回执）。
- `web/client/components/workbench/PlanChangesSummary.tsx`：侧栏摘要 + 三层 DAG（节点开子任务抽屉）。
- `web/client/App.tsx`：⌘⇧\ 全宽审阅（守卫）+ Esc 退出 + surface 让位。
- `web/client/components/workbench/FileWorkbenchViewer.tsx` / `FileExplorerSidebar.tsx` / `layout/RightWorkbench.tsx`：计划通道侧栏改摘要（#7/#13），加载态主动拉取 + 错误重试，合入按钮屏蔽。
- `web/client/components/stream/CenterEditorialStream.tsx` / `PlanApprovalCard.tsx`：交付卡接入 + 计划卡按钮改名「全宽审阅」（#6）。
- `web/client/lib/api-client.ts`：setHunkDecision / getPlanReviewState。
- `web/client/styles/tokens.css`（sig/tok 明暗四段）/ `review.css`（新）/ `workbench.css`（tok 裸 hex→token）。

### 测试调整（逐条引 07，见台账 §8.4）
- `daemon/db/db.test.ts`（表 31→32）/ `channel-adapter-override.test.ts`（迁移 7→9）：V8/V9 机械计数。
- `web/m3-diff-worktree.test.tsx` / `workbench.test.tsx`：计划通道侧栏断言改非计划通道 / 摘要行为（#7/#13）。
- `tests/e2e-wave2/m1-review-bench.mjs`：M1 验收 E2E（145 断言，四档视口）。

## 二、对应 07 条目
- §4 S3 全宽审阅（不折行/双栏/筛选/高亮/评论/大纲/hunk 操作贴头）；S4 侧栏摘要 + DAG + 文件树保留。
- §5.3 五道合入 gate；§5.4 三种可撤销语义；§5.7 ⌘⇧\ / Esc。
- §6 失败态（验证失败/冲突）；§7 hunk 决定 / 合入语义 / 冲突前置检测契约。
- §8.2 移除 #6/#7/#9/#12/#13/#21；§8.4 保留 A3/A7/A13/A14/A15/A17（红线）。
- §11.1 硬性断言 #1/#2/#3/#4/#6/#7/#8/#17/#19/#20/#21。

## 三、断言结果
- **M1 E2E 145/145**（`evidence/m1-green10/`，最终冻结）：渲染完整性（行数===数据行数、hunk 头齐全、评论框完整）四档 900/1280/1440/1920；hunk 真状态读真实 decisions；五道 gate 逐道正反向；回执数字同源；合入后退出全宽刷新；放弃不显示「已合入」；守卫拒绝无计划线程；字阶 min=13px；sig-attend 白名单 + sig-add ≤3 语义；**pageerror=0、console.error=0**。
- **变异验证 ×3**（`m1-mutation-a/b/c/` + runner.log + mutation.diff）：不折行→pre-wrap 红；删冲突 gate 红；hunk 状态写回原始数据红。全部恢复后 145/145。
- **全量**：shared 65/65 · daemon 829 pass/0 fail/2 skip · web 143/143 · desktop 4/4 · tests/e2e 276/276 · e2e-wave2 16/18（2=基线 P1 git push 崩溃，M0 已记录）· browser-smoke PASS · executor-recovery PASS · resilience gate PASS + verify PASS（子进程偶发超时为既有 flaky，重跑即绿）。

## 四、四档截图 + 明暗（`evidence/m1-green10/`）
review-900/1280/1440/1920.png · theme-light/dark-thread.png · 01-delivery-card / 02-sidebar-summary / 03-subtask-drawer / 04-review-split / 05-merge-receipt / 06-review-merged / 07-thread-merged / 08-failure-conflict / 09-review-conflict / 10-drop-receipt / 11-thread-dropped / 12-guard-no-plan.png。

## 五、走查记录（analyze_image 逐张，六项）
见 `M1-WORKNOTES.md §4.4`。结论：M1 新增界面层级/对齐/字阶/色彩语义/动效动机/无死白裁切六项达标；
代码行不折行横向滚动（几何断言证实）；琥珀只用于「需要你」；回执数字自洽、撤销诚实；放弃显示「已删除·main 未被改动」无「已合入」。
遗留观感（基线次要灰字对比、少消息死白）属 M4 打磨范围。

## 六、复核记录（两轮独立只读 reviewer）
- 一轮：10 项核心声称全部核实为真（无假装改了）；5 P2 + 10 P3。P2-1..5 全修（服务端 bulk 持久化 / 待批准状态词如实 / 数字同源 / 失败行动真调契约 / 截断门禁）。
- 二轮：P2-1/2/3/5 已核实；P2-4 降 P3（文案改「换人」）；新发现 P2（侧栏永久加载态回归）已修（主动 loadPlanDetail + 错误重试 + 计划选取一致）；P3 修复/登记。
- **P2 全部清零**；余 P3（P3-3/4/6/7/8/10）登记在案不阻塞。详见台账 §8.6。

## 七、契约缺口诚实处理（不画假入口）
`无进展`（stalled）与`计划需修订`（revising）daemon 无契约（07 §7/§12，§10 M1 失败态仅列验证失败/冲突）→ M1 不显示假入口，留 M5。
`mainAhead` 契约已返回，UI 展示留 M2。DiffReviewPane 死代码清理留 M4。

## 八、完成定义核对
1. ✅ 07 §11 M1 硬性断言全绿 + 变异验证（四档渲染完整性 / hunk 真状态 / gate 逐道 / 回执自洽 / 合入后刷新 / 放弃不显示已合入）。
2. ✅ 台账 M1 保留项逐项核销（28 无标红，A3/A13/A17 红线 E2E 证实）；移除 #6/#7/#9/#12/#13/#21 附理由与测试调整。
3. ✅ 独立 reviewer 问题清零（两轮）；四档 + 明暗截图走查记录齐全。
4. ✅ 全量测试绿 + console/pageerror=0。

## 九、裁决点闭环（owner 确认）
**议题**：待批准计划卡是否渲染「全宽审阅」入口（07 §2「计划卡不渲染该按钮」 vs §8.2 #6「改名为全宽审阅」的张力）。
**裁决（owner 确认）**：**保留入口（方案 A）**——待批准计划卡保留「全宽审阅」按钮；进入后如实显示「待你批准」、只读、不暴露放弃按钮、合入被 gate 拦。
**理由**：入口稳定连续；空态诚实（不假装有可审内容）；不违反五道 gate 与诚实原则。
**落点**：PlanApprovalCard.tsx（按钮）+ FullReviewSurface.tsx（状态词/readOnly/放弃按钮条件）+ E2E「移除 #6」「P2-2」断言（evidence/m1-green10/ ok=true）。

**M1 完成，停下，不开始 M2。**