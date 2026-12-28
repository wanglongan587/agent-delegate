# Agent Delegate · Presence v6 设计系统说明

> 对应重构任务 §4.1、§10 #8、§14 #2。本文件记录正式生产实现（`packages/web/src/client/styles/` 与 `packages/web/src/client/components/ui/`）的设计令牌、语义约束、排版基准、信息密度分层、动效纪律及响应式断点。

对话验收请同时查阅[页面与状态规范](./thread-spec.md)、[二级工作表面规范](./surfaces-spec.md)及[功能映射清单](./feature-mapping.md)。本文件中的产品值不代表所有版本的单文件原型都使用相同数值。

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

客户端[入口](../../packages/web/src/client/main.tsx)按确定性顺序加载全局令牌、基础原语与 Presence v6 各表面样式（P4 演进为顶层声明 `@layer reset, tokens, base, ui, features, utilities;` 并清零历史 `fix-*.css` 补丁层）。验收时先检查媒体与容器条件、选择器优先级、继承和值的来源，同等条件下后声明的规则才胜出。

| 样式文件                                                                                               | 加载方式                  | 职责                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tokens.css`                                                                                           | `workbench.css` `@import` | 全局 Design Tokens：明暗双主题色阶、边框、字阶、同心圆角、间距、阴影、层级、语法高亮令牌                                                            |
| `components.css`                                                                                       | `workbench.css` `@import` | 通用组件与 Markdown / 代码块 / Shell 卡片基础样式                                                                                                   |
| `review.css`                                                                                           | `workbench.css` `@import` | 全宽代码审阅与 Diff（统一视图 / 双栏视图 / 文件列表 / 审阅进条）                                                                                    |
| `inbox.css`                                                                                            | `workbench.css` `@import` | 兼容层与历史收件箱辅助样式（`TodoDrawer`、`AwayLandingBanner`、`SteerInline`）                                                                      |
| `room.css`                                                                                             | `workbench.css` `@import` | 圆桌讨论、成员标签、未回应标记、共识与需求卡样式                                                                                                    |
| `assets.css`                                                                                           | `workbench.css` `@import` | 记忆与规则页面样式                                                                                                                                  |
| `presence-shell.css`                                                                                   | `main.tsx` 直接导入       | v6 主题令牌覆盖（明暗双主题）、阅读/阴影令牌、`<dialog>` 滚动隔离、左侧导航栏品牌/表面导航/工作区树/引擎底栏、断连/离线状态条、居中 toast           |
| `presence-inbox-layout.css`                                                                            | `main.tsx` 直接导入       | v6 方案 A 收件箱外壳、顶栏、分类标签栏、双栏队列网格、左侧待办票据与空状态                                                                          |
| `presence-inbox-detail.css`                                                                            | `main.tsx` 直接导入       | v6 收件箱右侧单事项决策卡片、命令预览盒、风险清单、计划步骤、底部运行中智能体条、原生确认 `<dialog>` 与 `@starting-style` 入场                      |
| `presence-output.css`                                                                                  | `main.tsx` 直接导入       | v6 Agent 输出阅读画布（810px / 15.5px / 1.78）、紧凑单行回合头、Codex 无竖线表格、可折叠 `PlanDock`、810px 对齐输入框与 `@container reading` 响应式 |
| `presence-surfaces.css`                                                                                | `main.tsx` 直接导入       | v6 证据台与全宽审阅外框、圆桌下一位单行路由条、钴蓝验收主按钮（`.btn.btn--verify`）、交付卡片、首启/认证/空状态/设置统一视觉收口                    |
| `primitives.css`                                                                                       | `main.tsx` 直接导入       | 基础交互原语样式（`Button`、`Badge`、`Modal`、`Drawer`、`Popover`、`SegmentedTabs`、`PresenceMark`、命令面板等）                                    |
| `fix-navigation.css` → `fix-thread.css` → `fix-composer.css` → `fix-evidence.css` → `fix-overlays.css` | `main.tsx` 最后依次导入   | 导航、回合与计划、输入框窄屏与停止态、证据台、浮层的修正规则。排查思考箭头、触屏工具条和输入区时重点核对                                            |

> `palette.css` 已在本次重构中删除（它的 `.palette-overlay/.palette` 与 `primitives.css` 重复且被覆盖）；命令面板样式现在只在 `primitives.css` 一处。`review.css` 中 43 个已无 TSX 引用的旧选择器也已删除。

---

## 3. Design Tokens 清单

### 3.1 表面层次与边框（明暗双主题）

| Token                              | 浅色 (`[data-theme='light']`) | 深色 (`[data-theme='dark']` / 默认) | 用途                                                    |
| ---------------------------------- | ----------------------------- | ----------------------------------- | ------------------------------------------------------- |
| `--bg-canvas`                      | `#f9fafb`                     | `#111317`                           | 应用主画布 / 收件箱背景                                 |
| `--bg-sidebar` / `--bg-sunken`     | `#f2f4f6`                     | `#17191e`                           | 侧栏、用户消息浅气泡、辅助信息槽位                      |
| `--bg-surface`                     | `#ffffff`                     | `#1e2127`                           | 卡片、阅读画布、顶栏、决策主卡                          |
| `--bg-overlay`                     | `#ffffff`                     | `#1e2127`                           | 浮层、弹窗、抽屉、命令面板                              |
| `--scrim-backdrop`                 | `rgba(15, 17, 21, 0.24)`      | `rgba(0, 0, 0, 0.45)`               | 模态遮罩（命令面板另用 `color-mix(ink 28%)`，对齐原型） |
| `--border-hairline`                | `#e4e7eb`                     | `rgba(255, 255, 255, 0.08)`         | 1px 光学细分割线                                        |
| `--border-subtle-emphasis`         | `#d7dbe1`                     | `rgba(255, 255, 255, 0.18)`         | 交互控件、输入框、悬停描边                              |
| `--border-focus`                   | `rgba(15, 17, 21, 0.62)`      | `rgba(255, 255, 255, 0.56)`         | 键盘焦点环                                              |
| `--bg-intent-hover` / `--bg-hover` | `#e8ebef`                     | `#2a2e35`                           | 轻量悬停反馈                                            |
| `--bg-intent-active`               | `rgba(0, 0, 0, 0.07)`         | `rgba(255, 255, 255, 0.07)`         | 激活/按压反馈                                           |

