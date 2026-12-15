# Step 2A-1 交付报告 · 工作台导航与返回

**结论**：已完成 2A-1 工作台导航重构。先建立全部替代入口（单行统一 `#center-header` / `#stage-header`、`WorkspaceCommandPalette` 业务命令适配与待办模型接入、`useStudioNavigation` 实际叠放顺序 `Esc` 与全量 `Mod` 快捷键、按会话记忆右栏、无悬停行更多菜单与分离选中/悬停/键盘焦点），保留 `InboxView`、`MemoryRulesView`、`.subagent-tree` 与 `FullReviewSurface` 旧落点后移除重复的全局 `Topbar.tsx`。Web 类型检查与全量测试（**68 Suites / 266 Tests 全过**）以及隔离 Wave2 Daemon + Headless Chromium 实机验证（零 `pageerror`/零 `console.error`）均已通过。

---

## 一、入口迁移表（旧入口 → 新入口 → 调用与返回）

| 能力 / 旧入口 | 2A-1 新入口 | 调用与参数 | 成功 / 失败处理 | 返回位置 |
| --- | --- | --- | --- | --- |
| 顶栏侧栏开关（旧 `Topbar`） | `#center-header #btn-toggle-sidebar`、`#stage-header #btn-toggle-sidebar`、`LeftSidebar` 顶部收起钮、`Mod+B` | 宽屏切换 `setSidebarCollapsed`，窄屏（`<=1023px`）切换 `setMobileDrawerOpen` | 收起后标题起点保留可点击图标按钮，纯鼠标可恢复 | 原工作区 / 当前视图 |
| 顶栏项目与执行环境面包屑（旧 `Topbar`） | `#center-header #topbar-breadcrumb`、`#stage-header #topbar-breadcrumb` | 渲染 `workspace.name / vocab.envMeta`（worktree 会话显式标出 `工作树 · <branch>`）+ 会话标题 | 无重复 `Topbar` 叠架，长标题省略并保留 `title` 全称 | 当前会话 |
| 顶栏变更/文件入口（旧 `Topbar`） | `#center-header #btn-toggle-diff`（有变更时显示 `+add -del · N 查看/收起变更`）或 `#btn-toggle-workbench`（0 变更非虚拟工作区可开文件）；`Mod+\` | 调用 `openAllChangesTab(channelId)` / `toggleWorkbenchForChannel(channelId)` / `toggleEvidencePane()`，按 `channelId` 记忆右栏开关 | 非虚拟工作区 0 变更也能打开快速文件面板；虚拟空间无打开标签时保持禁用/不动作 | `Esc` 或再次点击收起右栏并归还焦点 |
| 窄窗对话/审阅切换（旧 `Topbar`） | `#center-header #split-pane-switch` 与 `#stage-header #split-pane-switch` | `setSplitActivePane('stream' \| 'diff')`，0 变更切 `diff` 时同步 `wb.setChannelOpen(channelId, true)` | `1023px` 单面板可切至文件/审阅，`StageHeader` 保留 `对话` 切回入口；回到 `1024px` 恢复当前会话桌面记忆 | `对话` 按钮或 `Esc` 回流区 |
| 全局搜索与待办汇总 | `LeftSidebar #btn-sidebar-search` + 紧邻 `#btn-sidebar-attend`（侧栏收起或窄窗时由标题栏 `[data-testid="header-attend-pill"]` + 紧凑搜索钮承接）+ `Mod+K` | `WorkspaceCommandPalette` 组装无业务原语 `CommandDialog`，接入 `useInboxStore`（`blocking` 置顶 `待你处理 N`，下接 `返回简报`、`后台运行`、`稍后查看`、`动作`、`线程`、`圆桌`、`文件`、`角色`） | 有 `channelId` 跳目标工作区/会话并记录 `navigationOrigin`；`channelId: null` 绝不借用当前会话，转交 `InboxView` 或审阅兜底；无待办时保留 `待办与收件箱` 鼠标路径 | `#btn-return-origin-session`（`回原会话`）或 `Esc` |
| 设置页进入与返回 | `LeftSidebar` 底部设置按钮、`WorkspaceCommandPalette` 分类动作与角色命令（带 `role.id` 写入 `pendingRosterAgentId`） | `openSettings(section, { roleId })` 记录 `returnViewFromSettings`；`#stage-header #btn-stage-back` 与 `Esc` 调用 `exitSettings()` | 即使侧栏收起，`#stage-header #btn-stage-back` 仍提供纯鼠标返回 | 返回进入设置前的原视图与原会话 |
| 系统日志（原 `#center-header` 常驻钮） | `WorkspaceCommandPalette`「系统日志」项 + 流内内部过程提示点击 | `useSystemLogStore.getState().toggleDock()`（修复 `SystemLogDock` 未缓存 `?? []` selector 导致的 React 19 `getSnapshot` 无限循环） | 打开后纳入 `useStudioNavigation` 实际叠放栈 | `Esc` 或停靠栏关闭钮 |
| 会话行级操作（置顶/重命名/删除） | 桌面鼠标悬停或键盘 `:has(:focus-visible)` 显示；触屏/无悬停 `@media (hover: none), (pointer: coarse)` 展示 `.thread-more-btn`（`…`）切换 `.is-actions-open` | 点击 `…` 展开行操作，捕获态 `Esc` 优先只关闭行菜单并归还焦点至触发钮 | 移除 `.thread-row:focus-within` 造成的 Idle 态选中行操作泄漏 | `Esc` 仅关行菜单不穿透右栏 |
| 旧落点保留（待 2B/2C 迁完再撤） | `LeftSidebar` 保留 `#sidebar-inbox`、`#sidebar-assets`、`.subagent-tree`；`Mod+1..4`、`Mod+Shift+\`、`FullReviewSurface` 均保留可用 | `switchSurface(1..4)`、`openFullReview()` | 未提前删除任何旧落点或其唯一入口 | `StageHeader` 返回钮或 `Esc` |

---

## 二、改动文件清单（均在 2A-1 允许范围内）

- 删除重复顶栏：`packages/web/src/client/components/layout/Topbar.tsx`
- 新增布局/导航/业务命令模块：
  - `packages/web/src/client/components/layout/StageHeader.tsx`（统一非工作区与窄窗 Diff 阶段顶栏、侧栏恢复钮、待处理微标、回原会话钮、窄窗切换器）
  - `packages/web/src/client/components/command/WorkspaceCommandPalette.tsx`（业务命令装配与待办模型接入）
  - `packages/web/src/client/hooks/useStudioNavigation.ts`（1024/1023px 响应式同步、按实际打开顺序的 LIFO `Esc` 栈、全量 `Mod` 快捷键）
  - `packages/web/src/client/lib/platform.ts`（跨平台 `Mod` 快捷键文案格式化）
- 更新壳层、侧栏、流标题、命令原语净化、Store 与样式：
  - `packages/web/src/client/App.tsx`
  - `packages/web/src/client/components/layout/LeftSidebar.tsx`
  - `packages/web/src/client/components/stream/CenterEditorialStream.tsx`
  - `packages/web/src/client/components/stream/SystemLogDock.tsx`（修复 React 19 `getSnapshot` 空数组常量缓存）
  - `packages/web/src/client/components/ui/CommandPalette.tsx`（剥离业务 Store 依赖，保持纯原语边界）
  - `packages/web/src/client/lib/palette-model.ts`
  - `packages/web/src/client/stores/app-store.ts`、`types.ts`、`ui-actions.ts`
  - `packages/web/src/client/styles/workbench.css`
- 新增与同步迁移测试：
  - `packages/web/src/step2a1-navigation.test.tsx`（新增 6 项核心行为与静态边界回归）
  - `packages/web/src/left-center.test.tsx`、`m3-diff-worktree.test.tsx`、`m4-polish-lint.test.ts`

---

## 三、完整操作路径与验证记录

### 3.1 自动化测试（真实执行，happy-dom + Node test runner）

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **exit 0**
- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **68 Suites / 266 Tests: 266 Pass, 0 Fail, 0 Skipped**
- 新增 `step2a1-navigation.test.tsx` 覆盖：
  1. 无重复 `header.topbar`；收起侧栏 → 标题待处理 → 打开跨会话阻塞待办 → 回原会话 → 鼠标恢复侧栏完整路径；
  2. 无会话待办（`channelId: null`）转入收件箱兜底且不借用当前会话；角色命令保留目标 `role.id`；
  3. 实际 LIFO 叠放顺序 `Esc`（含 `diff-pane` → `system-log` → `settings` 跨视图不乱序，以及 `settings` → `Mod+K` 面板不穿透）、`assets`/`inbox`/`settings`/`full-review` 返回，以及 `Mod+K`、`Mod+B`、`Mod+\`、`Mod+Shift+\`、`Mod+N`、`Mod+1..4` 与按会话记忆右栏；
  4. `1024px / 1023px` 临界切换（含 0 变更窄窗切审阅/文件再切回）、触屏行更多菜单与 `Esc` 隔离；
  5. CSS 与架构静态边界（无 `:focus-within` 行操作泄漏、具备 `:has(:focus-visible)` 与 `@media (hover: none)`、`components/ui/CommandPalette.tsx` 零业务 store 依赖、旧落点未提前删除）；
  6. 侧栏收起时从设置页通过顶部 `#btn-stage-back` 纯鼠标返回原工作区。

