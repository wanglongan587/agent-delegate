# Agent Delegate · Presence v6 第二轮独立复验报告（Round 2 Re-Acceptance）

- 复验日期：2026-12-21
- 复验类型：第二轮独立只读验收（未修改生产代码、未修改既有/新增测试、未修改原型与第一轮基线；仅新增本报告与 `evidence/round2-acceptance/` 证据）
- 复验对象：`refactor/presence-v6-visual-align` 工作树当前内容（含工作区中 Antigravity 的 21 个生产文件未提交改动、`V6-DESIGN-SYSTEM.md` 改动、新增 `packages/web/src/v6-visual-align.test.tsx`、`evidence/final-acceptance/after-fix*`）
- 第一轮基线：`PI-V6-FINAL-ACCEPTANCE.md`（结论：有条件通过；P1-1 未关闭，P2-1~P2-6 未关闭）

---

## 1. 第二轮结论

**结论：有条件通过。**

总体理由：

1. **P1-1 已完整关闭**：空闲线程不再渲染“待发队列状态未确认，停止前将确认”提示条（`queueStripCount=0`），上下文 chip 行改为 `visually-hidden`（1×1px）并迁入上下文弹层（位置/边界/引擎信息完整、可点击/键盘打开、Esc/再点击关闭）；输入框高度 1440 由 177.5px → **98px**（`#composer-mount` 118px，均 ≤120），390 由 203.5px → **96px/92px**（`#composer-mount` 114/110，均 ≤135）；宽度 810px、圆角 18px 保持；运行态提示“Enter 排队 · Ctrl+Enter 插话”、停止按钮、插话追加气泡 + Steered 输出、停止回执均实测正常。
2. **P2 主要问题基本关闭**：P2-2（停止态中性“已停止”，`failureCards=0`，真实 429 仍为失败诊断卡）、P2-3（引擎卡片不再被拉伸，常规卡 194.2px，详情折叠，200+772=1000 结构保持）、P2-4（首启卡片 1440 428.1px、390 512.7px，均在阈值内）、P2-6（转交标题“需求：”前缀在头部/侧栏/后端持久化生效）均通过。P2-1 高度与操作可达性通过，但**“理由展开查看完整原话”在移动端未真正实现**（见 §3、§8）；P2-5 前端可操作兜底已达成，但后端提炼逻辑未改动、真实 CLI 仍待验证。
3. **回归与红线**：阅读排版、证据台、全宽审阅与交互、权限/计划、插话/停止/错误态、圆桌、明暗主题、6 视口零溢出（94 条测量 `maxOverflow=0`）、P3 四项保持均通过；未修改原型/既有测试，未发现删除生产功能入口、硬编码原型数据、渐变、裸 px 圆角、<13px UI 文本、emoji 或新增依赖。
4. **构建/类型检查通过；全量测试首次运行退出码 1**：`pnpm -r build` 0、`pnpm -r typecheck` 0；`pnpm -r test` 首次退出码 **1**（web 470 项中 469 通过，B-11 用例因“实时连接提示”通知抢先断言失败）；隔离重跑该用例通过，单独重跑 web 套件 **470/470 通过**，daemon 套件 **919 项 / 917 通过 / 2 跳过**、shared 102、desktop 5 均通过。疑似并行负载下的时序抖动（本轮未修改任何测试）。

无 P0/P1 阻断项。剩余 P2-1 移动端理由原文展开为小范围组件改动；P2-5 需真实 CLI 复核；建议合入前修掉 P2-1 理由展开并重跑 `pnpm -r test` 确认稳定性。

---

## 2. 环境信息

| 项目 | 值 |
| --- | --- |
| Worktree | `D:/project/ad-worktrees/refactor-presence-v6-visual-align`（linked worktree，未创建嵌套 worktree） |
| 分支 | `refactor/presence-v6-visual-align` |
| HEAD SHA | `cc08438a73b4a4b05d0362c8b864699804b428f1`（`cc08438` 恢复迁移记录；`eab9164` 第一轮报告） |
| 未提交改动 | 22 个已修改文件（21 个生产/样式文件 + `V6-DESIGN-SYSTEM.md`），`+1449/-253`；未跟踪：`packages/web/src/v6-visual-align.test.tsx`、`evidence/final-acceptance/after-fix/`、`after-fix-measurements.json`。复验期间未改动这些文件 |
| 浏览器 | Playwright Chromium `159.0.8154.108`（headless，deviceScaleFactor=1） |
| Node.js / pnpm | `v24.18.0` / `11.10.0` |
| 视口 | `1920×1080`、`1440×900`、`1280×800`、`1024×768`、`900×800`、`390×844` |
| 主题 | `light` 与 `dark`（应用 UI 切换 + `localStorage['color-scheme']` 刷新持久化验证） |
| 原型基线 | 本轮重新实测 `prototype/index.html?proto=0`（`evidence/round2-acceptance/prototype/`、`prototype-round2-measurements.json`） |
| 正式应用 | `startWave2Daemon`（真实 Daemon + 编译后 `packages/web/dist/client` + 仿真 CLI 等价数据）；另起隔离空 Daemon 验证首启/无引擎首启 |
| 临时脚本 | 位于系统临时目录（未提交） |

