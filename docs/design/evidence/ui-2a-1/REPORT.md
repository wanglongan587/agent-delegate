# Step 2A-1 返工交付报告（R2）· 工作台导航与返回（修复 B-08）

**结论**：已完成 B 批第一轮审核意见 **B-08（窄窗焦点和返回）** 的定向返工，并保留 R1 报告归档至 [r1/REPORT.md](r1/REPORT.md) 与全部 R1 截图不覆盖。

---

## 一、本轮针对 B-08 的修复内容

1. **窄窗关闭抽屉移出焦点与可访问树**：
   - `packages/web/src/client/hooks/useStudioNavigation.ts`：新增响应式 `isNarrowViewportNow()` / `useIsNarrowViewport()`（同步监听 `matchMedia('(max-width: 1023px)')` 与 `resize`）与 `restoreFocusToVisibleTarget()`（自动过滤 `[inert]`、`[aria-hidden="true"]` 与隐藏节点，并在 `display: none` 切换回可见后通过 `requestAnimationFrame` 重试归焦）。
   - `packages/web/src/client/components/layout/LeftSidebar.tsx`：按当前视口计算 `isSidebarHidden = isNarrowViewport ? !mobileDrawerOpen : sidebarCollapsed`，在设置导航与主导航两个 `<aside id="left-sidebar">` 分支同时设置 `aria-hidden={isSidebarHidden || undefined}` 与 `inert={isSidebarHidden ? true : undefined}`；点击侧栏内收起钮后自动归还焦点至可见 `#btn-toggle-sidebar`。
   - `packages/web/src/client/styles/workbench.css`：在 `@media (max-width: 1023px)` 下为未展开 `.left-sidebar` 增加 `visibility: hidden; pointer-events: none;`，在 `.is-drawer-open` 下恢复 `visibility: visible; pointer-events: auto;`。
   - `packages/web/src/client/App.tsx`：点击 `#sidebar-backdrop` 关闭抽屉后同步调用 `restoreFocusToVisibleTarget` 归还焦点。
2. **侧栏开关 `aria-expanded` 反映当前视口**：
   - `packages/web/src/client/components/layout/StageHeader.tsx`：`SidebarToggleButton` 订阅 `useIsNarrowViewport()`，以 `isExpanded = isNarrow ? mobileDrawerOpen : !sidebarCollapsed` 同步 `aria-expanded`、`aria-controls="left-sidebar"` 与按钮标签（窄窗收起时为 `false`，展开时为 `true`；桌面 `>=1024px` 反映 `!sidebarCollapsed`）。
3. **窄窗工作台关闭同步切回对话并归还焦点**：
   - `packages/web/src/client/components/layout/RightWorkbench.tsx`：`handleCollapseWorkbench()` 在窄窗或 `splitActivePane === 'diff'` 时同步执行 `setSplitActivePane('stream')`，随后归还焦点至 `#center-header` 可见控件；桌面收起右栏同样归还焦点至 `#center-header` 对应入口。

---

## 二、入口迁移表与返回路径摘要（续 R1，更新 B-08 项）

| 能力 / 入口 | 入口与参数 | 行为与失败/边界处理 | 返回位置 |
| --- | --- | --- | --- |
| 窄窗抽屉开关（`<=1023px`） | `#center-header #btn-toggle-sidebar`、`#stage-header #btn-toggle-sidebar`、`Mod+B` | 关闭态 `aria-expanded="false"` 且 `#left-sidebar` 带 `inert` + `aria-hidden="true"` + `visibility: hidden`；展开态 `aria-expanded="true"` 且移除 `inert` | `Esc` / 侧栏收起钮 / 遮罩点击均归焦至 `#btn-toggle-sidebar` |
| 窄窗变更面板关闭 | `#btn-wb-close`、`#stage-header #split-pane-switch`（「对话」）、`Esc` | 同步置 `splitActivePane = 'stream'`、`diffPaneCollapsed = true` 并隐藏 `#diff-pane` | 焦点归还至 `#center-header` 可见控件 |
| 其余 R1 入口（`WorkspaceCommandPalette`、按会话记忆右栏、`1024↔1023` 切换、无悬停行菜单、设置返回） | 同 [r1/REPORT.md](r1/REPORT.md) | 保持全部通过无回归 | 同 R1 |

