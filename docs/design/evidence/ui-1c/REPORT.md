# Step 1C 交付报告（R2 复验完成）· Step 1 实机补验汇总

**结论**：在零源码改动、零测试改动、零旧证据覆盖的前提下，于隔离 Wave2 Daemon 环境（独立临时 `stateDir` / 隔离 Git 仓库 `demo-repo-r2`）对 `/?ui-preview=1` 与 `/` 分开完成 R2 全量实机复验。两页均 **零 `pageerror`、零 `console.error`**；`REVIEW.md` **A-01** 与 **A-02** 全部真实键盘过程、叠层焦点归还与零误触发回调全部通过，同时完整保留单浮层、嵌套选择器、A4 回归、窄窗、等效 200% 缩放、键盘分栏、降动效及主应用运行/完成态兼容性验证。

- **上轮报告归档**：[r1/REPORT.md](r1/REPORT.md)（首轮探针 [probe-1c.json](probe-1c.json) 与 8 张 R1 截图全部保留未覆盖）
- **本轮完整探针数据**：[probe-1c-r2.json](probe-1c-r2.json)

---

## 一、版本指纹、自动化复用与实机环境

- **Git HEAD**：`10f4f32`（`1C` 阶段源码改动 **0 个文件**）
- **源码 SHA-256 前 12 位（与 `1F` + `1B-2` 交付完全一致）**：
  - `dialog-a11y.ts`: `1DFD581BECB8` · `CommandDialog.tsx`: `C75DC3022648` · `Popover.tsx`: `3FD8071FB976` · `PillSelect.tsx`: `DAD367D6B451`
  - `ComposerShell.tsx`: `DA0316E44595` · `tokens.css`: `494BB40849AB` · `primitives.css`: `D4B2DC9CEDE0` · `KitchenSinkPreview.tsx`: `FEEC3E3EBF89`
  - `step1-primitives.test.tsx`: `7A8D3C68824A` · `step1-overlay-focus.test.tsx`: `7DD9B7CA9635`
- **复用自动化结果（`1B-2` pass 实跑，此后源码零变更）**：
  - `pnpm --filter @agent-delegate/web run typecheck` → **exit 0**
  - `pnpm --filter @agent-delegate/web test` → **67 Suites / 260 Tests: 260 Pass, 0 Fail, 0 Skipped, 0 Cancelled**
- **实机环境**：Headless Chromium `159.0.8154.6`（Playwright）+ 隔离 `startWave2Daemon({ label: 'ui-1c-r2', seedAuth: true })` + 隔离测试文件 `docs/架构设计/多工作树并行审阅与块级回滚验证规范.md`（未触碰用户项目）。

---

## 二、页面一：`/?ui-preview=1`（原语预览页实机复验，不含主应用已接入声明）

