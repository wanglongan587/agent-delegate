# UI 重构后续 · 轨道 2 设计取舍任务卡（F6–F7）

- **立项依据**：[UI-REFACTOR-FOLLOWUPS.md](UI-REFACTOR-FOLLOWUPS.md) 轨道 2（用户于 `2026-12-15` 在完成轨道 1 收尾提交 `c3605ae` / `c756840` 后明确拍板并授权启动）。
- **用户拍板结论**：
  - **F6**：执行屏输入栏「停止」按钮改为次级描边样式（`variant="secondary"` + `.composer-stop-cta`），与上方权限审批主按钮「仅允许本次」（实心 `primary`）拉开视觉层级，不抢实心焦点；同时保留固定宽度（`76px`）防发送/停止切换 CLS。
  - **F7**：仅加强亮色模式下 Diff 区域的局部表面层次，不动全局 `--bg-canvas` / `--bg-sidebar` / `--bg-surface` 与暗色模式：文件头 `.diff-file-head` 为 `#ECEEF2`、hunk 条 `.diff-hunk-bar` 为 `#F3F4F6`、代码区 `.diff-file-block` 保持 `#FAFAFB`（`var(--bg-canvas)`），形成清晰三级分层；同步 `prefers-color-scheme: light` 自动亮色块，并保证亮色 Diff 文本与语义数字满足 WCAG AA ≥ 4.5:1 对比度。
- **流程纪律**：独立于已 `complete` 的三批队列，**不修改** `docs/design/execution/STATE.json`，**不重 init**，沿用「任务卡 + 先红后绿回归 + 隔离 Chromium 实机探针 + 证据目录 + Codex 独立复核」惯例。
- **证据目录**：`docs/design/evidence/ui-design-t2/`

## 范围与验收标准（F6–F7）

| # | 现状与取舍点 | 修改边界 | 验收标准（自动化 + 浏览器实测） |
| --- | --- | --- | --- |
| **F6** | `UnifiedComposer.tsx` 运行态主按钮「停止」使用 `variant="primary"`（实心反色填充），与上方内联权限卡主按钮「仅允许本次」（同样实心 `primary`）在执行屏形成双实心焦点轻度竞争。 | `UnifiedComposer.tsx`、`workbench.css` | 空闲态「发送」仍为 `variant="primary"`；运行态「停止」改为 `variant="secondary"` + `.composer-stop-cta`（清晰 1px `--border-subtle-emphasis` 描边 + `--bg-canvas` 底色，零实心填充）；执行屏同时存在待审批权限卡与运行态时，全屏唯一实心主按钮为权限卡「仅允许本次」；保持 `76px` 固定宽度防 CLS，点击停止与排队确认弹窗行为完全不变。 |
| **F7** | 亮色模式下 `.diff-file-block`（`#FAFAFB`）、`.diff-file-head`（`var(--bg-sidebar)` `#F3F4F6`）与 `.diff-hunk-bar`（`var(--bg-subtle)` `#FFFFFF`）之间亮度差仅 2–3%，且 hunk 条比代码区更亮，层次主要靠细线区分。 | `tokens.css`、`workbench.css` | `tokens.css` 新增语义令牌 `--diff-file-head-bg` 与 `--diff-hunk-bar-bg`：暗色保持 `var(--bg-sidebar)`（`#111215`）与 `var(--bg-surface)`（`#17181C`）零变化；亮色（`[data-theme='light']` 与 `prefers-color-scheme: light` 同步）分别为 `#ECEEF2` 与 `#F3F4F6`；`workbench.css` 将 `.diff-file-head` 与 `.diff-hunk-bar` 绑定至这两个令牌。亮色实测满足三级单调亮度阶梯 `L(fileHead) < L(hunkBar) < L(codeCanvas)`、文件头与代码区亮度差 ≥ 5%、全部文本/语义色对比度 ≥ 4.5:1、焦点环 ≥ 3.0:1，且全局侧栏/画布/暗色零变化。 |

## 约束与边界

- 不触及轨道 3（`F8`–`F13` 原生 IME / 200% 缩放 / macOS 实键 / 真实引擎 / 用户仓库写回 / Tauri 壳）。
- 不修改 `packages/daemon`、`packages/shared`、既有测试断言及 `docs/design/execution/STATE.json`（仅新增专项回归测试 `packages/web/src/track2-design.test.tsx`）。
- 不改动 `tokens.css` 的布局尺寸变量位置（严格遵守 C-01 裸 `:root` 守卫）与全局四级背景令牌值。
- 浏览器探针仅使用隔离 Wave2 daemon 与一次性临时 Git 仓库，不触碰用户项目仓库。
