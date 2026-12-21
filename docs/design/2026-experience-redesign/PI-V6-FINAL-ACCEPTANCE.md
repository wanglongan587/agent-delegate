# Agent Delegate · Presence v6 独立验收报告

- 验收日期：2026-12-21
- 验收类型：第一轮独立只读验收（未修改任何生产代码、未修改既有测试、未删除任何文件；仅新增本报告与 `evidence/final-acceptance/` 截图与测量数据）
- 验收对象：`refactor/presence-v6-visual-align` 工作树当前内容（含工作区内已有的 15 个已修改文件与新增 `packages/web/src/v6-visual-align.test.tsx`）

---

## 1. 验收结论

**结论：有条件通过。**

总体理由：

1. **核心目标均已落地并有量化证据**：收件箱方案 A 双栏队列、一次只显示一个决策详情、Agent 输出 810px 阅读画布 / 15.5px 正文 / 1.78 行高 / 16px 段落间距 / 无竖线表格、工具调用默认折叠、圆桌连续讨论流、全宽代码审阅完整信息密度、证据台 460px 侧栏与 1920 宽屏 810px 正文保持、明暗主题一致、6 个视口零横向溢出。关键尺寸与原型误差大多在 0–1% 内（详见 §4 测量表）。
2. **功能逻辑完整**：权限拒绝/仅允许本次、计划要求调整/批准、流式输出、插话（Steer）、停止（Abort）、线程切换、圆桌转交、Diff 逐 hunk 接受、合入门禁与真实 merge、失败诊断与重试入口、刷新后会话/数据恢复均已实测或由通过的单测覆盖。
3. **构建与测试全绿**：`pnpm -r build`、`pnpm -r typecheck`、`pnpm -r test` 全部退出码 0（合计 1490 项通过，0 失败）。
4. **仍存在 1 项 P1 与若干 P2/P3 差异**：主要是输入框在空闲线程持续显示队列状态警告与常驻上下文 chip，使其高度达到原型的 1.8 倍（移动端 2.08 倍）；移动端顶栏/圆桌路由条多行堆叠进一步压缩阅读区。另有停止状态显示为“执行失败”、需求卡在仿真环境只产出占位字段、设置页引擎卡片被拉伸产生大片空白、首启卡片比原型高 40% 等 P2 问题。无 P0 级阻断缺陷。

条件：正式交付前建议完成 §7 中 P1-1 与 P2 前四项修复；若以“视觉对齐 Presence v6”为验收口径，当前状态属于“核心达标、细节待收口”。

---

## 2. 环境信息

| 项目 | 值 |
| --- | --- |
| Worktree 路径 | `D:/project/ad-worktrees/refactor-presence-v6-visual-align` |
| 分支 | `refactor/presence-v6-visual-align` |
| 当前 SHA | `d2d2f004cc74a6292e69e33ada316742040f16d0`（工作区另有未提交改动：15 个修改文件 + `packages/web/src/v6-visual-align.test.tsx`） |
| 浏览器 | Playwright Chromium `159.0.8154.108`（headless，deviceScaleFactor=1） |
| Node.js | `v24.18.0` |
| pnpm | `11.10.0` |
| 视口 | `1920×1080`、`1440×900`、`1280×800`、`1024×768`、`900×800`、`390×844` |
| 主题 | 浅色（`light`）与深色（`dark`），通过应用主题切换/本地持久化实际切换并验证 `data-theme` |
| 原型入口 | `docs/design/2026-experience-redesign/prototype/index.html?proto=0`（`prototype/dist/Agent-Delegate.html`、`prototype/dist/Agent-Output.html` 均存在） |
| 正式应用启动 | `tests/e2e-wave2/harness/wave2-client.mjs` 启动真实 Daemon + 编译后的 `packages/web/dist/client`，使用仿真 CLI（claude/codex/opencode/pi）铺设与原型等价的数据 |
| 文档缺口说明 | 任务书列出的 `CODEX-V6-PROTOTYPE-MIGRATION.md` **不在当前 worktree** 中；已从 `D:/project/ad-worktrees/docs-migrate-presence-v6/docs/design/2026-experience-redesign/CODEX-V6-PROTOTYPE-MIGRATION.md` 读取（28 行，内容为原型的迁移索引与视觉基准），建议合入主分支时补齐到本 worktree。 |

等价测试数据说明（固定原型数据只作视觉参考，正式应用全部来自真实后端状态）：

- 权限：`git push origin main`（主权限卡）与 `rm -rf /tmp/ad-cache /tmp/ad-tmp`（第二张权限卡，用于拒绝流程）。
- 计划：待批准计划「渲染管线统一化（待批准）」；已交付计划「行尾归一化重构交付」（`ready_to_merge`，两个子任务已合并）。
- 线程：Markdown 长文样例、工具调用样例、流式实时演示、流式长跑线程（midflight-steer）、限流失败演示、空白线程、交付验收线程。
- 圆桌：「架构红蓝评审：归一化归属」，含 3 条用户消息与 2 条 Agent 发言（正方/反方）。
- 越界事实：Pi 执行者越界写入 `outside-forbidden.txt`（进入「稍后查看」）。
- 首启：另起全新隔离 Daemon（无工作区）验证首次启动页。

---

## 3. 页面验收表

截图目录：`docs/design/2026-experience-redesign/evidence/final-acceptance/`
（下表路径均相对于该目录；`P=` `prototype/`，`A=` `app/`。）

