# UI 重构后续 · 轨道 1 小型打磨任务卡（F1–F5）

- **立项依据**：[UI-REFACTOR-FOLLOWUPS.md](UI-REFACTOR-FOLLOWUPS.md) 轨道 1（用户已于 `feat/ui-refactor` 分支完成三批收尾提交 `d5006b2` / `bbc4d7a` 后明确启动）。
- **流程纪律**：独立于已 `complete` 的三批队列，**不修改** `docs/design/execution/STATE.json`，**不重 init**，沿用「任务卡 + 先红后绿回归 + 隔离 Chromium 实机探针 + 证据目录 + Codex 独立复核」惯例。
- **证据目录**：`docs/design/evidence/ui-polish-t1/`

## 范围与验收标准（F1–F5）

| # | 现状与根因 | 修改边界 | 验收标准（自动化 + 浏览器实测） |
| --- | --- | --- | --- |
| **F1** | `RightWorkbench.tsx` 顶栏页签使用 `effectiveScopedDiff` 原始总量，而 `FileWorkbenchViewer.tsx` 工具栏 `#review-totals` 使用 `computeReviewTotals`（排除被拒 hunk），有拒绝项时页签与工具栏数字不一致且无口径说明。 | `RightWorkbench.tsx`、`diff-adapter.ts`、`FileWorkbenchViewer.tsx` | 计划审阅模式下拒绝 hunk 后，页签统计与 `#review-totals` 同步为排除被拒后的口径；页签 `title` 与 `#review-totals` 的 `title` 均明示排除数量及原始总量；`data-totals-basis` 标记准确；无拒绝项时文案保持兼容。 |
| **F2** | `2C-1a` 虽已为页签引入 `formatScopeTabTitle`，但：(1) 子任务/作用域差异加载失败或未就绪时页签仍显示误导性的 `(+0 -0)`；(2) `FileExplorerSidebar.tsx` 顶部总览按钮硬编码「所有更改」，在子任务/计划/本轮/快照作用域下仍显示总量词。 | `diff-adapter.ts`、`RightWorkbench.tsx`、`FileExplorerSidebar.tsx` | 子任务/计划/本轮/快照作用域下：页签与文件树总览行均随作用域命名（`子任务变更` / `计划变更` / `本轮变更` / `快照变更` / `所有更改`）；差异加载报错且无数据时不伪造 `(+0 -0)`，显式标为 `(加载异常)`；正常有数据时仍为 `子任务变更 (+N -M)`，兼容既有断言。 |
| **F3** | `components.css` 的 `.toast-stack` 固定在右上角 `top: calc(var(--topbar-h) + 12px); right: 16px`，409 还原冲突时直接压住右栏工具栏与 `.diff-body` 顶部的持久 `.form-error` 告警框。 | `components.css` | `.toast-stack` 改至右下角堆叠（`bottom: 16px; right: 16px; top: auto;`），在 409 冲突场景下 toast 卡片与 `.form-error[role="alert"]`、`.wb-review-bar` 矩形完全零重叠（实机截图留证）。 |
| **F4** | `workbench.css` 中 `.center-header-repo` / `.stage-header__repo` 设 `flex-shrink: 0` 且无 `max-width` 截断，1024px 暗色展开右栏时仓库名占满面包屑，导致 `<h1>` 被挤压至半个汉字并与右侧 `#btn-toggle-diff` 统计徽标几乎贴合。 | `workbench.css`、`CenterEditorialStream.tsx`、`StageHeader.tsx` | 仓库前缀允许优雅截断（`max-width` + `text-overflow: ellipsis` + `title` 全称），`<h1>` 保留可读空间与 `title` 全称；面包屑与右侧 `#btn-toggle-diff` 保持清晰间距（实测 ≥12px），1024px 暗/亮实机截图留证。 |
| **F5** | `RightWorkbench.tsx` 拖拽 `#pane-resizer` 或按 `End` 键时仅按 store 静态范围 `[340, 680]` 设置内联 `style.width`，在 `1024px`（左栏 232px + 中栏最小 340px + 分隔线 5px = 仅剩 447px）下拖拽至极限会写入 `680px`，造成 233px 溢出并将关闭/最大化/还原按钮推出视口外。 | `RightWorkbench.tsx`、`workbench.css` | 新增视口感知上限计算 `computeMaxDiffPaneWidth` + CSS `max-width: min(680px, calc(100% - ...))` 双重护栏；1024px 下鼠标拖拽极限与键盘 `End`、以及 1440px 拖至 680px 后缩窗至 1024px，均 0 溢出且 `#btn-wb-close` / `#btn-wb-maximize` / `还原此块` 全在视口内可达（隔离 Chromium 探针 + 截图留证）。 |

## 约束与边界

- 不触及轨道 2（`F6`、`F7` 视觉方向取舍）与轨道 3（`F8`–`F13` 真实引擎/用户仓库写回）。
- 不修改 `packages/daemon`、`packages/shared`、`tokens.css` 及任何既有测试断言（仅新增专项回归测试 `packages/web/src/track1-polish.test.tsx`）。
- 不触碰用户项目工作区文件执行真实合入/恢复；浏览器探针仅使用隔离 Wave2 daemon 与一次性临时 Git 仓库。
