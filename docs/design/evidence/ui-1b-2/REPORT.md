# Step 1B-2 交付报告（R4 返工完成）· C-01 暗色响应式布局变量特异性修复

**结论**：关闭 C 批审核意见 **C-01（P1）**。将 `packages/web/src/client/styles/tokens.css` 中的主题无关布局尺寸变量（`--stream-max-w`、`--topbar-h`、`--sidebar-w`、`--diffpane-w` 及 `interpolate-size`）移出 `:root, :root[data-theme='dark']`（特异性 `0,2,0`）并移入独立裸 `:root` 块（特异性 `0,1,0`），使 `workbench.css` 中 `@media (max-width: 1319px) { :root { --sidebar-w: 232px; --diffpane-w: 390px; } }` 在暗色与亮色下同等生效。原有 R1 对比度、R2/R3 焦点叠层与 `1F` 共享层成果全部保留未回退。

- **历史轮次归档（未覆盖旧图与旧数据）**：
  - 首轮对比度基线与实机验收报告：[r1/REPORT.md](r1/REPORT.md)（含 [before-measurements.json](before-measurements.json) / [after-measurements.json](after-measurements.json) 与 12 张前后截图）
  - 第二轮阻塞与 8 项失败复现报告：[r2/REPORT.md](r2/REPORT.md)（含 [rework-r2-failing-tests.txt](rework-r2-failing-tests.txt)）
  - 第三轮叠层焦点验收报告：[r3/REPORT.md](r3/REPORT.md)（含 [r3-after-verify.json](r3-after-verify.json) 与 2 张 R3 叠层焦点截图）
  - `1F` 共享层独立修复验收报告：[../ui-1f/REPORT.md](../ui-1f/REPORT.md)

---

## 一、C-01 根因、修复前后行为与调用关系

1. **旧行为（C-01 缺陷）**
   - `packages/web/src/client/styles/tokens.css` 第 8–9 行以 `:root, :root[data-theme='dark']` 声明 `--sidebar-w: 260px; --diffpane-w: 460px;`。
   - 当 `<html data-theme="dark">` 时，按 W3C Selectors Level 4 规范，逗号列表中取最大匹配特异性 `(0,2,0)`，压过随后导入的 `workbench.css:3009` `@media (max-width: 1319px) { :root { --sidebar-w: 232px; --diffpane-w: 390px; } }`（特异性 `(0,1,0)`）。
   - 结果：暗色 `1024×768` 下 `--sidebar-w=260px`、`--diffpane-w=460px`，右栏右缘 `1065px`（溢出 `41px`），`#btn-wb-close`（`left: 1029`）完全位于视口外，`#btn-wb-maximize`（`right: 1026`）与「还原此块」（`right: 1045`）被裁切；`1060×768` 仍溢出 `5px`。
2. **新行为（R4 修复）**
   - `tokens.css` 顶部新增裸 `:root` 块（特异性 `0,1,0`），仅承载主题无关布局尺寸变量：`--stream-max-w: 880px`、`--topbar-h: 44px`、`--sidebar-w: 260px`、`--diffpane-w: 460px` 与 `interpolate-size: allow-keywords`。
   - `:root, :root[data-theme='dark']`、`:root[data-theme='light']`、`@media (prefers-color-scheme: light)` 仅保留主题色彩/阴影/对比度与语义 token，暗/亮色值零改动。
   - `workbench.css` 第一行 `@import './tokens.css';` 保证源码序在 `tokens.css` 之后，因此 `@media (max-width: 1319px) { :root { ... } }`（特异性 `0,1,0`）在暗色、亮色及未设 `data-theme` 时均按源码序生效；超过 `1319px`（`>= 1320px`）自动恢复 `260px / 460px`。
3. **操作入口、成功/失败与返回路径**
   - 入口：`#btn-toggle-diff` 打开右侧审阅面板；`#btn-wb-maximize` 最大化；`#btn-wb-close` 收起审阅面板；块工具栏「还原此块」保持在视口内完整可达。
   - 成功路径：实机暗/亮 `1024×768` 点击 `#btn-wb-maximize` 进入最大化 → `Escape` 退出最大化返回原分栏 → 点击 `#btn-wb-close` 收起审阅面板回到对话流。
   - 失败/回退防护：未修改任何业务组件、Store、权限或审阅写入逻辑；自动化测试同时覆盖 W3C 级联特异性解析、DOM `getComputedStyle`（暗/亮/无属性 × 7 宽度）与静态选择器守卫，防止布局变量再次落入 `[data-theme=...]` 块。