数据说明：线程 Markdown 样例、工具调用、交付/待批准计划、限流失败、权限请求、圆桌“架构红蓝评审：归一化归属”等全部由真实 Daemon API 铺设；所有测量与截图来自本轮独立脚本。

---

## 3. P1/P2 逐项关闭表

| 编号 | 第一轮问题 | 本轮实测 | 修复前 → 修复后（原型基线） | 证据路径（`evidence/round2-acceptance/`） | 状态 | 新问题 |
| --- | --- | --- | --- | --- | --- | --- |
| **P1-1** | 空闲线程常驻“待发队列状态未确认，停止前将确认”+ 上下文 chip 行；输入框过高 | 空闲线程 `.queue-strip` 数量 0；`.composer-context-chips` 为 `visually-hidden`（1×1px）；上下文弹层含 位置/边界/引擎（`Aurora Notes · 工作区 · main`、`当前工作区`、`Claude Code · sonnet-4-5`），点击/键盘 ArrowDown 打开、Esc/再次点击关闭均通过；运行中提示与停止按钮正常；标题/正文排版不改 | 1440：frame 177.5 → **98px**（原型 98），mount 207.5 → 118（≤120），shell-main 128 → 98，宽 810、圆角 18px；390：frame 203.5 → **96px(light)/92px(dark)**（原型 98），mount 225.5 → 114/110（≤135）；chip 行 30px → 1px | `app/thread-markdown__1440x900__light.png`、`app/thread-markdown__1440x900__dark.png`、`app/composer-popover__1440x900__light.png`、`app/thread-markdown__390x844__light.png`、`app/thread-markdown__390x844__dark.png`；对照 `prototype/thread-markdown__1440x900__light.png`、`prototype/thread-markdown__390x844__light.png` | **已关闭** | 390 下输入框宽度 358 vs 原型 354（+4px，内边距 16 vs 18），属 P3 级微差，不影响阈值 |
| **P2-1** | 移动端线程/圆桌头部多行堆叠（390 线程 112、圆桌 148 vs 原型 56） | 线程头部 52px（≤64）；圆桌头 48 + 路由条 55.5 = **103.5px**（≤110）；预测/点名/收敛提炼/群成员均在（群成员进“更多”菜单）；点名条可打开；理由 `data-expanded` 可切换且 `title` 含完整原话，但**展开后可见文本仍为“理由：被点名，尚未发言”**，完整句未进入文本节点（触屏无法看到） | 390 线程头 112 → **52**（原型 56）；圆桌头+路由条 148 → **103.5**（本轮原型实测 56+99=155；任务阈值 ≤110）；圆桌队列高度 107.5 → 55.5 | `app/thread-markdown__390x844__light.png`、`app/roundtable__390x844__light.png`、`app/roundtable__390x844__dark.png`、`app/roundtable-reason-expanded__390x844__light.png`、`app/roundtable-mobile-more__390x844__light.png`；对照 `prototype/roundtable__390x844__light.png` | **部分关闭** | **新发现（P2）**：`unanswered_mention` 的理由在移动端展开后仍不显示完整原话（仅 `title` 属性），且展开前后高度 19.5→19.5 无变化；详见 §8 |
| **P2-2** | 主动停止渲染为红色“执行失败”诊断卡 | 启动 midflight-steer → 出现 `Initial claude progress before steer.` → 停止：`failureCards=0`、`stoppedNotices=1`、`settleWarnings=0`；中性浅灰“已停止 / 已保留当前输出…”；底部回执“已停止当前运行 · 当前无待发排队消息”与 toast 语义一致；限流 429 线程仍渲染 `FailureDiagnosticCard`（原始错误折叠、`使用 OpenCode 重试`、`重试` 按钮） | 停止态：1 张红色失败卡 → **0 张**；429 失败卡保持 1 张 | `app/running-before-stop__1440x900__light.png`、`app/after-steer__1440x900__light.png`、`app/after-stop__1440x900__light.png`、`app/error-state__1440x900__light.png` | **已关闭** | 无 |
| **P2-3** | 设置引擎卡片被同行拉伸产生大片空白（约 370 vs 原型 187） | `align-items:start` 生效：Claude 194.2 / Codex 308.2（真实额度耗尽红框）/ OpenCode 194.2 / Pi 226.4（真实“不能挂起”能力警示）；卡片无版本/并发/次额度/风险说明常驻，均收进“详情”（点击可展开，内容含版本、当前并发、模型、次额度、风险提示、诊断信息）；刷新运行态/重新扫描/重新探测/详情/诊断均在；200px 导航(x=220)+772px 正文(x=448)=1000px；方向键切换通过；390 无溢出 | 首行被拉伸 ~370 → **194.2**（常规卡，原型 187，+3.8%）；异常卡高度按真实状态 308.2/226.4；结构 200+772=1000 保持 | `app/settings-engines__1440x900__light.png`、`app/settings-engines__1440x900__dark.png`、`app/settings-engines-details-open__1440x900__light.png`、`app/settings-engines__390x844__light.png`、`app/settings-engines__390x844__dark.png`；对照 `prototype/settings-engines__1440x900__light.png` | **已关闭** | P3 观察：Codex 真实异常卡抬高首行行轨，导致同排左侧卡下方仍有空档（属允许的真实异常变化）；390 Tab 栏末项在自身横向滚动容器内 |
| **P2-4** | 首启卡片比原型高 40% | 选中态卡片：1440 640×**428.1**（≤440）、390 342×**512.7**（≤540）；宽度 640/342 保持；四个入口（选择项目文件夹/粘贴路径/新建自由空间/先进入工作台）均在且可点；390 操作 2 行；`firstrun-found`（3 个意图入口、更换目录、先进入工作台）、引擎就绪（4 个可用引擎）、无引擎提示（未登录提示 + “前往引擎设置” + 意图禁用原因）均存在；6 类详情可展开；SVG 网格背景、无渐变；明暗正常 | 1440 542.3 → **428.1**（原型 387.3）；390 679.8 → **512.7**（原型 476.9）；原型宽 640/342 保持 | `app/first-run__1440x900__light.png`、`app/first-run__390x844__light.png`、`app/first-run__1440x900__dark.png`、`app/first-run__390x844__dark.png`、`app/first-run-details-open__1440x900__light.png`、`app/first-run-found__1440x900__light.png`、`app/first-run-no-engine__1440x900__light.png`；对照 `prototype/first-run__1440x900__light.png`、`prototype/first-run__390x844__light.png` | **已关闭** | 无 |
| **P2-5** | 圆桌需求卡在仿真环境只提炼出占位字段 | 浏览器实测“背景目标/未决”有内容，“已敲定决策/排除范围/相关路径”仍为占位；现显式渲染 `#room-card-incomplete` 说明（说明服务端按确定性规则生成、不编造），提供可点击的“重新提炼”（无报错、仍为空、恢复按钮文本）与“继续讨论”（聚焦 `#composer-input`）；转交卡同样带说明；未硬编码原型演示数据；新增单测覆盖“结构化卡片渲染正确字段”与空态动作 | 占位字段仍出现，但由静默展示 → **显式说明 + 可操作重试/继续讨论**；后端需求提取/提示词/解析 diff 为 **0**（未改动），仅前端兜底 | `app/roundtable-reqcard__1440x900__light.png`、`app/roundtable-handoff__1440x900__light.png` | **部分关闭**（前端兜底通过；后端提炼未修复/未在真实 CLI 验证，真实环境仍需复核） | 无新回归；主要风险为真实 CLI 下提炼质量仍待验证 |
| **P2-6** | 转交后新规划线程与圆桌同名 | 转交后头部 h1、侧栏行、后端频道 title 均为 **“需求：架构红蓝评审：归一化归属”**；侧栏不再出现两行同名（含圆桌同名行仅 1 条，圆桌行带“圆桌”标识）；“回到圆桌原发言”按钮可用并回到圆桌；原圆桌“打开转交后的频道”可返回新频道；线程行 11→12，交接卡字段完整渲染 | 原标题“架构红蓝评审：归一化归属” → **“需求：架构红蓝评审：归一化归属”**；持久化 `PATCH /api/channels/:id` 生效 | `app/roundtable-handoff__1440x900__light.png`、`app/roundtable-reqcard__1440x900__light.png` | **已关闭** | 无 |

