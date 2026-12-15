# 2C-1a · Diff 阅读与文件定位验收报告

## 1. 变更摘要与范围核查

按契约 3.2、3.8、4.3 与已确认的 R3 四屏预演，仅调整审阅读取、文件定位与布局，保留现有写操作入口及旧全宽审阅可达性，未改变任何写操作语义（完整写操作迁移与旧全宽审阅退出留交 2C-1b）。

### 改动文件清单

- 新增：`packages/web/src/client/lib/diff-adapter.ts`（显式 Diff 数据适配层、5 作用域存储键隔离、`stat` / `full` 双粒度请求去重与防污染、作用域感知页签标题、同名不同目录标签消歧）
- 修改：`packages/web/src/client/stores/types.ts`、`packages/web/src/client/stores/app-store.ts`（拆离 `scopedDiffStatsByKey` 与 `scopedDiffFullByKey`，统计与正文互不作缓存、同范围并发读去重、`selectedWorkspaceId` + 序号守卫防 A 迟到结果污染 B、移除外部补丁依赖、`setActiveDiffSnapshotId`）
- 修改：`packages/web/src/client/stores/plan-store.ts`（`loadPlanDiff` / `loadSubtaskDiff` 按粒度去重、`planDiffStatsByKey` 与 `planDiffsByKey` 分离、响应结构校验）
- 修改：`packages/web/src/client/stores/workbench-store.ts`（全分辨率默认收起文件树 `explorerOpen: false`、追踪 `consumedRevealNonce` 修复收起态触发目录定位漏高亮）
- 修改：`packages/web/src/client/stores/review-store.ts`（新增 `focusedFilePath` / `setFocusedFilePath` 明确文件聚焦状态）
- 修改：`packages/web/src/client/components/layout/RightWorkbench.tsx`（彻底移除顶层全局猴子补丁 `ensureSafeLoadWorkspaceDiff` 与 `useAppStore.subscribe` 篡改；移除重复的 178 行 Diff 解析器；接通 `working_tree` / `last_turn` / `all_plan` / `subtask` / `snapshot` 五作用域；动态页签标题与同名文件消歧；键盘可调分栏）
- 修改：`packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx`（完成本批图片依赖迁移：`AuthenticatedWorkspaceImage` → `WorkspaceMarkdownImage` + `MarkdownView renderImage`；移除计划通道 `PlanChangesSummary` 拦截层改为直接渲染统一/双栏代码 Diff，并保留 `#btn-summary-review` 全宽审阅入口；单栏紧凑工具栏 + 子任务筛选与清除 + 快照只读预览 + 文件搜索筛选）
- 修改：`packages/web/src/client/components/workbench/FileExplorerSidebar.tsx`（去除文件树钴蓝染色与 `[•]` 边框方盒，改为无框等宽单字符 `A/M/D/R`；移除重复的「合入主分支 / 丢弃」操作区）
- 修改：`packages/web/src/client/components/diff/DiffFileBlock.tsx`、`UnifiedDiffTable.tsx`、`SplitDiffGrid.tsx`（补齐统一/双栏语法高亮、独立代码横滚容器 `.diff-code-scroll`、自然完整路径头 `{dir}/{base}` 与点击直达文件标签）
- 修改：`packages/web/src/client/components/stream/CenterEditorialStream.tsx`（标题统计 `#btn-toggle-diff` 与当前有效作用域同源，点击打开同一范围完整 Diff；最大化期间 `#center-pane` 标记 `inert` + `aria-hidden`）
- 修改：`packages/web/src/client/components/command/WorkspaceCommandPalette.tsx`、`packages/web/src/client/lib/palette-model.ts`、`packages/web/src/client/components/review/FullReviewSurface.tsx`（命令文件定位改用 `openFileTab` / `setFocusedFilePath` 明确目标，彻底移除 `.review-outline-item` DOM 模拟点击）
- 修改：`packages/web/src/client/App.tsx`、`packages/web/src/client/styles/workbench.css`（移除 `App.tsx` 内 ad-hoc 清理补丁；最大化改用离流隐藏保留 `.stream-scroll.scrollTop` 与输入框草稿/选区；补齐紧凑工具栏、文件筛选、无框状态字母与独立横滚样式）
- 新增测试：`packages/web/src/step2c1a-diff-read.test.tsx`（5 项回归）
- 迁移过时选择器：`packages/web/src/m3-diff-worktree.test.tsx`、`packages/web/src/workbench.test.tsx`（原 2 处断言旧 M1 `#plan-changes-summary` 拦截层，按契约 4.4 先记录原失败，迁移为验证 `data-diff-scope="all_plan"` + `#btn-summary-review` 并保留/加强计划通道绝不暴露裸工作树合入按钮的 F1 行为断言）

## 2. 入口、参数与失败/返回路径对照

