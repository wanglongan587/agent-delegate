# Agent Delegate · Presence v6 设计系统说明

> 对应重构任务 §4.1、§10 #8、§14 #2。本文件记录正式生产实现（`packages/web/src/client/styles/` 与 `packages/web/src/client/components/ui/`）的设计令牌、语义约束、排版基准、信息密度分层、动效纪律及响应式断点。

## 1. 核心理念与视觉原则

- **核心理念**：「活儿都在场，只有需要你的时候才叫你。」
- **风格基调**：克制、安静、清晰、轻量、舒适（参考 Codex 的阅读体验、Linear 的信息组织方式与已定稿 v6 原型）。
- **静态纪律守卫**：由 `packages/web/src/m4-polish-lint.test.ts` 与 `packages/web/src/step1-tokens-responsive.test.ts` 在每次测试中自动校验以下红线：
  - 禁止线性/径向/锥形渐变（zero `linear-gradient` / `radial-gradient` / `conic-gradient`）。因此原型里的滚动渐隐遮罩（`mask-image`）**故意未实现**——它属于被明令禁止的渐变。
  - 禁止裸 `px` 圆角（只允许圆角 token、`0` 或 `50%`）。token 共 9 档：前 5 档是 v4 起的同心阶梯（4/6/8/10/12），后 4 档是 v6 原型确认的大圆角（14/16/18/20）。
  - 禁止 UI 文本 `< 13px`。
  - 禁止 `font-smoothing` 覆盖、禁止源码中出现 emoji、禁止引入 Tailwind / Vite 等外部大型 UI 框架。
  - 禁止引用未定义的 CSS 自定义属性。

---

## 2. 样式架构（按职责拆分）

客户端入口 `packages/web/src/client/main.tsx` 依次导入 `workbench.css`（内部按固定层叠顺序 `@import` 旧版领域样式表）、`primitives.css`、以及 5 个 v6 样式表（**顺序即优先级**，v6 层最后加载）：

| 样式文件 | 加载方式 | 职责 |
| --- | --- | --- |
| `tokens.css` | `workbench.css` `@import` | 全局 Design Tokens：明暗双主题色阶、边框、字阶、同心圆角、间距、阴影、层级、语法高亮令牌 |
| `components.css` | `workbench.css` `@import` | 通用组件与 Markdown / 代码块 / Shell 卡片基础样式 |
| `review.css` | `workbench.css` `@import` | 全宽代码审阅与 Diff（统一视图 / 双栏视图 / 文件列表 / 审阅进条） |
| `inbox.css` | `workbench.css` `@import` | 兼容层与历史收件箱辅助样式（`TodoDrawer`、`AwayLandingBanner`、`SteerInline`） |
| `room.css` | `workbench.css` `@import` | 圆桌讨论、成员标签、未回应标记、共识与需求卡样式 |
| `assets.css` | `workbench.css` `@import` | 记忆与规则页面样式 |
| `presence-shell.css` | `main.tsx` 直接导入 | v6 主题令牌覆盖（明暗双主题）、阅读/阴影令牌、`<dialog>` 滚动隔离、左侧导航栏品牌/表面导航/工作区树/引擎底栏、断连/离线状态条、居中 toast |
| `presence-inbox-layout.css` | `main.tsx` 直接导入 | v6 方案 A 收件箱外壳、顶栏、分类标签栏、双栏队列网格、左侧待办票据与空状态 |
| `presence-inbox-detail.css` | `main.tsx` 直接导入 | v6 收件箱右侧单事项决策卡片、命令预览盒、风险清单、计划步骤、底部运行中智能体条、原生确认 `<dialog>` 与 `@starting-style` 入场 |
| `presence-output.css` | `main.tsx` 直接导入 | v6 Agent 输出阅读画布（810px / 15.5px / 1.78）、紧凑单行回合头、Codex 无竖线表格、可折叠 `PlanDock`、810px 对齐输入框与 `@container reading` 响应式 |
| `presence-surfaces.css` | `main.tsx` 直接导入 | v6 证据台与全宽审阅外框、圆桌下一位单行路由条、钴蓝验收主按钮（`.btn.btn--verify`）、交付卡片、首启/认证/空状态/设置统一视觉收口 |
| `primitives.css` | `main.tsx` 直接导入 | 基础交互原语样式（`Button`、`Badge`、`Modal`、`Drawer`、`Popover`、`SegmentedTabs`、`PresenceMark`、命令面板等） |

> `palette.css` 已在本次重构中删除（它的 `.palette-overlay/.palette` 与 `primitives.css` 重复且被覆盖）；命令面板样式现在只在 `primitives.css` 一处。`review.css` 中 43 个已无 TSX 引用的旧选择器也已删除。

