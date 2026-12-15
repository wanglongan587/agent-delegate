# Step 2B-2 返工交付报告（R2）· 对话、执行详情与群聊（修复 B-03、B-04、B-10）

**结论**：已完成 B 批第一轮审核意见 **B-03（暂停/续跑按子任务防重复、等待态与失败重试）**、**B-04（子任务变更真实按子任务加载与隔离展示、失败诚实报错并可退回计划总计）** 与 **B-10（折叠态保留待处理与失败任务及可达决策入口）** 的定向返工。R1 报告已归档至 [r1/REPORT.md](r1/REPORT.md)，全部 R1 截图保持原样未覆盖。

---

## 一、本轮修复明细

1. **B-03 · 子任务暂停/续跑按子任务防重与等待/失败重试**：
   - `packages/web/src/client/stores/plan-store.ts`：新增 `pendingSubtaskActionById` 与 `subtaskActionErrorById`，在 `pauseSubtask` / `continueSubtask` 中按 `subtaskId` 互斥拦截在途重复点击，失败时记录原因并向外透传，结束后清理锁。
   - `packages/web/src/client/components/stream/DelegationList.tsx` & `CenterEditorialStream.tsx`：向行内与折叠态动作透传 `pendingSubtaskActionById` / `subtaskActionErrorById`；请求在途时禁用对应子任务的暂停/续跑按钮并展示「暂停中… / 续跑中…」加载态；失败后在子任务行内渲染 `role="alert"` 错误条与直达「重试暂停 / 重试续跑」按钮。
2. **B-04 · 子任务变更按目标子任务真实请求与展示（满足 §3.5 #6，不把计划总计冒充子任务变更）**：
   - `packages/web/src/client/components/stream/CenterEditorialStream.tsx`：点击子任务「变更」时同步将作用域切至 `all_plan`、`selectSubtask(subId)` 并打开右侧工作台。
   - `packages/web/src/client/components/layout/RightWorkbench.tsx`：当 `selectedSubtaskId` 命中当前计划子任务且处于 `all_plan` 作用域时，主动调用 `loadSubtaskDiff(subtaskId)`（`GET /api/subtasks/:subtaskId/diff`），以 `PlanDiffResponseSchema` 校验后在右栏独立渲染子任务作用域栏（`当前范围：子任务「<title>」变更` + `返回计划总计`）及该子任务独有的文件差异；加载失败时诚实报错并提供「重试加载」与「返回计划总计」，绝不回退显示计划总计冒充子任务变更。完整审阅写入（hunk 决定、合入、还原）仍严格留在 C 批。
3. **B-10 · 折叠时保留待处理/失败对象与可达决策入口**：
   - `packages/web/src/client/lib/stream-model.ts`：`derivePlanExecutionSpine` 移除 `firstBlocked` 上的 `running === 0` 限制，使等待审阅/阻塞/暂停/限流等需要决策的子任务在并行运行期间依然优先呈现在 `headline`（并附 `另有 N 项进行中`），同时输出完整 `attentionSubtasks` 列表。
   - `packages/web/src/client/components/stream/DelegationList.tsx`：折叠态下只要 `attentionSubtasks.length > 0`，即在 `ExecutionSpine` 下方渲染紧凑 `.delegation-folded-attention` 条目，直接呈现每个失败/待处理子任务名称、同源状态词、失败或审阅原因及直达「续跑 / 变更 / 详情」入口；折叠后再出现状态变化自动实时更新。

---

## 二、改动文件清单（2B-2 允许范围内）

- `packages/web/src/client/stores/plan-store.ts`
- `packages/web/src/client/lib/stream-model.ts`
- `packages/web/src/client/components/stream/DelegationList.tsx`
- `packages/web/src/client/components/stream/CenterEditorialStream.tsx`
- `packages/web/src/client/components/layout/RightWorkbench.tsx`
- `packages/web/src/client/styles/workbench.css`
- `packages/web/src/step2b2-stream-room.test.tsx`（新增 B-03、B-04、B-10 三组完整行为回归用例）

---

## 三、验证记录