| 检查项 | 实机按键/指针过程、焦点与回调结果 | 证据 | 结论 |
| --- | --- | --- | --- |
| **A-01 复验：Popover + CommandDialog** | 原生点击 `#ks-open-popover` → 原生 `Control+k`（`CommandDialog` `z=80` 覆于 `Popover` `z=70` 上方，焦点在 `#cmd-palette-input`）→ 鼠标点击 `#cmd-palette-input`（底层 `Popover` 保持 `popoverCount=1` 未误关）→ 原生 `Esc #1`（`CommandDialog` 关闭，`Popover` 仍打开，焦点归还 `#ks-open-popover`）→ 原生 `Esc #2`（`Popover` 关闭，焦点保持 `#ks-open-popover`）。另单独验证 `Esc #1` 后对 `#ks-open-popover` 按原生 `Enter`：仅正常激活按钮切换，`cmd:approve-plan` 误触次数 = **0**。 | [r2-preview-a01-popover-cmd-dark.png](r2-preview-a01-popover-cmd-dark.png)、[probe-1c-r2.json](probe-1c-r2.json) | **通过** |
| **A-01 复验：ComposerShell「更多」与 PillSelect + CommandDialog** | ① 打开「更多」溢出菜单 → `Control+k` → 点击 `#cmd-palette-input`（溢出菜单未误关）→ `Esc #1` 仅关命令面板、焦点回「更多输入区操作」→ `Esc #2` 关溢出菜单并保焦。② 模型 `PillSelect` `ArrowDown` 打开 → `Control+k` → 点击 `#cmd-palette-input`（下拉未误关）→ `Esc #1` 仅关命令面板、焦点回模型选择器 → `Esc #2` 关下拉并保焦。 | [probe-1c-r2.json](probe-1c-r2.json) | **通过** |
| **A-02 复验：Drawer & Modal 非首项 + 父级重渲染 + 双 Esc** | 分别打开 `Drawer`（`z=60`）与 `Modal`（`z=50`），聚焦末项非首个按钮 → 原生 `Control+k`（焦点移入 `#cmd-palette-input`，`z=80` 覆盖下层）→ 原生 `Tab` 与 `Shift+Tab` 均锁定 `#cmd-palette-input` 不穿透 → 原生 `ArrowDown` 触发父级重渲染（`aria-activedescendant` 切换 `item-0 -> item-1`，焦点保持 `#cmd-palette-input`）→ 原生 `Esc #1` 关命令面板并归还焦点至原非首个内部按钮 → 原生 `Esc #2` 关抽屉/弹窗并归还焦点至 `#ks-open-drawer` / `#ks-open-modal`（**均非 `BODY`**）。 | [r2-preview-a02-drawer-cmd-dark.png](r2-preview-a02-drawer-cmd-dark.png)、[probe-1c-r2.json](probe-1c-r2.json) | **通过** |
| 明暗双主题（`1440×900`）溢出、A4 回归与几何稳定性 | Dark & Light 双主题：空→首字 `'测'`→点击 `发送→停止`，CTA 宽 `72px` 与底栏高 `28px` 全程 `Δ0px`；「更多」不遮挡 `停止`；鼠标点 A4、A3 + 键盘 `Enter -> ArrowDown -> Enter` 激活 A4，读数准确为 `A3:1 · A4:2`（无双触发）。`ExecutionSpine` `.ui-execution-spine__metrics` 为 `tabular-nums`，`59s / 9 次工具调用` → `1m 00s / 10 次工具调用` 行高 `28.1px -> 28.1px`（`Δ0px`）。 | [probe-1c-r2.json](probe-1c-r2.json) | **通过** |
| 单浮层 Tab、CDP IME 组字、键盘分栏与减少动效 | ① 单 `Popover` `Tab -> 取消 -> Shift+Tab -> #ks-open-popover -> Esc` 关闭归焦；② **CDP Blink 组字管线**（`Input.imeSetComposition('shenpi')` + 模拟 `isComposing: true` `Enter`，明确标注非宿主 OS 拼音候选窗）期间 `CommandDialog` 不误提交，随后 `Input.insertText('批准')` 正常上屏；③ `.ui-resizable-split` 键盘 `260 -> 276 -> 324 -> 308 -> 260`；④ `prefers-reduced-motion: reduce` 下 `.mark--run` `animationName: "none"`。 | [probe-1c-r2.json](probe-1c-r2.json) | **通过** |
| `1023×900` 窄窗与等效 `200%` 缩放 | `1023×900` 零水平溢出、溢出菜单与 `停止` 均在视口内、A4 可点击（`A4:1`）；**缩小 CSS 视口 `720×450 @ DPR=2`**（等效 200%，明确标注非浏览器原生缩放）零水平溢出且溢出菜单在视口内。 | [r2-preview-narrow-1023-dark.png](r2-preview-narrow-1023-dark.png)、[preview-zoom-200-dark.png](preview-zoom-200-dark.png) | **通过** |

---