---

## 3. Design Tokens 清单

### 3.1 表面层次与边框（明暗双主题）

| Token | 浅色 (`[data-theme='light']`) | 深色 (`[data-theme='dark']` / 默认) | 用途 |
| --- | --- | --- | --- |
| `--bg-canvas` | `#f9fafb` | `#111317` | 应用主画布 / 收件箱背景 |
| `--bg-sidebar` / `--bg-sunken` | `#f2f4f6` | `#17191e` | 侧栏、用户消息浅气泡、辅助信息槽位 |
| `--bg-surface` | `#ffffff` | `#1e2127` | 卡片、阅读画布、顶栏、决策主卡 |
| `--bg-overlay` | `#ffffff` | `#1e2127` | 浮层、弹窗、抽屉、命令面板 |
| `--scrim-backdrop` | `rgba(15, 17, 21, 0.24)` | `rgba(0, 0, 0, 0.45)` | 模态遮罩（命令面板另用 `color-mix(ink 28%)`，对齐原型） |
| `--border-hairline` | `#e4e7eb` | `rgba(255, 255, 255, 0.08)` | 1px 光学细分割线 |
| `--border-subtle-emphasis` | `#d7dbe1` | `rgba(255, 255, 255, 0.18)` | 交互控件、输入框、悬停描边 |
| `--border-focus` | `rgba(15, 17, 21, 0.62)` | `rgba(255, 255, 255, 0.56)` | 键盘焦点环 |
| `--bg-intent-hover` / `--bg-hover` | `#e8ebef` | `#2a2e35` | 轻量悬停反馈 |
| `--bg-intent-active` | `rgba(0, 0, 0, 0.07)` | `rgba(255, 255, 255, 0.07)` | 激活/按压反馈 |

> 上表是 **v6 生效值**（由 `presence-shell.css` 的主题块覆盖 `tokens.css` 基线）。基线仍保留 v4 的中性色阶，仅在未被 v6 覆盖的旧组件上生效。

主题切换遵循 `system` / `light` / `dark` 三态持久化（`localStorage['color-scheme']`），并同步响应 `prefers-color-scheme` 与跨标签页 `storage` 事件。

### 3.2 文本对比阶（三档可阅读对比度，均满足 WCAG AA ≥ 4.5:1）

| Token | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `--text-primary` | `#1b2029` | `#f3f5f8` | 正文、标题、主操作 |
| `--text-secondary` | `#48505d` | `#a6aebc` | 副标题、说明文案、Agent 署名 |
| `--text-muted` | `#68717f` | `#a0a8b5` | 时间戳、折叠摘要、次要元信息 |
| `--text-disabled` | `rgba(15, 17, 21, 0.36)` | `rgba(255, 255, 255, 0.34)` | 禁用态 |

### 3.3 严格语义色（白名单管控）

| 语义 | Token | 浅色 / 深色 | 严格用途 |
| --- | --- | --- | --- |
| 主要操作 | `.btn--primary`（墨色实心） | `#1b2029` on `#ffffff` / `#f3f5f8` on `#111317` | 深色实心主按钮（如「仅允许本次」「批准执行」「新对话」） |
| 审阅与验收 | `--sig-verify` / `--sig-verify-solid` / `--sig-verify-soft` | `#2f6bff` / `#2B63F2` / `rgba(47,107,255,.1)`；深色 `#6e9bff` / `#2B63F2` / `rgba(110,155,255,.16)` | 全宽审阅、验证、合入、文件路径链接（`--link-file`）。实心按钮底色 `#2B63F2` 满足白字 AA 5.04:1 裁决 |
| 需要你介入 | `--sig-attend` / `--sig-attend-ink` / `--sig-attend-soft`（同时映射 `--semantic-warn-*`） | `#9A4A06` / `#9A4A06` / `#fff0d7`；深色 `#f0a34b` / `#f0a34b` / `rgba(240,163,75,.16)` | 收件箱待处理标记、权限/计划审批卡、路径警告、未解决项、合入门禁原因。浅色文字统一使用 `#9A4A06`（`--sig-attend-ink`）满足 AA ≥ 4.5:1 裁决 |
| 成功与新增 | `--sig-add` / `--sig-add-soft`（映射 `--semantic-success-*`、`--diff-add-bg`） | `#15803d` / `rgba(21,128,61,.1)`；深色 `#4ade80` / `rgba(74,222,128,.14)` | 验证通过、已合入、引擎就绪、Diff 新增行 |
| 失败与危险 | `--sig-del` / `--sig-del-soft`（映射 `--semantic-danger-*`、`--diff-del-bg`） | `#b42318` / `rgba(180,35,24,.08)`；深色 `#f87171` / `rgba(248,113,113,.14)` | 执行失败、危险操作确认、Diff 删除行 |
| 运行中 | 中性前景色 + 轻微呼吸动效（`presence-pulse` / `dot-pulse`） | 继承 `--text-primary` | 正在执行的智能体与子任务（不滥用彩色） |
| 语法高亮 | `--tok-kw` / `--tok-str` / `--tok-cmt` / `--tok-num,type,fn,attr` | 蓝 / 绿 / 弱化文字 / 次级文字 | 代码块只用语义色（无紫、无霓虹） |

