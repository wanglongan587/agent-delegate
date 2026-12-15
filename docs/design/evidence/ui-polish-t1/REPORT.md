# UI 重构后续 · 轨道 1 小型打磨交付报告（F1–F5）

**结论**：轨道 1 全部 5 项打磨（`F1`–`F5`）已完成实现、先红后绿自动化回归与隔离 Wave2 daemon + Chromium 实机验证，具备提交 Codex 独立复核的条件。本次工作建立在已提交三批验收成果的 `feat/ui-refactor` 分支（基线提交 `d5006b2` / `bbc4d7a`）之上，未改动已 `complete` 的 `docs/design/execution/STATE.json`，未重 init。

- 任务卡：[TRACK1-POLISH-TASK.md](../../closeout/TRACK1-POLISH-TASK.md)
- 遗留清单来源：[UI-REFACTOR-FOLLOWUPS.md](../../closeout/UI-REFACTOR-FOLLOWUPS.md)

---

## 一、逐项改动、前后行为与验证对照

### F1 · 计划审阅页签统计与工具栏「排除被拒」口径一致 + Tooltip 说明
- **改前**：`RightWorkbench.tsx` 页签始终使用 `effectiveScopedDiff.totalAdditions / totalDeletions` 原始总量，而在计划审阅模式拒绝 hunk 后，工具栏 `#review-totals` 使用 `computeReviewTotals` 排除被拒 hunk，导致页签与工具栏数字并排冲突（例如页签 `+4 -2`、工具栏 `+3 -1`）。
- **改后**：
  - `RightWorkbench.tsx` 复用 `computeReviewTotals(files, activeReviewDecisions)`：无拒绝项时沿用原始汇总统计（兼容截断/汇总口径），一旦存在拒绝 hunk，页签统计立即与 `#review-totals` 同步为排除被拒后的口径。
  - `diff-adapter.ts` 的 `formatScopeTabTitle` 与 `FileWorkbenchViewer.tsx` 的 `#review-totals` 均输出口径 `title` 提示（明示「已排除 N 处拒绝；原始总量 +rawAdd -rawDel」），并为 `#review-totals` 增加 `data-totals-basis`（`review-excluding-rejected` / `review` / `raw`）。
- **实机验证**（`02-f1-plan-totals-sync-dark.png`、`probe-track1-result.json`）：拒绝第二个 hunk（`+1 -1`）后，页签由 `计划变更 (+4 -2)` 同步为 `计划变更 (+3 -1)`，与工具栏 `1 个改动文件 +3 -1` 一致，`title` 为 `计划总计变更 (+3 -1)（已排除 1 处拒绝；原始总量 +4 -2）`。

### F2 · 子任务/作用域命名收敛与异常态去伪 `(+0 -0)`
- **改前**：子任务差异加载失败且无数据时，页签仍显示误导性的 `子任务变更 (+0 -0)`；且文件树侧栏 `FileExplorerSidebar.tsx` 顶部总览按钮硬编码「所有更改」，在子任务/计划/本轮/快照作用域下不随作用域切换。
- **改后**：
  - `formatScopeTabTitle` 增加 `status: 'ready' | 'loading' | 'error'` 与 `scopeName` 返回值；报错且无数据时页签显示 `子任务变更 (加载异常)`，加载中不伪造 `(+0 -0)`。
  - `RightWorkbench.tsx` 将 `scopeName` 与完整 `title` 传入 `FileExplorerSidebar.tsx`，文件树顶部总览行随作用域动态命名（`子任务变更` / `计划变更` / `本轮变更` / `快照变更` / `所有更改`）。
- **实机验证**（`03-f2-subtask-scope-dark.png`、`probe-track1-result.json`）：正常子任务页签为 `子任务变更 (+2 -0)`、文件树总览为 `子任务变更`；异常子任务页签为 `子任务变更 (加载异常)`，零 `(+0 -0)` 伪造。