---

## 二、R4 改动文件与归属核验

| 文件 | 改动摘要 | 归属 |
| --- | --- | --- |
| `packages/web/src/client/styles/tokens.css` | 将 `--stream-max-w` / `--topbar-h` / `--sidebar-w` / `--diffpane-w` / `interpolate-size` 移至顶部裸 `:root` 块（特异性 `0,1,0`），其余暗/亮色与焦点 token 不变 | `1B-2`（允许范围） |
| `packages/web/src/step1-tokens-responsive.test.ts` | 新增 C-01 专项回归测试（3 项）：W3C CSS 级联特异性解析（先红后绿验证）、happy-dom `getComputedStyle` 双主题 + 未设属性 × 7 宽度计算样式与配色守卫、静态 `[data-theme=...]` 块禁止声明布局变量守卫 | `1B-2` 测试（允许范围） |

**未改动确认**：`packages/web/src/step1-primitives.test.tsx`、`packages/web/src/client/styles/workbench.css`、`1F` 四个共享原语、所有业务组件、`packages/daemon`、`packages/shared` 与检查脚本均零改动。

---

## 三、前后实测对比（暗色 vs 亮色 · 真实 Chromium 隔离 Wave2 Daemon）

修复前数据引自 Codex C 批 Step 3 报告 [../ui-3/boundary-1024-result.json](../ui-3/boundary-1024-result.json)；修复后数据来自隔离 Wave2 daemon + Chromium `159.0.8154.6` 实测 [r4-c01-boundary.json](r4-c01-boundary.json)（执行命令 `node .scratch/probe-1b2-r4-c01.mjs`，隔离临时 Git 仓库，未触及用户项目）。

| 主题与视口 | 改前 `--sidebar-w / --diffpane-w` | 改后 `--sidebar-w / --diffpane-w` | 改前溢出 | 改后溢出 | 改后 `#btn-wb-close` | 改后 `#btn-wb-maximize` | 改后「还原此块」 | 改后正文宽 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `dark-1024` | `260px / 460px` | **`232px / 390px`** | `41px`（关闭屏外） | **`0px`** | `988..1016`（屏内） | `957..985`（屏内） | `911..1004`（屏内） | `397px` |
| `dark-1060` | `260px / 460px` | **`232px / 390px`** | `5px` | **`0px`** | `1024..1052`（屏内） | `993..1021`（屏内） | `947..1040`（屏内） | `433px` |
| `dark-1100` | `260px / 460px` | **`232px / 390px`** | `0px` | **`0px`** | `1064..1092`（屏内） | `1033..1061`（屏内） | `987..1080`（屏内） | `473px` |
| `dark-1280` | `260px / 460px` | **`232px / 390px`** | `0px` | **`0px`** | `1244..1272`（屏内） | `1213..1241`（屏内） | `1167..1260`（屏内） | `653px` |
| `dark-1319` | 未测 | **`232px / 390px`** | — | **`0px`** | `1283..1311`（屏内） | `1252..1280`（屏内） | `1206..1299`（屏内） | `692px` |
| `dark-1320` | 未测 | **`260px / 460px`** | — | **`0px`** | `1284..1312`（屏内） | `1253..1281`（屏内） | `1207..1300`（屏内） | `595px` |
| `dark-1440` | 未测 | **`260px / 460px`** | — | **`0px`** | `1404..1432`（屏内） | `1373..1401`（屏内） | `1327..1420`（屏内） | `715px` |
| `light-1024` | `232px / 390px` | **`232px / 390px`** | `0px` | **`0px`** | `988..1016`（屏内） | `957..985`（屏内） | `911..1004`（屏内） | `397px` |
| `light-1060` | `232px / 390px` | **`232px / 390px`** | `0px` | **`0px`** | `1024..1052`（屏内） | `993..1021`（屏内） | `947..1040`（屏内） | `433px` |
| `light-1100` | `232px / 390px` | **`232px / 390px`** | `0px` | **`0px`** | `1064..1092`（屏内） | `1033..1061`（屏内） | `987..1080`（屏内） | `473px` |
| `light-1280` | `232px / 390px` | **`232px / 390px`** | `0px` | **`0px`** | `1244..1272`（屏内） | `1213..1241`（屏内） | `1167..1260`（屏内） | `653px` |