品牌标记使用独立的恒极性纸墨 token（`--brand-ink: #1b2029`、`--brand-paper: #f9fafb`、`--brand-rim: #68717f`），不随明暗主题反相，也不得占用 verify 蓝或 needs-you 琥珀。图标议会决策、业界证据与最终图形规范见 [ICON-COUNCIL.md](./ICON-COUNCIL.md)。

### 3.4 字体与排版基准

- **界面无衬线字体 (`--font-sans`)（跨平台唯一权威栈，已同步至原型 `prototype/styles.css`、`prototype/presence.css` 及生产 `tokens.css` / `presence-shell.css`）**：`"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", sans-serif`
- **标题字体 (`--font-display`)**：`"Segoe UI Variable Display", "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei UI", sans-serif`
- **等宽代码字体 (`--font-mono`)**：`"Cascadia Mono", "SF Mono", "Consolas", "JetBrains Mono", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace`
- **根字号基线（v6 生效层 `presence-shell.css`）**：`html, body, #root` 采用 `14px / 1.5`（对齐原型 `styles.css:166-167`）；`tokens.css` 保留 `--fs-body: 15px; --lh-body: 1.7;` 兼容旧组件与契约测试。
- **UI 字阶（全站 ≥ 13px）**：`--fs-code: 13px`、`--fs-ui: 14px`、`--fs-body: 15px`、`--fs-heading: 17px`
- **Agent 输出阅读基准（`presence-output.css`）**：
  - 正文最大宽度：`--v6-reading-max: 810px`（居中，左右留白 `--v6-reading-gutter: clamp(28px, 4vw, 56px)`）
  - 正文字号 / 行高：`--v6-reading-fs: 15.5px` / `--v6-reading-lh: 1.78`（双行计算行高约 `27.59px`）
  - 段落间距：`16px`；加粗 `strong` / `b` 字重统一 `600`（`strong code` 维持 `500`）
  - 列表与嵌套列表：`ul/ol` `margin: 0 0 16px; padding-left: 24px;`、`li` `margin: 6px 0; line-height: 1.76;`、`li > p` `margin: 0 0 6px;`（末段 `0`）、`li > :is(ul, ol)` `margin: 6px 0 4px; padding-left: 20px;`
  - 行内代码与文件引用：普通 `:not(pre) > code` `font-size: 0.88em; padding: 2px 6px; margin: 0 2px; border-radius: var(--r-2xs); background: var(--bg-sunken);`；可点击文件引用 `.codex-file-link` / `.md-file-chip` 采用 `var(--link-file)` + `var(--sig-verify-soft)` 浅蓝胶囊底以区别于普通术语
  - 章节标题：`h1 22px`（`margin: 34px 0 12px`）、`h2 20px`（`margin: 32px 0 12px`）、`h3 20px`（`margin: 32px 0 12px`）、`h4 16.5px`（`margin: 22px 0 8px`）
  - 消息回合间距：`34px`（窄容器降至 `27px`）
  - Codex 无竖线表格：`14.5px / 1.65`，`td` 纵向内边距 `11px`，透明表头与极轻横线分隔，宽表在自身容器内横向滚动（支持 `tabIndex={0}` 键盘滚动）

### 3.5 间距、同心圆角、阴影与层级

- **间距阶梯（4px 基准）**：`--space-1: 4px`、`--space-2: 8px`、`--space-3: 12px`、`--space-4: 16px`、`--space-5: 20px`、`--space-6: 24px`
- **圆角 token（9 档，裸 px 一律禁止）**：`--r-2xs: 4px`、`--r-xs: 6px`、`--r-sm: 8px`、`--r-md: 10px`、`--r-lg: 12px`、`--r-xl: 14px`、`--r-2xl: 16px`、`--r-3xl: 18px`、`--r-4xl: 20px`。典型映射：按钮 8、票据 12、决策卡/确认弹窗 16、活动卡 14、输入框外壳 18、命令面板/合入回执 20。
- **阴影（克制 3 级）**：
  - `--v6-paper-shadow`：轻纸面托举，用于侧栏活动项、收件箱队列/决策卡
  - `--v6-composer-shadow`：输入框
  - `--shadow-raised` / `--shadow-overlay`：原型两层阴影（卡片托举 / 浮层）
  - `--shadow-btn`：按钮 1px 托举