> 上表是 **v6 生效值**（由 `presence-shell.css` 的主题块覆盖 `tokens.css` 基线）。基线仍保留 v4 的中性色阶，仅在未被 v6 覆盖的旧组件上生效。

主题切换遵循 `system` / `light` / `dark` 三态持久化（`localStorage['color-scheme']`），并同步响应 `prefers-color-scheme` 与跨标签页 `storage` 事件。

### 3.2 文本对比阶（三档可阅读对比度，均满足 WCAG AA ≥ 4.5:1）

| Token              | 浅色                     | 深色                        | 用途                         |
| ------------------ | ------------------------ | --------------------------- | ---------------------------- |
| `--text-primary`   | `#1b2029`                | `#f3f5f8`                   | 正文、标题、主操作           |
| `--text-secondary` | `#48505d`                | `#a6aebc`                   | 副标题、说明文案、Agent 署名 |
| `--text-muted`     | `#68717f`                | `#a0a8b5`                   | 时间戳、折叠摘要、次要元信息 |
| `--text-disabled`  | `rgba(15, 17, 21, 0.36)` | `rgba(255, 255, 255, 0.34)` | 禁用态                       |

### 3.3 严格语义色（白名单管控）

| 语义       | Token                                                                                     | 浅色 / 深色                                                                                         | 严格用途                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 主要操作   | `.btn--primary`（墨色实心）                                                               | `#1b2029` on `#ffffff` / `#f3f5f8` on `#111317`                                                     | 深色实心主按钮（如「仅允许本次」「批准执行」「新对话」）                                                                                  |
| 审阅与验收 | `--sig-verify` / `--sig-verify-solid` / `--sig-verify-soft`                               | `#2f6bff` / `#2B63F2` / `rgba(47,107,255,.1)`；深色 `#6e9bff` / `#2B63F2` / `rgba(110,155,255,.16)` | 全宽审阅、验证、合入、文件路径链接（`--link-file`）。实心按钮底色 `#2B63F2` 满足白字 AA 5.04:1 裁决                                       |
| 需要你介入 | `--sig-attend` / `--sig-attend-ink` / `--sig-attend-soft`（同时映射 `--semantic-warn-*`） | `#9A4A06` / `#9A4A06` / `#fff0d7`；深色 `#f0a34b` / `#f0a34b` / `rgba(240,163,75,.16)`              | 收件箱待处理标记、权限/计划审批卡、路径警告、未解决项、合入门禁原因。浅色文字统一使用 `#9A4A06`（`--sig-attend-ink`）满足 AA ≥ 4.5:1 裁决 |
| 成功与新增 | `--sig-add` / `--sig-add-soft`（映射 `--semantic-success-*`、`--diff-add-bg`）            | `#15803d` / `rgba(21,128,61,.1)`；深色 `#4ade80` / `rgba(74,222,128,.14)`                           | 验证通过、已合入、引擎就绪、Diff 新增行                                                                                                   |
| 失败与危险 | `--sig-del` / `--sig-del-soft`（映射 `--semantic-danger-*`、`--diff-del-bg`）             | `#b42318` / `rgba(180,35,24,.08)`；深色 `#f87171` / `rgba(248,113,113,.14)`                         | 执行失败、危险操作确认、Diff 删除行                                                                                                       |
| 运行中     | 中性前景色 + 轻微呼吸动效（`presence-pulse` / `dot-pulse`）                               | 继承 `--text-primary`                                                                               | 正在执行的智能体与子任务（不滥用彩色）                                                                                                    |
| 语法高亮   | `--tok-kw` / `--tok-str` / `--tok-cmt` / `--tok-num,type,fn,attr`                         | 蓝 / 绿 / 弱化文字 / 次级文字                                                                       | 代码块只用语义色（无紫、无霓虹）                                                                                                          |