---

## 4. 量化对照表

> 修复前=第一轮实测/基线；修复后=本轮独立实测；原型基线=本轮重新实测原型（`prototype-round2-measurements.json`）。高度单位 px。

| 指标 | 原型基线 | 修复前 | 修复后 | 判定 |
| --- | --- | --- | --- | --- |
| 输入框 frame 高 @1440 | 98 | 177.5 | **98**（mount 118） | 通过（≤120） |
| 输入框 frame 高 @390 | 98 | 203.5 | **96 / 92**（light/dark；mount 114/110） | 通过（≤135） |
| 输入框宽 @1440 / 圆角 | 810 / 18 | 810 / 18 | **810 / 18**（`.composer-shell-main`） | 通过 |
| 输入框宽 @390 | 354 | 346 | 358（+4） | P3 微差 |
| 线程头部高 @390 | 56 | 112 | **52** | 通过（≤64） |
| 圆桌顶部（头+路由条）@390 | 56 + 99 = 155 | 148（头）/107.5（队列） | **48 + 55.5 = 103.5** | 通过（≤110） |
| 设置引擎卡高 @1440（常规/异常） | 187 | ~370（拉伸） | **194.2 / 194.2**（常规）；308.2（Codex 额度异常）、226.4（Pi 无挂起警示） | 通过 |
| 设置结构（导航+正文） | 200+772（总 1000，x=346.7 含侧栏） | 200+772（无侧栏，x=220） | **200 + 772 = 1000**（x=220 / 448） | 通过 |
| 首启卡片高 @1440 | 387.3 | 542.3 | **428.1** | 通过（≤440） |
| 首启卡片高 @390 | 476.9 | 679.8 | **512.7** | 通过（≤540） |
| 首启卡片宽 @1440 / @390 | 640 / 342 | 640 / 342 | **640 / 342** | 通过 |
| Agent 正文宽 / 字号 / 行高 / 段距 | 810 / 15.5 / 27.59 / 16 | 810 / 15.5 / 27.59 / 16 | **810 / 15.5px / 27.59px / 16px** | 通过 |
| 章节标题 h2 | 20px / margin 32px 0 12px | 20 / 32 0 12 | **20px / margin 32px 0 12px**（line-height 29px） | 通过 |
| 表格 / td padding | 14.5 / 23.925；11px 18px 11px 0 | 同左 | **14.5px / 23.925px；11px 18px 11px 0px** | 通过 |
| 代码卡 | 13 / 20.8，bg `--bg-canvas` | 同左 | **13px / 20.8px，white-space: pre，bg=canvas**（light `rgb(249,250,251)` / dark `rgb(17,19,23)`） | 通过 |
| 署名行 | 14px | 14px | **14px / 21px** | 通过 |
| PlanDock | 810×43 | 810×43 | **810×43**（证据台关闭时；展开时与阅读列同宽 671×43） | 通过 |
| 证据台宽 @1440 / 正文宽 | 460 / 682.6 | 460 / 671 | **460 / 671** | 通过 |
| 证据台 @1920 自动展开 / 正文 | 自动展开 / 810 | 自动展开 / 810 | **自动展开 / 810**（scope=all_plan，diff=460） | 通过 |
| 全宽审阅宽（1920/1440/1280/1024/900/390） | 同视口宽 | 同视口宽 | **1920/1440/1280/1024/900/390 全覆盖，明暗各 6 组** | 通过 |
| `diff-code` 样式 | 13 / 20.15，pre，auto | 同左 | **13px / 20.15px，white-space: pre，word-break: normal，overflow-x: auto** | 通过 |
| 圆桌正文 / 发言宽 | 810 / 768 | 810 / 768 | **810 / 768**（1024 下 710.1 / 668.1 随容器） | 通过 |
| 圆桌未决条 | 810×63，fs15/lh27/pad18×20/r8 | 同左 | **810×63，15px/27px，padding 18px 20px，radius 8px**（明暗均验） | 通过 |
| 6 视口 × 明暗 overflow 最大值 | 0 | 0 | **0**（94 条独立测量，12 个视口×主题组合 × inbox/thread/roundtable/settings/delivery/full-review） | 通过 |

