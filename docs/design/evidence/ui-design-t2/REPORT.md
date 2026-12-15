# UI 重构后续 · 轨道 2 设计取舍交付报告（F6–F7）

**结论**：轨道 2 全部 2 项设计取舍（`F6`、`F7`）已按用户拍板方向完成实现、先红后绿自动化回归与隔离 Wave2 daemon + Chromium 实机验证，具备提交 Codex 独立复核的条件。本次工作建立在已提交轨道 1 成果的 `feat/ui-refactor` 分支（基线提交 `c3605ae` / `c756840`）之上，未改动已 `complete` 的 `docs/design/execution/STATE.json`，未重 init，未自动提交。

- 任务卡：[TRACK2-DESIGN-TASK.md](../../closeout/TRACK2-DESIGN-TASK.md)
- 遗留清单来源：[UI-REFACTOR-FOLLOWUPS.md](../../closeout/UI-REFACTOR-FOLLOWUPS.md)

---

## 一、逐项改动、前后行为与验证对照

### F6 · 执行屏「停止」按钮改为次级描边样式（消除双实心焦点竞争）
- **用户拍板方向**：将输入栏运行态「停止」按钮改为次级描边样式（`secondary`），与上方权限审批主按钮「仅允许本次」（实心 `primary`）拉开视觉层级，不抢实心焦点。
- **改前**：`UnifiedComposer.tsx` 运行态「停止」按钮使用 `variant="primary"`（实心反色填充），执行屏存在待审批权限卡时，上方「仅允许本次」与下方「停止」同时呈现两枚高对比实心主按钮，产生轻度焦点竞争。
- **改后**：
  - `UnifiedComposer.tsx`：运行态「停止」按钮改为 `variant="secondary"` 并附加 `.composer-stop-cta`（同时保留 `.composer-primary-cta` 固定 `76px × 28px` 尺寸槽位，空闲态「发送」继续保持 `variant="primary"` 零 CLS 切换）。
  - `workbench.css`：新增 `.ui-btn.composer-stop-cta`（特异性 `0,2,0`，高于打包后 `primitives.css` 中的 `.ui-btn` `0,1,0`），显式声明 `border-color: var(--border-subtle-emphasis)` 与 `background-color: var(--bg-canvas)`，在 `--bg-surface` 输入栏壳体上呈现清晰、克制的描边轮廓（Forced Colors 模式下 1px 实线边框同样保留）。
- **实机验证**（`01-f6-approval-and-stop-dark.png`、`02-f6-approval-and-stop-light.png`、`probe-track2-result.json`）：
  - **暗色 1440×900**：屏幕可见唯一实心主按钮为 `["仅允许本次"]`（`rgb(244, 244, 246)` 实心底，文字对比度 `17.8144`）；「停止」为 `ui-btn--secondary` + `.composer-stop-cta`，实测 `bg: rgb(11, 12, 14)`、`borderColor: rgba(255, 255, 255, 0.14)`、文字对比度 `17.1822`、尺寸 `76×28`（与空闲「发送」`76×28` 完全一致，`zeroClsWidthMatch: true`）。
  - **亮色 1440×900**：屏幕可见唯一实心主按钮为 `["仅允许本次"]`（`rgb(20, 21, 24)` 实心底，文字对比度 `17.5031`）；「停止」实测 `bg: rgb(250, 250, 251)`、`borderColor: rgba(0, 0, 0, 0.12)`、文字对比度 `15.8208`、尺寸 `76×28`（`zeroClsWidthMatch: true`）。
  - **交互回归**：明暗模式下点击次级「停止」按钮均正确触发 B-05 未知队列态确认弹窗并在确认后发出 1 次 `/abort` 请求（`stopConfirmModalOpened: true`、`abortRequested: 1`）。

### F7 · 亮色 Diff 局部三级表面分层（不动全局侧栏与暗色模式）
- **用户拍板方向**：仅加强亮色模式下 Diff 区域的局部表面层次，文件头 `#ECEEF2`、hunk 条 `#F3F4F6`、代码区 `#FAFAFB`（`var(--bg-canvas)`），形成清晰三级分层，不动全局侧栏/画布与暗色模式。
- **改前**：亮色模式下 `.diff-file-head` 复用 `var(--bg-sidebar)`（`#F3F4F6`）、`.diff-hunk-bar` 复用 `var(--bg-subtle)`（`#FFFFFF`）、`.diff-file-block` 为 `#FAFAFB`，三者亮度差仅 2–3% 且 hunk 条反而比代码区更亮，主要靠细线区分。
- **改后**：
  - `tokens.css`：在暗色块（`:root, :root[data-theme='dark']`）新增 `--diff-file-head-bg: var(--bg-sidebar);`（`#111215`）与 `--diff-hunk-bar-bg: var(--bg-surface);`（`#17181C`），暗色像素级零变化；在显式亮色块（`:root[data-theme='light']`）与系统亮色块（`@media (prefers-color-scheme: light)`）同步声明 `--diff-file-head-bg: #ECEEF2;` 与 `--diff-hunk-bar-bg: #F3F4F6;`。全局四级背景令牌（`--bg-canvas` / `--bg-sidebar` / `--bg-surface` / `--bg-overlay`）与裸 `:root` 布局维度变量零改动。
  - `workbench.css`：`.diff-file-head` 改为 `background: var(--diff-file-head-bg);`，`.diff-hunk-bar` 改为 `background: var(--diff-hunk-bar-bg);`。