### 3.1 自动化测试（happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node --test packages/web/dist/step2b2-stream-room.test.js packages/web/dist/m4-polish-lint.test.js` → **20/20 全过**，随 `pass 2B-2` 运行全量 Web 测试。
- 新增 `step2b2-stream-room.test.tsx` 用例覆盖：
  - B-03：延迟续跑与暂停的双击防重（各自仅 1 次请求）、等待态禁用、拒绝回执错误展示与点击重试成功；
  - B-04：独立挂载 `CenterStream + RightWorkbench`，两项子任务分别请求 `/api/subtasks/st_fail/diff` 与 `/api/subtasks/st_done/diff` 并展示互异文件，失败时绝不混显计划总计且支持「返回计划总计」恢复 `/api/plans/plan_2b2/diff`；
  - B-10：A 待审阅 + B 运行、失败 + 待审阅 + 运行交错、以及折叠后状态从运行更新为待审阅/失败时自动呈现可见对象与可达决策入口。

### 3.2 隔离实机浏览器复验（Wave2 Daemon + Headless Chromium）

- 复验脚本：`.scratch/verify-2b2-r2.mjs`（隔离仓库 `subtask-r2-fixture`，计划与子任务接口通过 Playwright route 注入可控延迟与互异差异，未触碰用户仓库），结果见 [probe-2b2-r2.json](probe-2b2-r2.json)。
- **B-10 折叠态**（[r2-01-b10-folded-attention-dark.png](r2-01-b10-folded-attention-dark.png)）：折叠后标题同时保留 `任务 C 边界校验 · 验证失败；任务 A 接口契约 · 待审阅（另有 1 项进行中）`，下方 `.delegation-folded-attention` 同时展示任务 C（含失败原因与「续跑 / 变更 / 详情」）与任务 A（含「变更 / 详情」）。
- **B-04 子任务互异变更**（[r2-02-b04-subtask-diff-dark.png](r2-02-b04-subtask-diff-dark.png)）：点击任务 C「变更」仅展示 `src/boundary.test.ts`（`b04SubtaskFailDiffExcludesContract = true`）；切至任务 A「变更」仅展示 `src/contract.ts`（`b04SubtaskReviewDiffExcludesBoundary = true`）；点击「返回计划总计」准确回到 `#plan-changes-summary`。
- **B-03 续跑防重与失败重试**（[r2-03-b03-continue-error-retry-dark.png](r2-03-b03-continue-error-retry-dark.png)）：延迟续跑期间按钮进入禁用态「续跑中…」，重复点击仅发出 `1` 次请求；注入 503 拒绝后行内显示错误与「重试续跑」。
- **边界复核补强（71 suites / 295 tests）**：修复 `RightWorkbench.tsx` 两处 B-04 边界缺陷——① 移除 `activeDiffScope` 在 `userScopeChoiceRef` 恢复 effect 中的依赖并在选中子任务时跳过覆盖，防止用户曾切换过其他作用域后点子任务「变更」被弹回；② 改用 `isWorkbenchVisible = !diffPaneCollapsed || (isNarrowViewport && splitActivePane === 'diff')`，修复窄窗 `<=1023px` 切换到变更面板时因子任务 diff 跳过请求而永久卡在加载中的问题，均已补入 `step2b2-stream-room.test.tsx`。

---

## 四、未测项透明声明

1. **完整审阅写入（hunk 接受/拒绝、计划合入、还原）**：按契约归属 C 批（`2C-1a` / `2C-1b`），本步子任务变更面板为只读查看与跳转，未执行任何真实合入或文件改写。
2. **外部真实引擎多子任务并发执行**：实机使用隔离 Wave2 daemon 与可控 route 夹具复现并行、失败与延迟回执，未调用外部 LLM 服务。

---

GATE: PASS
PROOF: probe-2b2-r2.json
PROOF: r2-01-b10-folded-attention-dark.png
PROOF: r2-02-b04-subtask-diff-dark.png
PROOF: r2-03-b03-continue-error-retry-dark.png
PROOF: probe-2b2.json
PROOF: 01-spine-expanded-dark.png
PROOF: 02-spine-folded-dark.png
PROOF: 03-subtask-drawer-dark.png
PROOF: 04-group-routing-dark.png
PROOF: 05-spine-expanded-light.png