---

## 5. 回归验收（H 项逐条）

| 项 | 结果 | 实测与证据 |
| --- | --- | --- |
| H1 阅读排版 | **通过** | 正文 810px；p 15.5/27.59/16px；h2 20px/32 0 12；表格 14.5/23.925、td 11px 18px 11px 0；代码卡 13/20.8、pre、canvas 背景；署名 14px；PlanDock 810×43。证据：`app/thread-markdown__1440x900__light.png`、`app/thread-delivery__1440x900__light.png`；数据 `round2-measurements.json` |
| H2 证据台/全宽审阅 | **通过** | 1440 证据台 460、正文 671；1920 自动展开且正文 810；全宽审阅 6 视口宽度全部等于视口宽（明暗 12 组）；`diff-code` 13/20.15、`pre`、`overflow-x:auto`、不折行。证据：`app/evidence-bench__1440x900__light.png`、`app/auto-expand-evidence__1920x1080__light.png`、`app/full-review__1440x900__light.png`、`app/full-review__1440x900__dark.png`、`app/full-review-split__1440x900__light.png` |
| H3 全宽审阅交互 | **通过** | 统一/双栏切换正常（16 个 split cell）；初始 2 hunk 未决→门禁禁用“不能合入：还有 2 个 hunk 未决定”；拒绝 1 个→1 拒绝/1 未看；接受全部未审→0 未看、门禁提示“有批量接受的 hunk，需要你确认”；勾选确认→门禁解锁；合入确认弹窗显示目标/方式/内容/冲突/批量/撤销（6 行）；确认后回执“已合入 main（1 个 merge commit · 跳过 1 个被拒 hunk）…”；API `plan.status=merged` 且写入 `mergedAt`。证据：`app/full-review-gate-unlocked__1440x900__light.png`、`app/merge-confirm__1440x900__light.png`、`app/merge-receipt__1440x900__light.png`；`round2-measurements.json.checks.fullReview` |
| H4 权限 | **通过** | 拒绝“清理缓存”：卡片从队列移除，已处理出现“已拒绝 / 权限请求 · 权限审批：清理缓存”，待处理计数下降（4→3）；仅允许本次“推送远端”：`/api/permissions` 状态 **approved**（另一条 denied），队列只剩计划/交付卡。证据：`app/inbox-history__1440x900__light.png`、`app/inbox__1440x900__light.png`；`checks.permissions` |
| H5 计划 | **通过** | “要求调整”跳转到 `待批准：渲染管线统一化` 并回填 `请调整执行计划「渲染管线统一化（待批准）」：`；“批准执行”后计划离开待批准队列（队列仅剩交付卡），API 计划状态 **running**。证据：`app/plan-adjust__1440x900__light.png`、`app/plan-approve__1440x900__light.png`；`checks.plan` |
| H6 插话/停止/流式/错误/切换/刷新 | **通过** | 运行中提示 `Enter 排队 · Ctrl+Enter 插话`、停止按钮存在；Ctrl+Enter 插话追加用户气泡与 `Steered response: 请立即收尾并总结。`；停止产生中性“已停止”且无失败卡；429 线程保留 FailureDiagnosticCard、原始错误折叠、重试/换引擎重试按钮；刷新后 `sessionStorage` token、线程行、消息、`data-theme=dark`、`colorScheme=dark` 全部恢复；未发现 last-channel localStorage。证据：`app/running-before-stop__1440x900__light.png`、`app/after-steer__1440x900__light.png`、`app/after-stop__1440x900__light.png`、`app/error-state__1440x900__light.png`、`app/thread-markdown__1440x900__dark__after-reload.png` |
| H7 圆桌 | **通过** | 下一位 Security Reviewer、理由、正方/反方立场、未决条、连续讨论流（5 篇 article）、点名条可打开/取消；需求卡、转交、回到原讨论/打开目标频道正常；正文 810/768；未决条 810×63（15/27/18×20/r8）。证据：`app/roundtable__1440x900__light.png`、`app/roundtable__1440x900__dark.png`、`app/roundtable__390x844__light.png`、`app/roundtable__390x844__dark.png`、`app/roundtable-reqcard__1440x900__light.png`、`app/roundtable-handoff__1440x900__light.png` |
| H8 明暗主题 | **通过** | 核心页面浅色+深色均正常：无对比度/层级异常，6 视口 overflow 均 0；深色截图与浅色对应一致。证据：各场景 `*__dark.png`（inbox/thread/roundtable/settings/full-review/first-run） |
| H9 全视口无横向溢出 | **通过** | `documentElement.scrollWidth <= clientWidth`，94 条测量 max delta = **0**（6 视口 × 2 主题 × 6 场景），另有首启 4 条、followup 测量同样 0 |
| H10 P3 项保持 | **通过** | 侧栏 `--sidebar-w` 1440→260px、1120→232px；设置断点 900 仍为竖排（200px）、860 转横排（417px）；代码卡背景 `--bg-canvas` 匹配（`#f9fafb`）；无 fresh last-channel localStorage（localStorage 仅 `color-scheme`、`ad:last-active-at`）；`CODEX-V6-PROTOTYPE-MIGRATION.md` 存在且 28 行。注：`V6-DESIGN-SYSTEM.md` 被 Antigravity 修改（见 §7），但不属于上述四项 P3 行为改动 |

