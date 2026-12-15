# Step 1F 独立子任务报告 · A-01 / A-02 共享浮层与弹层焦点修复

**归属**：Batch A / 父任务 `1B-2` 的 `1F` 共享层独立范围（`REVIEW.md` 第二轮 `SCOPE A 1F A-01 A-02`）
**结论**：四个共享实现文件全部修复并经自动化（260/260）与真实 Chromium 浏览器（7/7 场景、0 错误）实测通过。未改动 `step1-primitives.test.tsx` 原文，未触碰业务组件、`Modal.tsx`、`Drawer.tsx` 或检查脚本。

---

## 一、旧入口、新机制与调用参数

| 项目 | 改造前（旧机制 / 缺陷根因） | 改造后（新机制） |
| --- | --- | --- |
| 活动层调度 | `dialog-a11y.ts` 仅按静态 DOM 顺序 `querySelectorAll('[aria-modal="true"]')` 取末项，且见到任意 `[data-floating-overlay="true"]` 即放弃 `Escape`；`CommandDialog.tsx`、`Popover.tsx`、`PillSelect.tsx` 各自仅查静态 DOM，导致后开 `CommandDialog` 被早开 `Popover`/`PillSelect` 抢占 `Escape` 并把焦点拉到面板外（A-01）。 | 在 `dialog-a11y.ts` 引入按 **所属 `Document`（`WeakMap<Document, OverlayLayerRecord[]>`）与实际打开次序** 维护的共享叠层注册器 `registerOverlayLayer(doc, { kind, getRootElement, getStackElement, baseZIndex })`，返回 `{ id, document, isTopmost(), dispose() }`；关闭、卸载及 React StrictMode 双清理后自动移除并重算剩余层叠放顺序。 |
| 回调与开关生命周期 | `useDialogAccessibility(open, containerRef, onClose)` 将 `onClose` 放入 `useEffect` 依赖数组，父级重渲染传入新内联 `onClose` 时反复触发清理与重新聚焦，破坏 `previouslyFocused` 并重置焦点到首控件（A-02）。 | `useDialogAccessibility` 用 `onCloseRef` 持有最新 `onClose`，`useEffect` 依赖收窄为 `[open, containerRef]`；`Popover.tsx` 与 `PillSelect.tsx` 将层注册与 `keydown`/`mousedown` 隔离在独立 `[open]` effect 中，避免 `updatePosition` 变动打乱打开顺序。 |
| 键盘与指针隔离 | `CommandDialog` 面板外按 `ArrowDown`/`Enter` 仍导航并执行 `onSelectItem`；`Tab` 未 `stopPropagation` 导致穿透至 DOM 靠后的 `Drawer`；`Popover`/`PillSelect` 外部 `mousedown` 不识别后开的 `CommandDialog` 导致点击顶层输入区误关底层浮层。 | 仅 `layer.isTopmost()` 的活动层处理 `Escape`/`Tab`/`mousedown`；`CommandDialog` 对 `ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter` 增加 `activeElement` 位于面板内且无 `ctrl/meta/alt` 修饰键校验；`Tab`/`Escape` 补齐 `stopPropagation` 与 `stopImmediatePropagation`；不拦截 `Ctrl+K` 等全局快捷键。 |
| 视觉叠放与焦点归还 | 静态 `z-index` 在 `Drawer(60) -> Modal(50)` 等组合下视觉与键盘顺序倒挂；触发器失效时缺乏安全兜底。 | `syncLayerZIndices` 保留首层 CSS token 基准并在后开层自然层级低于下层时动态递增内联 `z-index`，退出时原样恢复；`restoreFocusAfterOverlayClose` 仅在焦点丢失或位于关闭层内时归还至仍有效（`isElementFocusable`）的原控件，原控件失效则回退至下一顶层活动层。 |

---

## 二、改动文件（严格限定在 1F + 允许测试文件范围内）

1. `packages/web/src/client/components/ui/dialog-a11y.ts` — 新增按文档与打开顺序管理的共享叠层栈、动态 `z-index` 同步、`isElementFocusable` 与 `restoreFocusAfterOverlayClose`、`onCloseRef` 解耦。
2. `packages/web/src/client/components/ui/CommandDialog.tsx` — 接入共享叠层栈（`kind: 'command'`, `baseZIndex: 80`），移除盲目向 `[data-floating-overlay="true"]` 退让，补齐 `Tab`/`Escape` 传播隔离、面板外键盘守卫与非顶层 backdrop `mousedown` 守卫。
3. `packages/web/src/client/components/ui/Popover.tsx` — 接入共享叠层栈（`kind: 'popover'`, `baseZIndex: 70`），`mousedown` 与 `keydown` 均受 `layer.isTopmost()` 保护，且与 `updatePosition` effect 分离。
4. `packages/web/src/client/components/ui/PillSelect.tsx` — 接入共享叠层栈（`kind: 'select'`, `baseZIndex: 70`），`mousedown`、全局 `Escape` 及展开态触发器键盘导航均受 `layer.isTopmost()` 保护。
5. `packages/web/src/step1-overlay-focus.test.tsx`（新增独立测试文件，保留 `packages/web/src/step1-primitives.test.tsx` 原文一字未改）— 补充 React StrictMode 双副作用、动态 `z-index`（`Drawer -> Modal`）、三层叠加（`Drawer -> Popover -> CommandDialog`）、全套面板外导航键、全局快捷键不被吞以及失效触发器焦点回退 4 项回归用例。

---

## 三、验证命令与结果（自动化 vs 实机分开记录）

### 3.1 自动化测试（Node / happy-dom）