### F3 · 409 冲突时 Toast 避让持久告警区与底部审阅栏
- **改前**：`components.css` 的 `.toast-stack` 固定在右上角（`top: calc(var(--topbar-h, 44px) + 12px); right: 16px`），409 冲突时直接覆盖右栏工具栏与 `.diff-body` 顶部持久 `.form-error` 告警框（见 `../ui-3/12-revert-409-conflict-dark.png`）。
- **改后**：`.toast-stack` 移至右下角并抬高于底部审阅条（`top: auto; bottom: 64px; right: 16px; flex-direction: column-reverse;`）。
- **实机验证**（`01-f3-409-toast-clear-dark.png`、`02-f1-plan-totals-sync-dark.png`、`probe-track1-result.json`）：
  - 409 持久告警矩形 `top: 161..bottom: 252`，工具栏 `top: 44..bottom: 151`，底部计划审阅条 `top: 851..bottom: 900`，Toast 矩形 `top: 738..bottom: 836`。
  - `alertOverlap: false`、`barOverlap: false`、`footOverlap: false`，三者全部零重叠。

### F4 · 1024px 顶栏面包屑与统计徽标间距与截断策略
- **改前**：`workbench.css` 中 `.center-header-repo` / `.stage-header__repo` 设 `flex-shrink: 0` 且无 `max-width`，1024px 展开右栏时仓库前缀占满空间，将 `<h1>` 挤压至半个字并紧贴右侧 `#btn-toggle-diff`（见 `../ui-3/r2-dark-1024.png`）。
- **改后**：
  - `.center-header-repo` 与 `.stage-header__repo` 改为 `flex: 0 1 auto; min-width: 0; max-width: 46%; overflow: hidden; text-overflow: ellipsis;`（`<=1319px` 收至 `max-width: 38%`），并补齐 `title` 全称。
  - `.center-header` 增至 `gap: 12px`、`.center-header-context` 加 `padding-right: 4px`、`h1` 设 `flex: 1 1 56px`。
- **实机验证**（`04-f4-header-1024-dark.png`、`04-f4-header-1024-light.png`、`probe-track1-result.json`）：明暗 1024px 下仓库前缀优雅截断（`width: 67px`，带完整 `title`），标题 `h1` 保持 `83px` 可读宽度（带完整 `title`），面包屑距右侧 `#btn-toggle-diff` 间距 `12px`（标题右缘距徽标 `16px`）。

### F5 · 1024px 手动拖拽分隔线极限与缩窗重夹紧（0 溢出 + 控件可达）
- **改前**：`RightWorkbench.tsx` 拖拽 `#pane-resizer` 或按 `End` 键时按静态 `[340, 680]` 写入内联 `style.width: 680px`，在 `1024px`（左栏 232px + 中栏最小 340px + 分隔线 5px，可用仅 447px）下导致 `233px` 横向溢出并把关闭/最大化/还原按钮推出视口外。
- **改后**：
  - `RightWorkbench.tsx` 新增 `computeMaxDiffPaneWidth(viewportWidth, sidebarCollapsed)` 并监听 `resize`，动态约束指针拖拽、键盘 `ArrowLeft`/`ArrowRight`/`Home`/`End`、`aria-valuemax`/`aria-valuenow` 与内联 `style.width`。
  - `workbench.css` 补充容器相对 `max-width` 护栏（`>=1320px`: `min(680px, calc(100% - 405px))`；`1024..1319px`: `min(680px, calc(100% - 345px))`；同步保护 `.right-workbench.has-explorer:not(.is-maximized)`）。
- **实机验证**（`05-f5-drag-limit-1024-dark.png`、`05-f5-drag-limit-1024-light.png`、`probe-track1-result.json`）：
  - 1024px 暗/亮鼠标拖至极限（`clientX = 80`）、键盘 `End`、以及 1440px 拉满 `680px` 后缩窗至 1024px：右栏均稳定夹紧于 `447px`，`paneOverflowPx = 0`、`rootScrollOverflow = 0`、`centerWidth = 340px`，`#btn-wb-close`（`988..1016`）、`#btn-wb-maximize`（`957..985`）与「还原此块」（`911..1004`）全在视口内；点击最大化 → `Esc` → 关闭交互全部通过。

---

## 二、改动文件清单