品牌标记使用独立的恒极性纸墨 token（`--brand-ink: #1b2029`、`--brand-paper: #f9fafb`、`--brand-rim: #68717f`），不随明暗主题反相，也不得占用 verify 蓝或 needs-you 琥珀。

### 3.4 字体与排版基准

- **界面无衬线字体 (`--font-sans`)（跨平台唯一权威栈，已同步至原型 `prototype/styles.css`、`prototype/presence.css` 及生产 `tokens.css` / `presence-shell.css`）**：`"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", sans-serif`
- **标题字体 (`--font-display`)**：`"Segoe UI Variable Display", "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei UI", sans-serif`
- **等宽代码字体 (`--font-mono`)**：`"Cascadia Mono", "SF Mono", "Consolas", "JetBrains Mono", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace`
- **根字号基线（v6 生效层 `presence-shell.css`）**：`html, body, #root` 采用 `14px / 1.5`（对齐原型 `styles.css:166-167`）；`tokens.css` 保留 `--fs-body: 15px; --lh-body: 1.7;` 兼容旧组件与契约测试。
- **UI 字阶（全站 ≥ 13px）**：`--fs-code: 13px`、`--fs-ui: 14px`、`--fs-body: 15px`、`--fs-heading: 17px`、`--fs-title: 22px`。`--fs-title` 用于记忆与规则页 `h1`，对齐原型 `--fs-title`；设置正文 `h2` 使用 `--fs-heading`（17px）
- **Agent 输出阅读基准（产品层 `presence-output.css`）**。用 [T2](./thread-spec.md) 对照具体元素。
  - 正文最大宽度：`--v6-reading-max: 810px`（居中，左右留白 `--v6-reading-gutter: clamp(28px, 4vw, 56px)`）
  - 正文字号 / 行高：`--v6-reading-fs: 15.5px` / `--v6-reading-lh: 1.78`（每行计算行高约 `27.59px`）
  - 段落间距：`16px`；加粗 `strong` / `b` 字重统一 `650`（`strong code` 维持 `500`）
  - 列表与嵌套列表：`ul/ol` `margin: 0 0 16px; padding-left: 24px;`、`li` `margin: 6px 0; line-height: 1.76;`、`li > p` `margin: 0 0 6px;`（末段 `0`）、`li > :is(ul, ol)` `margin: 6px 0 4px; padding-left: 20px;`
  - 行内代码与文件引用：普通 `:not(pre) > code` `font-size: 0.9em; line-height: 1.5; padding: 2px 5px; margin: 0; border-radius: var(--r-2xs); background: var(--bg-sunken);`；可点击文件引用 `.codex-file-link` / `.md-file-chip` 采用 `var(--link-file)` + `var(--sig-verify-soft)` 浅蓝胶囊底以区别于普通术语
  - 章节标题：`h1 22px`（`margin: 34px 0 12px`）、`h2 20px`（`margin: 32px 0 12px`）、`h3 20px`（`margin: 32px 0 12px`）、`h4 16.5px`（`margin: 22px 0 8px`）
  - 消息回合间距：`34px`（阅读容器 ≤580px 或视口宽 ≥768px 且高 ≤820px 时为 `27px`）。这是回合之间的 gap，普通单人回合收起过程后，署名区底边到首段顶边为 `17px`，阅读容器 ≤580px 时为 `14px`
  - Codex 无竖线表格：`14.5px / 1.65`，`td` 纵向内边距 `11px`，透明表头与极轻横线分隔，宽表在自身容器内横向滚动（支持 `tabIndex={0}` 键盘滚动）