---

## 6. 命令结果

| 命令 | 首次运行退出码 | 真实统计 / 说明 |
| --- | --- | --- |
| `pnpm -r build` | **0** | shared / desktop / daemon / web 全部 Done；desktop manifest `frontendDistExists=true`；web esbuild-wasm 产出 client |
| `pnpm -r typecheck` | **0** | shared / desktop / daemon / web（含 `tsconfig.test.json --noEmit`）全部 Done |
| `pnpm -r test` | **1** | shared：102/102 通过，exit 0；desktop：5/5 通过，exit 0；web：**470 项，469 通过，1 失败**（失败：`step2b3-inbox-approvals.test.js` B-11 “后台插话按 abort_resume 真实说明且失败保稿…”；期望通知标题匹配 `/已中止原回合并续跑/`，实际拿到 `实时连接提示`）；daemon：首次递归运行在 web 失败后中止，未输出汇总 |
| 复验重跑（不修改测试） | — | 单独运行 B-11 用例（`node --test --test-name-pattern "B-11" dist/step2b3-inbox-approvals.test.js`）：2/2 通过，exit 0；单独运行 web 套件：**470/470 通过，exit 0**（56s）；单独运行 daemon 套件：**919 项 / 917 通过 / 2 跳过 / 0 失败，exit 0**。汇总（重跑）：1496 项，1494 通过，2 跳过，0 失败 |

**失败摘要（保留）**：`packages/web` 首次 B-11 断言失败：`The input did not match /已中止原回合并续跑/. Input: '实时连接提示'`（`packages/web/dist/step2b3-inbox-approvals.test.js:2008`）。该失败未复现于隔离运行与单独套件重跑，判断为并行负载/时序抖动；不是通过修改测试消除。

**新增/修改回归测试覆盖检查**（`packages/web/src/v6-visual-align.test.tsx`，6 个 `it`，1030 行；既有测试未改）：

| 要求 | 覆盖情况 |
| --- | --- |
| 空闲/重连/排队状态输入框提示契约 | 已覆盖 `P1-1`：空闲无 `.queue-strip`；`reconnected` / `pending_queue` / `known_count` / unknown+minCount 均断言渲染对应文案；chips `visually-hidden`；弹层摘要 |
| 停止态中性渲染 vs 真实错误失败卡 | 已覆盖 `P2-2`：`.turn-stopped-notice`、无 `.execution-failure-card`、无 settle warning、保留重试；真实 429 仍有失败卡与 `使用 Codex 重试` |
| 设置引擎网格/首启/移动端头部契约 | 已覆盖 `P2-1/P2-3/P2-4`：CSS 断言 `.engine-list align-items:start`、≤720px `.center-header flex-wrap:nowrap`；`RoomRoutingSpine` 点击切换 `data-expanded`；引擎版本/并发/次额度/风险在 `details`；首启 `<details>` 折叠 6 类 + SVG 网格。注：理由展开只断言 `data-expanded`，未断言完整原话可见——正是本轮发现 P2 缺口未覆盖之处 |
| 转交标题“需求：” | 已覆盖 `formatHandoffChannelTitle` 与 `useRoomCardsStore` handoff 走 `PATCH /api/channels/:id` 并持久化标题 |
| 需求卡空结果可重试与结构化渲染 | 已覆盖：结构化卡渲染真实字段且无 incomplete；空态显示 `#room-card-incomplete`、点击 `重新提炼`/`继续讨论` 触发回调 |