### 3.2 隔离实机浏览器验证（Wave2 Daemon + Headless Chromium `159.0.8154.6`）

- 隔离环境：`startWave2Daemon({ label: 'ui-2a-1', seedAuth: true })` + 独立临时 Git 仓库 `demo-nav-repo`（未触碰用户仓库），在「会话 B · 权限审批目标」通过 `permission-hang` 触发真实阻塞权限请求（`attentionCount = 1`），探针数据见 [probe-2a1.json](probe-2a1.json)。
- **主路径实录（收起侧栏 → 打开待办 → 回原会话 → 恢复侧栏）**：
  1. 初始 `1440×900` 暗/亮双主题（[01-desktop-dark.png](01-desktop-dark.png)、[02-desktop-light.png](02-desktop-light.png)）：无 `header.topbar`，单行 `#center-header`，侧栏顶部单行容纳 `搜索 Ctrl+K`、`待处理 1` 与收起按钮（`searchBtnHeight: 32px`、`toggleIconWidth: 14px`），标题栏未重复渲染 `待处理 1`（`headerAttendVisibleWhenSidebarOpen: false`），选中行 Idle 操作透明度 `0`。
  2. 鼠标点击收起侧栏（[03-collapsed-sidebar-dark.png](03-collapsed-sidebar-dark.png)）：`#left-sidebar.is-collapsed`，标题栏出现恢复侧栏图标钮、紧凑搜索钮与 `待处理 1`。
  3. 点击标题栏 `待处理 1`（[04-palette-blocking-dark.png](04-palette-blocking-dark.png)）：打开命令面板且焦点落入 `#cmd-palette-input`，分组顺序 `待你处理 1 → 后台运行 → 动作 → 线程 → 圆桌 → 角色`。
  4. 点击阻塞权限项（[05-jumped-to-todo-dark.png](05-jumped-to-todo-dark.png)）：切换至「会话 B · 权限审批目标」展示真实权限审批卡，标题栏出现 `← 回原会话`。
  5. 点击 `回原会话`：准确回到「会话 A · 工作台主导航」并隐藏返回按钮；随后鼠标点击 `#center-header #btn-toggle-sidebar` 成功展开左侧栏。
