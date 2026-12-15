# Step 1C 交付报告 · Step 1 实机补验汇总

**结论**：在零源码改动、零测试改动、零旧证据改动的前提下，于同一隔离 Wave2 Daemon 环境对 `/?ui-preview=1`（原语预览页）与 `/`（主业务应用）分开完成全部实机补验。两页均 **零 `pageerror`、零 `console.error`**；核心 1B-1/1B-2 修复（溢出可达、主按钮不遮挡、双主题对比度、焦点可见性、首字/发送转停止/跨位 `Δ0px`）全部通过，并在混合双层嵌套浮层焦点归还中定位到 2 处共享层边界缺陷（见第四节，归属 Codex 审核决定是否退回共享层或并入 2A-1 Esc 栈统一治理）。主应用尚未接入 Step 2 原语的既有业务行为已单列归属，未将预览能力混写为主应用已接入功能。

---

## 一、基线版本、自动化复用与环境信息

- **Git HEAD**：`10f4f32`（保留工作树 1B-1 与 1B-2 增量，本步源码改动 **0 个文件**）。
- **核心源码 SHA-256 前 12 位**（与 1B-1 / 1B-2 交付一致，未发生变化）：
  - `ComposerShell.tsx`: `DA0316E44595`
  - `tokens.css`: `7E00423CBED6`
  - `primitives.css`: `DF1E30B8A953`
  - `KitchenSinkPreview.tsx`: `4BB49FBE5B58`
  - `step1-primitives.test.tsx`: `B9D75CA855AA`
- **复用有效自动化结果**（来自 1B-2 `pass` 实跑，此后源码零变化）：
  - `pnpm --filter @agent-delegate/web run typecheck` → **exit 0**
  - `pnpm --filter @agent-delegate/web test` → **65 Suites / 246 Tests 通过，0 失败，0 跳过**
- **实机浏览器与隔离环境**：
  - 浏览器：Headless Chromium `159.0.8154.6`（Playwright）
  - 服务端：`startWave2Daemon({ label: 'ui-1c', seedAuth: true })`（独立临时 `stateDir` / `fakeHome` / 隔离 Git 仓库 `demo-repo` + 假 CLI `midflight-steer` 运行态与 `happy-tools` 完成态两阶段场景，与用户仓库完全隔离）
  - 隔离测试文件：`docs/架构设计/多工作树并行审阅与块级回滚验证规范.md`
  - 原始探针数据：[probe-1c.json](probe-1c.json)

---

## 二、页面一：`/?ui-preview=1`（原语预览页实机核验）

> 注意：本节仅证明 Step 1 独立原语与样式表在真实浏览器中的行为，不代表主应用业务页面已接入这些原语。

