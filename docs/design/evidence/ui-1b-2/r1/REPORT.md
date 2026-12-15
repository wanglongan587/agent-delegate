# Step 1B-2 交付报告 · 文字可读性与焦点样式修正

**结论**：已完成明暗双主题四表面可读小字（`>= 4.5:1` 未舍入）与焦点指示器（`>= 3.0:1` 未舍入且零裁切）修正、禁用/装饰与可读弱文字层级分离、`prefers-reduced-motion` 触觉位移退化、合成对比度自动化回归测试，以及隔离环境 Chromium 实机复拍（`/?ui-preview=1` 与主应用 `/` 双主题）。本轮严格限定在 1B-2 白名单，未改业务页面、操作逻辑、Store 或 1B-1 接口。

---

## 一、修改文件与变更摘要（严格限定在 1B-2 白名单）

| 文件 | 变更摘要 | SHA-256 前 12 位（改前 → 改后） |
| --- | --- | --- |
| [tokens.css](../../../../packages/web/src/client/styles/tokens.css) | 调整暗色可读三级文字至 `94% / 72% / 51%`、亮色（含 `prefers-color-scheme: light` 同步块）至 `94% / 76% / 60%`，在全部 4 种不透明表面及 hover/active 合成背景上均严格达到 `>= 4.5:1` 且保持每级约 `15.5–21.7 L*` 清晰明度层级（未拉平灰阶）；新增 `--text-disabled`（暗 `34%` / 亮 `36%`）与 `--icon-muted`（暗 `42%` / 亮 `44%`）分离禁用/装饰与可读弱文字；提升 `--border-focus`（暗 `56%` / 亮 `62%`）；微调暗色 `--semantic-danger-fg`（`#F06A63`）与亮色 `--semantic-danger-fg`（`#B91C1C`）、`--semantic-success-fg`/`--tok-str`（`#186A2B`）确保浅色语义底色徽标/按钮同样严格 `>= 4.5:1`。 | `F97D2647D9F9` → `7E00423CBED6` |
| [primitives.css](../../../../packages/web/src/client/styles/primitives.css) | 修复低对比度与静默隐藏的焦点规则：`.ui-composer-shell:focus-within` 改用 `var(--border-focus)` 并为 `.ui-composer-shell:has(textarea:focus-visible)` 增加 `1.5px solid var(--border-focus)` 焦点轮廓；`.ui-command-input:focus-visible` / `.palette-input:focus-visible` 增加内缩 `1.5px solid var(--border-focus)` 与 `border-bottom-color: var(--border-focus)`（防止被 `overflow: hidden` 裁切）；`.ui-command-item:focus-visible` 与 `.ui-pill-select__option.is-highlighted/.is-focus-visible` 补齐 `1.5px solid var(--border-focus)`；`.ui-resizable-split:focus-visible` 统一 `1.5px` 轮廓与 `z-index: 1`；禁用项改用 `--text-disabled`、纯装饰图标/分隔点改用 `--icon-muted`；选中分段/选项加重 `font-weight: 600`（不靠颜色单独表达）；`@media (prefers-reduced-motion: reduce)` 下禁用按压 `transform` 位移。 | `B63A2B017CE6` → `DF1E30B8A953` |
| [KitchenSinkPreview.tsx](../../../../packages/web/src/client/components/ui/KitchenSinkPreview.tsx) | 在预览 Markdown TS 代码块中补充真实注释行（`// 同心圆角公式…`）、字符串与数字字面量，使 `.tok-cmt` / `.tok-str` / `.tok-num` 在 `/?ui-preview=1` 中可实机测量；同步第 1 节说明文案至新三级透明度。 | `D23E9F27ECA7` → `4BB49FBE5B58` |
| [step1-primitives.test.tsx](../../../../packages/web/src/step1-primitives.test.tsx) | 新增未舍入 WCAG 合成对比度与焦点回归测试：解析 `tokens.css` 暗/亮及 `prefers-color-scheme: light` 块，遍历 4 级基础表面 + `sidebarHover`/`sidebarActive`/`overlayHover`/`overlayActive` 合成背景，断言三级可读文字 `>= 4.5:1`、焦点 `>= 3.0:1`、相邻层级差 `>= 2.0`、`muted > disabled`、语义色与语法高亮（含 `--tok-cmt`）`>= 4.5:1`，并校验 `primitives.css` 焦点与减少动效规则。 | `C4E0302B1106` → `B9D75CA855AA` |