---

## 7. 静态审计结果

**改动文件清单（22 个已修改 + 新增测试/证据）**

- 组件/逻辑（12）：`App.tsx`、`FirstRunView.tsx`、`RoomRequirementCard.tsx`、`RoomRoutingSpine.tsx`、`EnginesView.tsx`、`CenterEditorialStream.tsx`、`UnifiedComposer.tsx`、`ExecutionSpine.tsx`、`SettingsView.tsx`、`lib/engine-availability.ts`、`lib/stream-model.ts`、`stores/room-store.ts`
- 样式（10）：`presence-shell.css`、`presence-output.css`、`presence-surfaces.css`、`presence-inbox-detail.css`、`presence-inbox-layout.css`、`fix-composer.css`、`fix-navigation.css`、`fix-thread.css`、`primitives.css`、`presence-inbox-...`（共 10 个 CSS，新增行 1449 中主体为样式与交互）
- 文档（1）：`docs/design/2026-experience-redesign/V6-DESIGN-SYSTEM.md`（**由 Antigravity 修改**，+17 行区块：根字号 14px/1.5、gutter `clamp(28px…)`、标题 h1/h3/h4/回合间距、设置页隐藏侧栏/200+772 描述、≥1660 自动展开重评描述、窄屏侧栏宽度统一）
- 新增未跟踪：`packages/web/src/v6-visual-align.test.tsx`；`evidence/final-acceptance/after-fix/`、`after-fix-measurements.json`
- 本轮复验新增：`docs/design/2026-experience-redesign/PI-V6-ROUND2-ACCEPTANCE.md`、`evidence/round2-acceptance/`

**红线检查**

| 检查 | 结果 |
| --- | --- |
| 原型文件改动（`prototype/*`、`index.html`、`app.js`、`inbox.js`、CSS、`dist/*`） | **无**（`git status` 无原型改动） |
| 既有测试删改/弱化 | **无**（无已跟踪测试文件改动；新增测试仅新增文件） |
| 删除既有生产文件/功能入口 | **无**（`git diff --diff-filter=D` 空；移动端隐藏的状态/返回/群成员/系统日志/编辑器入口均可在“更多”菜单或对应控件触达；证据操作/设置刷新/详情/诊断保留） |
| 硬编码原型演示数据进生产 | **未发现**（新增代码中无“渲染管线/架构红蓝/Aurora Notes/Security Reviewer”等原型演示文案） |
| 渐变 | 新增行 0 处（`gradient` 检索为 0；首启网格用 SVG `<pattern>` 实现） |
| 裸 px 圆角 | 新增 CSS 0 处（全部走 `--r-*` 变量）；新 token 仅 3 处表面色值调整 |
| <13px UI 文本 | 新增 CSS 0 处 `font-size<13px`；浏览器实测线程/输入框/头部/侧栏无可见 <13px 文本（`tiny=[]`） |
| emoji | 新增行 0 处 |
| 新增 Tailwind / Vite / 大型依赖 | **无**（`package.json` / lockfile 无改动） |
| P3/原型/既有测试/第一轮基线文件 | 未改动；`CODEX-V6-PROTOTYPE-MIGRATION.md` 存在且 28 行 |

**额外文件逐个 diff 审阅与副作用判断**