| 能力 | 旧入口 | 新入口 | 调用参数 / 路由 | 成功 / 失败与返回 | 验证方式 |
| --- | --- | --- | --- | --- | --- |
| 标题统计打开完整 Diff | `#btn-toggle-diff` 仅读 `working_tree` | `#btn-toggle-diff` 同源读取当前有效作用域（工作区/本轮/计划/子任务/快照） | 普通会话 `GET /api/workspaces/:id/diff?scope=working_tree&channelId=...&statOnly=false`；计划会话 `GET /api/plans/:id/diff` | 展开右栏对应作用域完整 Diff，统计与正文分库不互换；畸形载荷显式 `role="alert"` + 重试，绝不伪造 `+0/-0` | 自动化 + 实机 Chromium |
| 子任务筛选与清除 | `PlanChangesSummary` 忽略 `selectedSubtaskId`；`RightWorkbench` 以裸 `<pre>` 渲染 | 紧凑工具栏 `select.wb-subtask-select` + 流内「变更」按钮，接入统一 `DiffFileBlock` | `GET /api/subtasks/:subtaskId/diff` | 页签显示 `子任务变更 (+a -d)`，范围条提供「返回计划总计」清除 `selectedSubtaskId` 回到 `all_plan`；失败诚实报错+重试不冒充计划总计 | 自动化 + 实机 Chromium（路由模拟） |
| 快照范围只读预览 | 仅 Store 存在 `activeDiffSnapshotId` 无选择入口 | 紧凑工具栏 `select.wb-snapshot-select` | `GET /api/workspaces/:id/diff?scope=working_tree&snapshotId=...&statOnly=false` | 页签显示 `快照变更 (+a -d)` 与只读预览范围条，「返回当前工作区」清回 `working_tree`；A 工作区迟到快照不污染 B | 自动化（单测验证） |
| 命令文件定位（含同名不同目录） | `WorkspaceCommandPalette` 仅限计划并 `document.querySelector('.review-outline-item')?.click()` | 明确目标 `openFileTab({ path, intent: 'diff' })`（若全宽审阅已开则 `setFocusedFilePath`） | 完整相对路径 `packages/a/index.ts`、`packages/b/index.ts` | 标签自动消歧为 `a/index.ts` 与 `b/index.ts`，零 DOM 模拟点击，文件树按需展开可定位 | 自动化 + 实机 Chromium |
| 最大化与返回 | `.view-panel.is-workbench-maximized #center-pane { display: none }` 会重置滚动与选区 | `#btn-wb-maximize` / `Esc` 切换，隐藏态离流 + `inert` | 本地工作台状态 `workbenchMaximized` | 退出最大化后原草稿（`2C-1a 保留草稿与光标选区验证文本`）、选区（`5..11`）、`scrollTop=120` 完整保留，焦点回 `#btn-wb-maximize` | 自动化 + 实机 Chromium |
| 图片依赖迁移 | `FileWorkbenchViewer` 引用 `components/ui/MarkdownView` 的 `AuthenticatedWorkspaceImage` | 改用业务层 `WorkspaceMarkdownImage` 并向 `MarkdownView` 注入 `renderImage` | `GET /api/workspaces/:id/files/raw` | 保留鉴权图片预览；业务组件对 `legacy-workspace-image` 依赖清零 | 静态断言 + 自动化 |

## 3. 验证记录与证据

- **类型检查与全量 Web 测试**：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run clean`
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck`（exit 0）
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test`（**72 suites / 300 tests，300 pass，0 fail，0 skipped**）
- **原失败记录（迁移前）**：
  1. `m3-diff-worktree.test.tsx:939` 与 `workbench.test.tsx:1349` 原断言旧 M1 `#plan-changes-summary`；现已迁移为验证 `data-diff-scope="all_plan"` 与 `#btn-summary-review`，保留并加强 F1 禁裸合入按钮断言。
  2. 首次运行暴露并修复了 3 处真实缺陷：`FileExplorerSidebar` 首次按需挂载时因初始 `lastRevealNonceRef` 等于已递增 `revealNonce` 漏执行目录高亮；`app-store.ts` 并发去重 joiner 提前递增 `diffRequestSeqByKey` 导致首个请求被误判过期跳过写入；`CenterEditorialStream` `inert` 需传 React 19 布尔值 `true`。
- **实机 Chromium + 隔离 Wave2 daemon（`node .scratch/verify-2c1a.mjs`）**：
  - 普通会话使用真实临时 Git 仓库与真实工作区 Diff（`packages/a/index.ts`、`packages/b/index.ts`、`docs/GUIDE.md`）；计划与子任务 Diff 通过 `page.route` 隔离模拟，未接触用户项目仓库。
  - 全部断言通过，`errors: []`，详见 `probe-2c1a.json` 与 6 张带代码截图。

## 4. 未测项与后续边界

- 块级 `revertDiff`/`undoDiff`、计划逐 hunk 决定与合入/放弃回执、工作树快照覆盖确认及旧全宽审阅 `FullReviewSurface` / `PlanChangesSummary` 的最终移除均属于 **2C-1b**，本步刻意保留旧写操作入口未改动语义。
- Tauri 桌面端外部编辑器唤起（`agy`/`cursor`/`code`）仅在单测中通过 mock IPC 覆盖，未在真机 Tauri 壳内点击。
- 快照范围读取已通过自动化单测验证，未在真实隔离 daemon 中触发多快照创建与切换（将在 2C-1b 快照恢复隔离实测中一并覆验）。

GATE: PASS
PROOF: probe-2c1a.json
PROOF: 01-regular-diff-dark.png
PROOF: 02-regular-split-maximized-dark.png
PROOF: 03-disambiguated-tabs-and-explorer-dark.png
PROOF: 04-regular-diff-light.png
PROOF: 05-plan-all-diff-dark.png
PROOF: 06-plan-subtask-diff-dark.png