| # | 页面名称 | 原型截图 | 正式应用截图 | 结构 | 视觉 | 交互 | 验收结果 | 差异等级 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 收件箱（方案 A 双栏） | `prototype/001__inbox-permission__1440x900__light.png`<br>`prototype/003__inbox-later__1440x900__light.png`<br>`prototype/025__inbox-permission__1440x900__dark.png` | `app/001__inbox-permission__1440x900__light.png`<br>`app/003__inbox-later__1440x900__light.png`<br>`app/029__inbox-permission__1440x900__dark.png` | 一致 | 基本一致（误差 ≤0.6%） | 一致（已处理记录见 §5） | 通过 | P3 | 侧栏 260 vs 253.4、desk 1087.8 vs 1094.4；正式应用侧栏收件箱行多一个运行胶囊（生产增强）。队列内容来自真实数据。 |
| 2 | 权限请求卡片 | `prototype/001__inbox-permission__1440x900__light.png`<br>`prototype/025__inbox-permission__1440x900__dark.png` | `app/001__inbox-permission__1440x900__light.png`<br>`app/029__inbox-permission__1440x900__dark.png`<br>`app/071__inbox-permission__390x844__light.png` | 一致 | 一致（命令预览盒、风险条、底部操作） | 一致（拒绝/仅允许本次实测通过） | 通过 | P3 | 权限卡片多出「执行后果」一行，原型合并为「影响范围」；信息更完整。 |
| 3 | 计划审批卡片 | `prototype/002__inbox-plan__1440x900__light.png`<br>`prototype/026__inbox-plan__1440x900__dark.png` | `app/002__inbox-plan__1440x900__light.png`<br>`app/030__inbox-plan__1440x900__dark.png`<br>`app/072__inbox-plan__390x844__light.png` | 一致 | 基本一致（步骤/允许路径/验证命令齐全） | 一致（要求调整回填输入框、批准后启动） | 通过 | P3 | 正式版多出「本会话后续计划自动批准执行」复选框与「取消计划…」链接；步骤顺序按后端返回。 |
| 4 | Agent 长文本输出 | `prototype/005__thread-markdown__top__1440x900__light.png`<br>`prototype/027__thread-markdown__1440x900__dark.png` | `app/005__thread-markdown__top__1440x900__light.png`<br>`app/031__thread-markdown__1440x900__dark.png`<br>`app/073__thread-markdown__390x844__light.png` | 一致 | 正文排版一致；底部输入框偏高 | 一致（可滚动、有“回到最新”） | 通过（附条件） | P1/P2 | 正文 810 / 15.5px / 27.59px / 段距 16 与原型完全一致（§4）。输入框区域高度 177.5 vs 98，移动端 203.5 vs 98，详见 P1-1。 |
| 5 | Markdown 表格 | `prototype/006__thread-markdown__table__1440x900__light.png` | `app/006__thread-markdown__table__1440x900__light.png`<br>`app/031__thread-markdown__1440x900__dark.png` | 一致 | 一致 | 一致（宽表容器内横向滚动） | 通过 | P3 | 表格 14.5px / 23.925px（1.65）、td padding `11px 18px 11px 0`、无竖线、无外框，与原型一致。 |
| 6 | 代码块 | 原型线程无代码块场景（N/A；参照设计系统与 `Agent-Output.html`） | `app/007__thread-markdown__code__1440x900__light.png`<br>`app/031__thread-markdown__1440x900__dark.png` | 一致（正式版保留代码卡片） | 符合设计规范：13px / 1.6、圆角 10、hairline 边框、复制按钮 | 复制按钮存在 | 通过 | P3 | 原型固定数据未含 code block；正式版用 `md-code-card` 实现，已核对 `V6-DESIGN-SYSTEM.md` 与 `presence-output.css`。 |
| 7 | 工具调用折叠 | `prototype/008__thread-tools__collapsed__1440x900__light.png`<br>`prototype/009__thread-tools__expanded__1440x900__light.png` | `app/009__thread-tools__collapsed__1440x900__light.png`<br>`app/010__thread-tools__expanded__1440x900__light.png`<br>`app/032__thread-tools__1440x900__dark.png` | 一致 | 基本一致 | 一致（点击展开/收起） | 通过 | P3 | 正式版展开后多出底部元信息行（复制 / 引擎 / 模型 / 时间），属生产增强。 |
| 8 | 正在运行的线程 | `prototype/089__thread-running__live__1440x900__light.png`<br>`prototype/090__thread-running__live__1440x900__dark.png` | `app/028__thread-running__live__1440x900__light.png`<br>`app/109__interaction__running-before-stop.png`<br>`app/100__interaction__running-thread.png` | 一致 | 一致（状态点/思考中/运行中提示/停止按钮） | 一致（插话实测生效；停止实测生效） | 通过（附条件） | P2 | 停止后正文显示为“执行失败 / Turn aborted by user.”红色失败卡，原型是“已停止”状态，见 P2-2。 |
| 9 | 输入框 | `prototype/005__thread-markdown__top__1440x900__light.png`<br>`prototype/071__thread-markdown__390x844__light.png` | `app/005__thread-markdown__top__1440x900__light.png`<br>`app/073__thread-markdown__390x844__light.png` | 一致 | 不一致（高度、常驻 chip、队列警告行） | 一致（Enter 发送 / 运行中 Enter 排队 / Ctrl+Enter 插话） | 有条件通过 | P1 | 正式版常驻“待发队列状态未确认，停止前将确认”+ 3 个上下文 chip；1440 下 frame 177.5px vs 原型 98px；390 下 203.5px。详见 P1-1。 |
| 10 | 计划停靠条（PlanDock） | `prototype/007__thread-markdown__dock__1440x900__light.png` | `app/011__thread-delivery__card__1440x900__light.png`<br>`app/012__thread-delivery__dock__1440x900__light.png`<br>`app/033__thread-delivery__1440x900__dark.png` | 一致 | 一致（810×43，标题/进度/全宽审阅/展开） | 一致（展开子任务、全宽审阅） | 通过 | P3 | 正式版交付卡与 PlanDock 同屏展示，原型 t1 同屏；布局节奏一致。 |
| 11 | 圆桌讨论 | `prototype/010__roundtable__1440x900__light.png`<br>`prototype/028__roundtable__1440x900__dark.png`<br>`prototype/072__roundtable__390x844__light.png` | `app/013__roundtable__1440x900__light.png`<br>`app/034__roundtable__1440x900__dark.png`<br>`app/074__roundtable__390x844__light.png` | 一致 | 基本一致（连续讨论流、字母徽标、立场、未决条） | 一致（下一位/理由/点名） | 通过 | P2 | 正文宽度 810、发言正文 768、未决条 810×63（fs15/lh27/pad18×20/r8）与原型一致；移动端头部+路由条 148px vs 原型 56px（P2-1）。 |
| 12 | 需求卡与转交 | `prototype/011__roundtable-reqcard__1440x900__light.png`<br>`prototype/024__roundtable-handoff__thread__1440x900__light.png` | `app/014__roundtable-reqcard__1440x900__light.png`<br>`app/015__roundtable-handoff__thread__1440x900__light.png`<br>`app/017__roundtable-handoff__planning__1440x900__light.png` | 一致 | 卡片结构一致；内容文案差异 | 一致（转交生成干净规划线程、可回原讨论） | 有条件通过 | P2 | 仿真环境下提炼字段为占位文案（“本轮未能从对话中确定”/“本轮没有记录到相关路径”），原型为具体内容；转交后新线程标题与圆桌同名。见 P2-3、P2-4。 |
| 13 | 证据台 | `prototype/012__evidence-bench__1440x900__light.png`<br>`prototype/013__evidence-plan__1440x900__light.png` | `app/018__evidence-bench__changes__1440x900__light.png`<br>`app/019__evidence-plan__plan__1440x900__light.png`<br>`app/035__evidence-bench__1440x900__dark.png` | 一致 | 一致（1440 下 460px，1920 自动展开且正文仍 810px） | 一致（tab 切换、查看变更） | 通过 | P3 | 1440 打开时正文 671px vs 原型 682.6px（两者都随证据台收窄）；1024 下 353 vs 354；900 下正式版改走“对话/变更”全幅切换，原型为 460px 覆盖层。 |
| 14 | 全宽代码审阅 | `prototype/014__full-review__unified__1440x900__light.png`<br>`prototype/015__full-review__split__1440x900__light.png`<br>`prototype/029__full-review__1440x900__dark.png` | `app/020__full-review__unified__1440x900__light.png`<br>`app/021__full-review__split__1440x900__light.png`<br>`app/036__full-review__1440x900__dark.png`<br>`app/075__full-review__390x844__light.png` | 一致 | 一致（文件栏、作用域、统一/双栏、hunk 操作、底部合入门禁） | 一致（逐 hunk 接受、门禁解锁、合入确认与回执实测通过） | 通过 | P3 | 全宽容器在 1920/1440/1280/1024/900/390 宽度全部与原型一致；`diff-code` 13px/20.15、`white-space: pre`、`overflow-x: auto`、`word-break: normal`。 |
| 15 | 设置页面 | `prototype/016__settings-engines__1440x900__light.png`<br>`prototype/017__settings-roster__1440x900__light.png`<br>`prototype/018__settings-general__1440x900__light.png` | `app/022__settings-engines__1440x900__light.png`<br>`app/023__settings-roster__1440x900__light.png`<br>`app/024__settings-general__1440x900__light.png`<br>`app/037__settings-engines__1440x900__dark.png` | 一致（200px 导航 + 772px 正文 = 1000px） | 引擎卡片密度/空白明显差异 | 一致（分类切换、上下方向键、Esc 返回） | 有条件通过 | P2 | 正式版按设计系统隐藏应用侧栏（总宽 1000 居中于 1440）；引擎卡片被行高拉伸，首行约 370px 高 vs 原型 187px；900 宽断点差异见 P3。 |
| 16 | 首次启动 | `prototype/020__first-run__1440x900__light.png`<br>`prototype/021__first-run-found__1440x900__light.png`<br>`prototype/031__first-run__1440x900__dark.png` | `app/087__first-run__1440x900__light.png`<br>`app/088__first-run__1920x1080__light.png`<br>`app/092__first-run__390x844__light.png`<br>`app/093__first-run__1440x900__dark.png`<br>`app/094__first-run__390x844__dark.png` | 一致 | 卡片更高、内容更满；缺网格底纹 | 一致（选择项目/粘贴路径/新建自由空间/先进入工作台） | 通过（附条件） | P2 | 卡片宽度 640 一致，但 1440 高度 542.3 vs 原型 387.3（+40%）；390 移动端 679.8 vs 476.9（+42.5%）。见 P2-5。 |
| 17 | 空线程 | `prototype/022__empty-thread__1440x900__light.png`<br>`prototype/032__empty-thread__1440x900__dark.png` | `app/026__empty-thread__1440x900__light.png`<br>`app/038__empty-thread__1440x900__dark.png`<br>`app/077__empty-thread__390x844__light.png` | 一致 | 基本一致 | 一致（起始提示词可点击） | 通过 | P3 | 正式版提供 2 条真实起始提示词（原型为 1 条示例）；依旧存在输入框高度问题（P1-1）。 |
| 18 | 错误状态 | 原型未提供错误/限流场景（N/A） | `app/027__error-state__1440x900__light.png`<br>`app/111__interaction__after-stop.png` | 正式版新增失败诊断卡 | 清晰（红色诊断卡+重试按钮），但用户主动停止被归类为失败 | 一致（保留原始错误、可换引擎重试/重试） | 通过（附条件） | P2 | 原型固定数据仅展示“验证失败”交付卡；正式版 `FailureDiagnosticCard` 为生产独有能力。见 P2-2（停止态显示）。 |
| 19 | 深色主题 | `prototype/025–032, 078–085`（如 `025__inbox-permission__1440x900__dark.png`、`027__thread-markdown__1440x900__dark.png`、`029__full-review__1440x900__dark.png`） | `app/029–038, 079–086, 093–094`（如 `029__inbox-permission__1440x900__dark.png`、`031__thread-markdown__1440x900__dark.png`、`036__full-review__1440x900__dark.png`） | 一致 | 一致（深色表面/边框/正文/代码块/审阅配色） | 一致（切换即时生效，刷新后 `color-scheme=dark` 保持） | 通过 | P3 | 未见对比度或层级问题；深色代码卡片底色比原型略深一档。 |
| 20 | 移动端布局（390×844） | `prototype/069–077, 078–081, 091` | `app/071–082, 092, 094` | 一致（收件箱下拉选择、审阅全屏、设置堆叠） | 部分不一致（顶栏/输入框偏高） | 一致（抽屉导航、移动下拉选项） | 有条件通过 | P1/P2 | 6 个视口均零横向溢出（原型 98 条、正式版 101 条测量记录 overflow=0）。移动端 thread 头部 112 vs 56、圆桌 148 vs 56；输入框 203.5 vs 98。见 P1-1、P2-1。 |