- **实机验证**（`03-f7-diff-hierarchy-light-1440.png`、`04-f7-diff-hierarchy-light-1024.png`、`05-f7-diff-hierarchy-dark-1440.png`、`probe-track2-result.json`）：
  - **亮色 1440×900 与 1024×768**：实测文件头 `rgb(236, 238, 242)`（`L = 0.8539`）< hunk 条 `rgb(243, 244, 246)`（`L = 0.9041`）< 代码区 `rgb(250, 250, 251)`（`L = 0.9566`），相对亮度差分别为 `0.1027`（文件头→代码区）与 `0.0525`（hunk 条→代码区）；全局侧栏保持 `rgb(243, 244, 246)`；全部实测文本/统计色对比度均 ≥ 4.5:1（文件名 `14.3688`、目录 `4.7349`、`+N` `5.7661`、`-M` `5.57`、hunk 头 `4.7856`）；`rootScrollOverflow = 0`，关闭/最大化/还原此块全在视口内。
  - **暗色 1440×900 对照**：文件头 `rgb(17, 18, 21)`、hunk 条 `rgb(23, 24, 28)`、代码区 `rgb(11, 12, 14)` 与改前逐值一致，全部对比度 ≥ 5.4098。

---

## 二、改动文件清单

| 文件 | 说明 |
| --- | --- |
| `packages/web/src/client/components/stream/UnifiedComposer.tsx` | 运行态「停止」按钮改为 `variant="secondary"` 并添加 `.composer-stop-cta` |
| `packages/web/src/client/styles/tokens.css` | 新增 `--diff-file-head-bg` 与 `--diff-hunk-bar-bg`（暗色沿用原值，显式/自动亮色同步为 `#ECEEF2` / `#F3F4F6`） |
| `packages/web/src/client/styles/workbench.css` | 新增 `.ui-btn.composer-stop-cta` 描边样式；`.diff-file-head` / `.diff-hunk-bar` 绑定新语义令牌 |
| `packages/web/src/track2-design.test.tsx` | 新增 `F6`、`F7` 先红后绿专项回归测试（2 项，含 DOM + W3C 对比度 + 暗/亮双主题） |
| `docs/design/closeout/TRACK2-DESIGN-TASK.md` | 轨道 2 独立任务卡（记录用户拍板方向与验收边界） |
| `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md` | 更新轨道 2 状态说明为待 Codex 独立审核 |
| `docs/design/evidence/ui-design-t2/*` | 探针脚本、实机 JSON 数据、5 张明暗截图与本报告 |

---

## 三、验证记录（自动化 vs 实机分开说明）

### 3.1 自动化测试（先红后绿）
- **先红（改前）**：`node --test packages/web/dist/track2-design.test.js` → **2 fail / 0 pass**（F6 命中「停止」缺少 `ui-btn--secondary`，F7 命中 `--diff-file-head-bg` 未定义）。
- **改后全量**：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **77 suites / 322 tests，322 pass / 0 fail / 0 skipped / 0 cancelled / 0 todo**（含 `track2-design.test.tsx` 2/2、`track1-polish.test.tsx` 5/5、`step1-tokens-responsive.test.ts` 3/3、`step1-primitives.test.tsx`、`m4-polish-lint.test.ts`、`step2b1-composer.test.tsx`、`step2b3-inbox-approvals.test.tsx`）
  - 1R 生产产物守卫检查：`packages/web/dist/client/assets/` 中 `ui-preview` / `KitchenSinkPreview` 0 命中
  - `git diff --check` → **exit 0**

### 3.2 隔离浏览器实测（Chromium + 隔离 Wave2 Daemon + 一次性临时 Git 仓库）
- 执行命令：`node docs/design/evidence/ui-design-t2/probe-track2.mjs` → **ALL TRACK 2 DESIGN CHROMIUM PROBES PASSED (exit 0)**，`errors: []`。
- 说明：F7 使用真实隔离 Git 仓库与真实双 hunk 改动；F6 通过 Playwright `routeWebSocket` 向连接至隔离 daemon 的页面注入 `agent.turn_started`/`agent.text_delta` 帧并路由模拟 `/api/permissions` 与 `/api/channels/:id/abort`（未触碰用户项目仓库）。
- 全部 5 张截图均已逐帧视觉核验（且在首轮复核中发现 `.composer-stop-cta` 被后序 `.ui-btn` 覆盖的问题，随即提权为 `.ui-btn.composer-stop-cta` 并在探针中加硬断言复跑通过）。

### 3.3 未测项与边界
- 未触碰轨道 3（`F8`–`F13` 原生 IME / 200% 缩放 / macOS 实键 / 真实外部 CLI 引擎 / 用户仓库写回 / Tauri 壳）。
- 未触碰 `docs/design/execution/STATE.json`（保留原三批 `complete` 冻结状态）。
- Forced Colors Mode（Windows 高对比度）下边框依赖 1px `solid` 实线（未依赖阴影或背景图），但未在真实 OS 高对比度会话中开启系统开关复拍。

---

GATE: PASS
PROOF: probe-track2-result.json
PROOF: 01-f6-approval-and-stop-dark.png
PROOF: 02-f6-approval-and-stop-light.png
PROOF: 03-f7-diff-hierarchy-light-1440.png
PROOF: 04-f7-diff-hierarchy-light-1024.png
PROOF: 05-f7-diff-hierarchy-dark-1440.png