- `App.tsx`：为 D-49 增加 `lastAutoExpandEvalRef`，离开频道/视图后重新评估 `ready_to_merge` 自动展开，并去掉 `wb.channels[channelId]===undefined` 限制。与 P1/P2 间接相关（防止全宽审阅退出/切视图后证据台状态错乱）；实测 1920 自动展开（460/810）成立，1440 首次保持折叠、同频道手动折叠不复弹、显式折叠跨视图保持（新增单测 + 本轮实测）；**行为变化**：从“每频道只自动展开一次”变为“每次回到频道且未显式折叠时重新评估”，需产品确认但未发现回归。
- `engine-availability.ts` / `stream-model.ts`：新增 `isUserStoppedReason`（aborted/stopped/user_aborted/cancelled/canceled 及 `aborted by user`）并在 `deriveLiveTurnSpine` 返回 `stopped` 状态；与 P2-2 直接相关；真实错误仍走 failed，已验证。
- `room-store.ts`：`formatHandoffChannelTitle` 加“需求：”前缀（幂等，空标题兜底“需求：未命名规划”），handoff 后 `PATCH /api/channels/:id` 重命名，PATCH 失败时本地兜底标题；与 P2-6 直接相关；实测 API 持久化成功。轻微风险：PATCH 失败时前端显示新标题、服务端仍旧标题，属降级可接受。
- `ExecutionSpine.tsx` / `primitives.css`：新增 `stopped` 状态、中文标签“已停止”与中性灰样式；与 P2-2 相关，无副作用。
- `SettingsView.tsx`：设置分类 Tab 增加 ArrowUp/ArrowDown 切换（原左右/Home/End 保留）；与键盘可达性相关；实测通过，无副作用。
- `UnifiedComposer.tsx`：空闲 unknown 提示收紧为仅存在本地待发队列/确认数量时显示；旧 chip 行加 `visually-hidden`，上下文迁入角色弹层（位置/边界/引擎）与群聊“更多→会话上下文”；窄容器 footer 压缩（隐藏空闲键提示/模型短名/更多按钮文字）；运行态提示、停止、排队契约保留；与 P1-1 直接相关；已验证，无功能删除。
- `CenterEditorialStream.tsx`：停止态改中性 `TurnStoppedNotice` 并排除失败诊断卡/结算警告；移动端更多菜单（待办与运行、返回来源、群成员、系统日志、外部编辑器）；圆桌需求卡重试/继续讨论回调与 `#room-unresolved` 增加 `unresolved` 类；群聊发言改双列网格布局；与 P2-1/P2-2/P2-5 相关；已验证，无副作用。注意移动菜单只按当前状态展示可用项（如无导航来源时不显示返回项），桌面隐藏项均有对应入口。
- `RoomRoutingSpine.tsx`：理由块移到操作区之前并支持 `data-expanded` 点击/键盘切换、保留 `title` 完整原句；与 P2-1 相关；缺口见 §8（未在展开时渲染 `reasonText`）。
- `FirstRunView.tsx`：新增 SVG 网格背景（非渐变）、承诺摘要 + `<details>` 6 类详情、`data-stage` 区分 found/pick；与 P2-4 相关；入口与真实状态保留（无引擎状态实测仍在）。
- `EnginesView.tsx`：卡片移除 `.engine-row__meta`、次额度、stale 提示与 no-suspend 长说明，收进 `details.engine-details`；主额度只显示 primary；保留刷新/扫描/重新探测/详情/诊断；与 P2-3 相关；无副作用（诊断仅在 `engine.error` 时出现在详情内；风险说明在详情内，真实 Pi 能力警示 chip 仍在卡面）。
- `RoomRequirementCard.tsx`：新增 `hasIncompleteFields` 状态条与重新提炼/继续讨论按钮；未决块加 `unresolved` 类用于原型琥珀底样式；与 P2-5 相关；结构化字段仍正常渲染（单测覆盖）。
- CSS（`presence-surfaces.css` 等）：引擎网格 `align-items:start`、圆桌 grid 路由条/移动端折叠、首启卡片压缩、设置竖排导航/860 断点、未决块琥珀底、移动头部单行、停止提示样式、根字号 14px、深色 `--bg-sidebar/--bg-sunken` 调整、收件箱密度微调；未发现红线；深色主题与 6 视口实测无对比度/溢出异常。
- **自报与实测一致性**：`after-fix-measurements.json` 与独立实测在 composer（98/118、390 92/110）、圆桌头（48+55.5=103.5）、首启（428.1、512.7）、弹层摘要、停止态、handoff 标题完全一致；唯一差异是设置页 Codex 卡片自报 203.2px vs 本轮 308.2px（本轮 Daemon 额度为“已用 100% 额度耗尽”真实异常红框，属真实状态差异，非虚假断言）。

---

## 8. 第二轮问题清单

### P0（阻断）

- 无。

### P1（明显差异）

- 无（第一轮 P1-1 已关闭）。

### P2（需处理/部分关闭）

1. **P2-R2-1 移动端圆桌“理由展开”未显示完整原话**
   - 描述：`#room-next-reason` 点击后仅把 `data-expanded` 从 `false` 切到 `true`，可见文本始终是短理由 `理由：被点名，尚未发言`；完整原话 `你点名了 Security Reviewer，Security Reviewer 此后还没有发言` 只在 `title` 属性里，触屏点击无可见变化（高度 19.5→19.5）。
   - 复现：390×844 打开“架构红蓝评审：归一化归属”→ 点击路由条“理由：被点名，尚未发言”。
   - 证据：`app/roundtable-reason-expanded__390x844__light.png`；`round2-measurements.json.checks.roundtable390`。
   - 组件/文件：`packages/web/src/client/components/room/RoomRoutingSpine.tsx`（`queueReasonText` / `reasonLabel`），`styles/presence-surfaces.css`（为什么仅换行）。
   - 建议顺序：第 1 位。展开时渲染 `next.reasonText`（或至少 `title` 内容进文本节点），并补一条断言展开后可见完整原句的测试。

2. **P2-R2-2 需求卡后端提炼仍为占位（环境相关，前端兜底已达成）**
   - 描述：仿真 CLI 下“已敲定决策/排除范围/相关路径”仍返回“本轮未能从对话中确定/本轮没有记录到相关路径”；前端已提供显式说明 + 重新提炼 + 继续讨论，且不编造数据、不硬编码原型演示数据，满足“可操作重试/继续讨论”的验收条件；但 diff 中没有任何后端需求提取提示词/解析/错误处理改动，真实 CLI 下的结构化提炼仍需单独验证。
   - 复现：圆桌 → 收敛提炼 → 查看字段；点击重试仍为空。
   - 证据：`app/roundtable-reqcard__1440x900__light.png`、`app/roundtable-handoff__1440x900__light.png`；`checks.reqCard`。
   - 组件/文件：`RoomRequirementCard.tsx`（前端已完成）；需求提取后端模块未改动。
   - 建议顺序：第 3 位（真实环境复核；若真实 CLI 仍为空则升级为 P1）。