补充：视口矩阵（1920/1280/1024/900/390 浅色，1920/390/1024 深色，关键页面 × 6 视口）截图均已保存在 `prototype/` 与 `app/`；测量明细见 `prototype-measurements.json`、`app-measurements.json`、`phase2-results.json`、`phase3-results.json`。

---

## 4. 视觉差异

### 4.1 关键 DOM 测量对照（1440×900 浅色，除注明外）

| 指标 | 原型实测 | 正式应用实测 | 差异 | 判定 |
| --- | --- | --- | --- | --- |
| 侧栏宽度 | 253.4px | 260px | +6.6px（+2.6%） | P3 |
| 收件箱内容最大宽 | 1094.4px（`max-width:1190` 内） | 1087.8px | -6.6px（-0.6%） | P3 |
| 收件箱左列票据宽 / 高 | 361.1 / 80px | 359.0 / 80px | -2.1 / 0 | 通过 |
| 决策卡宽 / 圆角 | 711.4px / 16px | 707.1px / 16px | -4.3px（-0.6%） | 通过 |
| 决策卡内边距 | 32.83px | 32.64px | -0.19px | 通过 |
| 决策标题 h2 | 24.30px / 34.01px | 24.15px / 33.81px | -0.15px | 通过 |
| 命令预览盒 | 643.7×54，radius 10 | 639.9×54，radius 10 | -3.8px 宽 | 通过 |
| 线程阅读画布 `stream-inner` | 810px | 810px | 0 | 通过 |
| Agent 正文 | 15.5px / 27.59px（1.78） | 15.5px / 27.59px（1.78） | 0 | 通过 |
| 段落下间距 | 16px | 16px | 0 | 通过 |
| 章节标题 | 20px / margin 32px 0 12px | 20px / margin 32px 0 12px，weight 650 | 0 | 通过 |
| 署名行（byline） | 14px / 21px，高 25.5px | 14px / 21px，高 26.5px，`#48505d` | +1px 高 | 通过 |
| 表格 | 14.5px / 23.925px；td `11px 18px 11px 0` | 14.5px / 23.925px；td `11px 18px 11px 0` | 0 | 通过 |
| 代码块（规范） | 设计系统：13px / 1.6，radius 10 | 13px / 20.8px，radius 10，`pre` padding `14px 16px` | 符合 | 通过 |
| 输入框宽度 / 圆角 | 810px / 18px | 810px / 18px | 0 | 通过 |
| 输入框高度（含 foot；正式版含 frame） | 98px（`composer`） | `composer-shell-main` 128px；`composer-frame` 177.5px | +30px / +79.5px（+81%） | **P1** |
| 输入框高度 @390 | 98px | `composer-frame` 203.5px | +105.5px（+108%） | **P1** |
| PlanDock | 810×43px | 810×43px | 0 | 通过 |
| 证据台宽 @1440 | 460px | 460px | 0 | 通过 |
| 打开证据台后的正文宽 @1440 | 682.6px | 671px | -11.6px | 通过（原型亦收窄） |
| 证据台 @1920 自动展开时正文宽 | 810px | 810px | 0 | 通过 |
| 全宽审阅容器宽（1920/1440/1280/1024/900/390） | 1920/1440/1280/1024/900/390 | 1920/1440/1280/1024/900/390 | 0 | 通过 |
| 全宽审阅 diff 代码 | 13px / 20.15px | 13px / 20.15px | 0 | 通过 |
| 圆桌未决条 | 810×63，fs15/lh27，pad 18×20，r8 | 810×63，fs15/lh27，pad 18×20，r8 | 0 | 通过 |
| 设置整体（导航+正文） | 1000px（200+772），侧栏可见，x=346.7 | 1000px（200+772），无应用侧栏，x=220 | 位置差 126.7px | P3（设计系统明示隐藏侧栏） |
| 设置引擎卡高度 | 187px | 约 370px（首行被拉伸） | 约 +183px | **P2** |
| 首启卡片 | 640×387.3px，radius 20，pad 32 | 640×542.3px，radius 20，pad 32 | 高 +155px（+40%） | **P2** |
| 首启卡片 @390 | 342×476.9px | 342×679.8px | 高 +202.9px（+42.5%） | **P2** |
| 悬停/焦点/圆角/阴影 token | — | 圆角全部走 token；无渐变；无违规动效 | 符合 | 通过 |
| 全视口横向溢出 | 98 条测量 overflow=0 | 101 条测量 overflow=0 | 0 | 通过 |