1. `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run clean` → **PASS (exit 0)**
2. `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **PASS (exit 0)**
3. `node --test packages/web/dist/step1-primitives.test.js`（原有 19 项原语与 A-01/A-02 用例，原文未改动）→ **19/19 PASS, 0 Fail, 0 Skipped**（此前 11 Pass / 8 Fail，现全部转绿）
4. `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **67 Suites, 260 Tests: 260 Pass, 0 Fail, 0 Skipped, 0 Cancelled**

### 3.2 真实浏览器实测（Chromium 147.0.7727.15，Playwright，本地静态构建 `/?ui-preview=1`）

运行命令：`node .scratch/probe-1f.mjs`，完整轨迹落盘于 [focus-trace.json](focus-trace.json)，结果 **7/7 场景全部通过，0 `pageerror` / 0 `console.error`**。

| 场景 | 输入方式（原生 vs 模拟明确区分） | 关键实测结果 | 证据 |
| --- | --- | --- | --- |
| A-01 `Popover -> Ctrl+K -> 顶层内按下鼠标 -> Esc #1 -> Esc #2` + 独立原生 `Enter` 验证 | 全程原生点击/指针/按键（`Control+k`、`mouse.down/up`、`Escape`、`Enter`） | `CommandDialog`（`z=80`）位于 `Popover`（`z=70`）上方；顶层输入框点击后 `popoverCount=1` 未误关；`Esc #1` 仅关命令面板且焦点回 `#ks-open-popover`；`Esc #2` 关 `Popover` 并保持焦点在 `#ks-open-popover`。独立验证在 `Esc #1` 后对已获焦按钮 `#ks-open-popover` 按原生 `Enter`：仅触发按钮正常切换，**`cmd:approve-plan` 误触次数 = 0**。 | [focus-popover-command-dark.png](focus-popover-command-dark.png), [focus-trace.json](focus-trace.json) |
| A-01 `ComposerShell`「更多」`-> Ctrl+K -> 顶层内点击 -> Esc #1 -> Esc #2` + A4 回归 | 全程原生点击/按键 | 顶层点击后溢出菜单仍打开；`Esc #1` 关命令面板并返回焦点至「更多输入区操作」；`Esc #2` 关溢出菜单并返回焦点；A4 点击 1 次读数为 `A4:1`，`cmd:approve-plan` 误触 = 0。 | [focus-trace.json](focus-trace.json) |
| A-01 `PillSelect -> Ctrl+K -> 顶层内点击 -> Esc #1 -> Esc #2` | 全程原生按键/点击 | 顶层点击后下拉菜单未误关；`Esc #1` 关命令面板并返回焦点至模型选择器；`Esc #2` 关下拉菜单并保持焦点。 | [focus-trace.json](focus-trace.json) |
| A-01 面板外键盘守卫（命令面板打开但焦点在面板外） | 模拟焦点移出（`#ks-open-popover.focus()`）+ 原生 `ArrowDown`/`End`/`Home` + 模拟 `keydown(Enter)` | `aria-activedescendant` 未变动（仍为 `cmd-palette-item-0`），模拟 `Enter` 的 `defaultPrevented=false`，`cmd:approve-plan` 误触 = 0。 | [focus-trace.json](focus-trace.json) |
| A-02 `Drawer`（Dark）非首项 `-> Ctrl+K -> Tab/Shift+Tab -> 父级重渲染(ArrowDown) -> Esc #1 -> Esc #2` | 原生点击/按键（非首项通过程序定位） | `CommandDialog(z=80)` 覆盖 `Drawer(z=60)`；`Tab`/`Shift+Tab` 锁定在 `#cmd-palette-input`；`ArrowDown` 触发父级状态重渲染后焦点仍锁定；`Esc #1` 回原非首项按钮；`Esc #2` 回 `#ks-open-drawer`（非 `BODY`）。 | [focus-drawer-command-dark.png](focus-drawer-command-dark.png), [focus-trace.json](focus-trace.json) |
| A-02 `Modal`（Light）非首项 `-> Ctrl+K -> Tab/Shift+Tab -> 父级重渲染(ArrowDown) -> Esc #1 -> Esc #2` | 原生点击/按键（非首项通过程序定位） | `CommandDialog(z=80)` 覆盖 `Modal(z=50)`；`Tab`/`Shift+Tab` 与父级重渲染均不丢失焦点；`Esc #1` 回原非首项按钮；`Esc #2` 回 `#ks-open-modal`（非 `BODY`）。 | [focus-modal-command-light.png](focus-modal-command-light.png), [focus-trace.json](focus-trace.json) |
| IME 组字守卫 | **模拟事件**（`KeyboardEvent({ key: 'k', ctrlKey: true, isComposing: true })`） | 组字中按 `Ctrl+K` 不打开命令面板。 | [focus-trace.json](focus-trace.json) |

---

## 四、未测项与边界说明

- **操作系统原生中文输入法（Windows IME 候选窗）**：本轮仅以模拟 `isComposing: true` 键盘事件验证，未在宿主操作系统真实中文输入法候选态下手动按键。
- **主应用 `/` 实机全链路、窄窗与 200% 缩放复验**：留待 `1B-2` 父任务及 `1C` 独立复验阶段按顺序执行。
- **未修改 `Modal.tsx` / `Drawer.tsx`**：遵循 1F 四文件边界；两组件通过 `useDialogAccessibility` 复用 `dialog-a11y.ts` 的叠层栈与动态 `z-index`。

---

GATE: PASS
PROOF: focus-popover-command-dark.png
PROOF: focus-drawer-command-dark.png
PROOF: focus-modal-command-light.png
PROOF: focus-trace.json