### 3.5 间距、同心圆角、阴影与层级

- **间距阶梯（4px 基准）**：`--space-1: 4px`、`--space-2: 8px`、`--space-3: 12px`、`--space-4: 16px`、`--space-5: 20px`、`--space-6: 24px`
- **圆角 token（9 档，裸 px 一律禁止）**：`--r-2xs: 4px`、`--r-xs: 6px`、`--r-sm: 8px`、`--r-md: 10px`、`--r-lg: 12px`、`--r-xl: 14px`、`--r-2xl: 16px`、`--r-3xl: 18px`、`--r-4xl: 20px`。典型映射：按钮 8、票据 12、决策卡/确认弹窗 16、活动卡 14、记忆与规则文档卡 14、输入框外壳 18、命令面板/合入回执 20。证据台选中页签下划线用 `--r-2xs`（4px）代替原型的裸 `2px`，属于禁裸 px 圆角约束下的 token 映射。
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

| 区域                      | 密度目标       | 具体参数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **收件箱（方案 A 双栏）** | 决策效率优先   | 默认最大宽度 `1190px`，左栏摘要票据 `min-height: 80px`（宽 ≥768px 且高 ≤830px 时降至 72px），右侧决策卡内部使用 `--desk-pad: clamp(21px, 3cqw, 38px)`，底部单行运行条可折叠                                                                                                                                                                                                                                                                                                                                     |
| **Agent 对话区**          | 长文阅读舒适   | `810px` 居中阅读画布，无外层卡片，Agent 署名与折叠过程摘要合一为单行轻量头（`.v6-agent-turn-head`），用户消息右对齐浅气泡                                                                                                                                                                                                                                                                                                                                                                                       |
| **圆桌讨论**              | 讨论连贯性     | 与对话区共用 `810px` 排版基准，通过字母徽标、名称、未回应标记和下一位路由条区隔发言，不做聊天气泡卡片堆砌。圆桌内用户消息与 Agent 共用发言轨道（`28px` 徽标列 + `14px` 列距，`<=580px` 容器列距 `8px`），徽标写「我」、署名写「你」；单人线程仍用右对齐浅气泡，两种形态不可混用                                                                                                                                                                                                                                 |
| **代码审阅区**            | 代码信息完整   | 全宽独立审阅工作区，代码不强制折行（容器内横向滚动），保留文件列表、范围切换、统一/双栏 Diff、逐块/逐文件审阅与合入门禁                                                                                                                                                                                                                                                                                                                                                                                         |
| **设置与记忆/规则**       | 可理解与可维护 | 主干原型与产品的设置页均隐藏应用左侧栏，顶部保留带标签的搜索入口（`Mod+K`，快捷键文案由 `formatModShortcut` 按平台生成）和 `Esc 返回`，退出回到进入前的视图。待办/运行胶囊是产品扩展；`<=520px` 页头排成两行（首行面包屑 + 返回，次行搜索 + 状态胶囊）。产品正文采用 200px 竖排分类导航 + 772px 正文（总宽 1000px，≤860px 自动切横排）。记忆与规则保留应用侧栏，标题 `--fs-title: 22px`，内容列 `880px`，卡片 `--r-xl` + 纸面阴影；审计字段缺口说明用默认收起的 `<details>`，路径复制按钮在窄屏换行且文案不折行 |

---

## 5. 响应式断点与容器查询

| 断点 / 容器                | 规则                                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面宽屏 `≥ 1660px`        | 侧栏 `260px`；进入待验收（`ready_to_merge`）线程按当前宽度自动展开证据台并切到 `all_plan`（本次停留期内手动折叠或 Esc 退出全宽审阅后不反复弹开）                       |
| 标准桌面 `1320px – 1659px` | `--sidebar-w: 260px`、`--diffpane-w: 460px`；普通阅读默认折叠证据台                                                                                                    |
| 紧凑桌面 `1024px – 1319px` | `--sidebar-w: 232px`、`--diffpane-w: 390px`；侧栏收起按钮位于 `.v6-brand` 右端，`#sidebar-top` 在有待处理/运行胶囊时自动隐藏 `.kbd` 避免截断                           |
| 平板 / 窄屏 `< 1024px`     | 侧栏收为抽屉（宽度与停靠态 `--sidebar-w` 统一）；`@container desk (max-width: 760px)` 收件箱左栏自动切为下拉选择器（原型 `#mobile-items`，产品 `.desk-mobile-select`） |
| 收件箱容器 `desk <= 930px` | 左队列列宽固定 `285px`，风险区间距 `12px`，权限插画 `25%`，运行条隐藏来源并把时间推右                                                                                  |
| 设置 `<= 860px`            | 分类导航由 200px 竖排改为横排页签；角色工坊单栏仍由 `<= 1023px` 独立控制                                                                                               |
| 产品阶段顶栏 `<= 720px`    | `.stage-header` 最小高 `56px`、内距 `8px 12px`、允许换行；原型的窄屏切换点是 `<= 767px`，两者不是同一断点                                                              |
| 设置页头 `<= 520px`        | 两行网格：首行面包屑 + `Esc 返回`，次行搜索 + 待处理/运行胶囊，避免返回被挤到第三行                                                                                    |
| 移动竖屏 `390 × 844`       | `@container desk (max-width: 600px)` 与 `@container reading (max-width: 580px)` 收敛内边距、折叠次要元信息、保持零横向溢出                                             |