### 4.2 逐项视觉差异

1. **输入框密度与高度（P1-1）**
   - 当前表现：所有空闲线程输入框上方常驻一行“待发队列状态未确认，停止前将确认”，输入框内部第一行常驻 `Aurora Notes` / `当前工作区`（群聊为 `main` / `群聊只读 · 禁改文件`）两个上下文 chip；`composer-shell-main` 高 128px，`composer-frame` 高 177.5px（1440）/203.5px（390）。原型为单行 `main · Main Planner` 可展开上下文菜单，整体 98px。
   - 原型表现：输入框只有 textarea + 底部一行（上下文触发器、提示、发送/停止按钮），无持久警告行、无常驻 chip 行。
   - 差异原因：`UnifiedComposer` 把生产增强的上下文 chip 与队列知识状态直接铺在输入框内；`resolvedQueueKnowledge.kind === 'unknown'` 在空闲态也命中未知分支并渲染提示条。
   - 对应组件：`UnifiedComposer`（`packages/web/src/client/components/stream/UnifiedComposer.tsx`，约 2140–2185 行及 2196 行以后）；`ComposerShell`（`ui/ComposerShell.tsx`）。
   - 对应样式：`packages/web/src/client/styles/presence-output.css`（786–810 行输入框约束）、`packages/web/src/client/styles/fix-composer.css`（58–66 行 `.composer-context-chips`、130 行 `.queue-strip`）。
   - 建议修复：空闲且队列状态正常时不渲染提示条（仅 `pending_queue` / `reconnected` 显示）；把工作区/边界 chip 收进现有上下文触发器的 popover，仅在展开时展示；输入框默认高度回到 98–110px 量级。

2. **移动端头部与圆桌路由条堆叠（P2-1）**
   - 当前表现：390 宽时线程头部 112px（原型 56px）、圆桌头部含路由条 148px（原型 56px）；加上 203.5px 输入框，可用正文区比原型少约 160–210px。
   - 原型表现：单行 `☰ 标题 状态 [证据台]`；圆桌路由条一行展示“下一位 + 理由”，空间不足时理由自然换行但不额外堆叠操作行。
   - 差异原因：`fix-navigation.css` 的 `@media (max-width:720px)` 将 `.center-header` 改为 `flex-wrap: wrap` 并强制标题区 `flex: 1 1 100%`；`presence-surfaces.css` 在窄容器把 `#room-queue` 切为两列并让理由独占一行，同时“预测/点名”操作另起一行。
   - 对应组件：`CenterEditorialStream`（`center-header`）、`StageHeader`、`RoomRoutingSpine`。
   - 对应文件：`packages/web/src/client/styles/fix-navigation.css`（173–214 行）、`packages/web/src/client/styles/presence-surfaces.css`（597–713 行）、`packages/web/src/client/components/room/RoomRoutingSpine.tsx`。
   - 建议修复：≤720px 时把状态/运行胶囊与次要操作收进“更多”菜单，标题与返回/证据按钮保持单行；圆桌理由截断为单行并提供原话展开（保留 `title`/详情），把预测与点名合并到同一行。

3. **停止运行显示为“执行失败”（P2-2）**
   - 当前表现：运行中点击停止后，正文出现红色“Turn aborted by user.”与“Claude Code 执行失败 / 已保留失败现场”诊断卡；同时底部有“已停止当前运行”回执与 toast。
   - 原型表现：停止后仅显示“已停止 · 完成 1/3 步 · 已改动 0 个文件”的中性状态，不出现失败卡。
   - 差异原因：`CenterEditorialStream` 将 `aborted` 回合统一走 `FailureDiagnosticCard`。
   - 对应组件：`CenterEditorialStream`（FailureDiagnosticCard 分支）、`UnifiedComposer`（stop receipt）。
   - 对应文件：`packages/web/src/client/components/stream/CenterEditorialStream.tsx`、`packages/web/src/client/styles/presence-output.css`。
   - 建议修复：对 `stopReason === 'aborted'|'stopped'` 的回合渲染中性“已停止”行（含已完成步骤/改动摘要），保留重试按钮但不使用危险色。