- **未改动确认**：未改动任何业务页面（`layout/`、`stream/`、`workbench/`、`diff/`、`review/`、`inbox/`、`room/`、`assets/`、`settings/`、`modals/`、`views/`）、Store、`ComposerShell.tsx` 1B-1 接口或旧证据文件。

---

## 二、实机测量前后对比（Chromium `159.0.8154.6` · `1440×900` · 未舍入合成对比度）

完整 60 项可读文字 + 3 项禁用参考 + 11 项焦点指示器原始数据分别存档于 [before-measurements.json](before-measurements.json) 与 [after-measurements.json](after-measurements.json)。算法对目标节点及全部祖先背景与 `opacity` 逐层 Alpha 合成后按 WCAG 2.1 sRGB 相对亮度公式计算，**比较时不作四舍五入**。

### 2.1 四级表面与可读小字对比度（目标 `>= 4.5:1`）

| 主题 | 检查项 / 表面与选择器 | 改前（未舍入 · 合成前景 / 背景） | 改后（未舍入 · 合成前景 / 背景） | 结论 |
| --- | --- | --- | --- | --- |
| 暗 | Canvas · Primary (`.ks-swatch[data-elevation="canvas"] .ks-swatch__name`) | `16.5323` (`#ebecec` / `#0b0c0e`) | `17.1822` (`#f0f0f1` / `#0b0c0e`) | 通过 |
| 暗 | Canvas · Secondary (`.ks-swatch__token`) | `6.8746` (`#99999a` / `#0b0c0e`) | `10.2010` (`#bbbbbc` / `#0b0c0e`) | 通过 |
| 暗 | Canvas · Muted (`.ks-swatch__muted` / `.ks-section__spec` / `.ui-execution-spine__metrics` / `.ui-diff-stat-badge__zero`) | **FAIL `3.2644`** (`#636365` / `#0b0c0e`) | **`5.5100`** (`#878889` / `#0b0c0e`) | 已修复 |
| 暗 | Sidebar · Secondary / Muted (`.ks-header__subtitle` / `.ui-segmented__count` / `.ui-ellipsis--muted`) | Sec `6.7510` / **FAIL Muted `3.3186`** | Sec **`9.9467`** / Muted **`5.4874`** (`#8a8b8c` / `#111215`) | 已修复 |
| 暗 | Surface · Composer Placeholder & Readonly Meta (`.ui-composer-shell__textarea::placeholder` / `.ks-branch-tag`) | **FAIL `3.3394`** (`#6b6b6e` / `#17181c`) | **`5.4098`** (`#8d8e90` / `#17181c`) | 已修复 |
| 暗 | Overlay · 溢出菜单 meta / 命令面板占位与分组 / 快捷键 (`.ui-command-shortcut` idle) | **FAIL `3.2915`** (`#6f7073` / `#1e2025`) | **`5.2332`** (`#919294` / `#1e2025`) | 已修复 |
| 暗 | Overlay + Active · 选中命令快捷键 (`.ui-command-item.is-active .ui-command-shortcut`) | **FAIL `3.1112`** (`#797b7d` / `#2e3034`) | **`4.6939`** (`#999a9c` / `#2e3034`) | 已修复 |
| 暗 | Overlay + Selected · 下拉选项 meta (`.ui-pill-select__option .ui-pill-select__option-meta`) | **FAIL `3.2046`** (`#757679` / `#27292e`) | **`4.8880`** (`#959699` / `#27292e`) | 已修复 |
| 暗 | Sidebar(Code) · 代码注释 (`.md-code-card .tok-cmt`) | 改前预览未渲染注释（标记未实测） | **`5.4874`** (`#8a8b8c` / `#111215`) | 补例并通过 |
| 暗 | Overlay · 禁用项原因说明 (`.ui-command-item__reason`) | 改前未切至禁用项（标记未实测） | **`5.0251`** (`#939597` / `#27292e`) | 补例并通过 |
| 暗 | 语义危险按钮/微标 (`.ui-btn--danger` / `.ui-badge--danger`) | `4.7382`（Canvas）；Overlay 浅红底估算 `3.864` | **`5.8047`**（Canvas）；Overlay 浅红底 `4.734` | 已加固 |
| 亮 | Canvas · Primary / Secondary / Muted | `14.9163` / `4.5451` / **FAIL `2.4704`** | **`15.8213`** / **`8.6578`** / **`4.8875`** (`#6d6e71` / `#fafafb`) | 已修复 |
| 亮 | Sidebar · Secondary (`.ks-swatch__token` / `.ui-segmented__tab` / `.md-code-card-copy`) | **FAIL `4.4944`** (`#6f7074` / `#f3f4f6`) | **`8.4310`** (`#46474b` / `#f3f4f6`) | 已修复 |
| 亮 | Sidebar · Muted (`.ks-swatch__muted` / `.ks-header__subtitle` / `.ui-segmented__count` / `.ui-ellipsis--muted`) | **FAIL `2.4405`** (`#9c9ea1` / `#f3f4f6`) | **`4.7856`** (`#6a6c6f` / `#f3f4f6`) | 已修复 |
| 亮 | Surface · Composer Placeholder & Readonly Meta | **FAIL `2.4673`** (`#a4a5a6` / `#ffffff`) | **`4.9515`** (`#6f7073` / `#ffffff`) | 已修复 |
| 亮 | Overlay + Active · 选中命令快捷键 (`.ui-command-item.is-active .ui-command-shortcut`) | **FAIL `2.4291`** (`#99999b` / `#ededed`) | **`4.6938`** (`#68696b` / `#ededed`) | 已修复 |
| 亮 | Overlay · 禁用项原因说明 (`.ui-command-item__reason`) | 改前未切至禁用项 | **`4.8158`** (`#6b6c6f` / `#f5f5f5`) | 补例并通过 |
| 亮 | Sidebar(Code) · 代码注释 / 字符串 / 数字 (`.tok-cmt` / `.tok-str` / `.tok-num`) | 改前预览未渲染 | **`4.7856`** / **`6.0861`** / **`5.6857`** | 补例并通过 |
| 亮 | 语义微标 (`.ui-badge--danger` / `.ui-badge--success` / `.ui-badge--warning`) | `4.5543` / `4.5466` / `5.2562`（Sidebar 浅底估算 `4.304`/`4.335`） | **`5.3996`** / **`5.6434`** / **`5.2562`**（Sidebar 浅底 `5.102`/`5.381`） | 已加固 |