交互实测（`dark-1024` 与 `light-1024`）：点击 `#btn-wb-maximize` 成功进入最大化（`#diff-pane.is-maximized` count = 1），按 `Escape` 退出最大化（count = 0），点击 `#btn-wb-close` 收起右栏（`#diff-pane.is-collapsed` count = 1），`pageerror = 0`。暗色与亮色在所有 7 个宽度下几何坐标逐像素一致，`--bg-canvas` 分别保持 `#0B0C0E` / `#FAFAFB`。

---

## 四、验证记录（自动化 vs 实机分开说明）

### 4.1 自动化测试（Node / happy-dom）
- **先红验证（改前）**：运行 `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck && node --test packages/web/dist/step1-tokens-responsive.test.js` → 3 项中 2 项失败（W3C 级联测试精准复现 `theme=dark width=1024px expected --sidebar-w 232px, got 260px`；同时发现 `happy-dom` 自身对逗号选择器列表 `:root, :root[data-theme='dark']` 的特异性计算存在低估，因此保留 W3C 级联解析断言作为刚性防线）。
- **改后全量验证**：
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` → **PASS (exit 0)**
  - `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` → **75 Suites, 315 Tests: 315 Pass, 0 Fail, 0 Skipped, 0 Cancelled**（含 `step1-tokens-responsive.test.ts` 3/3、`step1-primitives.test.tsx` 19/19、`step1-overlay-focus.test.tsx` 4/4）
  - `git diff --check` → **PASS (exit 0)**

### 4.2 真实浏览器实测（Chromium `159.0.8154.6`，Playwright + 隔离 Wave2 Daemon）
- 运行 `node .scratch/probe-1b2-r4-c01.mjs` → **ALL C-01 BOUNDARY CHECKS PASSED (exit 0)**，`errors: []`。
- 输出数据：[r4-c01-boundary.json](r4-c01-boundary.json)
- 输出截图（8 张，4 宽度 × 明暗对照）：
  - 暗色：[r4-c01-dark-1024.png](r4-c01-dark-1024.png)、[r4-c01-dark-1060.png](r4-c01-dark-1060.png)、[r4-c01-dark-1100.png](r4-c01-dark-1100.png)、[r4-c01-dark-1280.png](r4-c01-dark-1280.png)
  - 亮色：[r4-c01-light-1024.png](r4-c01-light-1024.png)、[r4-c01-light-1060.png](r4-c01-light-1060.png)、[r4-c01-light-1100.png](r4-c01-light-1100.png)、[r4-c01-light-1280.png](r4-c01-light-1280.png)
- R1 对比度与 R3 叠层焦点证据保留于原路径未修改。

---

## 五、未测项说明

- 未重跑 C 批全部 Step 3 六条业务路径、真实写回与外部引擎；本次仅修改 `tokens.css` 布局变量选择器归属与新增 1 个测试文件，2C-1a/2C-1b/2C-2/1R 业务代码零改动，完整复审交由 Codex C 批第二轮独立复核。
- 未实测系统原生中文输入法候选窗、macOS ⌘ 实键及浏览器原生 200% 缩放（沿 A/B/C 批声明）。
- 未实测用户在 `1024px` 下手动拖拽外部分隔线至极限宽度（`max-width: 680px`）后的内联 `style.width` 覆盖场景（该行为属 `RightWorkbench` 内联拖拽逻辑，不在 1B-2 `tokens.css` 修改范围内）。

---

GATE: PASS
PROOF: before-measurements.json
PROOF: after-measurements.json
PROOF: r3-after-verify.json
PROOF: r4-c01-boundary.json
PROOF: before-preview-dark.png
PROOF: before-preview-light.png
PROOF: after-preview-dark.png
PROOF: after-preview-light.png
PROOF: after-command-dark.png
PROOF: after-command-light.png
PROOF: after-focus-dark.png
PROOF: after-focus-light.png
PROOF: after-code-and-split-dark.png
PROOF: after-code-and-split-light.png
PROOF: after-main-app-dark.png
PROOF: after-main-app-light.png
PROOF: r3-stacked-focus-dark.png
PROOF: r3-stacked-focus-light.png
PROOF: r4-c01-dark-1024.png
PROOF: r4-c01-dark-1060.png
PROOF: r4-c01-dark-1100.png
PROOF: r4-c01-dark-1280.png
PROOF: r4-c01-light-1024.png
PROOF: r4-c01-light-1060.png
PROOF: r4-c01-light-1100.png
PROOF: r4-c01-light-1280.png