4. **设置页引擎卡片密度与空白（P2-3）**
   - 当前表现：4 张引擎卡等高对齐，首行 Claude Code 卡片被拉伸到约 370px，下半部约 150px 空白；卡片内展示版本、模型、并发数、额度条、风险提示等调试信息；设置页隐藏应用侧栏。
   - 原型表现：引擎卡片自然高度约 187px，紧凑 2×2 网格，保留应用侧栏，仅展示就绪、额度、两条能力胶囊与折叠详情。
   - 差异原因：`.engine-grid` 行高拉伸 + 生产诊断信息常驻；隐藏侧栏是 `V6-DESIGN-SYSTEM.md` 明示设计（与原型不同）。
   - 对应组件：`SettingsView`、`EnginesView`；`presence-surfaces.css`（settings/engine 区块）。
   - 对应文件：`packages/web/src/client/components/views/SettingsView.tsx`、`packages/web/src/client/components/settings/EnginesView.tsx`、`packages/web/src/client/styles/presence-surfaces.css`。
   - 建议修复：`align-items: start` 避免等高拉伸；把版本/并发/额度细节收进“详情”折叠；风险提示仅在真实异常时展示；侧栏差异建议在设计系统与原型之间二选一并更新基准图。

5. **首次启动卡片更高更满（P2-4）**
   - 当前表现：卡片 640×542.3px（390 下 342×679.8px），第三项承诺展开为 6 条列表 + 一行统计，底部 4 个操作在移动端换行成两行；背景无原型细网格。
   - 原型表现：640×387.3px（390 下 342×476.9px），一行描述六种叫你的事项，两个操作按钮，背景有细网格。
   - 差异原因：`FirstRunView` 为生产新增阻塞/非阻塞说明与“新建自由空间/先进入工作台”入口，且未实现原型网格底纹（渐变/图案实现差异）。
   - 对应组件：`FirstRunView`（`components/firstrun/FirstRunView.tsx`）。
   - 对应文件：`packages/web/src/client/components/firstrun/FirstRunView.tsx`、`packages/web/src/client/styles/presence-surfaces.css`（firstrun 段）。
   - 建议修复：把 6 条事项压成两行摘要 + 可展开“查看全部”，副操作合并为下拉/次级链接，使 1440 高度回到约 400–430px；可选加低对比度 CSS 点阵背景（不违反无渐变红线）。

6. **圆桌需求卡提炼内容占位（P2-5，环境相关）**
   - 当前表现：仿真环境下「已敲定决策」「排除范围」为“本轮未能从对话中确定”，“相关路径”为“本轮没有记录到相关路径”，只有背景目标与未决项有内容；转交后的需求卡同样为空字段。
   - 原型表现：需求卡含具体决策、排除范围、路径（来自固定演示数据）。
   - 差异原因：需求卡由后端提取模型生成，仿真 CLI 的通用回复无法返回结构化 JSON，后端走保底文案。
   - 对应组件：`RoomProductsPanel`、`RoomRequirementCard`，后端需求提取流程。
   - 对应文件：`packages/web/src/client/components/room/RoomRequirementCard.tsx`、`packages/web/src/client/components/room/RoomProductsPanel.tsx`（以及 daemon 需求提取模块）。
   - 建议修复：用真实 CLI 复测确认能否产出结构化字段；若真实环境仍为空，检查提取提示词/JSON 解析与超时，并把“本轮未能从对话中确定”改为明确的可重试提示。真实环境仍为空则应升为 P1。

7. **转交后新线程与圆桌同名（P2-6）**
   - 当前表现：转交创建的新规划线程标题仍为“架构红蓝评审：归一化归属”，侧栏同时出现两条同名行，仅末尾“规划/圆桌”小字区分。
   - 原型表现：新线程标题为“需求：parser 归一化归属”。
   - 差异原因：handoff 直接沿用圆桌标题创建 planner 通道。
   - 对应组件：`RoomProductsPanel` / 通道创建逻辑（`stores/channel-actions.ts` 或对应 handoff action）。
   - 建议修复：新线程标题加“需求：”前缀或采用需求卡标题，并在面包屑标明来源圆桌。

8. **其他 P3 级差异**
   - 侧栏 260 vs 253.4、收件箱整体宽度差 6.6px；正式版侧栏收件箱行多一个运行胶囊（`o 4` + `4`），更密但属 V6 功能映射中的生产增强。
   - 圆桌/线程正文首行字号/行高完全一致，但正式版聊天正文使用真实 Markdown 组件，首个 `.markdown-view` 为用户气泡（15.5/26.35），Agent 正文为 15.5/27.59；视觉一致。
   - 深色主题下代码卡片底色比原型略深一档；审阅 diff 加/删底色饱和度和原型接近。
   - 设置 900px 宽时正式版仍为 200px 竖排导航（设计系统 ≤860 才横排），原型 900 已横排；390 两者均为全宽横排。
   - 全宽审阅 1920/1440 下正式版隐藏文件大纲滚动条样式略细；审阅底部“放弃这次交付”常驻右侧（原型在冲突状态下左侧显示“委派解决冲突”，正式版由交付状态决定），属真实状态差异。
   - 越界事实卡（稍后查看）文案更准确（“Pi 不支持在越界写入前挂起等待批准…”），原型为演示文案。

---

## 5. 功能差异与交互验证