- **三级灰阶与禁用分离核验**：
  - 暗色 Canvas：`Primary 17.18` → `Secondary 10.20` → `Muted 5.51` → `Disabled(ref) 3.10–3.75`；
  - 亮色 Canvas：`Primary 15.82` → `Secondary 8.66` → `Muted 4.89` → `Disabled(ref) 2.32–2.58`；
  - 悬停态（`.ui-btn--ghost:hover`）暗色由 `10.20` 升至 `15.79`、亮色由 `8.66` 升至 `14.62`；选中态（`.ui-segmented__tab[aria-selected="true"]`、`.ui-pill-select__option.is-selected`）叠加底色海拔提升与 `font-weight: 600`。

### 2.2 焦点指示器对比度与零遮挡核验（目标 `>= 3.0:1`）

| 控件与状态 | 暗色改前 → 改后 | 亮色改前 → 改后 | 裁切/遮挡 |
| --- | --- | --- | --- |
| `.ui-command-input:focus-visible` (`outline` + `border-bottom`) | **FAIL `1.5516`**（且 `outline: none`）→ **`6.0046`**（`1.5px` 内缩轮廓 + 底边） | **FAIL `1.3201`** → **`5.3285`** | 无裁切（`clip=null`） |
| `.ui-composer-shell:focus-within` 边框 + `:has(textarea:focus-visible)` 轮廓 | **FAIL `1.4397`** → **`6.4568`** | **FAIL `1.3137`** → **`5.2064`** | 无裁切（`clip=null`） |
| `.ui-pill-select__option.is-highlighted` 键盘高亮轮廓 | 无轮廓 → **`5.6286`**（`1.5px` 内缩轮廓） | 无轮廓 → **`5.1321`** | 无裁切（`clip=null`） |
| 1B-1 溢出触发器 `[data-composer-overflow-trigger]:focus-visible` | `5.5668` → **`6.2375`** | `4.2964` → **`5.3285`** | 无裁切 |
| 1B-1 主操作按钮 `#ks-overflow-cta:focus-visible`（停止） | `5.5668` → **`6.2375`** | `4.2964` → **`5.3285`** | 无裁切；展开「更多」菜单时 `stopPrimaryNotOccluded === true` |
| 顶栏按钮 `#ks-open-command:focus-visible`（Sidebar 表面） | `5.6540` → **`6.4011`** | `4.1987` → **`5.1332`** | 无裁切 |
| 分段切换 `.ui-segmented__tab:focus-visible` | `5.6540` → **`6.4011`** | `4.1987` → **`5.1332`** | 无裁切 |
| 执行轨迹 `.ui-execution-spine:focus-visible` | `5.6738` → **`6.4568`** | `4.2491` → **`5.2064`** | 无裁切 |
| 分栏器 `.ui-resizable-split:focus-visible` | `5.6738`（`1px`）→ **`6.4568`**（`1.5px` + `z-index: 1`） | `4.2491` → **`5.2064`** | 无裁切 |