| 检查项 | 实机操作与观察结果 | 证据 | 结论 |
| --- | --- | --- | --- |
| 明暗双主题（`1440×900`）溢出菜单、可达性、对比度与焦点抽检 | Dark 与 Light 双主题下点击「更多」→ `停止` 不被遮挡（`stopNotOccluded: true`）；鼠标点 A4、再点 A3；键盘 `Enter` 打开 → `ArrowDown` → `Enter` 激活 A4，读数均为 `A1:0 · A2:0 · A3:1 · A4:2 · 主操作:0 · 溢出报告:2 (a3,a4)`（无双触发）；`ArrowDown` 打开后 `Escape` 焦点精确归还至「更多」触发器（`focusReturnedToMore: true`）。同页实机对比度与焦点抽检：Dark（Canvas Muted `5.51`、Sidebar Secondary `9.9467`、顶栏 `:focus-visible` 轮廓 `6.4011`），Light（Canvas Muted `4.8875`、Sidebar Secondary `8.431`、顶栏 `:focus-visible` 轮廓 `5.1332`）。 | [probe-1c.json](probe-1c.json)、1B-2 双主题截图 | 通过 |
| `1023×900` 窄窗 | 页面零水平溢出（`docScrollWidth: 1023 === innerWidth: 1023`）；点击「更多」菜单完全位于视口内（`menuInViewport: true`），`停止` 位于视口内（`stopInViewport: true`），点击 A4 计数 `A4:1`。 | [preview-narrow-1023-dark.png](preview-narrow-1023-dark.png) | 通过 |
| `200%` 缩放（`720×450` CSS 视口 @ `DPR=2`） | 等效 `1440×900` 桌面 200% 浏览器缩放。页面零水平溢出，五动作输入区完整可见，点击「更多」浮层位于视口内（`menuInViewport: true`），`停止` 可见且 A4 可点击（`A4:1`）。 | [preview-zoom-200-dark.png](preview-zoom-200-dark.png) | 通过 |
| 长中文标题与长路径省略 | `EllipsisText` 在 `236px` 侧栏宽度内保留完整 `title` 属性（长中文标题与 `packages/web/src/client/components/workbench/DiffReviewPane.tsx`），中段省略保留文件名后缀 `/DiffReviewPane.tsx` 不截断。 | [probe-1c.json](probe-1c.json) | 通过 |
| 嵌套浮层 `Tab` / `Shift+Tab` / 单次 `Esc` 退一层 / 焦点归还 | ① `Popover`：`#ks-open-popover` → `Tab` 进 `取消` → `Tab` 进 `确认恢复` → `Shift+Tab` 回 `取消` → `Shift+Tab` 回 `#ks-open-popover` → `Esc` 关闭并归还焦点至 `#ks-open-popover`。② `Modal`：初焦 `关闭弹窗` → `Tab` 循环 `取消` → `确认导入` → 回绕 `关闭弹窗`，`Shift+Tab` 反向回绕 `确认导入` → `Esc` 关闭并归还焦点至 `#ks-open-modal`。③ **双层 `Popover + CommandDialog`**：同时打开后第 1 次 `Esc` 仅关 `Popover`（`popover: false, command: true`），第 2 次 `Esc` 关 `CommandDialog`；**但实测焦点归还存在缺陷**：因 `Popover` 层级（`--z-floating: 70`）高于 `CommandDialog`（`--z-modal: 50`）且 `Popover.tsx:242` 无条件聚焦触发器，第 1 次 `Esc` 后焦点被拉回 `#ks-open-popover` 而脱离仍打开的 `CommandDialog`。④ **双层 `Drawer + CommandDialog`**：第 1 次 `Esc` 仅关顶焦 `CommandDialog` 且焦点回 `Drawer` 内（`activeInDrawer: true`），第 2 次 `Esc` 关 `Drawer`，**但实测焦点落回 `BODY`**（根因：`dialog-a11y.ts:118` 依赖数组含内联 `onClose`，父组件重渲染重跑 `useEffect` 覆盖了 `previouslyFocused`）。 | [probe-1c.json](probe-1c.json) | 逐层 Esc 通过；2 处混合焦点归还缺口已记入第四节 |
| 中文组字期间 `Enter` 防误提交（Blink 原生 CDP IME 管线） | 使用 Chromium CDP `Input.imeSetComposition({ text: 'shenpi' })` 触发真实 Blink `compositionstart` / `compositionupdate`；期间连续发送 `Process (keyCode=229, isComposing=true)` 与 `Enter (keyCode=13, isComposing=true)`，`CommandDialog` 均保持打开未误执行命令；随后 `Input.insertText('批准')` 正常上屏（`value: "批准"`）。**透明声明**：此为 Chromium Blink 原生 IME 管线实测，不等价于真实 Windows 微软拼音桌面宿主交互（见第四节未测项）。 | [probe-1c.json](probe-1c.json) | 通过（CDP 管线） |
| 键盘分栏与减少动效 | 聚焦 `.ui-resizable-split`：`260` → `ArrowRight` `276` → `Shift+ArrowRight` `324` → `ArrowLeft` `308` → `Enter` 复位 `260`（实际侧栏 DOM 宽 `260px`）。`emulateMedia({ reducedMotion: 'reduce' })` 下 `.mark--run` `animationName: "none"`、`btnTransitionDuration: "1e-05s"`。 | [probe-1c.json](probe-1c.json) | 通过 |
| 首字、`发送→停止`、`9→10`、`59s→1m` 几何稳定性 | Dark 与 Light 双主题一致：① 空输入 → 键入首字 `'测'`：`#ks-composer-cta` 宽 `72px → 72px`（`Δ0px`），底栏高 `28px → 28px`（`Δ0px`）；② 点击 `发送 → 停止`：宽 `72px → 72px`（`Δ0px`），高 `28px → 28px`（`Δ0px`）；③ `ExecutionSpine` 指标 `fontVariantNumeric: "tabular-nums"`，`0–9` 全部数字等宽（`8.09px`），在预览 DOM 切换 `59s / 9 次工具调用` → `1m 00s / 10 次工具调用` 时整行高度 `28.1px → 28.1px`（`Δ0px`），不换行不跳位。 | [probe-1c.json](probe-1c.json) | 通过 |