| 功能 | 原型 | 正式应用实测 | 结论 |
| --- | --- | --- | --- |
| 权限批准/拒绝 | 卡片按钮 + 本会话二次确认 | **拒绝**（清理缓存）：队列移除、需处理计数 4→3、已处理记录“已拒绝 / 权限请求 · 权限审批：清理缓存”。**仅允许本次**（推送远端）：`/api/permissions` 状态 `approved`，队列剩余 2 张卡。截图 `app/095__interaction__permission-deny-history.png`。 | 一致，通过 |
| 计划批准/调整 | 批准/要求调整 | **要求调整**：跳转到对应线程并把“请调整执行计划「渲染管线统一化（待批准）」：”回填到 `#composer-input`（与原型“请调整执行计划：”语义一致）。**批准执行**：待批准计划从队列移除，队列只剩交付卡，计划进入运行态。截图 `app/096__interaction__plan-adjust.png`、`app/097__interaction__plan-approve.png`。 | 一致，通过 |
| Agent 流式输出 | 演示回合计时/进度 | 真实事件流：运行中出现“思考中 0s/1s”、进度文本 `Initial claude progress before steer.`、输入框切运行态并提供停止按钮。截图 `app/028__thread-running__live__1440x900__light.png`、`app/109__interaction__running-before-stop.png`。 | 一致，通过 |
| 停止（Abort） | 中性“已停止” | 点击停止后发送真实 abort，运行态终止，底部出现“已停止当前运行”回执与 toast；但正文错误地显示失败卡（P2-2）。截图 `app/111__interaction__after-stop.png`。 | 功能通过，呈现差异 |
| 插话（Steer） | Enter 排队 / ⌘Enter 插话 | 运行中按 Ctrl+Enter 发送“请立即收尾并总结。”，回合追加用户气泡并输出 `Steered response: 请立即收尾并总结。`，运行结束。截图 `app/105__interaction__after-steer.png`。 | 一致，通过 |
| 线程切换 | 点击左栏切换 | 切换多个线程正常，消息与头部同步更新；刷新后 token（sessionStorage）、工作区、13 个线程与消息完整恢复；刷新后当前停留回退到最近运行的计划线程“待批准：渲染管线统一化”而非最后查看的 Markdown 线程（P3 提示）。 | 通过（P3 备注） |
| 圆桌转交 | 生成干净规划线程 + 回原讨论链接 | 实测 `nextWho=Security Reviewer`、路由理由“被点名，尚未发言”；立场标签“正方/反方”、未决条、2 条发言布局均在；点击“收敛提炼”生成需求卡，点击转交后生成新规划通道并显示“回到圆桌原发言”，线程数 5→6。截图 `app/101__interaction__roundtable-state.png`、`app/102__interaction__handoff.png`、`app/014–017`。 | 功能通过；内容占位与重名见 P2-5/6 |
| Diff 审阅 | 统一/双栏、逐 hunk 接受/拒绝、进度 | 实测：14 个 diff 代码单元；`white-space: pre`、`word-break: normal`、`overflow-x: auto`；hunk 操作按钮“接受/拒绝”；接受两个 hunk 后审阅进度 2/2，门禁从“不能合入：还有 2 个 hunk 未决定”→“还有 1 个 hunk 未决定”→按钮可用。截图 `app/098/099/112`、`app/020/021`。 | 一致，通过 |
| 冲突处理 | 冲突卡 + 委派解决 + 合入阻断 | 本次隔离仓库无真实冲突，未在浏览器复现冲突卡；已静态核对 `InboxDecisionPanel` 的 `conflict` 分支（`desk-conflict-drop` / `desk-conflict-review` / `desk-conflict-delegate`）与 `lib/merge-gate.ts`、`inbox-model` 阻塞分类测试仍在并通过（web 466 项全绿）。 | 逻辑存在，未实机复现 |
| 合入门禁与合入 | 校验 hunk/冲突/验证失败/批量确认；确认弹窗；回执与不可单独撤销 | 实测：门禁禁用并说明原因；两个 hunk 接受后“合入 main…”启用；点击弹出“将发生什么”（目标 `main ← integration/plan_…`、1 个 merge commit、2 个 hunk、+8 −6、与 main 无冲突、只能整批 `git revert -m 1`）；确认后显示“已合入 main（1 个 merge commit）…”，后端 `plan.status = merged`、`mergedAt` 写入。截图 `app/112/113/114`。 | 一致，通过 |
| 失败与恢复 | 无对应场景 | 限流失败线程渲染 `FailureDiagnosticCard`：标题“Claude Code 额度已用完或触发限流”、说明、可折叠原始错误、`使用 Codex 重试`/`重试`按钮；`app/027`。停止后同样可重试（P2-2 呈现问题）。 | 功能通过 |
| 刷新与会话恢复 | 原型刷新复原演示数据 | 正式版刷新后 token、工作区、全部线程/消息恢复；主题持久化 `localStorage['color-scheme']=dark` 刷新后仍为 `dark`，实测通过。 | 通过 |
| 既有功能保留 | 原型不覆盖全部生产能力 | `git diff --diff-filter=D` 无生产文件删除；逐项确认存在 TokenGate、FirstRunView（含 4 引擎检测/导入）、LeftSidebar（工作区树/导入/搜索/待办胶囊）、WorkspaceCommandPalette、TodoDrawer、AwayLandingBanner、UnsavedChangesDialog、连接/离线状态条、RightWorkbench（计划/变更/文件/终端/产物）、QuickFilePickerPopover、SnapshotRestoreDialog、SubtaskDetailDrawer、SystemLogDock、PlanApprovalCard/PlanProposalRejectedCard/PlanDeliveryCard、ChangedFilesStrip、UnifiedComposer（附件/草稿/历史/IME/模型与权限按需弹层）、EmptyThreadStarter、RoomMembersModal、RoomProductsPanel、MemoryRulesView、Settings（Engines/Roster/General）、ReviewDialogs/MergeReceiptDialog/DropDeliveryDialog。 | 未发现删除 |

---

## 6. 测试结果

| 命令 | 退出码 | 真实结果 |
| --- | --- | --- |
| `pnpm -r build` | **0** | shared / daemon / web / desktop 全部 Done；desktop manifest 校验通过（`frontendDistExists=true`）；web 使用 esbuild-wasm 产出 `packages/web/dist/client`。日志 `/tmp/ad-build.log`（本机临时文件，未入库）。 |
| `pnpm -r typecheck` | **0** | shared / daemon / web / desktop 全部 Done（web 含 `tsc -p tsconfig.test.json --noEmit`）。 |
| `pnpm -r test` | **0** | shared：102 tests / 102 pass / 0 fail；desktop：5 / 5 / 0；web：466 / 466 / 0；daemon：919 tests / 917 pass / 2 skipped / 0 fail。合计 1490 通过、0 失败。新增 `v6-visual-align.test.tsx` 的 D-49 自动展开与 D-37 设置竖排导航/Direction 键用例包含在 web 466 内并通过。 |

补充验证（非提交项，用于生成证据）：

- `tests/e2e-wave2/v6-visual-tour.mjs` 独立试跑：96.6s，39 张截图，0 失败步骤，0 pageerror，0 console error。
- 本轮验收采集脚本：原型 98 条测量 + 89 张截图；正式应用 101 条测量 + 110 张截图（含交互）；`app-measurements.json` 记录 `pageErrors=0`、`consoleErrors=0`、`failures=0`；`phase2-results.json`、`phase3-results.json` 记录 `pageErrors=[]`。

---

## 7. 最终问题清单

### P0（阻断）

- 无。

### P1（明显差异，影响核心阅读/工作流）

#### P1-1 输入框不简洁：常驻队列状态警告 + 上下文 chip 行，桌面/移动输入框高度分别约为原型的 1.81 / 2.08 倍

