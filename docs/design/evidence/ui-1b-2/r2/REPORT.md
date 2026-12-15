# Step 1B-2 返工报告（R2）· 焦点与叠层缺陷复现、宿主排查与共享层范围阻塞

**状态**：`BLOCKED`（按 `REVIEW.md` A-01 / A-02 返工边界停止推进，未写 `GATE: PASS`，提请 Codex 核定共享层焦点修正独立范围）

- **上轮报告归档**：[r1/REPORT.md](r1/REPORT.md)（首轮对比度与焦点实机测量表及 12 张截图全部原样保留，未覆盖；Codex 已于 `REVIEW.md` A 批第一轮复算确认暗/亮 60 项文字与 11 项焦点对比度通过）。
- **本轮完整失败测试日志**：[rework-r2-failing-tests.txt](rework-r2-failing-tests.txt)（8 项真实失败用例，全部在 `packages/web/src/step1-primitives.test.tsx`；注：`STATE.json` 首次登记阻塞摘要时尚为 6 项，本轮复核拆分了原先被短路的 `PillSelect` 用例并补齐了 `Popover` 顶层点击穿透与正向控制用例，现为 10 项回归用例中 2 项通过、8 项确定性失败）。

---

## 一、本轮在 1B-2 允许范围内的实际改动

严格限定在 `scripts/ui-flow.mjs` 的 `1B-2` 允许清单内（已用 `allowed('1B-2', path)` 逐一核验全部为 `true`），**未修改** `dialog-a11y.ts`、`CommandDialog.tsx`、`Popover.tsx`、`PillSelect.tsx`、`Modal.tsx`、`Drawer.tsx` 或检查脚本。

| 文件 | 改动内容 | 归属校验 |
| --- | --- | --- |
| [tokens.css](../../../../packages/web/src/client/styles/tokens.css) | 新增 `--z-command: 80;`（位于 `--z-floating: 70;` 之上），修正静态基准层级倒挂（原先 `.ui-command-backdrop` 复用 `--z-modal: 50`，在真实浏览器中被 `--z-drawer: 60` 与 `--z-floating: 70` 遮挡）。 | `1B-2` 允许 |
| [primitives.css](../../../../packages/web/src/client/styles/primitives.css) | 将 `.ui-command-backdrop, .palette-overlay` 的 `z-index` 从 `var(--z-modal)` 调整为 `var(--z-command)`（`main.tsx` 在 `workbench.css` 之后引入 `primitives.css`，确保命令面板视觉层高于 Modal/Drawer/Popover）。 | `1B-2` 允许 |
| [KitchenSinkPreview.tsx](../../../../packages/web/src/client/components/ui/KitchenSinkPreview.tsx) | ① 以 `useCallback` 稳定 `closeCommand`、`closeModal`、`closeDrawer`、`selectCommand` 回调，避免预览宿主重渲染触发不必要的清理；② 为全局 `Ctrl+K / Cmd+K` 监听补齐 `isComposing \|\| keyCode === 229` 中文组字守卫；③ 将 `<CommandDialog>` 置于 `<Modal>`、`<Drawer>` 之后对齐 DOM 顺序；④ 为抽屉内两条 `ExecutionSpine` 补充真实 `onToggle` 交互，使抽屉具备非首个可聚焦控件供 A-02 复验。未删入口、未禁快捷键、未加定时抢焦或预览特判。 | `1B-2` 允许 |
| [step1-primitives.test.tsx](../../../../packages/web/src/step1-primitives.test.tsx) | 新增 `REVIEW A-01 / A-02 Overlay Focus & Layering Regressions (Host vs Shared Primitives)` 10 项测试，**分开**验证预览宿主（`KitchenSinkPreview`）与独立共享原语（`Popover` / `PillSelect` / `CommandDialog` / `Drawer` / `Modal`），覆盖 A-01 / A-02 复验步骤、视觉 `z-index` 阶梯、IME 组字守卫、顶层 `mousedown` 隔离与正向嵌套 `Drawer -> Popover` 双 `Esc` 守卫。 | `1B-2` 允许（测试文件） |

---

## 二、复现与验证结果（宿主 vs 共享原语分开验证）