| 文件 | 说明 |
| --- | --- |
| `packages/web/src/client/lib/diff-adapter.ts` | `formatScopeTabTitle` 扩展口径 tooltip、异常/加载态与 `scopeName` |
| `packages/web/src/client/components/layout/RightWorkbench.tsx` | 同步计划审阅排除被拒口径、透传作用域总览名、新增 `computeMaxDiffPaneWidth` 与 resize 重夹紧 |
| `packages/web/src/client/components/workbench/FileExplorerSidebar.tsx` | 顶部总览按钮支持 `overviewLabel` / `overviewTitle` |
| `packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx` | `#review-totals` 增加 `data-totals-basis` 与口径 `title` 说明 |
| `packages/web/src/client/components/stream/CenterEditorialStream.tsx` | `.center-header-repo` 增加 `title` 全称 |
| `packages/web/src/client/components/layout/StageHeader.tsx` | `.stage-header__repo` 增加 `title` 全称 |
| `packages/web/src/client/styles/components.css` | `.toast-stack` 改为右下角 `bottom: 64px; right: 16px` 避让顶部告警与底部审阅条 |
| `packages/web/src/client/styles/workbench.css` | 面包屑截断与间距优化 + 右栏 `max-width` 容器安全护栏 |
| `packages/web/src/track1-polish.test.tsx` | 新增 `F1`–`F5` 先红后绿专项回归测试（5 项） |
| `docs/design/closeout/TRACK1-POLISH-TASK.md` | 轨道 1 独立任务卡 |
| `docs/design/evidence/ui-polish-t1/*` | 探针脚本、实机 JSON 数据、7 张截图与本报告 |

---

## 三、验证记录（自动化 vs 实机分开说明）

### 3.1 自动化测试（先红后绿）
- **先红（改前）**：`node --test packages/web/dist/track1-polish.test.js` → **5 fail / 0 pass**（逐项命中 F1 `+4 -2`、F2 `(+0 -0)`、F3 `top:` 锚定、F4 `flex-shrink: 0`、F5 1024px `End` 键输出 `680px`）。
- **改后全量**：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **76 suites / 320 tests，320 pass / 0 fail / 0 skipped / 0 cancelled**（含 `track1-polish.test.tsx` 5/5、`step1-tokens-responsive.test.ts` 3/3、`step2b2-stream-room.test.tsx`、`step2c1a-diff-read.test.tsx`、`review-bench.test.tsx`）
  - 1R 生产产物守卫检查：`packages/web/dist/client/` 中 `ui-preview` / `KitchenSinkPreview` 0 命中
  - `git diff --check` → **exit 0**

### 3.2 隔离浏览器实测（Chromium + 隔离 Wave2 Daemon + 一次性临时 Git 仓库）
- 执行命令：`node docs/design/evidence/ui-polish-t1/probe-track1.mjs` → **ALL TRACK 1 POLISH CHROMIUM PROBES PASSED (exit 0)**，`errors: []`。
- 说明：F4 与 F5 使用真实隔离 Git 仓库与真实鼠标拖拽/键盘事件；F1/F2/F3 中的计划审阅、子任务异常载荷与 409 响应为 Playwright 路由模拟（未触碰用户项目仓库）。
- 全部 7 张截图均已逐帧视觉核验，无裁切、无重叠、无误染色。

### 3.3 未测项与边界
- 未触碰轨道 2（`F6`/`F7` 视觉取舍）与轨道 3（`F8`–`F13` 原生 IME / 200% 缩放 / macOS 实键 / 真实外部 CLI 引擎 / 用户仓库合入 / Tauri 壳）。
- 未触碰 `docs/design/execution/STATE.json`（保留原三批 `complete` 冻结状态）。

---

GATE: PASS
PROOF: probe-track1-result.json
PROOF: 01-f3-409-toast-clear-dark.png
PROOF: 02-f1-plan-totals-sync-dark.png
PROOF: 03-f2-subtask-scope-dark.png
PROOF: 04-f4-header-1024-dark.png
PROOF: 04-f4-header-1024-light.png
PROOF: 05-f5-drag-limit-1024-dark.png
PROOF: 05-f5-drag-limit-1024-light.png