- 问题描述：空闲线程也持续显示“待发队列状态未确认，停止前将确认”，且输入框内常驻 2–3 个上下文 chip；`composer-frame` 1440 下 177.5px、390 下 203.5px，原型 `composer` 为 98px（宽度、圆角 18px 一致）。在 390×844 下叠加 112–148px 的头部，阅读区被压缩约 30%。
- 复现步骤：打开任意非运行线程（如“Markdown 阅读样例”或“空白线程”），观察输入框上方提示行与输入框内 chip 行；在 390×844 重复；测量 `#composer-mount` / `.composer-frame` / `.composer-shell-main` 高度。
- 截图路径：`app/005__thread-markdown__top__1440x900__light.png`、`app/026__empty-thread__1440x900__light.png`、`app/073__thread-markdown__390x844__light.png`；对照 `prototype/005__thread-markdown__top__1440x900__light.png`、`prototype/071__thread-markdown__390x844__light.png`。
- 相关组件：`UnifiedComposer`、`ComposerShell`。
- 相关文件：`packages/web/src/client/components/stream/UnifiedComposer.tsx`（`queueStripText` 约 2160–2185 行；输入框结构约 2196–2310 行）、`packages/web/src/client/styles/fix-composer.css`、`packages/web/src/client/styles/presence-output.css`。
- 建议修复顺序：第 1 位。取消空闲态 unknown 提示条；chip 收进现有上下文弹层；移动端压缩输入框到 ≤110px。

### P2（可感知的视觉/间距/响应式/交互细节）

#### P2-1 移动端线程/圆桌头部多行堆叠

- 问题描述：390 宽下 `#center-header` 高 112px（原型 56px），圆桌含路由条 148px（原型 56px）。
- 复现步骤：390×844 打开“Markdown 阅读样例”或“架构红蓝评审”；测量 `#center-header` 高度。
- 截图路径：`app/073__thread-markdown__390x844__light.png`、`app/074__roundtable__390x844__light.png`；对照 `prototype/071__thread-markdown__390x844__light.png`、`prototype/072__roundtable__390x844__light.png`。
- 相关组件：`CenterEditorialStream`（center-header）、`StageHeader`、`RoomRoutingSpine`。
- 相关文件：`packages/web/src/client/styles/fix-navigation.css`（173–214 行）、`packages/web/src/client/styles/presence-surfaces.css`（597–713 行）、`packages/web/src/client/components/room/RoomRoutingSpine.tsx`。
- 建议修复顺序：第 2 位。

#### P2-2 用户主动停止被渲染为“执行失败”红色诊断卡

- 问题描述：点击停止后出现“Turn aborted by user.”与“Claude Code 执行失败 / 已保留失败现场”红色卡片，而底部同时说“已停止当前运行”；原型为中性“已停止”状态。
- 复现步骤：在“停止与插话测试”/“流式实时演示”发送 `[scenario:midflight-steer] 请输出进度然后等待。`，待输出 `Initial claude progress before steer.` 后点击输入框右侧停止按钮。
- 截图路径：`app/109__interaction__running-before-stop.png`、`app/111__interaction__after-stop.png`、`app/100__interaction__running-thread.png`。
- 相关组件：`CenterEditorialStream`（FailureDiagnosticCard）、`UnifiedComposer`（停止回执）。
- 相关文件：`packages/web/src/client/components/stream/CenterEditorialStream.tsx`、`packages/web/src/client/components/stream/UnifiedComposer.tsx`。
- 建议修复顺序：第 3 位。

#### P2-3 设置页引擎卡片被拉伸产生大片空白

- 问题描述：首行引擎卡等高拉伸到约 370px（原型 187px），Claude Code 卡片下半部约 150px 空白；版本/并发/额度/风险提示等诊断信息常驻，整体密度明显低于原型。
- 复现步骤：进入 设置 → 引擎管理（1440×900）查看 2×2 网格。
- 截图路径：`app/022__settings-engines__1440x900__light.png`、`app/037__settings-engines__1440x900__dark.png`、`app/044__settings-engines__1920x1080__light.png`、`app/076__settings-engines__390x844__light.png`；对照 `prototype/016__settings-engines__1440x900__light.png`。
- 相关组件：`SettingsView`、`EnginesView`。
- 相关文件：`packages/web/src/client/components/settings/EnginesView.tsx`、`packages/web/src/client/components/views/SettingsView.tsx`、`packages/web/src/client/styles/presence-surfaces.css`。
- 建议修复顺序：第 4 位。

#### P2-4 首次启动卡片高度比原型高 40%

- 问题描述：1440 下 640×542.3px（原型 640×387.3px）；390 下 342×679.8px（原型 342×476.9px）；六条事项列表与四个底部操作在移动端换行；背景缺少原型细网格。
- 复现步骤：新 Daemon 首次打开应用（无工作区），在 1440/390 查看首启页。
- 截图路径：`app/087__first-run__1440x900__light.png`、`app/092__first-run__390x844__light.png`、`app/093__first-run__1440x900__dark.png`；对照 `prototype/020__first-run__1440x900__light.png`、`prototype/075__first-run__390x844__light.png`。
- 相关组件：`FirstRunView`。
- 相关文件：`packages/web/src/client/components/firstrun/FirstRunView.tsx`、`packages/web/src/client/styles/presence-surfaces.css`（firstrun 段）。
- 建议修复顺序：第 5 位。

#### P2-5 圆桌需求卡在仿真环境只提炼出占位字段

- 问题描述：需求卡“已敲定决策”“排除范围”均为“本轮未能从对话中确定”，“相关路径”为“本轮没有记录到相关路径”；转交卡片继承空字段。原型为具体决策/排除/路径。
- 复现步骤：打开“架构红蓝评审：归一化归属” → 点击“收敛提炼” → 查看需求卡；再点击“转交规划”查看新线程交接卡。
- 截图路径：`app/014__roundtable-reqcard__1440x900__light.png`、`app/015__roundtable-handoff__thread__1440x900__light.png`、`app/017__roundtable-handoff__planning__1440x900__light.png`；对照 `prototype/011__roundtable-reqcard__1440x900__light.png`、`prototype/024__roundtable-handoff__thread__1440x900__light.png`。证据 JSON：`phase2-results.json`（`reqCard`）。
- 相关组件：`RoomProductsPanel`、`RoomRequirementCard`、后端需求提取。
- 相关文件：`packages/web/src/client/components/room/RoomRequirementCard.tsx`、`packages/web/src/client/components/room/RoomProductsPanel.tsx`。
- 建议修复顺序：第 6 位（需用真实 CLI 复核；若真实环境仍为空升为 P1）。

#### P2-6 转交后的新规划线程与圆桌同名