---

## 三、页面二：`/`（主业务应用兼容核验，同隔离环境）

> 注意：主应用当前仍使用 Step 2 前的旧业务组件（`Topbar`、`LeftSidebar`、`UnifiedComposer`、`CenterEditorialStream`），尚未接入 `ComposerShell` / `ExecutionSpine`。本节仅验证 Step 1 Token/原语变更未破坏主应用兼容性，并记录既有业务层现象供 Step 2 接手。

| 检查项 | 实机操作与观察结果 | 证据 | 结论 |
| --- | --- | --- | --- |
| 空会话（暗色 & 亮色 `1440×900`） | 隔离 Daemon 鉴权加载 `demo-repo` 并通过正确存储键 `color-scheme` 与 `data-theme` 实拍暗色（`bodyBg: rgb(11, 12, 14)`、占位符 `rgba(255, 255, 255, 0.51)`）与亮色（`bodyBg: rgb(250, 250, 251)`、占位符 `rgba(15, 17, 21, 0.6)`）空会话，两图哈希互异、零报错，占位符与侧栏行均继承 1B-2 新对比度。 | [main-empty-dark.png](main-empty-dark.png)、[main-empty-light.png](main-empty-light.png) | 兼容通过 |
| `1023×900` 窄窗 & `200%` 缩放（`720×450 @ DPR=2`） | `1023px` 左栏正常收起，零水平溢出（`noHorizOverflow: true`），输入框完整可见可用；`200%` 缩放零报错、零水平溢出（`noHorizOverflow: true`，首屏未自动选会话故停在工作区引导态）。 | [main-narrow-1023-dark.png](main-narrow-1023-dark.png)、[probe-1c.json](probe-1c.json) | 兼容通过 |
| 命令面板（`Ctrl+K` / `Esc`） | 正常唤起并渲染 14 项动作/线程/角色，继承 Step 1 无框快捷键（`kbdBoxCount: 0`）与 1B-2 内缩焦点环，`Esc` 正常关闭。 | [main-command-dark.png](main-command-dark.png) | 兼容通过 |
| 中文组字防误提交（CDP IME 管线） | 对主应用 `UnifiedComposer` `textarea` 发送 `Input.imeSetComposition('ceshi')` + `Process(229)/Enter`，未触发误提交（`userTurnCount === 0`）。 | [probe-1c.json](probe-1c.json) | 兼容通过 |
| 真实运行中页面（`midflight-steer`）与停止控制 | 发起会话进入真实流式运行态：左栏显示运行态标记及 `1 运行中`，正文流呈现 `生成中 claude-code` + `思考中 · 0s` + 流式输出 `Initial claude progress before steer.`，底栏 `.composer-footer` 高 `44px`、按钮切为 `停止`（`68px`）；键入草稿时观测到旧业务 `UnifiedComposer` 动态插入 `68px` `排队` 按钮（归属 2B-1 治理）；点击 `停止` 成功中止并恢复 `发送` 按钮。 | [main-running-dark.png](main-running-dark.png)、[probe-1c.json](probe-1c.json) | 兼容通过（已录旧底栏行为） |
| 完成态工具调用与中文文件路径回复（`happy-tools`） | 切换 `happy-tools` 发送含长中文路径 `docs/架构设计/多工作树并行审阅与块级回滚验证规范.md` 的指令，完成工具读取（`已读取 1 个文件`）并落盘 Markdown 回复、中文路径芯片与 TS 代码块注释（`hasChineseFileChip: true`, `hasCodeComment: true`, `sendButtonRestored: true`），与运行中截图完全区分，零报错。 | [main-completed-dark.png](main-completed-dark.png)、[probe-1c.json](probe-1c.json) | 兼容通过 |