- **`prefers-reduced-motion: reduce` 实测**：在 Chromium `emulateMedia({ reducedMotion: 'reduce' })` 下，`.mark--run` 脉冲 `animationName === "none"`、`btnTransitionDuration === "1e-05s"`，且按压 `transform: none` 规则已落盘并由自动化测试锁定。

---

## 三、主应用 `/` 明暗主题兼容复核（隔离 Wave2 Daemon）

在完全隔离的临时目录与假 CLI 环境下启动 `startWave2Daemon` 创建 `demo-repo` 工作区并打开新建会话（不触碰用户工作区），分别在暗色与亮色下加载 `/`（`1440×900`）：

- **零报错**：`pageerror: 0`、`console.error: 0`。
- **实测读数**：
  - 暗色 `/`：侧栏搜索 `#btn-sidebar-search` **`16.5829`**、选中会话行 `.thread-row.is-selected` **`14.0498`**、主输入框占位符 `textarea::placeholder` **`5.5100`**（`#878889` / `#0b0c0e`）。
  - 亮色 `/`：侧栏搜索 `#btn-sidebar-search` **`14.9956`**、选中会话行 `.thread-row.is-selected` **`13.0089`**、主输入框占位符 `textarea::placeholder` **`4.8875`**（`#6d6e71` / `#fafafb`）。
- 实机截图：[after-main-app-dark.png](after-main-app-dark.png)、[after-main-app-light.png](after-main-app-light.png)。

---

## 四、验证命令与结果（区分自动化与实机）

1. **自动化类型检查与全量单测**（Node + happy-dom）：
   - `pnpm --filter @agent-delegate/web run typecheck` → **exit 0**
   - `pnpm --filter @agent-delegate/web test` → **65 Suites / 246 Tests 全部通过，0 失败，0 跳过**（较 1B-1 新增 1 项覆盖暗/亮/系统偏好三块合成对比度、层级差、语义色、语法高亮及焦点/减少动效规则的回归测试）。
2. **实机验证**（Headless Chromium `159.0.8154.6` · Playwright）：
   - 改前基线：`node .scratch/probe-1b2.mjs before` → [before-measurements.json](before-measurements.json)、[before-preview-dark.png](before-preview-dark.png)、[before-preview-light.png](before-preview-light.png)、[before-command-dark.png](before-command-dark.png)、[before-command-light.png](before-command-light.png)、[before-focus-dark.png](before-focus-dark.png)、[before-focus-light.png](before-focus-light.png)。
   - 改后复拍：`node .scratch/probe-1b2.mjs after` → [after-measurements.json](after-measurements.json)、[after-preview-dark.png](after-preview-dark.png)、[after-preview-light.png](after-preview-light.png)、[after-command-dark.png](after-command-dark.png)、[after-command-light.png](after-command-light.png)、[after-focus-dark.png](after-focus-dark.png)、[after-focus-light.png](after-focus-light.png)、[after-code-and-split-dark.png](after-code-and-split-dark.png)、[after-code-and-split-light.png](after-code-and-split-light.png)、[after-main-app-dark.png](after-main-app-dark.png)、[after-main-app-light.png](after-main-app-light.png)。

---

## 五、未测项与归属

1. **窄窗 `1023px`、浏览器 `200%` 缩放、嵌套浮层 `Tab`/`Shift+Tab`/逐层 `Esc`、真实中文输入法及数字跨位几何稳定性**：归属 **Step 1C**（下一步集中实机补验）。
2. **业务组件局部遗留样式**（如 `workbench.css` / `components.css` / `review.css` 中尚未迁移到原语的业务控件旧焦点样式或静态裸色）：按 1B-2 范围禁改业务文件，分别归属 **Step 2A-1 / 2B / 2C** 对应业务批次。
3. **高对比度系统模式（Windows `forced-colors: active`）真实系统主题实机截图**：当前仅在 `primitives.css` 保留 `@media (forced-colors: active)` 声明，未在真实 Windows 高对比度主题下截屏核验，标为未实测项供后续复查。

GATE: PASS
PROOF: before-measurements.json
PROOF: after-measurements.json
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