- 问题描述：转交后新线程标题仍为“架构红蓝评审：归一化归属”，侧栏出现两条同名行（一条标“规划”、一条标“圆桌”）；原型新线程为“需求：parser 归一化归属”。
- 复现步骤：圆桌点击“收敛提炼”→点击“转交规划”，观察侧栏与头部。
- 截图路径：`app/017__roundtable-handoff__planning__1440x900__light.png`、`app/016__roundtable-handoff__room__1440x900__light.png`。
- 相关组件：`RoomProductsPanel` / handoff 创建通道逻辑。
- 相关文件：`packages/web/src/client/components/room/RoomProductsPanel.tsx`、`packages/web/src/client/stores/channel-actions.ts`（或对应 handoff action）。
- 建议修复顺序：第 7 位。

### P3（轻微视觉/文案/细节）

| 编号 | 问题描述 | 复现/证据 | 组件/文件 | 建议修复顺序 |
| --- | --- | --- | --- | --- |
| P3-1 | 侧栏 260px vs 原型 253.4px；收件箱整体宽度差 6.6px；侧栏收件箱行多一个运行胶囊 | `app/001` vs `prototype/001`；`app-measurements.json` / `prototype-measurements.json` | `LeftSidebar.tsx`、`presence-inbox-layout.css` | 第 8 位（可接受，无需强改） |
| P3-2 | 设置页 900px 仍为 200px 竖排导航，原型 900px 已横排（正式版按设计系统 ≤860 切换） | `app/068__settings-engines__900x800__light.png` vs 原型同视口 | `presence-surfaces.css`、`SettingsView.tsx` | 第 9 位 |
| P3-3 | 深色主题代码卡片底色比原型略深一档；审阅 diff 底色/阴影有轻微色差 | `app/031`/`app/036` vs `prototype/027`/`prototype/029` | `tokens.css`、`presence-shell.css`、`presence-output.css` | 第 10 位 |
| P3-4 | 刷新后当前视图回到最近运行的计划线程而非最后查看线程 | `app-measurements.json` 的 `thread-switch-refresh` | `App.tsx` / `stores/app-store.ts` | 第 11 位 |
| P3-5 | 工具展开/圆桌需求卡等生产增强文案与原型演示数据不同（如引擎假数据显示 100% 限流警告、越界卡更准确文案） | `app/010`、`app/003`、`app/001` | `CenterEditorialStream`、`InboxDecisionPanel` | 属真实数据，无需修 |
| P3-6 | 缺少 `CODEX-V6-PROTOTYPE-MIGRATION.md` 于当前 worktree | `ls docs/design/2026-experience-redesign/` | 文档 | 合入时补齐 |

---

## 8. 最终建议

### 已通过的项目

- 收件箱方案 A 双栏队列、单决策详情、待处理计数仅统计阻塞项（4 张阻塞卡与侧栏计数一致）。
- Agent 输出排版：810px 阅读宽度、15.5px / 27.59px（1.78）正文、16px 段距、20px 章节标题（32/12 边距）、14.5px 无竖线表格（td 11×18 padding）、13px/1.6 代码卡片。
- 署名行 14px 次级色，视觉权重低于正文；工具调用默认折叠、可展开；运行中状态与停止按钮。
- 计划停靠条 810×43、子任务展开、全宽审阅入口。
- 证据台 460px、≥1660px 自动展开且保持 810px 正文；全宽审阅在全部 6 视口宽度与原型一致，代码不折行、容器内横向滚动。
- 圆桌连续讨论流、立场/未决条/路由理由/下一位、需求卡结构、转交新建干净线程与回到原讨论。
- 设置 200px+772px 结构、分类切换与方向键、记忆与规则页面。
- 首启、空线程、失败诊断、深色主题、移动端零横向溢出（全矩阵 overflow=0）。
- 权限批准/拒绝、计划调整/批准、流式输出、插话、停止、线程切换、Diff 审阅、合入门禁与真实合入、刷新与会话恢复。
- 构建、类型检查、全量测试全部通过；无生产文件或既有能力被删除。

### 没有通过/需要收回的项目

- **P1-1 输入框简洁性与移动端阅读密度**：输入框高度、常驻队列状态警告与上下文 chip 行不符合原型与“按需展示”的目标，需修复。
- **P2 级视觉收口**：移动端头部堆叠（P2-1）、停止态误显示为失败（P2-2）、设置引擎卡片空白（P2-3）、首启卡片过高（P2-4）、需求卡占位字段（P2-5，环境相关）、转交重名（P2-6）未达到原型观感/语义一致性。
- 冲突卡未在实机浏览器复现（仅静态与单测覆盖），建议在真实 Git 冲突场景补一次人工/自动化验收。

### 是否建议让 Antigravity 继续修复

**建议继续修复。** 当前无 P0 阻断，但 P1-1 与 P2 前四项属于用户可感知的阅读密度/语义问题，修复成本低、收益高；同类问题在本轮已有“视觉对齐”基准与测量脚本，回归成本低。

### 优先修复的五项

1. **P1-1**：`UnifiedComposer` 空闲态不显示“待发队列状态未确认…”；上下文 chip 收进上下文弹层；输入框恢复简洁高度（桌面 ≈98–110px，移动端 ≤120px）。
2. **P2-1**：移动端线程/圆桌头部与路由条单行化/折叠，释放阅读区（390 下目标头部 ≤64px）。
3. **P2-2**：主动停止渲染中性“已停止”状态，不复用红色“执行失败”诊断卡。
4. **P2-3**：设置引擎卡片取消等高拉伸、把版本/并发/额度/风险信息收进“详情”，首屏恢复 2×2 紧凑网格。
5. **P2-4**：首启卡片压缩到约 400–430px（1440）并把移动端操作收为两行以内。

（第 6 位：用真实 CLI 复核需求卡提炼字段；若仍为空则升 P1。第 7 位：转交新线程标题加“需求：”前缀。）

### 当前是否可以交付

- **可以“有条件交付”**：核心视觉基准、阅读指标、全宽审阅、主题、移动端无溢出与全部业务门禁已达到验收标准，且测试全绿。
- 若正式交付以“与 Presence v6 原型高度一致”为硬条件，建议先完成上述五项修复（预计一轮 CSS/组件小改即可）再交付；不涉及后端协议或数据迁移，风险低。

---

## 附：证据文件索引

- 截图：`evidence/final-acceptance/prototype/`（89 张）、`evidence/final-acceptance/app/`（110 张）
- DOM 测量：`evidence/final-acceptance/prototype-measurements.json`（98 条）、`evidence/final-acceptance/app-measurements.json`（101 条，含交互记录）
- 功能验证：`evidence/final-acceptance/phase2-results.json`（圆桌/需求卡/转交/正文排版/插话）、`evidence/final-acceptance/phase3-results.json`（停止/合入门禁/合入确认与回执）
- 说明：本报告与证据为验收产物，未修改任何生产代码、既有测试或删除文件。