3. **P2-R2-3 `pnpm -r test` 首次全量运行失败（B-11 时序抖动）**
   - 描述：全量递归测试首次运行 web 套件 B-11 用例失败（通知标题拿到“实时连接提示”而非“已中止原回合并续跑”）；隔离与 web 重跑均通过。未发现 Antigravity 改动直接导致该用例失败，但新增测试文件增加并行负载。
   - 复现：`pnpm -r test`（偶发）；`node --test --test-name-pattern "B-11" ...` 通过。
   - 证据：本文 §6；临时日志未入库（可重放）。
   - 组件/文件：`packages/web/src/step2b3-inbox-approvals.test.tsx`（既有测试，未修改）。
   - 建议顺序：第 4 位。合入前再跑一次全量；若仍偶发，单独排查通知顺序/等待条件（不要弱化断言）。

### P3（轻微/观察）

| 编号 | 问题 | 证据 | 建议 |
| --- | --- | --- | --- |
| P3-R2-1 | 390 输入框宽度 358px vs 原型 354px（内边距 16 vs 18px） | `app/thread-markdown__390x844__light.png`；measurements `composerFrame.w=358` | 可不改；若改可把窄屏 gutter 调回 18px |
| P3-R2-2 | 设置引擎网格因 Codex 真实额度异常卡（308.2px）抬高首行行轨，同排左侧常规卡下方出现空档；390 设置分类 Tab 共 417px，末项需在横向滚动容器内滑动 | `app/settings-engines__1440x900__light.png`、`app/settings-engines__390x844__light.png` | 可接受（真实异常导致；Tab 已可横滑）；若追求更紧凑可用 `grid-auto-rows: auto` + 单列流 |
| P3-R2-3 | Antigravity 修改了设计标准文档 `V6-DESIGN-SYSTEM.md`（17 行区块：根字号 14px、gutter/标题/回合间距、设置隐藏侧栏描述、自动展开重评表述等），并调整 `presence-shell.css` 根字号与深色 `--bg-sidebar/--bg-sunken` 色值 | `git diff docs/design/2026-experience-redesign/V6-DESIGN-SYSTEM.md` | 文档与实现对齐本身可理解，但建议由设计 owner 确认后再合入；深色配色经截图核对无对比度异常 |
| P3-R2-4 | 桌面/深色侧栏搜索框下方有轻微滚动渐隐残影（视觉模型观察，非测量异常） | `app/thread-markdown__1440x900__dark.png` | 可选复核；不影响本轮判定 |
| P3-R2-5 | 首启详情展开后卡片高度增长到 576.6px（折叠态 428.1，符合 ≤440 要求；展开属用户操作） | `app/first-run-details-open__1440x900__light.png` | 可接受 |

---

## 9. 最终建议

- **是否达到交付条件**：**有条件通过**。第一轮唯一 P1（输入框简洁化与移动端密度）已完整关闭且量化达标；P2-2/3/4/6 已关闭；核心回归、P3 保持、红线与构建/类型检查均通过。建议完成 2 个收尾点后再正式交付：
  1. **修复 P2-R2-1（小改，优先）**：展开理由时呈现 `next.reasonText` 完整原话，补一条可见文本断言；
  2. **复核 P2-R2-2（真实 CLI）**：用真实引擎确认需求卡能产出结构化字段/重试路径；若真实仍为空，升级为 P1 再处理。
- **是否需要 Antigravity 继续修复**：**不需要阻断性返工**；上述 P2-R2-1 为一行级组件改动，建议由 Antigravity 或后续小修完成；P2-R2-3 测试抖动建议合入前重跑 `pnpm -r test` 确认（不得修改/弱化既有断言）；P2-R2-2 需在真实环境验证。
- **P3 处理方式**：P3-R2-1/R2-2/R2-4/R2-5 可保留/后续优化，不阻断交付；P3-R2-3（设计文档改动）建议提交设计 owner 确认或在 PR 描述中显式说明；既有 P3-1~P3-4 保持未改。
- **交付前建议复验命令**：修完 P2-R2-1 后重跑 `pnpm -r build && pnpm -r typecheck && pnpm -r test`，并复查 390 圆桌展开截图与完整原话文本。

---

## 附：证据文件索引（`docs/design/2026-experience-redesign/evidence/round2-acceptance/`）

- 截图：`prototype/`（7 张，原型基线）、`app/`（44 张，正式应用浅/深色与交互）
- 测量：`round2-measurements.json`（94 条页面测量 + 全部交互/环境/自检断言，`maxOverflow=0`、`pageErrors=0`、`consoleErrors=0`、`failures=[]`）
- 交互：`round2-interactions.json`（同源交互断言摘要）
- 补充：`round2-followup.json`（P3/主题刷新/无引擎首启）、`prototype-round2-measurements.json`（原型基线）
- 说明：本轮仅新增本报告与 `evidence/round2-acceptance/` 并提交；Antigravity 的未提交生产代码/测试/after-fix 证据保持原样未提交。