实跑命令与结果：
1. `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **PASS (exit 0)**
2. `node --test packages/web/dist/step1-primitives.test.js` → **19 Tests: 11 Pass / 8 Fail**（原有 9 项全过；新增 10 项中 2 项通过、8 项确定性失败，完整输出见 [rework-r2-failing-tests.txt](rework-r2-failing-tests.txt)）
3. `packages/web/dist/*.test.js`（除 `step1-primitives.test.js` 外全部 63 套）→ **237/237 Pass, 0 Fail, 0 Skipped**
4. `node --test scripts/ui-flow.test.mjs` → **3/3 Pass**
5. `git diff --check` → **PASS (exit 0)**

### 新增 10 项回归用例结果明细

| 用例 | 归属 | 当前实测结果 | 实测失败信息与根因 |
| --- | --- | --- | --- |
| `[A-01 Host]` `KitchenSinkPreview`: `Popover -> Ctrl+K -> Esc #1 -> Enter -> Esc #2` | 宿主 + 共享层 | **FAIL** | `First Escape must close the last-opened CommandDialog (activeElement=BUTTON#ks-open-popover)`。`CommandDialog.tsx:125` 见任意 `[data-floating-overlay="true"]` 即放弃 `Escape`，`Popover.tsx:235-242` 关闭旧浮层并强行聚焦 `#ks-open-popover`，使焦点脱离仍打开的命令面板。 |
| `[A-01 Host Internal Overlay]` `KitchenSinkPreview`: `ComposerShell` 溢出菜单（更多）`-> Ctrl+K -> Esc #1 -> Enter -> Esc #2` | 宿主不可控内部浮层 | **FAIL** | `First Escape must close CommandDialog even when ComposerShell internal Popover is open (activeElement=BUTTON[aria-label="更多输入区操作"])`。证明即便宿主在 `Ctrl+K` 时手动收起自身 `popoverOpen`，也无法控制 `ComposerShell` / `PillSelect` 内部自管浮层，必须在共享层按打开顺序调度。 |
| `[A-01 Shared Primitives — Popover + CommandDialog]` 独立 `Popover` + `CommandDialog`（程序化/快捷键打开） | 共享原语 | **FAIL** | `Shared CommandDialog must close on first Escape when opened after Popover (activeElement=BUTTON#shared-pop-trigger)`。`Popover.tsx:235-242` 在捕获阶段拦截 `Escape` 并强行聚焦触发器，无视后打开的 `[aria-modal="true"]`。 |
| `[A-01 Shared Primitives — PillSelect + CommandDialog]` 独立 `PillSelect` + `CommandDialog`（独立用例，不被 `Popover` 短路） | 共享原语 | **FAIL** | `Shared CommandDialog must close on first Escape when opened after PillSelect (activeElement=BUTTON[aria-label="共享选择器: 选项 A"])`。独立实证 `PillSelect.tsx:212-227` 存在与 `Popover.tsx` 同构的 `Escape` 抢占与夺焦缺陷。 |
| `[A-01 Shared Primitives — Pointer Down Inside CommandDialog]` 在后开的 `CommandDialog` 内点击（`mousedown`） | 共享原语 | **FAIL** | `Mousedown inside newer top-layer CommandDialog must NOT dismiss underlying Popover (actual: false, expected: true)`。`Popover.tsx:170-191`（以及 `PillSelect.tsx:201-210`）的外部点击判断仅豁免 `[data-floating-overlay="true"]`，未识别后打开的 `[aria-modal="true"]` 顶层弹层。 |
| `[A-01 Shared Primitives — Off-Panel Keyboard Guard]` 焦点位于 `CommandDialog` 外部时按 `ArrowDown` 与 `Enter` | 共享原语 | **FAIL** | `actual: { misfiredNav: ['c-next'], misfiredCommands: ['c-approve'] }, expected: { misfiredNav: [], misfiredCommands: [] }`。`CommandDialog.tsx:144-189` 在 `window` 捕获阶段响应方向键与 `Enter` 时未校验焦点位于面板内或本层为顶层活动层。 |
| `[A-02 Host]` `KitchenSinkPreview`: `Drawer` & `Modal` 非首个控件 + IME 守卫 + `z-index` 阶梯 + `Ctrl+K -> Tab/Shift+Tab -> 父级重渲染 -> Esc #1 -> Esc #2` | 宿主 + 样式基准 | **PASS** | 宿主稳定回调、IME 守卫、DOM 顺序及 `--z-command (80) > --z-floating (70) > --z-drawer (60) > --z-modal (50)` 基准修正后，预览页自身双层 `Drawer/Modal + CommandDialog` 路径通过；但以下独立共享原语用例证明缺陷根因仍在共享层。 |
| `[A-02 Shared Primitives]` 独立 `Drawer` & `Modal`（常见内联 `onClose`）+ 父级重渲染 + DOM 靠前的 `CommandDialog` | 共享原语 | **FAIL** | `drawer inline onClose re-render must NOT yank focus away from non-first inner control (actual: BUTTON[aria-label="关闭抽屉"], expected: BUTTON#shared-inner-second)`。`dialog-a11y.ts:118` 将 `onClose` 放入 `useEffect` 依赖数组，父级重渲染重跑清理与聚焦，覆盖 `previouslyFocused` 并重置焦点到首个控件。 |
| `[A-02 Shared Primitives — Stable Callbacks]` 即使 `onClose` 已用 `useCallback` 稳定，DOM 靠前的 `CommandDialog` 叠加在 `Drawer` 上时 `Tab` 穿透 | 共享原语 | **FAIL** | `Tab in CommandDialog must not penetrate to DOM-later Drawer even when onClose is memoized (actual: BUTTON[aria-label="关闭抽屉"], expected: INPUT#cmd-palette-input)`。`CommandDialog.tsx:133-137` 处理 `Tab` 未调用 `event.stopPropagation()`，且 `dialog-a11y.ts:55-59` 仅凭静态 DOM 顺序（`querySelectorAll('[aria-modal="true"]')`）判定顶层而非实际打开顺序。 |
| `[A-02 Shared Primitives — Inner Popover Inside Drawer]` 正向对照：`Drawer` 内部打开后置 `Popover` 的双 `Esc` 顺序 | 共享原语正向守卫 | **PASS** | 确认在“先开 `Drawer`、再开内部 `Popover`”的逆向组合下，第一次 `Esc` 仅关闭内部 `Popover` 并回到内部触发器，第二次 `Esc` 才关闭 `Drawer`；防止后续共享层改造误伤弹层内浮层。 |

---

## 三、阻塞结论与最小所需共享文件清单

上述 8 项独立实证的失败用例证明：**仅靠 `1B-2` 允许清单（`tokens.css`、`primitives.css`、`KitchenSinkPreview.tsx`、测试文件）无法从根因修复 `REVIEW.md` A-01 与 A-02**，且强行在预览宿主内做特判违反 `REVIEW.md`「必须分开验证宿主和共享原语，不能只用预览特判」的返工边界。

### 最小所需共享实现文件（均在当前 `1B-2` 允许范围之外）

1. `packages/web/src/client/components/ui/dialog-a11y.ts`
   - 用 `onCloseRef` 持有 `onClose` 回调，将 `onClose` 移出 `useEffect` 依赖数组，避免父级重渲染重置焦点与破坏 `previouslyFocused`（同时惠及 `Drawer`、`Modal`、`DropDeliveryDialog`、`MergeReceiptDialog`）。
   - 建立按**实际打开顺序**维护的共享浮层/弹层栈（而非静态 DOM 顺序 `querySelectorAll`），统一顶层判定、焦点守卫与动态叠放 `z-index` 分配（解决 `Drawer` 先开再开 `Modal` 等任意顺序视觉倒挂），并移除 L62 盲目向任意 `[data-floating-overlay="true"]` 让出 `Escape` 的逻辑。
2. `packages/web/src/client/components/ui/CommandDialog.tsx`
   - 接入同一共享弹层栈，按打开顺序处理 `Escape`（移除 L125 盲目向早开 `[data-floating-overlay="true"]` 退让）。
   - `Tab` / `Shift+Tab` 补齐 `event.stopPropagation()` 防止穿透至底层 `Drawer`/`Modal`。
   - `ArrowDown` / `ArrowUp` / `Home` / `End` / `Enter` 仅在本层为顶层活动层且焦点位于面板内（或可安全接收键盘）时响应，彻底杜绝焦点在面板外时误改 `activeItemId` 或误触发 `onSelectItem`。
3. `packages/web/src/client/components/ui/Popover.tsx`
   - 接入同一共享浮层栈：仅在自身为全局顶层时响应 `Escape` 并归还焦点至触发器；在 `handlePointerDown`（L170-191）中豁免叠在自身之上的更高层弹层/浮层，避免点击顶层 `CommandDialog` 时误关底层 `Popover`。
4. `packages/web/src/client/components/ui/PillSelect.tsx`
   - 与 `Popover.tsx` 同步接入同一共享浮层栈：仅在自身为全局顶层时响应 `Escape`（L212-227）并归还焦点至触发器；在 `onOutsidePointer`（L201-210）中豁免叠在自身之上的更高层弹层/浮层。

（注：`tokens.css`、`primitives.css`、`KitchenSinkPreview.tsx`、`step1-primitives.test.tsx` 已在 `1B-2` 范围内；`Modal.tsx` 与 `Drawer.tsx` 通过 `useDialogAccessibility` 复用 `dialog-a11y.ts`，若共享栈直接在 `dialogRef.current.parentElement` 维护动态 `z-index` 则无需改动 `Modal.tsx` / `Drawer.tsx`，除非审核要求将两者改为 `createPortal` 隔离父级 CSS stacking context。）

---

## 四、未测项（因阻塞暂停）

- 真实浏览器（Chromium）下的 A-01 / A-02 修复后双层键盘回归、视觉叠放实拍与 `1C` 复验：待 Codex 批准共享层修复范围并完成修复后再执行。
- `2A-0`（A-03 / A-04）草图返工：按协议不越序推进或跳过阻塞项，待 `1B-2` 解除阻塞并完成 `1C` 后按序执行。