---

## 四、遗留问题、业务既有现象与未测项归属

1. **混合双层浮层焦点归还缺陷（本步只读禁改源码，提请 Codex 审核定夺归属）**：
   - **`dialog-a11y.ts:118` 依赖数组含 `onClose`**：当 `Drawer`（或 `Modal`）打开期间，若父组件因弹出 `CommandDialog` 重渲染并传入新的内联 `onClose` 回调，`useDialogAccessibility` 会重跑 `useEffect`，导致 `previouslyFocused` 被覆盖为抽屉内部节点；第 2 次 `Esc` 关闭抽屉后焦点落回 `BODY` 而非原触发器（需改用 `onCloseRef` 固定引用，避免 `onClose` 触发 effect 重置）。
   - **`Popover.tsx:242` 与 `CommandDialog.tsx:125` 混合叠放顺序与焦点归还**：当 `Popover` 先开、再按 `Ctrl+K` 打开 `CommandDialog` 时，因 `Popover` 固定处于 `--z-floating: 70` 高于 `CommandDialog` 的 `--z-modal: 50`，第 1 次 `Esc` 优先关闭 `Popover` 并强制聚焦 `#ks-open-popover`，使焦点脱离仍打开的 `CommandDialog`（按契约 3.7 需“以实际打开顺序处理 Esc”且焦点保持在仍打开的顶层弹层内，归属 **2A-1** 统一弹层栈或前置共享层小修）。
2. **真实桌面 OS 级中文输入法（Windows 微软拼音 / macOS 拼音）手工交互未测**：本步通过 Chromium CDP `Input.imeSetComposition` 实测了 Blink 原生组字管线（真实 `compositionstart` / `isComposing=true` / `keyCode=229`），但无头 Chromium 无法驱动系统级 OS 候选窗；建议在后续人工或桌面端验收（Step 2B-1 / Step 3）中以真实输入法抽检一次。
3. **主应用业务层既有设计缺陷（归属 Step 2，不属 Step 1 阻塞）**：
   - 双顶栏（`Topbar` + `#center-header`）、左栏常驻「收件箱 / 记忆与规则」及页脚重复「设置 / 引擎可用」入口：归属 **2A-1 / 2B-3 / 2C-2**。
   - 业务输入框 `UnifiedComposer` 尚未接入 `ComposerShell`，本次在 `midflight-steer` 运行态实测证实：键入草稿会动态插入 `68px` 的 `排队` 按钮导致底栏位移（`[Main Planner, 停止]` → `[Main Planner, 排队, 停止]`）；真实跨 60 秒运行秒表跳变将在接入真实运行流后验证：归属 **2B-1 / 2B-2**。
   - 用户消息仍为右对齐深色气泡框、消息底栏重复印出 `claude-code · claude-sonnet-4-5`：归属 **2B-2**。
4. **预览页 `ExecutionSpine` 跨位（`9→10`、`59s→1m`）**：已在真实 Chromium 中验证 `tabular-nums` 等宽数字与原语行高 `Δ0px`，但 `KitchenSinkPreview` 的 `ExecutionSpine` 计时为静态传参而非 60 秒实时定时器，真实长时运行秒表跨位将在 **2B-2** 接入真实运行流后复验。

GATE: PASS
PROOF: probe-1c.json
PROOF: preview-narrow-1023-dark.png
PROOF: preview-zoom-200-dark.png
PROOF: main-empty-dark.png
PROOF: main-empty-light.png
PROOF: main-narrow-1023-dark.png
PROOF: main-command-dark.png
PROOF: main-running-dark.png
PROOF: main-completed-dark.png