## 三、页面二：`/`（主业务应用同隔离环境兼容复验）

> 主应用业务页面尚未接入 Step 2 新原语，本节仅验证 Step 1/1F 共享实现未引入主应用回归。

| 检查项 | 实机观察结果 | 证据 | 结论 |
| --- | --- | --- | --- |
| 空会话（暗色/亮色）与 `1023px` 窄窗 | 延续 R1 暗/亮双主题与窄窗验证结果，颜色 token 未再变更，隔离 daemon 加载零报错。 | [main-empty-dark.png](main-empty-dark.png)、[main-empty-light.png](main-empty-light.png)、[main-narrow-1023-dark.png](main-narrow-1023-dark.png) | 兼容通过 |
| 命令面板（`Ctrl+K` / `Esc`） | R2 重新唤起正常，焦点落入 `#cmd-palette-input`，无 `.kbd` 边框（`kbdBoxCount: 0`），`Esc` 正常关闭。 | [r2-main-command-dark.png](r2-main-command-dark.png)、[probe-1c-r2.json](probe-1c-r2.json) | 兼容通过 |
| 运行中（`midflight-steer`）与停止控制 | R2 重新发起隔离对话，进入流式运行态并显示 `停止` 按钮与流式正文；点击 `停止` 后正常恢复 `发送`。 | [r2-main-running-dark.png](r2-main-running-dark.png)、[probe-1c-r2.json](probe-1c-r2.json) | 兼容通过 |
| 完成态（`happy-tools`）与长中文路径 | R2 重新完成工具读取，正确渲染 `docs/架构设计/多工作树并行审阅与块级回滚验证规范.md` 路径与 TS 代码块注释（`.md-code-card .tok-cmt`），`发送` 恢复可用。 | [r2-main-completed-dark.png](r2-main-completed-dark.png)、[probe-1c-r2.json](probe-1c-r2.json) | 兼容通过 |

---

## 四、遗留问题与未测项透明声明

1. **A-01 / A-02 阻塞项已全部关闭**：R1 中记录的 2 处共享层焦点缺陷已由 `1F` + `1B-2` 修复，并在本轮 R2 真实浏览器中全部复验通过。
2. **未测方法边界（按原方法明确标注）**：
   - **OS 原生中文输入法**：本轮仅验证 CDP `Input.imeSetComposition` 与 `isComposing: true` 事件，未在桌面宿主真实微软拼音/macOS 拼音候选窗手工按键。
   - **浏览器原生 200% 缩放**：本轮仍采用缩小 CSS 视口（`720×450 @ DPR=2`）等效测试，未驱动浏览器原生页面缩放级别。
   - **真实 60 秒运行秒表跨位**：预览页为静态传参验证 `tabular-nums` 与行高 `Δ0px`，真实长时运行秒表留待 `2B-2` 接入执行流后实测。
3. **主应用既有业务布局问题（归属 Step 2，不属 Step 1 阻塞）**：双顶栏、`UnifiedComposer` 运行态键入插入「排队」按钮导致的旧底栏位移、消息泡泡与底栏重复元信息等，均按计划交由 Batch B/C 治理。

---

GATE: PASS
PROOF: probe-1c.json
PROOF: probe-1c-r2.json
PROOF: preview-narrow-1023-dark.png
PROOF: preview-zoom-200-dark.png
PROOF: main-empty-dark.png
PROOF: main-empty-light.png
PROOF: main-narrow-1023-dark.png
PROOF: main-command-dark.png
PROOF: main-running-dark.png
PROOF: main-completed-dark.png
PROOF: r2-preview-a01-popover-cmd-dark.png
PROOF: r2-preview-a02-drawer-cmd-dark.png
PROOF: r2-preview-narrow-1023-dark.png
PROOF: r2-main-command-dark.png
PROOF: r2-main-running-dark.png
PROOF: r2-main-completed-dark.png