---

## 三、改动文件清单（2A-1 允许范围内）

- `packages/web/src/client/hooks/useStudioNavigation.ts`
- `packages/web/src/client/components/layout/LeftSidebar.tsx`
- `packages/web/src/client/components/layout/StageHeader.tsx`
- `packages/web/src/client/components/layout/RightWorkbench.tsx`
- `packages/web/src/client/App.tsx`
- `packages/web/src/client/styles/workbench.css`
- `packages/web/src/step2a1-navigation.test.tsx`（新增 `B-08 窄窗焦点与返回` 回归用例）

---

## 四、验证记录

### 4.1 自动化测试（happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → 随 `pass 2A-1` 执行全量 Web 测试
- 新增 `step2a1-navigation.test.tsx` 覆盖：`1024px → 1023px → 1024px` 视口切换、`#left-sidebar` 的 `inert` / `aria-hidden`、开关 `aria-expanded` 两态同步、键盘 `Esc` 与鼠标关闭抽屉归焦、`#btn-wb-close` 与 `Esc` 关闭窄窗工作台同步切回 `stream` 并归焦，以及 `workbench.css` `visibility: hidden` 静态约束。

### 4.2 隔离实机浏览器复验（Wave2 Daemon + Headless Chromium）

- 复验脚本：`.scratch/verify-2a1-r2.mjs`（隔离临时仓库 `narrow-r2-fixture`，未触碰用户仓库），完整输出见 [probe-2a1-r2.json](probe-2a1-r2.json)，全程 `errors: []`。
- **1023px 抽屉关闭态**（[r2-01-narrow-closed-sidebar-dark.png](r2-01-narrow-closed-sidebar-dark.png)）：`ariaExpanded = "false"`、`drawerOpen = false`、`sidebarInert = true`、`sidebarAriaHidden = "true"`、`sidebarVisibility = "hidden"`；从 `document.body` 起点连续 12 次 `Tab`，`anyTabOffscreen = false`、`anyTabInsideClosedSidebar = false`，首跳即落至 `#btn-toggle-sidebar`。
- **1023px 抽屉展开态与 Esc 归焦**（[r2-02-narrow-drawer-open-dark.png](r2-02-narrow-drawer-open-dark.png)）：点击开关后 `ariaExpanded = "true"`、`drawerOpen = true`、`sidebarInert = false`、`sidebarVisibility = "visible"`；按 `Escape` 后抽屉关闭、`sidebarInert = true`、`focusReturnedToToggle = true`。
- **1023px 工作台关闭**（[r2-03-narrow-after-wb-close-dark.png](r2-03-narrow-after-wb-close-dark.png)）：点击「变更」进入 `diff` 面板后点击 `#btn-wb-close`，`splitPane` 同步切回 `"stream"`、`workbenchVisible = false`、`focusInsideCenterHeader = true`（焦点落回 `#btn-toggle-sidebar`）。
- **1023 → 1024px 恢复**：切回 `1024px` 后 `ariaExpanded = "true"`、`sidebarInert = false`、`sidebarAriaHidden = null`。

---

## 五、未测项透明声明

1. **macOS `⌘` 快捷键实机按键**：本机为 Windows，自动化与实机均验证 `Ctrl` 映射及 `platform.ts` 平台前缀。
2. **真机触控设备手势滑动**：仅在 Chromium 桌面窄窗视口与 `hasTouch: true`（R1）下验证点击与键盘路径。

---

GATE: PASS
PROOF: probe-2a1-r2.json
PROOF: r2-01-narrow-closed-sidebar-dark.png
PROOF: r2-02-narrow-drawer-open-dark.png
PROOF: r2-03-narrow-after-wb-close-dark.png
PROOF: probe-2a1.json
PROOF: 01-desktop-dark.png
PROOF: 02-desktop-light.png
PROOF: 03-collapsed-sidebar-dark.png
PROOF: 04-palette-blocking-dark.png
PROOF: 05-jumped-to-todo-dark.png
PROOF: 06-settings-return-dark.png
PROOF: 07-narrow-1023-stream-dark.png
PROOF: 08-narrow-1023-diff-dark.png
PROOF: 09-no-hover-row-menu-dark.png