- **层级 (`z-index`)**：`--z-popover: 45`、`--z-modal: 50`、`--z-drawer: 60`、`--z-floating: 70`、`--z-command: 80`（居中 toast 使用 60）

### 3.6 动效纪律

- 允许的 `transition` 属性仅限：`opacity`、`transform`、`grid-template-rows` 以及无位移着色属性（`color`、`background-color`、`border-color`、`box-shadow`）。
- 卡片入场统一使用原生 `@starting-style`，不使用非脉冲 `@keyframes`。
- 唯一允许循环的 `@keyframes` 仅为 `presence-pulse` / `dot-pulse`（运行态呼吸点）。
- 完整支持 `@media (prefers-reduced-motion: reduce)` 降级。

---

## 4. 区域信息密度分层

| 区域 | 密度目标 | 具体参数 |
| --- | --- | --- |
| **收件箱（方案 A 双栏）** | 决策效率优先 | 最大宽度 `1180px`，左栏摘要票据 `min-height: 78px`，右栏单事项聚焦卡片 `padding: clamp(22px, 3cqw, 36px)`，底部单行运行条可折叠 |
| **Agent 对话区** | 长文阅读舒适 | `810px` 居中阅读画布，无外层卡片，Agent 署名与折叠过程摘要合一为单行轻量头（`.v6-agent-turn-head`），用户消息右对齐浅气泡 |
| **圆桌讨论** | 讨论连贯性 | 与对话区共用 `810px` 排版基准，通过字母徽标、名称、未回应标记和下一位路由条区隔发言，不做聊天气泡卡片堆砌 |
| **代码审阅区** | 代码信息完整 | 全宽独立审阅工作区，代码不强制折行（容器内横向滚动），保留文件列表、范围切换、统一/双栏 Diff、逐块/逐文件审阅与合入门禁 |
| **设置与记忆/规则** | 可理解与可维护 | **权威约定（已同步原型 `prototype/dist/Agent-Delegate.html` 与生产软件）**：设置页隐藏应用左侧栏，顶部保留 `#stage-header` 快捷入口（待办/运行胶囊、搜索 `Ctrl+K`、`Esc 返回` 且返回进入前的原视图）；正文采用 200px 竖排分类导航 + 772px 正文（总宽 1000px，≤860px 自动切横排）。记忆与规则保留应用侧栏 + 清晰的块级表单分组与即时校验提示 |

---

## 5. 响应式断点与容器查询

| 断点 / 容器 | 规则 |
| --- | --- |
| 桌面宽屏 `≥ 1660px` | 侧栏 `260px`；进入待验收（`ready_to_merge`）线程按当前宽度自动展开证据台并切到 `all_plan`（本次停留期内手动折叠或 Esc 退出全宽审阅后不反复弹开） |
| 标准桌面 `1320px – 1659px` | `--sidebar-w: 260px`、`--diffpane-w: 460px`；普通阅读默认折叠证据台 |
| 紧凑桌面 `1024px – 1319px` | `--sidebar-w: 232px`、`--diffpane-w: 390px`；侧栏收起按钮位于 `.v6-brand` 右端，`#sidebar-top` 在有待处理/运行胶囊时自动隐藏 `.kbd` 避免截断 |
| 平板 / 窄屏 `< 1024px` | 侧栏收为抽屉（宽度与停靠态 `--sidebar-w` 统一）；`@container desk (max-width: 760px)` 收件箱左栏自动切为 `#mobile-items` 下拉选择器 |
| 移动竖屏 `390 × 844` | `@container desk (max-width: 600px)` 与 `@container reading (max-width: 560px)` 收敛内边距、折叠次要元信息、保持零横向溢出 |

---

## 6. 公共基础组件（`packages/web/src/client/components/ui/`）

`Button`、`Badge`、`DiffStatBadge`、`PresenceMark`、`Surface`、`SegmentedTabs`、`PillSelect`、`Modal`、`Drawer`、`Popover`、`CommandDialog`、`ComposerShell`、`EmptyState`、`EllipsisText`、`ExecutionSpine`、`MarkdownView`、`ResizableSplit`。