---

`desk` 与 `reading` 均按各自容器宽度判断，桌面打开右栏也可能命中。阅读区在 ≤760px 先收窄边距并隐藏计划标题，≤580px 再切换回合密度。完整临界值组合见 [T1](./thread-spec.md)。

## 6. 公共基础组件（`packages/web/src/client/components/ui/`）

`Button`、`Badge`、`DiffStatBadge`、`PresenceMark`、`Surface`、`SegmentedTabs`、`PillSelect`、`Modal`、`Drawer`、`Popover`、`CommandDialog`、`ComposerShell`、`EmptyState`、`EllipsisText`、`ExecutionSpine`、`MarkdownView`、`ResizableSplit`。

---

## 7. 原型演示简化 vs 生产正式契约显式裁决（`ADJ-01..07`）

以下 7 项生产交互与视觉裁决为唯一权威验收标准，不视为偏离离线原型：

| 编号       | 界面位置                               | 生产正式契约                                                                                                                                                                                                 | 裁决依据                                                   |
| ---------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| **ADJ-01** | 频道顶栏右侧 · 「证据台」按钮          | 收起态统一使用次级描边表面按钮 `.btn.btn--sm`（禁止纯黑实心 `.btn--primary`）；当前作用域有改动（`changedFileCount > 0`）时内联展示 `+<add> −<del>` 差异统计；展开态切为 `--bg-sunken` 底并显示 `收起证据台` | 消除日常问答右上角常驻黑块噪音，同时自然传达存在未审变更   |
| **ADJ-02** | 频道顶栏右侧 · 状态胶囊                | `需要你` 与 `进行中` 常显；`已完成` 胶囊仅在线程绑定了 `ExecutionPlan` 且计划已完结时展示，无计划自由问答空闲态隐藏                                                                                          | 普通对话可随时追问，常驻「已完成」易造成会话已关闭误导     |
| **ADJ-03** | 输入框右下角 · 发送圆钮禁用态          | 空输入且无附件或当前引擎不可用时，`disabled` 呈现明确禁用灰态（`background: var(--bg-sunken); color: var(--text-disabled); cursor: not-allowed; opacity: 1`）                                                | 防止黑底圆钮诱导用户误点无响应                             |
| **ADJ-04** | 输入框底栏 · 添加附件与更多入口        | 空闲静止态保持安静可见（`opacity: 0.72; color: var(--text-muted)`），悬停/聚焦/激活时 `opacity: 1`                                                                                                           | 废除 `opacity: 0` 隐形反模式，兼顾桌面与触屏可发现性       |
| **ADJ-05** | 设置页（`SettingsView`）导航外壳       | 进入设置隐藏应用左侧主导航栏，顶栏右侧提供 `Esc 返回` 精确回到来源视图；正文采用 `200px` 三分类（`引擎 / 角色工坊 / 通用`）+ 右侧内容区                                                                      | 避免「应用左栏 + 设置分类栏 + 角色列表栏」三栏并列挤压表单 |
| **ADJ-06** | 空白新线程引导（`EmptyThreadStarter`） | 展示 1–2 个高信息量示例按钮，下方常显 `13px` 说明「点击示例仅填入下方输入框，不会自动发送」；已有草稿时点击不静默覆盖                                                                                        | 保障键盘与触屏无悬停场景的知情安全                         |
| **ADJ-07** | 桌面端 Toast 通知定位                  | 桌面端固定于视口顶部居中（`pointer-events: none`，内部按钮 `auto`），窄屏置于底部                                                                                                                            | 避免右下角 Toast 遮挡输入框发送圆钮或证据台底栏合入按钮    |