- **其他实机核查**：
  - 按会话记忆右栏：`Ctrl+\` 在 0 变更的会话 A 打开 `#diff-pane`（`openOnA: true`），切会话 B 自动收起（`closedOnB: true`），切回会话 A 自动恢复展开（`restoredOnA: true`）。
  - 设置与视图返回（[06-settings-return-dark.png](06-settings-return-dark.png)）：`Ctrl+4` / `Ctrl+1` 均由 `Esc` 正常返回；设置页顶部 `#stage-header #btn-stage-back` 鼠标点击返回「会话 A · 工作台主导航」。
  - `1024px / 1023px` 临界切换（[07-narrow-1023-stream-dark.png](07-narrow-1023-stream-dark.png)、[08-narrow-1023-diff-dark.png](08-narrow-1023-diff-dark.png)）：`1024px` 右栏保持展开；切 `1023px` 后显示 `[对话 | 变更]` 且 0 变更可切至文件面板并呈现 `#stage-header` 切回入口；回到 `1024px` 恢复右栏，全程零水平溢出。
  - 无悬停/粗指针（`hasTouch: true`，[09-no-hover-row-menu-dark.png](09-no-hover-row-menu-dark.png)）：`.thread-more-btn`（`…`）可见，点按后展开行操作，`Esc` 关闭行菜单。

---

## 四、未测项透明声明

1. **macOS `⌘` 快捷键实机按键**：本机为 Windows，自动化与实机均验证 `Ctrl` 映射及 `platform.ts` 平台前缀，未在真实 macOS 宿主机按 `⌘` 键实测。
2. **完整 6 类待办与全宽审阅退出**：按 2A-1 边界，本步接入现有待办模型并保留 `InboxView` / `FullReviewSurface` 旧落点；六类待办逐项裁决迁移归属 `2B-3`，全宽审阅退出归属 `2C-1b`。
3. **非首个角色表单定位与保存**：本步已在命令面板传递目标 `role.id` 至 `pendingRosterAgentId`，角色页消费该 ID 并滚动聚焦/保存重载归属 `2C-2`。

---

GATE: PASS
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
