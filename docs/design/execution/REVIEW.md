# Codex 独立审核与返工

这里由 Codex 追加，每次写明批次、日期、依据的状态修订号、检查过的实际改动、独立复跑命令和结果、截图与可操作路径、未测项及剩余风险。详细证据按批次保存在 evidence 目录。不要删除历史轮次。

每项意见请写明编号、严重度、归属任务、复现步骤、实际与预期、证据路径和验收用例。返工清单按实际依赖补齐须复跑的任务。最新一行写执行协议规定的结论。Antigravity 将处理结果写入各任务的报告，交由 Codex 独立关闭。

## A 批第一轮 · 2026-12-13 · 审核修订 5 · 需返工

**结论**　不进入产品放行，保留 1B-1 成果。1C 记录了聚焦错误却标为 PASS，独立复测确认按键可能落到另一项操作上。返工顺序为 1B-2 焦点 → 1C 复测 → 2A-0 草图。无用户放行记录。不得推进 B 批。

### 核查依据

- 本轮以 HEAD `10f4f32` 加当前工作树为准。核对了 72 个状态登记的源文件、文档与证据指纹，均一致。检查了 git diff、未跟踪的组件与测试、1B-1 至 2A-0 的报告和证据。1B-2 登记的增量是 tokens.css、primitives.css、KitchenSinkPreview.tsx、step1-primitives.test.tsx。1C 与 2A-0 未登记产品源码变更。
- 重跑 `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` 和 `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` 均退出 0。65 套 246 项通过，失败与跳过均为 0。另跑 `git diff --check` 通过。测试覆盖了输入区溢出与选项嵌套，但不能证明混合弹层键盘路径通过。
- 独立浏览器检查本地构建 `/?ui-preview=1`，更多菜单点击 A4 一次，计数从 0 变为 1。复现以下两条焦点问题。另以构建产物和 happy-dom 独立跑[复现脚本](../evidence/review-a-r5/focus-repro.mjs)，[输出](../evidence/review-a-r5/focus-result.json)包含 Modal 和 Enter 补测，落盘后再次复跑一致。仅操作预览，未触发真实权限、计划或仓库写入。
- 依据[1B-2 记录](../evidence/ui-1b-2/after-measurements.json)逐项重算已合成前景和背景的相对亮度。暗、亮各 60 个非禁用文字样本最小值 4.6941 和 4.6938，分别 11 个焦点样本最小值 5.6286 和 5.1321。色值复算和对比度回归通过。无需重做配色。
- 已看[四屏预演](../evidence/ui-2a-0/index.html)的 9 张截图以及输入区、缩放、命令面板和主应用运行中的证据。保留就近起草、执行与审批同轴、文件树默认收起和单列角色导航。草图只证明布局。系统中文输入法、原生浏览器 200% 缩放未在本轮独立验证。CDP 组字和缩小 CSS 视口须按原方法标注。未重跑历史隔离 daemon 的全流程。

### A-01 · P1 阻塞 · 1B-2 / 1C · 快捷键与可见焦点不一致

在预览中打开“工作树快照恢复”，按 Ctrl+K，再按一次 Esc。实际先关闭旧 Popover，后开的命令面板仍在，焦点却回到面板外的 `ks-open-popover`。在独立 DOM 复现中继续按 Enter，预览记录 `cmd:approve-plan`。这是示例回调，不能据此声称实际批准了计划。见[1C 探针](../evidence/ui-1c/probe-1c.json)、[命令捕获](../../../packages/web/src/client/components/ui/CommandDialog.tsx#L124)、[焦点归还](../../../packages/web/src/client/components/ui/Popover.tsx#L235)。

**复验**　命令面板获焦后只能由当前活动层接收键盘。若两层共存，第一次 Esc 退出最后打开的命令面板并返回仍有效的上层入口，第二次才退出原浮层。若宿主改成打开命令面板前明确收起临时菜单，需证明焦点、返回目标和后续 Enter 正确。不能让焦点处于面板外时仍触发命令。加回归测试，断言每步的活动元素、可见层和错误回调次数为 0。

### A-02 · P1 阻塞 · 1B-2 / 1C · 第二次 Esc 丢失原触发器

打开“抽屉” → Ctrl+K → Esc → Esc。浏览器实测第一次回抽屉，第二次焦点落到文档而非抽屉按钮。独立 DOM 验证 Drawer 和 Modal 最终均为 BODY，且命令打开时原弹层可能又取得焦点。检查[预览装配](../../../packages/web/src/client/components/ui/KitchenSinkPreview.tsx#L703)与[焦点生命周期](../../../packages/web/src/client/components/ui/dialog-a11y.ts#L118)。内联关闭回调变动会重跑捕获和清理，弹层的 DOM 顺序、视觉顺序和键盘优先级也需一致。

**复验**　从非首个控件打开命令面板，检查焦点在命令输入框、Tab 和 Shift+Tab 不穿透。依次退回应回原内部控件、原外部触发器。插入一次父级重新渲染，再完整复跑 Drawer 和 Modal。保留中文组字、单浮层、嵌套选择器和 A4 回归。

**返工边界**　1B-2 先补真实失败用例，按现有允许范围检查预览宿主的稳定回调与浮层焦点交接。不得删入口、禁用快捷键、仅加亮边框或通过定时抢焦掩盖问题。必须分开验证宿主和共享原语，不能只用预览特判。当前 1B-2 清单不允许修改 dialog-a11y.ts、Popover.tsx、CommandDialog.tsx 等共享实现。若测试证明必须改这些文件，执行 `node scripts/ui-flow.mjs block 1B-2 "共享层焦点修正需独立范围，见 REVIEW.md A-01/A-02"`，附最小所需文件和失败用例。禁止修改检查脚本或基线绕过。1C 只复验，保留旧数据，补真实键盘过程、焦点和回调结果，两条未通过时不可再写 PASS。

### A-03 · P1 设计阻塞 · 2A-0 · 授权范围说反了

[执行页](../evidence/ui-2a-0/02-execution-dark-1440.png)及[窄窗](../evidence/ui-2a-0/02b-execution-narrow-1023.png)写“申请写入测试目录外文件”，实际目标在 `packages/core/tests/` **内**，越出的是 `packages/core/src/**`。改为“申请写入允许范围外的测试文件”。在选择前说明本次请求与会话授权各自涵盖的范围，勿让“仅限修改该单个测试文件”看起来同时承诺了会话授权的范围。按真实权限语义写文案。复拍两种宽度，标题、路径、范围和动作应相互一致。

### A-04 · P2 设计返工 · 2A-0 · 审阅对象和中间宽度

[桌面审阅](../evidence/ui-2a-0/03-review-dark-1440.png)与[窄窗](../evidence/ui-2a-0/03b-review-narrow-1023.png)都报 3 个文件、+32 −8，设计 HTML 只提供两个文件块，共 +24 −7，未说明节选。窄窗还看不到执行工作树，底部却允许合入。补第三项或明确标注节选，统一统计，给出紧凑的来源工作树及目标分支。将 expectedSha、hunk_01 等实现字段移至按需详情。不要把工作区代码还原与计划块决策混用。

CSS 固定侧栏 260px、审阅 618px 和两条 1px 分隔线，到 1023px 才切单面板。按该规则 1024px 只剩约 144px 给正文，现有 1023px 截图跳过了这个边界。复拍 1024、1023 和 1280×720，先收左栏或切换布局。逐项检查标题、输入控件和返回路径是否重叠，不以根节点无滚动条替代。角色页窄窗单列目前只在说明中，注明“计划行为”或补实际预演。

**非阻塞建议**　空会话去掉解释“不移动”的工程说明，两张卡减为轻量示例入口。设置页移除 role.id、skillIds、重载持久化、可完整滚动聚焦等验收文案，保留用户看得懂的角色、技能和保存状态。Windows 下统一 Ctrl 快捷键提示。保留可复用截图，改动页面另存新图并更新索引。

RETURN A 1B-2 1C 2A-0

## A 批第二轮 · 2026-12-13 · 修订 8 阻塞审核 · 允许继续修复，未通过验收

**当前动作**　Antigravity 仍执行 1B-2。先完成本节限定的共享焦点修复 1F，再过原 1B-2、1C 和 2A-0。无需等待产品放行。上一轮 A-01 至 A-04 全部保留，禁止进入 B 批。本次只核定修复范围，未代替用户作设计决策。

### 独立核验

- 状态登记时有 6 项失败。较新的[返工报告](../evidence/ui-1b-2/REPORT.md)和[日志](../evidence/ui-1b-2/rework-r2-failing-tests.txt)拆分了先前被短路的测试。对照状态指纹，源码增量仅为 KitchenSinkPreview、tokens.css、primitives.css、step1-primitives.test.tsx。上轮报告[归档](../evidence/ui-1b-2/r1/REPORT.md)与原指纹相符。共享文件、原检查脚本无变化。
- 重新运行 `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` 成功，`node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` 失败。66 套 256 项，248 通过、8 失败、0 跳过。原 246 项通过，新增 10 项中 2 项通过。A-01 有 6 项失败，A-02 有 2 项失败。另跑 `git diff --check` 通过。
- 重跑[上轮独立脚本](../evidence/review-a-r5/focus-repro.mjs)，见[本轮 DOM 轨迹](../evidence/review-a-r8/focus-result.json)。宿主的 Drawer 和 Modal 已能回到原触发器。Popover → Ctrl+K → Esc 仍关闭旧浮层，焦点出现在面板外。再按 Enter 触发示例批准回调，未发生真实审批。另有独立测试确认面板外的方向键与 Enter 仍驱动导航和回调。命令面板内部按下鼠标会错误关闭下层 Popover。内联关闭回调触发重渲染时会抢焦，稳定回调下仍有跨层 Tab 问题。
- 阻塞成立。仅调整层级样式或稳定预览回调不能修复独立原语。真实浏览器的修复后复测尚未发生，1C 与 2A-0 尚未返工，不能采用首轮 PASS 结论。

### 1F · 仅限 A-01、A-02 的共享实现

SCOPE A 1F A-01 A-02

1. 仅可在 `packages/web/src/client/components/ui/` 内改 `dialog-a11y.ts`、`CommandDialog.tsx`、`Popover.tsx`、`PillSelect.tsx` 的焦点、打开顺序、键盘与指针隔离。原 1B-2 的四个文件继续归父任务。**保留当前 19 项原语测试文件原文**。需要额外测试请另建同目录测试文件。不得改业务组件、Modal、Drawer、其他原语或检查脚本；不得修改状态或源文件基线来消除差异。
2. 按实际打开次序和所属文档管理活动层，关闭、卸载、重复渲染后清理注册，覆盖 Portal 和 React StrictMode。将最新回调与开关生命周期分离，焦点回到此前仍有效的控件。仅活动层处理键盘和指针，面板外 Enter、方向键与 Home/End 不能导航或执行命令。Tab 和 Shift+Tab 不穿透，输入法组字不误触。不要依赖静态 DOM 顺序、定时抢焦、预览专用逻辑或吞掉全局快捷键。
3. 从项目根运行 `node docs/design/execution/focus-repair.mjs status`。仍用 `node scripts/ui-flow.mjs checkpoint 1B-2 "进度与下一步"` 保存断点。先定向跑 19 项原语测试。按 A-01/A-02 复测预览 Popover、更多、PillSelect、Drawer、Modal，含顶层内部按下鼠标、父级重渲染、非首项、两次 Esc 及面板外 Enter。原生按键和模拟事件分开记录，不能把 Enter 对按钮的正常激活当作误下发命令。
4. 证据写入 `docs/design/evidence/ui-1f/REPORT.md`，按主协议列 `GATE: PASS` 与 `PROOF:` 行，至少一张真实浏览器 PNG 和一份 JSON 焦点轨迹。运行 `node docs/design/execution/focus-repair.mjs pass`。该独立检查要求保留现有测试、代码范围、证据、类型检查、完整 Web 测试及全部 10 项焦点用例。只在检查全部成功后记录四个共享文件中实际变更的前后指纹与独立证据，不推进队列。普通失败按主协议记 `fail 1B-2`，关键风险立即 block。已通过 1F 时不重复执行。
5. 随后归档本轮 1B-2 阻塞报告，更新父任务报告，运行原命令 `node scripts/ui-flow.mjs pass 1B-2`。父任务完整门禁、1C 独立实机复验、2A-0 的权限与审阅范围修正以及 Codex 整批复审均不可省。若已有 1F 成果，后续不得擅改这四个共享实现。原检查未变，仍由 Codex 独立复验。

流程验证：`node --test docs/design/execution/focus-repair.test.mjs scripts/ui-flow.test.mjs` 在临时仓库中 4/4 通过，验证无法以无证据、越界改动、构建失败或缺少回归用例通过，也验证子任务不能替代父任务。这不是产品测试通过的证明。

## A 批第三轮 · 2026-12-13 · 修订 16 · 只退回 2A-0

**结论**　A-01、A-02、A-04 关闭。A-03 的标题已修正，但权限说明仍与实际运行策略不一致。只改设计预演、对应截图与报告，不改产品代码、后端策略、测试或检查脚本。1F、1B-2、1C 保留通过结果，B 批未放行。本轮不重复申请共享层范围。

### 已复验的项目

- 对照 HEAD `10f4f32`、工作树、git diff、未跟踪实现和测试，核对 33 个工作树指纹、58 个证据指纹，均一致。1F 仅改 dialog-a11y、CommandDialog、Popover、PillSelect。父任务登记 5 个文件，包含新增的 step1-overlay-focus.test.tsx。原 19 项测试源文件 SHA-256 前缀仍为 `7a8d3c68824a`。1C 和 2A-0 无产品源码增量。
- 运行 `git diff --check`、`node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck`、`node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test`。67 套 260 项全过，0 跳过。上轮 8 个失败用例及新增 4 个边界用例通过。
- **A-01 / A-02 通过**。检查了按文档与实际打开次序登记浮层、最新回调引用和面板内焦点守卫。独立浏览器复测本地原语预览，Popover → Ctrl+K → 点击命令输入框 → Esc 后仅命令面板关闭，焦点回原按钮，Enter 正常切换按钮，未执行示例批准命令。抽屉内非首项 → Ctrl+K → Tab / Shift+Tab 均留在命令输入框，两次 Esc 依次返回原非首项、外部触发器。A4 点击一次计数为 1。[旧复现脚本](../evidence/review-a-r5/focus-repro.mjs)在新构建上另跑，见[本轮 DOM 轨迹](../evidence/review-a-r16/focus-result.json)。已核对 [1F 报告](../evidence/ui-1f/REPORT.md)、[父任务](../evidence/ui-1b-2/REPORT.md)及 [1C 隔离主应用记录](../evidence/ui-1c/REPORT.md)。系统输入法候选窗和原生 200% 缩放仍未独立实测，已有 CDP 和缩小 CSS 视口记录，留至业务验收。未重跑隔离 daemon 全流程。
- **A-04 通过**。逐张查看四屏共 12 张 R2 预演图。第三文件已补，三项合计 +32 −8，来源工作树和目标 main 可辨。1280×720 收左栏，1024px 正文为 511px，1023px 切至单审阅区，窄窗角色页可见返回入口。保留[空态](../evidence/ui-2a-0/r2-01-empty-dark-1440.png)、[中间宽度](../evidence/ui-2a-0/r2-03e-review-dark-1024.png)和[窄窗审阅](../evidence/ui-2a-0/r2-03b-review-narrow-1023.png)。这些是设计样例，不能代替 B/C 批的实际写入与返回验证。

### A-03 · P1 · 仅 2A-0 · 审批原因和授权范围需与权限模型一致

[执行图](../evidence/ui-2a-0/r2-02-execution-dark-1440.png)把子任务范围 `packages/core/src/**` 外的测试文件描述成事前阻塞原因，并承诺本会话放行该执行者其他文件的同类写入。[角色图](../evidence/ui-2a-0/r2-04-settings-dark-1440.png)同时选中工作区内放行，写明“越界目录自动阻塞确认”。这会让用户误以为子任务允许路径是写入前强制拦截的边界，也会误解自己授权了哪些目标。

**复现与依据**　从仓库根运行 `node docs/design/evidence/review-a-r16/permission-case.mjs`。使用预演同一路径和范围，只运行本地解析、策略判断和授权键比较，未实际授权、写文件或请求外部引擎。[实测结果](../evidence/review-a-r16/permission-result.json)为严格档 ask，工作区内放行档 allow。替换为同目录另一文件后默认会话授权键不同。另跑 `node --test packages/daemon/dist/drivers/core/permission-policy.test.js`，7/7 通过。

- [工作区策略](../../../packages/daemon/src/drivers/core/permission-policy.ts#L312)及[对应测试](../../../packages/daemon/src/drivers/core/permission-policy.test.ts#L40)明确区分工作区边界和子任务路径。[Codex 驱动](../../../packages/daemon/src/drivers/codex/codex-driver.ts#L1538)在回合结束校验子任务路径，批准工具操作本身不扩大该范围。[现有角色页说明](../../../packages/web/src/client/components/settings/RosterView.tsx#L598)也明确了校验时机。
- [会话授权匹配](../../../packages/daemon/src/drivers/core/permission-broker.ts#L377)默认包含工具与目标路径。[驱动](../../../packages/daemon/src/drivers/codex/codex-driver.ts#L1125)还会按请求类型处理原生授权。不能仅凭“同类写文件”推断其他文件一定获准，也不要对所有引擎承诺绝对单文件限制。

**本轮最小返工与验收**

1. 推荐使用同一条自洽样例。执行者选“严格”，将测试文件纳入本次任务允许范围。标题改为“请求修改边界测试”，审批原因写“当前为严格模式，本次文件修改需要你批准”。保留申请者、目标路径和工作树。后续复跑属于计划动作，避免承诺批准写入即同时授权另一条命令。
2. 选项建议写“仅允许本次：批准当前文件修改请求”“允许本会话：本会话内可复用与本次授权范围匹配的请求。其他文件或操作仍可能需要确认”。拒绝保持可见，不预选扩大权限。
3. 设置页与上面选择一致，清楚区分工作区外请求与子任务路径的回合结束检查。可写“任务结束后会检查改动是否超出指定路径”。保留现有三档信任选择，或明确标示选项为节选。不要用提示词替代系统保证。
4. 归档 R2，更新预演 HTML、两张执行图、三张设置图及报告，检查窄窗无重叠和裁切。空态与 Diff 若内容未变可复用已核验的图。报告注明样例审批触发条件、授权匹配范围和复核路径。只运行原 2A-0 交付流程，完成后回到 Codex 审核。

RETURN A 2A-0

## A 批第四轮 · 2026-12-13 · 修订 20 · 设计验收

**结论**　A-03 关闭，A-01、A-02、A-04 维持关闭。建议按 [R3 四屏预演](../evidence/ui-2a-0/index.html) 确认设计方向。仅完成 Codex 复审，B 批需用户明确放行。

- **变更与证据**　核对 HEAD `10f4f32`、git diff、未跟踪文件及状态登记的 33 个工作树指纹和 58 个证据指纹，无差异。`git diff --check` 通过。本轮对比 [R2](../evidence/ui-2a-0/r2/index.html) 与 R3 HTML，变化限审批与角色设置的设计样例、局部布局、交互提示和证据，未新增产品源码改动。
- **权限语义**　上轮旧样例只含 src。本轮另写[只读复现](../evidence/review-a-r20/permission-r3.mjs)，执行 `node docs/design/evidence/review-a-r20/permission-r3.mjs`，将目标测试文件明确列入允许范围。[结果](../evidence/review-a-r20/permission-result.json)显示严格模式下，同一文件修改与后续测试命令各自返回 ask。相同文件同一请求的授权键匹配，换文件或换为命令均不匹配。未实际批准、写文件或运行示例命令。另跑 `node --test packages/daemon/dist/drivers/core/permission-policy.test.js`，7/7 通过。
- **画面与边界**　逐张查看 [执行页](../evidence/ui-2a-0/r3-02-execution-dark-1440.png)、[窄窗审批](../evidence/ui-2a-0/r3-02b-execution-narrow-1023.png)、[角色暗色](../evidence/ui-2a-0/r3-04-settings-dark-1440.png)、[角色亮色](../evidence/ui-2a-0/r3-04b-settings-light-1440.png)、[窄窗角色](../evidence/ui-2a-0/r3-04c-settings-narrow-1023.png)。严格档、目标路径、工作树、任务结束后的路径检查、单次和会话授权范围一致。对照[测量记录](../evidence/ui-2a-0/preview-metrics-r3.json)，五张新图无横向溢出或控件重叠，七张复用图记录与原图相同。1280×720 的角色编辑区需向下滚动约 110px，保存区可达，不能描述为在所有尺寸首屏可见。
- **回归与保留项**　复跑[独立焦点用例](../evidence/review-a-r5/focus-repro.mjs)与[修订 16 输出](../evidence/review-a-r16/focus-result.json)一致，未误触示例命令。正式验收命令 `node scripts/ui-flow.mjs accept A` 强制重跑 Web 类型检查和测试，结果自动记录于 STATE.json 的审核事件。此次仅确认设计与基础原语。真实审批写回、跨引擎授权、修改后保存与重载、系统输入法和浏览器原生 200% 缩放留待 B/C 批。
- **独立浏览器复验**　在本地静态预演切换执行和设置两屏。工作区内放行 → 完全信任 → 严格，标题和单选状态均同步，最终恢复严格。未执行任何真实授权或保存。非阻塞建议：正式设置页切换未保存档位时应明确标记草稿，勿让上一次保存成功的提示被误读为新选择已生效。

ACCEPT A

## B 批第一轮 · 2026-12-14 · 修订 36 · 核心工作台

**退回 B 批，暂不进入产品决策。** 旧发送回执清掉了新稿，后台停止实际清空了未告知的排队消息。两项均在隔离浏览器复现。用户本轮要求独立审核，未作 B 批放行决定。保留 A 批已确认的 R3 方向。

### 范围与复跑

- 基线 `10f4f3292a323dec96905af1f73e845e47fe0de8`。核对 2A-1、2B-1、2B-2、2B-3 四次交付清单（19、7、13、22 个文件，含重复）、`git diff HEAD`、未跟踪实现与测试。状态登记的 74 个工作树项和 91 个证据项均吻合，无额外范围变化。未发现修改 daemon、共享协议或权限默认值。B 批三个业务样式表新增行未检出裸 Hex、rgb 或 hsl。旧测试主要迁移 Topbar、子树和排队入口，删除品牌文字断言。子任务变更断言未覆盖实际内容，详见 B-04。
- 从根目录复跑 `git diff --check`、`node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck`、`node scripts/run-pnpm-command.mjs --filter @agent-delegate/web test` 均通过。Web 71 套、280 项、无失败或跳过。另跑 `node --test packages/daemon/dist/drivers/core/permission-policy.test.js`，7/7 通过。
- 核对[导航报告](../evidence/ui-2a-1/REPORT.md)、[输入报告](../evidence/ui-2b-1/REPORT.md)、[执行报告](../evidence/ui-2b-2/REPORT.md)、[待办矩阵](../evidence/ui-2b-3/REPORT.md)。抽看[窄窗文件](../evidence/ui-2a-1/08-narrow-1023-diff-dark.png)、[空态](../evidence/ui-2b-1/01-empty-dark.png)、[失败任务展开](../evidence/ui-2b-2/01-spine-expanded-dark.png)、[审批](../evidence/ui-2b-3/01-away-banner-and-inline-approval-dark.png)、[亮色待办](../evidence/ui-2b-3/05-todo-drawer-light.png)和[跨区交付冲突](../evidence/ui-2b-3/03-cross-workspace-delivery-conflict-dark.png)。前三卡截图仍含当时的旧收件箱入口，仅作阶段记录。
- **可复跑路径**　在当前工作树完成 Web 构建后，从根目录运行 `node docs/design/evidence/review-b-r36/probe.mjs`。[脚本](../evidence/review-b-r36/probe.mjs)复用编译后的测试夹具，内存中模拟 HTTP 与 DOM，输出[独立观测](../evidence/review-b-r36/result.json)。另三组浏览器脚本使用本机 Playwright 缓存、隔离 Wave2 daemon、临时仓库和模拟引擎。根目录运行各链接的 `node <脚本路径>`，复跑前另存输出或改到新证据目录，保留本轮原图。未对用户仓库执行真实授权、合入、放弃或恢复。未实测系统输入法、macOS 或外部引擎。
- **通过部分**　当前构建的示例保护、普通会话切换的迟到回执、主输入框已知队列取消、失败详情及 Esc 焦点返回、六类事项归组、交付与冲突并存、无会话独立详情、跨区返回草稿及滚动断言通过。以下反例仍阻止放行。依据[任务卡](../ANTIGRAVITY-UI-STEPS.md#s5)及[设计契约](../UI-REFACTOR-CONTRACT.md) §§3.5–3.7、4.1–4.4。

### Standards · 工程约束与移除条件

1. **B-01 · P0 · 2B-1 · 迟到回执丢稿**。发送 `old`，暂缓该 POST，Ctrl+4 进入记忆与规则，Ctrl+2 返回，输入 `NEW MUST KEEP`。放行旧请求后返回 201，新稿变空。见[复现](../evidence/review-b-r36/draft/repro.mjs)、[回执前](../evidence/review-b-r36/draft/02-new-draft-before-response.png)、[回执后](../evidence/review-b-r36/draft/03-after-response.png)、[轨迹](../evidence/review-b-r36/draft/result.json)。[App](../../../packages/web/src/client/App.tsx#L440)卸载中央流，[旧实例](../../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L392)仍凭自己的版本号清共享草稿。将会话草稿版本和提交锁保留到组件重挂后，按请求与提交版本核销。覆盖发送、排队、插话、失败重试和重挂后重复提交，保留新内容和引用。
2. **B-02 · P1 · 2B-3 · 已处理请求再次可点**。独立模拟中，抽屉 `permission:first` 的 `allow_once` 成功，紧随的权限列表 GET 503。[刷新](../../../packages/web/src/client/stores/inbox-store.ts#L545)沿用旧权限，[审批按钮](../../../packages/web/src/client/components/inbox/TodoDrawer.tsx#L114)恢复可用，第二次点击又发出同 ID 的 POST。第二次请求模拟 409，未证明重复授权成功。按请求 ID 在抽屉、内联和刷新缓存间同步等待、完成及过期状态。刷新失败应保留其他未决项，已成功项不能复活。补跨入口并发、关闭重开及恢复刷新用例。
3. **B-03 · P1 · 2B-2 · 续跑重复写入**。延迟 `/api/subtasks/st_fail/continue`，两次点击记录 2 次请求。[暂停和续跑回调](../../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L2325)丢弃 Promise，[行按钮](../../../packages/web/src/client/components/stream/DelegationList.tsx#L140)未进入等待。按子任务防重复，显示等待，在失败后提供可重试提示。两种动作均测延迟、双击和拒绝回执。
4. **B-04 · P1 · 2B-2 · 移除子树的条件未满足**。[现有测试](../../../packages/web/src/step2b2-stream-room.test.tsx#L563)只验选中 ID 和面板展开。独立挂载 RightWorkbench 后点失败行“变更”，选中 `st_fail`，新增请求 0，右栏显示“计划总计”。[入口](../../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L2331)只打开全部变更，[右栏](../../../packages/web/src/client/components/layout/RightWorkbench.tsx#L562)仅尝试读取旧缓存。按 §3.5 第 6 项，用两项互异文件证明能看目标任务的变更、失败可退回，并检查请求参数和结果。若要依赖 2C-1a，先保留原子树入口并明确当前展示范围，不能把计划总计当作子任务变更。完整审阅写入仍归 C。

### Spec · 任务行为与返回路径

1. **B-05 · P0 · 2B-1、2B-3 · 停止前未说明清队列**。隔离空会话发送 → 运行操作排队 1 条 → 主停止 → 取消，消息保留。Ctrl+1 → 后台运行 → 停止，只说明改动保留。确认后 `/abort` 返回 200 和 `clearedQueueCount: 1`，Esc 返回队列已空。见[脚本](../evidence/review-b-r36/queue/repro.mjs)、[主确认](../evidence/review-b-r36/queue/01-main-confirm.png)、[后台确认](../evidence/review-b-r36/queue/02-background-confirm.png)、[停止后](../evidence/review-b-r36/queue/03-after-stop.png)、[回执](../evidence/review-b-r36/queue/result.json)。另模拟运行中计数和列表均缺失，[主入口](../../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L2584)直接发出 1 次 abort。[后台及停滞入口](../../../packages/web/src/client/components/inbox/SteerInline.tsx#L34)与主入口都应按目标会话区分已知零、已知 N、未知，后两者分别说明清空 N 条、可能清空并确认。覆盖取消零请求、排队尚未回执、断线恢复和停止失败。
2. **B-06 · P1 · 2B-3 · 权限原因与授权边界**。A-03 确认的会话授权文案已迁移，但[内联卡](../../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L2452)和[抽屉](../../../packages/web/src/client/components/inbox/TodoDrawer.tsx#L181)仍把路径比较写成“被拦原因”，[批准提示](../../../packages/web/src/client/stores/inbox-store.ts#L656)还承诺越界会问。[复跑同一策略样例](../evidence/review-a-r16/permission-case.mjs)中同一路径严格档 ask，工作区内放行档 allow，路径差异不足以断定拦截原因。分开陈述实际请求、已知请求方、目标、路径检查与授权后果。没有可靠原因时避免推断。修正[旧断言](../../../packages/web/src/step2b3-inbox-approvals.test.tsx#L880)，补严格档与工作区档、缺请求方、任务结束校验用例。
3. **B-07 · P1 · 2B-3 · 点选权限未定位到该项**。同会话两条权限，页面初次定位 second，搜索选 first 后没有滚动、聚焦或独立详情。[命令适配](../../../packages/web/src/client/components/command/WorkspaceCommandPalette.tsx#L250)仅传会话及计划，[中央流](../../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L876)只找最后一条未见请求。携带 `card.id` 直至目标可见可辨，或打开该 ID 的详情。验证同会话重复选择、跨区首次加载、已过期兜底与返回。
4. **B-08 · P1 · 2A-1 · 窄窗焦点和返回**。1023px 左抽屉关闭，从页面起点按 Tab，连续 12 次焦点均在屏幕左侧外，包含删除按钮。开关两态 `aria-expanded` 都为 true。[侧栏样式](../../../packages/web/src/client/styles/workbench.css#L3207)只平移，[按钮](../../../packages/web/src/client/components/layout/StageHeader.tsx#L44)只读桌面折叠值。另点“变更”后按右上角关闭，仍为 diff 且工作台可见。见[脚本](../evidence/review-b-r36/narrow/repro.mjs)、[矩形与状态](../evidence/review-b-r36/narrow/result.json)、[关闭前](../evidence/review-b-r36/narrow/03-file-panel.png)、[关闭后](../evidence/review-b-r36/narrow/04-after-close.png)。关闭抽屉移出焦点序列，开关反映当前视口，工作台关闭同步切回对话并归还焦点。回归 1024↔1023、键盘和鼠标。
5. **B-09 · P1 · 2B-1 · 一次 Esc 关闭两层**。角色菜单 → Ctrl+K → Esc，浏览器与模拟均观察到两层消失，见 B-01 轨迹。[角色菜单监听](../../../packages/web/src/client/components/stream/UnifiedComposer.tsx#L159)未检查顶层。接入已有层级处理，首次 Esc 仅退命令面板，再退菜单并还焦点。保留输入法和补全优先级。
6. **B-10 · P1 · 2B-2 · 折叠时遗漏待处理任务**。[摘要逻辑](../../../packages/web/src/client/lib/stream-model.ts#L274)在 A 等待审阅、B 运行时仅返回“B · 进行中”和运行数。保留可见的等待对象或原因及可达的决策入口。补并行运行、阻塞、失败交错和折叠后更新用例。
7. **B-11 · P1 · 2B-3 · 后台插话与简报回执**。[后台插话](../../../packages/web/src/client/stores/inbox-store.ts#L710)收到模拟 `abort_resume` 后仍说“当前回合会收到”。按真实模式说明中止续跑，并验证失败保稿。[简报关闭](../../../packages/web/src/client/stores/inbox-store.ts#L584)后，在同一次离开期间有新增请求的条件下刷新，同一简报重新出现于 Store，横幅仍关闭。记录本次离开的关闭状态，验证刷新后命令面板和抽屉不复现该简报，下次有效离开可重新生成。

**本轮共 4 项工程约束问题、7 项任务行为问题，最高风险分别为 B-01 丢稿和 B-05 误清队列。** 按原任务卡顺序返工，各卡归档旧报告、保留旧图、补行为测试及当前构建证据，完成后回到 B 批独立审核。未开启 C 批，未改产品代码。

RETURN B 2A-1 2B-1 2B-2 2B-3

## B 批第二轮 · 2026-12-14 · 修订 46 · 独立复核通过

**结论**　B-01 至 B-11 全部关闭。两项 P0（丢稿、误清队列）与九项 P1 均在隔离环境独立复现原反例场景并确认修复，复跑结果稳定。建议用户按一条完整任务路径做 B 批产品决策。C 批未开启，本轮未改产品代码。

### 范围与指纹

- HEAD 仍为 `10f4f3292a323dec96905af1f73e845e47fe0de8`。STATE 登记的 78 个工作树指纹与 107 个证据指纹逐一重算，全部一致。`git diff --check` 通过。
- `git status --porcelain -uall` 共 576 项，排除 .scratch、证据与执行目录后全部落在登记范围内。`packages/daemon`、`packages/shared`、`scripts/ui-flow.mjs`、`focus-repair.mjs` 零改动。四卡返工增量（7、4、7、8 个文件）与报告清单一致，均在 packages/web。
- 四份 R1 报告已归档至各任务 `r1/REPORT.md`，R1 原图保留未覆盖；R2 探针与截图生成于交付之后（13:18）。无过期证据顶替。
- 测试无 `.only`/`.skip`/todo。已跟踪测试中删除的 17 行断言为 A 批 token 字面量与 r36 已审的 Topbar/子树/品牌迁移项，非本轮弱化；四个 step 测试文件共 35 个用例，含 B-01..B-11 专项回归。B-06 旧断言改为「不得出现被拦原因」的反向断言（[step2b3:880](../../../packages/web/src/step2b3-inbox-approvals.test.tsx#L880)），属加强。

### 独立复跑

- 构建与全量测试：`pnpm --filter @agent-delegate/web run build` 后全量 Web 测试 71 套 295 项，0 失败 0 跳过（[日志](../../../.scratch/review-b-r46-test.log)）。dist 与当前源码同步，无更新的源文件。
- [独立探针](../evidence/review-b-r46/probe.mjs)（复用编译夹具、内存模拟 HTTP 与 DOM）本轮再次运行，输出与[先前结果](../evidence/review-b-r46/result.json)逐字节一致：迟到 201 后草稿保留；未知队列态停止先确认且 abort 0 次；无限延迟下双击续跑仅 1 次请求；子任务「变更」真实请求 `/api/subtasks/st_fail/diff`，无效数据诚实报错不冒充计划总计；权限跨入口仅 1 次 POST，503 刷新后按钮不复活；首次 Esc 仅关命令面板；折叠 headline 保留待审阅对象；简报关闭后刷新不复活；abort_resume 如实回报。
- 三组浏览器反例脚本与 r36 原版逐行对比仅输出目录不同，场景未弱化。本轮全部复跑：[draft](../evidence/review-b-r46/draft/result.json)、[queue](../evidence/review-b-r46/queue/result.json)、[narrow](../evidence/review-b-r46/narrow/result.json) 均 exit 0、`errors: []`，除随机会话/运行 ID 外与先前结果一致。隔离 Wave2 daemon + 临时 Git 仓库 + 模拟引擎，未对用户仓库执行真实授权、合入、放弃或恢复。
- 截图逐张直接查看（本轮 analyze_image 视觉上游不可用，改用原图附件直读，共 9 帧）：[主停止确认](../evidence/review-b-r46/queue/01-main-confirm.png)明示清空 1 条且取消可见；[后台确认](../evidence/review-b-r46/queue/02-background-confirm.png)同文案并说明改动保留；[迟到回执后](../evidence/review-b-r46/draft/03-after-response.png)输入框完整保留 NEW MUST KEEP；[窄窗关闭工作台](../evidence/review-b-r46/narrow/04-after-close.png)回到对话流无残留；[窄窗关闭抽屉](../evidence/review-b-r46/narrow/01-tab-closed-sidebar.png)侧栏不可见、焦点环在可见控件；开发端 [子任务范围栏](../evidence/ui-2b-2/r2-02-b04-subtask-diff-dark.png)仅显示 boundary.test.ts 且可返回计划总计；[精准聚焦权限卡](../evidence/ui-2b-3/r2-02-b07-b06-targeted-permission-dark.png)高亮首卡、字段为事实陈述、无「被拦原因」、缺请求方标「未提供」；[503 后抽屉](../evidence/ui-2b-3/r2-03-b02-503-no-resurrection-dark.png)已处理项零复活且错误条可见；[续跑失败重试](../evidence/ui-2b-2/r2-03-b03-continue-error-retry-dark.png)行内错误与重试按钮可见；[首次 Esc 后](../evidence/ui-2b-1/r2-01-b09-after-first-esc-dark.png)角色菜单仍在。所见帧无重叠、裁切或焦点异常。

### 逐项关闭

- **B-01（P0）**　共享草稿版本与提交锁迁入 chat-store，卸载重挂后按版本核销。独立 draft 复现与探针均确认新稿保留；失败重试 `clearDraftOnSuccess: false` 回归已补。
- **B-02（P1）**　`permissionLifecycleById` 跨入口互斥，成功即裁剪，503 刷新不复活。探针 posts=1、按钮禁用；开发端抽屉/流计数 0/1 与实拍一致。
- **B-03（P1）**　按子任务防重 + 等待态 + 失败重试。无限延迟双击仅 1 次请求；503 后行内错误与「重试续跑」实拍可见。
- **B-04（P1）**　子任务「变更」真实请求子任务 diff，范围栏明示，失败诚实报错可退回；两项互异文件由开发端浏览器探针四个包含/排除标志证明，本端探针证明请求路由与失败不冒充。满足 §3.5 #6 的保留条件。
- **B-05（P0）**　主入口与后台入口共享 `resolveChannelQueueKnowledge`：已知 N 明示清空 N 条、未知态说明可能清空并确认、取消零请求。queue 复现确认取消保留队列、确认后后端 `clearedQueueCount: 1` 如实回报。
- **B-06（P1）**　「被拦原因」全面移除，改为实际请求/请求方（含信任档位）/目标/路径检查/授权后果分列；批准 Toast 不再承诺越界必问。探针与实拍一致。
- **B-07（P1）**　`focusStreamCard` 携带 card.id/requestId，精准滚动聚焦高亮并抑制滚底；过期自动回退抽屉失效说明。探针 navigation 首卡命中。
- **B-08（P1）**　关闭抽屉 inert + aria-hidden + visibility hidden，12 次 Tab 全部在屏内；开关 aria-expanded 随视口两态正确；窄窗关闭工作台同步切回 stream 并归焦。narrow 复现与实拍一致。
- **B-09（P1）**　角色菜单接入 dialog-a11y 叠放层，首次 Esc 仅关命令面板，二次关菜单并归还焦点；IME 与补全优先级保留。
- **B-10（P1）**　折叠态保留待处理/失败对象与「续跑/变更/详情」直达入口，headline 附「另有 N 项进行中」，状态变化实时更新。
- **B-11（P1）**　abort_resume 如实回报「已中止原回合并续跑」；`dismissedBriefAwaySince` 阻止同轮离开刷新复活，短离开关闭清空 awaySince。

### 未测项与剩余风险

1. 系统输入法候选窗、macOS ⌘ 实键、浏览器原生 200% 缩放仍未独立实测（沿 A 批声明，留 C 批整体验收）。
2. 真实外部引擎的 abort_resume 端到端链路以路由模拟验证，未驱动真实不支持插话的 CLI。
3. 完整审阅写入（hunk 决定、合入、还原、快照恢复）仍归 C 批；计划总计视图中的「全宽审阅」入口为 C 批迁移对象，本轮保留属预期。
4. 非阻塞观察：子任务作用域下右栏页签标题仍为「全部更改 (+9 -1)」，范围栏已明示子任务，但页签标题易误读，建议 C 批审阅迁移时一并改为随作用域命名。
5. 本轮视觉上游模型不可用，截图以原图直读方式核验 9 帧；未做全帧像素级审计，几何以 DOM 矩形与探针为准。

ACCEPT B

## C 批第一轮 · 2026-12-14 · 修订 59 · 独立验收 · 需返工

**结论**　C 批审阅写入边界、六条验收路径、对比度、焦点、生产入口守卫与 B 批回归全部独立复测通过；发现一项 P1 布局回归（C-01），退回 1B-2 修复 tokens.css 选择器特异性并重验边界宽度。未改产品代码，未作 C 批放行决定。详细证据见 [Step 3 报告](../evidence/ui-3/REPORT.md)。

### 范围与指纹

- HEAD 仍为 `10f4f3292a323dec96905af1f73e845e47fe0de8`。独立重算 STATE 登记的 100 个工作树指纹、9 个删除项、134 个证据指纹，全部一致；排除 .scratch/证据/执行记录后 0 个未登记改动。`git diff --check` 通过。`packages/daemon`、`packages/shared`、`scripts/ui-flow.mjs`、`focus-repair.mjs` 零改动。
- 测试无 `.only`/`.skip`/todo。已跟踪测试删除断言逐行核对均为合法迁移且多数加强（token 字面量随 A 批阶梯更新、Topbar→StageHeader、PlanChangesSummary→all_plan 作用域+合入 gate、成员平铺→群菜单、子树→ExecutionSpine 反向断言）；review-bench 6→5 it 的删除项随组件移除，不变量迁入 step2c1b/m3/workbench。新增文件全部有消费者，KitchenSinkPreview 仅测试引用。
- 独立重建产物哈希与开发端一致（app-NJCJT6NT.js），bundle 零 `ui-preview`/`KitchenSinkPreview` 命中，`main.tsx` 无条件挂载 App —— 1R 生产入口守卫成立。本批新增 CSS 行 0 裸色值、过渡全部 120–150ms、新增隐藏规则逐条核对合法。

### 独立复跑

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` exit 0；`... test` **74 套 312 项，0 失败 0 跳过**。B 批探针 `review-b-r46/probe.mjs` 复跑（[输出](../evidence/ui-3/rerun-b-probe.json)）：B-01..B-11 全部保持。
- 八个独立浏览器脚本（隔离 Wave2 daemon + 一次性 Git 仓库 + Chromium，均存 [ui-3](../evidence/ui-3/)，可从仓库根复跑）：[画面矩阵](../evidence/ui-3/screens-result.json)（明暗四屏 + 1280×720/1024/1023/200% 等效/无悬停，34 张截图）、[写入边界](../evidence/ui-3/writes-result.json)、[六条路径](../evidence/ui-3/paths-result.json)、[对比度](../evidence/ui-3/contrast-probe.json) + [行号补充](../evidence/ui-3/ln-contrast-result.json)、[边界定量](../evidence/ui-3/boundary-1024-result.json)、[危险对话框初始焦点](../evidence/ui-3/focus-dialogs-result.json)、[补充路径](../evidence/ui-3/misc-result.json)。全部 `errors: []`（paths 中唯一 500 为故意注入的一次性保存故障）。
- **通过部分**　真实块级还原/撤销（真实 hunkKey + expectedSha，磁盘逐字节核验，hunk2 不受牵连）；409 不自动重试且磁盘未动；缺键/二进制零写入；计划拒绝≠磁盘回滚；批量闸门；合入/放弃取消零写入；延迟回执双击仅 1 次合入；单 Esc 退最大化；快照五字段确认、取消零写入、失败保留对话框+内联 alert；快照/合入初始焦点均在安全按钮；技能绑定重载持久化。六条路径：TokenGate、示例填稿不发送不覆盖、CDP 组字不发送、停止确认明示清空 N 条且取消保留、已知零直接 abort 如实回报、插话 native、草稿跨会话隔离、跨区待办返回保稿、无会话权限独立详情（请求方「未提供」诚实）、群聊预测标注+点名预填、Ctrl+K 角色精准 ID、保存失败重试保稿、未保存守卫、设置 Esc 返回、Mod+4、引擎故障输入区直达恢复返回保稿、A→B 快切迟到 diff 不污染、嵌套 Esc LIFO 还焦点、Mod+B/\/N/1..4、最大化返回保留草稿/选区/非零滚动(207→207)、命令面板零待办保留待办入口。对比度 DOM 实测：暗色文字最小 5.40、亮色 4.79、行号 4.66–5.36、焦点环 14.1–17.8，全部达标（亮色弱字「2.3∶1」的视觉估计被实测否定）。1023 Tab×12 焦点全在屏内；无悬停行操作隐藏+more 可达。
- 截图逐帧视觉核验（analyze_image）：明暗四屏、1024/1023/zoom200、还原/409/闸门/合入回执/快照确认/失败、无会话待办等 14 帧；所见帧无重叠、无误报成功、无钴蓝染色、无双左栏。

### C-01 · P1 阻塞 · 1B-2 · 暗色 ≤1319px 响应式覆盖被选择器特异性失效

**复现**　暗色 1024×768 打开右栏 Diff（[边界探针](../evidence/ui-3/boundary-1024.mjs)、[截图](../evidence/ui-3/27-dark-1024-clipped-controls.png)）。**预期**　`workbench.css:3009` 媒体块把 `--sidebar-w/--diffpane-w` 收至 232/390，控件完整可达（契约 4.3/4.4、A-04）。**实际**　[tokens.css:8-9](../../../packages/web/src/client/styles/tokens.css#L8) 以 `:root, :root[data-theme='dark']` 声明 260/460，特异性 (0,2,0) 压过媒体块裸 `:root` (0,1,0)：暗色变量恒为 260/460，1024px 右栏右缘 1065（溢出 41px），`#btn-wb-close` 完全在屏外（左缘 1029）、最大化与块还原按钮被裁，`.app-shell` overflow:hidden 无横向滚动路径；1060px 仍溢出 5px。亮色同宽度正常（[对照](../evidence/ui-3/28-light-1024-ok.png)，390/232 生效）。根节点 scrollWidth=1024，仅查根滚动条会漏检。**影响**　1024–1065px 暗色用户鼠标不可达审阅台关闭/最大化/块还原；返回路径虽存在（标题收起变更/Esc/Mod+B），边界宽度控件可达性不成立。**溯源**　HEAD tokens 在裸 `:root` 声明布局变量，媒体覆盖原本生效；A 批 token 重写并入主题限定选择器引入回归。隔离 CSS 对照（无 data-theme 时覆盖生效）确认根因。**证据**　[boundary-1024-result.json](../evidence/ui-3/boundary-1024-result.json)（双主题 × 四宽度定量）。

**返工边界（仅 1B-2）**　修复 tokens.css 布局变量的选择器特异性（移出主题限定选择器或提升媒体覆盖特异性），不得改业务组件、检查脚本或基线。补回归：暗色 + ≤1319px 计算样式断言（或等效 DOM 探针），并重拍暗色 1024/1060/1100/1280 与亮色对照，证明 `#btn-wb-close`/`#btn-wb-maximize`/`还原此块` 矩形完整在视口内。2C-1a 代码无需改动，修复后由 Codex 在 C 复审中重验边界。按原任务门禁 `pass 1B-2` 后回 C 批审核。

### 非阻塞观察

1. Diff 统计三处出现（标题/页签/范围行），页签原始总量与工具栏排除被拒口径并排易误读，建议页签随决定口径或 tooltip。
2. 执行屏权限主按钮与停止按钮双实心焦点分居两决策区，轻度注意力竞争。
3. 409 时 toast 暂时遮挡面板内持久告警，建议堆叠避让。
4. 亮色文件/hunk 头条与代码区亮度差约 2–3%，靠细线分层，可再加强。

### 未测项与剩余风险

- 系统输入法候选窗（CDP 模拟）、macOS ⌘ 实键、浏览器原生 200% 缩放（CSS 视口等效）仍未独立实测，沿 A/B 声明。
- 真实外部引擎、Tauri 壳、用户仓库真实合入/放弃/恢复未执行（禁止）；计划/快照/故障路径为路由模拟并已标注。
- C-01 修复前，暗色 1024–1065px 为已知不可达区域；其余宽度与亮色不受影响。

RETURN C 1B-2

## C 批第二轮 · 2026-12-15 · 修订 63 · 独立复核通过

**结论**　C-01 关闭。1B-2 R4 的 tokens.css 选择器特异性修复经独立浏览器复验成立，回归测试具备变异敏感性，色彩、焦点、B 批行为与生产入口守卫无回归，范围与指纹零越界。C 批独立验收通过，建议用户按一条完整审阅路径做 C 批产品决策。本轮未改产品代码。详细证据见 [Step 3 第二轮报告](../evidence/ui-3/REPORT.md)，第一轮报告归档于 [r1/REPORT.md](../evidence/ui-3/r1/REPORT.md)。

### 范围与指纹

- HEAD 仍为 `10f4f3292a323dec96905af1f73e845e47fe0de8`。独立重算 STATE 登记的 101 个工作树指纹、9 个删除项、143 个证据指纹，全部一致。`git status --porcelain -uall` 排除 .scratch/证据/执行记录后 110 项全部在登记内，0 越界。`git diff --check` 通过。
- 修订 59 审核后唯一增量为 1B-2 R4 的 2 个文件：tokens.css（`--stream-max-w/--topbar-h/--sidebar-w/--diffpane-w/interpolate-size` 移入裸 `:root`，特异性 0,1,0）与新增 step1-tokens-responsive.test.ts（3 项回归）。与 R4 pass 记录一致。
- `packages/daemon`、`packages/shared`、检查脚本零改动；1F 四个共享原语指纹与 1F 交付后逐字节一致；step1-primitives.test.tsx 前缀仍 `7a8d3c68824a`。测试无 `.only`/`.skip`/todo，本轮无删除断言。
- 产物核对：裸 `:root` 布局块在 CSS 产物首部，`@media(max-width:1319px)` 覆盖在其后，两个主题限定块零布局变量泄漏。独立重建 exit 0，JS 哈希与第一轮一致（app-NJCJT6NT.js），bundle 零 `ui-preview`/`KitchenSinkPreview` 命中，1R 守卫保持。

### 独立复跑

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` exit 0；`... test` **75 套 315 项，0 失败 0 跳过 0 todo**，含 C-01 回归套件 3/3。
- B 探针原版复跑（[输出](../evidence/ui-3/r2-rerun-b-probe.json)）：B-01..B-11 全部保持（保稿、未知队列先确认、续跑防重、子任务 diff 真实请求、权限不复活、首 Esc 仅关面板、折叠保留待审阅、简报不复活、abort_resume 如实）。
- **C-01 边界复验**　从根运行 `node docs/design/evidence/ui-3/boundary-r63.mjs`（隔离 Wave2 daemon + Chromium，双主题 × 1023/1024/1060/1100/1280/1319/1320/1440）。[结果](../evidence/ui-3/r2-boundary-result.json) `errors: []`：暗色 ≤1319px 变量收至 232/390、≥1320px 恢复 260/460，16 组溢出均为 0，关闭/最大化/还原此块矩形全部屏内；每组核对 data-theme 与 --bg-canvas 证明主题真实生效。dark-1024 与 light-1024 交互：最大化 → Esc 退出 → 收起右栏全通，pageerror 0。改前「关闭按钮 left 1029 完全屏外」签名消失。与开发端 r4 数据逐宽度一致（独立会话，非复用输出）。
- **变异敏感性**　`node docs/design/evidence/ui-3/r2-mutation-check.mjs`（[输出](../evidence/ui-3/r2-mutation-check.txt)）：在内存中把布局变量移回主题限定块复现 C-01 结构，回归测试的级联解析器对当前结构解析 dark-1024=232px（绿）、对变异结构解析 dark-1024=260px 且 light-1024=232px（红，签名与原缺陷一致），静态守卫同样命中。证明回归非恒真，独立佐证先红后绿。未触产品文件。
- **对比度复测**　`node docs/design/evidence/ui-3/contrast-r63.mjs`（[结果](../evidence/ui-3/r2-contrast-probe.json)）：暗色文字最小 5.4039、亮色 4.7928、焦点环 15.27/14.12，与第一轮逐值相同，色彩 token 零回归。
- 截图逐帧视觉核验（analyze_image）：[暗色 1024](../evidence/ui-3/r2-dark-1024.png)、[暗色 1320](../evidence/ui-3/r2-dark-1320.png)、[暗色 1023 单面板](../evidence/ui-3/r2-dark-1023.png) 与开发端 [r4-c01-dark-1024](../evidence/ui-1b-2/r4-c01-dark-1024.png) 交叉核对：控件完整、无裁切溢出、断点两侧宽度正确。另存 [暗色 1060](../evidence/ui-3/r2-dark-1060.png)、[暗色 1319](../evidence/ui-3/r2-dark-1319.png)、[亮色 1024](../evidence/ui-3/r2-light-1024.png)。

### 逐项关闭

- **C-01（P1）**　根因（主题限定选择器 0,2,0 压过媒体块裸 :root 0,1,0）已消除：布局变量移入裸 :root，媒体覆盖按源码序双主题同等生效。暗色 1024–1319px 控件可达性成立，1319/1320 断点精确，亮色与宽屏行为不变。回归三层防线（W3C 级联解析 + DOM 计算样式 × 3 主题 × 7 宽度 + 静态主题块守卫）经变异验证有效。2C-1a 代码未动，符合返工边界。

### 非阻塞观察（沿第一轮，不阻止放行）

Diff 统计三处口径并排、执行屏双实心焦点轻度竞争、409 toast 暂遮持久告警、亮色表面层级差约 2–3%、1024 暗色面包屑图标与徽标相邻较紧（有 title 全称）、子任务作用域页签标题仍为总量口径。建议后续批次处理。

### 未测项与剩余风险

1. 系统输入法候选窗、macOS ⌘ 实键、浏览器原生 200% 缩放仍未独立实测（沿 A/B/C 声明）。
2. 真实外部引擎、Tauri 壳、用户仓库真实合入/放弃/恢复未执行（禁止）；计划/快照/故障路径为路由模拟并已标注。
3. 1024px 手动拖拽分隔线至极限后的内联宽度覆盖场景未测（属 RightWorkbench 拖拽逻辑，不在本次修复范围）。
4. 第一轮六条路径与写入边界证据保持有效：增量仅 CSS 选择器归属与测试，业务代码零改动由指纹证明，全量测试 + B 探针 + 边界/对比度复测覆盖回归面。

ACCEPT C

## 轨道 1 打磨批（F1–F5）· 2026-12-15 · 独立审核通过（队列外小批）

**结论**　F1–F5 全部关闭，独立复跑与实机核验通过，无阻塞项。本批为三批 complete 后按 [FOLLOWUPS](../closeout/UI-REFACTOR-FOLLOWUPS.md) 约定启动的队列外小批，不操作 ui-flow 状态机（STATE 冻结于修订 65 complete，任务卡明确不修改）；审核记录以本节为准，放行由用户决定，提交由用户执行。证据见 [review-polish-t1](../evidence/review-polish-t1/) 与开发端 [ui-polish-t1](../evidence/ui-polish-t1/REPORT.md)。

### 版本归属与范围

- 用户收尾提交 `d5006b2`（产品）/ `bbc4d7a`（文档与证据）于 feat/ui-refactor。独立比对：STATE 登记 101 个源码项中 100 个与 HEAD 逐字节一致，唯一差异 FileExplorerSidebar.tsx 为 `.gitattributes` EOL 规范化（HEAD LF→CRLF 重构后与登记指纹 b23daf92 完全一致）；197 个登记证据指纹与 HEAD 全部一致。提交内容即已审核内容，无夹带。
- polish 增量恰为任务卡 8 个产品文件（RightWorkbench/StageHeader/CenterEditorialStream/FileExplorerSidebar/FileWorkbenchViewer/diff-adapter/components.css/workbench.css）+ 新增 track1-polish.test.tsx + 任务卡 + 证据目录。既有测试零改动、tokens.css/daemon/shared/检查脚本零改动、STATE.json 未触碰。`git diff --check` 通过。未跟踪项仅新增测试与证据。

### 独立复跑

- typecheck exit 0；全量 Web 测试 **76 套 320 项，0 失败 0 跳过 0 todo**（含 Track 1 套件 5/5）。测试无 `.only`/`.skip`。
- 先红后绿核验（静态法）：git diff 证明改前代码恰具测试所断言的缺陷属性（End 键写 680、页签用原始总量、异常态 (+0 -0)、toast top 锚定、repo flex-shrink:0），5 项断言在 HEAD 上必红；改后全绿。未重建 HEAD 动态复红，以差分构造性证明替代。
- **独立浏览器探针**（本人副本 `review-polish-t1/probe-r1.mjs`，输出至本审核目录，不覆盖开发端证据）：隔离 Wave2 daemon + 一次性 Git 仓库 + Chromium，`errors: []`。F1 拒绝第二 hunk 后页签 `计划变更 (+3 -1)` 与工具栏同步、basis=review-excluding-rejected、tooltip 含排除数与原始 +4 -2；F2 正常子任务 `子任务变更 (+2 -0)` + 文件树总览随作用域、异常子任务 `(加载异常)` 零伪造；F3 toast 右下 bottom 64px，与 409 持久告警/工具栏/计划审阅脚零重叠；F4 明暗 1024 repo 截断 67px 带 title、h1 83px 可读、间距 12px；F5 明暗真实拖拽极限/End 键均夹紧 447px、1440 拉满 680 后缩窗 1024 重夹紧 447、溢出 0、关闭/最大化/还原此块全在视口、最大化→Esc→收起交互通过。
- **回归**：B 探针原版复跑 B-01..B-11 全部保持（[输出](../evidence/review-polish-t1/) 存 .scratch/review-polish-t1/rerun-b-probe.json）；C-01 边界探针在 polish 构建上复跑通过（polish-boundary-result.json，双主题 × 8 宽度 0 溢出）；生产 bundle 零 ui-preview/KitchenSinkPreview 命中。
- 截图逐帧视觉核验（analyze_image）：409 toast 右下且告警完整、1024 顶栏优雅截断与间距、拖拽极限右栏完整在屏。所见帧无裁切/重叠/误染色。

### 审核过程事故与恢复（披露）

- 本人首轮复跑边界探针时误用 ui-3/boundary-r63.mjs 原输出路径，覆盖了 7 项已登记的 C 批 r2-* 证据。已从用户提交 HEAD 逐字节恢复（恢复前校验 HEAD blob 与登记指纹一致），恢复后全量证据指纹 0 差异；随后改用输出重定向副本 boundary-polish.mjs 复跑。登记证据完整性未受损，产品代码未触碰。

### 非阻塞观察

1. F2 异常态文件树总览计数徽标为 0（changedFiles 为空）——标签正确、计数诚实，可接受。
2. toast max-width 380→360 为顺手微调，未见副作用。
3. CSS 护栏常量（405=400+5、345=340+5，容器不含侧栏）与 JS computeMaxDiffPaneWidth 逐宽度一致，双重护栏成立。

### 未测项与剩余风险

- 轨道 2（F6/F7 视觉取舍）与轨道 3（F8–F13 原生 IME/200% 缩放/macOS 实键/真实引擎/用户仓库写回/Tauri）未触碰，沿 FOLLOWUPS 清单。
- F1/F2/F3 的计划审阅、子任务异常载荷与 409 为路由模拟（已标注）；F4/F5 为真实隔离仓库 + 真实鼠标/键盘。
- 系统输入法候选窗、macOS ⌘ 实键、浏览器原生 200% 缩放仍未独立实测（沿三批声明）。

PASS POLISH-T1

**放行记录**　2026-12-15T02:39:30Z · 用户原话「polish 通过」。轨道 1 打磨批（F1–F5）经独立审核通过后由用户明确放行。本批为队列外小批，不操作 ui-flow 状态机（STATE 保持 complete 冻结）；放行以本记录为准。工作树中 polish 增量（8 个产品文件 + track1-polish.test.tsx + 任务卡 + ui-polish-t1/review-polish-t1 证据 + REVIEW/FOLLOWUPS 文档更新）尚未提交，提交由用户执行，协议不自动提交。轨道 2（F6/F7）与轨道 3（F8–F13）仍开放。

## 轨道 2 设计取舍批（F6–F7）· 2026-12-15 · 独立审核通过（队列外小批）

**结论**　F6、F7 全部关闭，独立复跑与实机核验通过，无阻塞项。本批为三批 complete 后按 [FOLLOWUPS](../closeout/UI-REFACTOR-FOLLOWUPS.md) 轨道 2 用户拍板启动的队列外小批，不操作 ui-flow 状态机（STATE 冻结于修订 65 complete，任务卡明确不修改）；审核记录以本节为准，放行由用户决定，提交由用户执行。证据见 [review-design-t2](../evidence/review-design-t2/) 与开发端 [ui-design-t2](../evidence/ui-design-t2/REPORT.md)。

### 版本归属与范围

- HEAD `c756840`（轨道 1 收尾提交之上）。增量恰为任务卡边界：3 个产品文件（UnifiedComposer.tsx 停止按钮 variant/类名 2 行；tokens.css 暗色默认块、显式亮色块、`prefers-color-scheme: light` 块各 +2 行新语义令牌；workbench.css +10 行 `.ui-btn.composer-stop-cta` 描边规则与 2 处 Diff 表面令牌绑定）+ 新增 track2-design.test.tsx（2 项）+ 任务卡 + 证据目录 + FOLLOWUPS 状态行。
- `git diff --check` 通过。STATE.json、packages/daemon、packages/shared、检查脚本、既有测试零改动；未跟踪项仅新增测试、任务卡、证据与 .scratch（协议排除）。测试无 `.only`/`.skip`/todo。
- tokens.css 裸 `:root` 布局块与全局四级背景令牌逐字节未动（C-01 守卫保持）；新令牌三处主题块覆盖完整（当前 tokens 已无 `@supports light-dark` 第五重复块），亮色显式块 (0,2,0) 压过暗色默认 `:root` (0,1,0)，自动亮色块 `:root:not([data-theme='dark']):not([data-theme='light'])` 的 :not 守卫保证显式暗色不被系统亮色覆盖。
- 先红后绿（静态差分法，沿轨道 1 惯例）：HEAD 停止按钮为 `variant="primary"` 且无 `composer-stop-cta`，HEAD tokens.css 两个新令牌 0 命中 → F6/F7 断言在 HEAD 必红；改后全绿。未重建 HEAD 动态复红，以差分构造性证明替代。

### 独立复跑

- `node scripts/run-pnpm-command.mjs --filter @agent-delegate/web run typecheck` exit 0；`... test` **77 套 322 项，0 失败 0 跳过 0 todo**（含 track2-design 2/2、track1-polish 5/5、step1-tokens-responsive 3/3）。独立重建 `... build` exit 0。
- **独立浏览器探针**（本人副本 `review-design-t2/probe-r1.mjs`，输出重定向至本审核目录，不覆盖开发端证据）：隔离 Wave2 daemon + 一次性 Git 仓库 + Chromium，`errors: []`，与开发端逐值一致：
  - F6 明暗 1440×900：停止 `ui-btn--secondary` + `composer-stop-cta`，暗 bg rgb(11,12,14)/border rgba(255,255,255,0.14)、亮 bg rgb(250,250,251)/border rgba(0,0,0,0.12)，文字对比度 17.1822/15.8208；全屏唯一可见实心主按钮 `["仅允许本次"]`；空闲发送与运行停止均 76×28（zeroClsWidthMatch true）；点击停止触发 B-05 未知队列确认弹窗，确认后恰 1 次 /abort。级联核查：`.ui-btn.composer-stop-cta` (0,2,0) 压过基类 (0,1,0)，hover 规则 (0,4,0) 压过基类 hover (0,3,0)；loading/disabled 语义与改前一致；Forced Colors 下 1px solid 边框结构保留。
  - F7 亮 1440/1024：文件头 rgb(236,238,242) < hunk 条 rgb(243,244,246) < 代码区 rgb(250,250,251)，L 0.8539<0.9041<0.9566，ΔL 头→代码 0.1027、hunk→代码 0.0525（满足任务卡 ≥5% 与测试更严的 ≥0.08/≥0.04）；文件名 14.3688、目录 4.7349、+N 5.7661、-M 5.57、hunk 头 4.7856 全 ≥4.5；焦点环 ≥3.0 由测试 W3C 合成断言覆盖；全局侧栏保持 rgb(243,244,246)；溢出 0，关闭/最大化/还原此块全在视口。暗 1440 对照：rgb(17,18,21)/rgb(23,24,28)/rgb(11,12,14) 与改前逐值一致（暗色 `--bg-subtle`=`--bg-surface`，故 hunk 条零变化），对比度最小 5.4098。
- **回归**：B 探针原版复跑 B-01..B-11 全部保持（[输出](../evidence/review-design-t2/rerun-b-probe.json)：迟到回执保稿、未知队列先确认 abort 0、续跑防重 1 次、子任务 diff 真实请求与诚实异常、权限 503 不复活 posts=1、首 Esc 仅关面板、折叠保留待审阅、简报不复活、abort_resume 如实）；C-01 边界探针副本 `boundary-t2.mjs` 双主题 × 8 宽度 0 溢出、暗 ≤1319 收 232/390、≥1320 恢复 260/460、1024 最大化→Esc→收起交互通过（[结果](../evidence/review-design-t2/t2-boundary-result.json)）；对比度探针副本 `contrast-t2.mjs` 暗最小 5.4039、亮最小 4.7928，与 C 批 r2 逐值相同，全局色彩零回归（[结果](../evidence/review-design-t2/t2-contrast-probe.json)）。
- **1R 生产入口守卫**：JS/CSS 可执行产物 0 命中 ui-preview/KitchenSinkPreview，main.tsx 无条件挂载 App。
- 截图逐帧视觉核验（analyze_image，独立复拍 5 帧）：明暗执行屏「仅允许本次」实心唯一、「停止」描边次级、层级差明确；亮 1440/1024 三级阶梯可辨、控件完整；暗对照层次保持。所见帧无控件重叠/裁切/异常染色。
- 登记证据完整性：开发端证据时间戳（11:14–11:15）晚于源码改动（11:01–11:13），无过期顶替；本人全部副本输出重定向至 review-design-t2，复核 review-polish-t1 与 ui-3 r2-* 登记文件 mtime 未变（轨道 1 覆盖事故未重演）。

### 逐项关闭

- **F6**　运行态停止改次级描边（secondary + `.composer-stop-cta`，`--border-subtle-emphasis` 1px 描边 + `--bg-canvas` 底），空闲发送保持 primary；76×28 固定槽位零 CLS；执行屏待审批权限卡并存时全屏唯一实心主按钮为「仅允许本次」（明暗实测 + DOM 测试双重断言）；停止点击行为不变（未知队列先确认、已知零直接 abort，B-05 语义保持）。
- **F7**　新语义令牌 `--diff-file-head-bg`/`--diff-hunk-bar-bg` 三处主题块同步；亮色三级单调阶梯成立且头→代码亮度差 0.1027，全部文本/语义色 ≥4.5:1、焦点环 ≥3.0:1；暗色与全局侧栏/画布/表面逐值零变化；C-01 裸 `:root` 布局守卫与响应式边界无回归。

### 非阻塞观察

1. 开发报告「assets/ 中 ui-preview/KitchenSinkPreview 0 命中」措辞不严：CSS source map（app-*.css.map）含 primitives.css 既有注释横幅「15. Kitchen Sink Preview (?ui-preview=1…)」文本；可执行 JS/CSS 0 命中、入口无条件挂载 App，1R 守卫实质成立。该注释非本批引入。
2. 探针夹具长代码行在截图右缘被裁：`.diff-hunk-block { overflow-x: auto }` 提供横向滚动可达路径，Diff 布局 CSS 与 HEAD 逐字节一致，非本批引入、不在 F6/F7 范围。
3. F7 测试 happy-dom 暗色计算样式断言接受 `var()` 原值（happy-dom 不解析自定义属性级联），实际暗色值由静态 resolveVar 断言与真实 Chromium 探针双重覆盖，可接受。

### 未测项与剩余风险

- 轨道 3（F8–F13 原生 IME/200% 缩放/macOS 实键/真实引擎/用户仓库写回/Tauri）未触碰；系统输入法候选窗、macOS ⌘ 实键、浏览器原生 200% 缩放沿三批声明未独立实测。
- F6 权限卡与 /abort 为路由模拟（隔离 daemon），F7 为真实隔离 Git 仓库双 hunk；未驱动真实外部引擎，未对用户仓库执行真实写入。
- Forced Colors Mode 依赖 1px solid 边框结构保留，未在真实 OS 高对比度会话复拍（开发端已披露）。

PASS DESIGN-T2

**放行记录**　2026-12-15T07:16:20Z · 用户原话「放行轨道2，并帮我执行提交」。轨道 2 设计取舍批（F6–F7）经独立审核通过后由用户明确放行，并明确授权 Codex 代为执行提交（协议不自动提交，本次为用户显式指示）。本批为队列外小批，不操作 ui-flow 状态机（STATE 保持 complete 冻结）；放行以本记录为准。提交沿轨道 1 拆分惯例分两笔：产品 `acc476c`（fix(web): complete Track 2 design decisions (F6-F7)，3 个产品文件 + track2-design.test.tsx）；文档与证据为本记录所在提交（TRACK2-DESIGN-TASK 任务卡 + ui-design-t2/review-design-t2 证据 + REVIEW/FOLLOWUPS 更新）。.scratch 过程草稿不入库。轨道 3（F8–F13）仍开放。

## 轨道 3 实机补验批（F8–F13 + T3-1/T3-2）· 2026-12-15 · 独立审核通过（队列外小批）

**结论**　F8、F9、F11、F12、F13 全部实机独立复跑通过，F10 诚实交付 macOS 走查清单（待 Mac 实机），`opencode` 诚实标 `SKIP_NO_CREDENTIALS`。两项真实环境缺陷修复 T3-1（Claude Code Windows OAuth 探测）、T3-2（Tauri 原生文件夹对话框父窗口归属）经先红后绿 + 变异 + 实机三重独立核验成立，范围零越界。无阻塞项，4 项非阻塞观察（均为探针/测试质量，产品行为已证正确）。本批为三批 complete 后按 [FOLLOWUPS](../closeout/UI-REFACTOR-FOLLOWUPS.md) 轨道 3 用户授权启动的队列外小批，不操作 ui-flow 状态机（STATE 冻结于修订 65 complete，任务卡明确不修改）；审核记录以本节为准，放行由用户决定，提交由用户执行。证据见 [review-realenv-t3](../evidence/review-realenv-t3/REPORT.md) 与开发端 [ui-realenv-t3](../evidence/ui-realenv-t3/REPORT.md)。

### 版本归属与范围

- HEAD `a6b795465614d1112b4956117c6b0071e7568edd`（feat/ui-refactor，轨道 2 收尾提交之上）。`git status --porcelain -uall` 排除 .scratch/证据后恰为任务卡边界：2 处产品修复（`claude-code-driver.ts` probeClaudeAuth 增 `auth status` JSON 兜底、`commands.rs` pick_local_folder 注入 `window` + `.set_parent`）+ FOLLOWUPS 状态行 + 任务卡 + 2 个新增测试（`claude-code-auth-probe.track3.test.ts`、`track3-desktop-dialog.test.mjs`）+ 证据目录。
- `git diff --check` 通过。STATE.json、`packages/shared`、检查脚本、既有测试零改动；未跟踪项仅新增测试、任务卡、证据与 .scratch（协议排除）。新测试无 `.only`/`.skip`/todo。开发端证据时间线自洽（commands.rs 16:32 改 → 隔离 target 增量构建 exe 16:33:31 → F13 探针 16:33:32 启动），本审核期间开发端证据 mtime 零变化。REPORT.md 33 条 PROOF 文件全部存在（实拍 PNG 25 张，报告文字「24 张」为笔误）。

### 独立复跑

- daemon build exit 0；claude-code-driver + track3 定向 **2 套 37/37**；daemon 全量 **154 套 880 项：877 过、0 失败、2 跳过（POSIX-only：mkfifo/symlink、gh PATH）、1 取消**（m2-scan-bypass 180s 套件超时，并行负载所致，单独复跑 127.6s 通过，排除回归）。desktop node **2 套 5/5**（含 T3-2 守卫）；`cargo test`（复用 `.scratch/tauri-t3-target`）**13 passed / 0 failed**；web typecheck exit 0；web 全量 **77 套 322/322，0 失败 0 跳过 0 todo**。汇总 [rerun-summary.json](../evidence/review-realenv-t3/rerun-summary.json)，原始日志存 `.scratch/review-realenv-t3/`。
- **先红后绿（.scratch 副本，零工作树改动）**　T3-1：副本回退驱动至 HEAD 后编译新测试恰报 TS2353 ×4（`checkCliAuthStatus`/`binary` 不在 HEAD deps 类型），恢复交付版 3/3 绿（[t31-red-build.log](../evidence/review-realenv-t3/t31-red-build.log)）。T3-2：守卫测试对 HEAD commands.rs 恰失败于「must receive calling tauri::WebviewWindow」（[t32-red-result.txt](../evidence/review-realenv-t3/t32-red-result.txt)），交付版绿。
- **变异验证**　T3-1 移除 `isHostHome` 隔离门后 3/3 仍全绿——测试 3 用 `process.execPath`（对 `auth status` 必失败）做 binary，恒真。泄漏场景实证（[t31-isolation-mutation-demo.mjs](../evidence/review-realenv-t3/t31-isolation-mutation-demo.mjs)）：loggedIn:true stub + 合成 home，无门变异 → `authenticated`（泄漏），交付版 → `unauthenticated`（正确）。**产品隔离行为正确，守卫测试待加强**（见观察 1）。
- **实机独立复跑（探针副本，输出重定向至审核目录，不覆盖开发端证据）**　F8/F9（[probe-f8-f9.mjs](../evidence/review-realenv-t3/probe-f8-f9.mjs)，exit 0，errors 0）：真实微软拼音候选窗（HKL 0x08040804），8A `nihao`→`你好` POST=0、8B 组字中 Enter 上屏 POST=0（keyCode 229/isComposing 真实）、8C 首 Esc 仅取消组字次 Esc 才关面板、8D 非组字 Enter 恰 1 次 POST；F9 真实 Ctrl+= 五档 110→200（dpr 2，712×402），四屏溢出均 0，审阅关闭/设置 Esc 返回，Ctrl+0 复位 100。与开发端逐值一致。F12（[probe-f12-real-git-writes.mjs](../evidence/review-realenv-t3/probe-f12-real-git-writes.mjs)，exit 0，errors 0，零路由 mock）：S1 块还原+字节级撤销、S2 16 槽位触发 15-Slot LRU 归档→五字段确认初始焦点 `btn-snapshot-restore-cancel`/取消零写入/确认恢复逐字节吻合、S3 真实合入 main HEAD 前进 2-parent merge commit 计划 merged、S4 取消保持 ready_to_merge/确认放弃 HEAD 不变文件不存在 cancelled。与开发端逐项一致。F13（[probe-f13-tauri-desktop.mjs](../evidence/review-realenv-t3/probe-f13-tauri-desktop.mjs)，exit 0，errors 0）：隔离 Tauri 自动拉起隔离 daemon（health 200），UIA 点「选择项目文件夹」→ 原生 #32770「选择文件夹」模态置顶、Esc 干净关闭，Ctrl+K/Ctrl+B 捕获，退出后进程全回收。F11（T3-1 实机）：`real-cli-smoke.mjs --adapter claude-code` 复跑 exit 0 **5/5 PASS，authStatus authenticated**（v2.1.337 真实 OAuth，[f11-claude-smoke-rerun.json](../evidence/review-realenv-t3/f11-claude-smoke-rerun.json)）。
- **截图视觉核验（analyze_image）**　开发端 f8-01 Win11 原生候选窗悬浮组字串下、会话流零气泡；开发端与本端 f9-02 200% 权限卡五要素完整三按钮齐全零溢出；开发端 f11-claude-code-01 B-05 弹窗逐字「当前会话还有 1 条待发消息正在排队。停止运行会立即中止当前任务，并清空这 1 条待发消息。」取消可见背景真实运行态；开发端 f11-claude-code-03 真实 Bash 工具调用+完整审批卡命令 987654 四处一致；本端 f13-01 首屏完整渲染、f13-03 工作台完整、f13-02 对话框模态置顶完整（主窗口空白为 DWM 截屏伪影，见观察 3）；本端 f12-03 合入确认五字段齐全布局无破损。

### 逐项关闭

- **F8**　真实系统微软拼音候选窗（非 CDP 模拟）：组字中 Enter/Space 仅上屏绝不误发送（POST=0），组字中 Esc 仅取消候选不关外层弹层（命令面板 LIFO 保持），非组字 Enter 正常发送。composition 轨迹与含候选窗桌面截图真实。
- **F9**　真实浏览器原生 200% 缩放（非 CSS 视口等效，dpr 2 / zoomPct 200 / 712×402）：空态/执行+审批/审阅明暗/设置四屏零横向溢出，主决策与返回路径可达，Ctrl+0 精确复位。
- **F10**　Windows 无 Mac 实机，诚实交付 12 项实键走查清单（M-01..M-12，重点标注 ⌘N/⌘1..4 浏览器原生拦截与拼音 compositionend 时序风险）+ 回填模板，标 `PENDING_MAC_DEVICE`。基于 platform.ts/useStudioNavigation.ts/UnifiedComposer.tsx 整理，与源码一致。
- **F11**　T3-1 修复后 claude-code（cli:oauth_token）与 codex（~/.codex/auth.json）双真实引擎底层 5/5 + UI 4 步闭环（发送流式→排队 B-05 停止清队列确认→native 插话→strict 直连频道真实 perm-surface 审批 987654）。opencode 0 凭据诚实 SKIP。abort_resume 非原生路径未驱真实远端（沿既有回归覆盖，已披露）。
- **F12**　独立沙盒 Git 仓库零路由 mock 四链路真实磁盘写回：块还原+撤销、15-Slot LRU 快照归档+五字段确认恢复、真实合入 main、真实放弃，逐字节与 git log 核验。
- **F13**　T3-2 修复后隔离 Tauri WebView2 全闭环：自动拉起隔离 daemon 免密直通、原生文件夹对话框模态置顶 Esc 干净关闭、窗口内快捷键、退出干净回收。
- **T3-1（产品修复）**　probeClaudeAuth 增 `<binary> auth status` JSON 兜底，限宿主机默认 home 或显式注入 checkCliAuthStatus（隔离合成 home 零宿主机登录泄漏，独立 leak-demo 实证）。先红后绿 + 实机 authenticated 成立。
- **T3-2（产品修复）**　pick_local_folder 注入 calling `tauri::WebviewWindow` + `.set_parent(&window)`，Windows #32770 对话框模态置顶。静态守卫 + 实机行为双重覆盖，先红后绿成立。

### 非阻塞观察（不阻止放行）

1. **T3-1 隔离守卫测试恒真**　测试 3 用 `process.execPath`（对 `auth status` 必失败）做 binary，移除 `isHostHome` 门后仍绿，无法捕获隔离门回归。产品行为已证正确（leak-demo），建议把测试 3 的 binary 换成 loggedIn:true stub（如 leak-demo），使隔离门变异可红。
2. **F9 探针幻影选择器**　执行屏审批卡断言用 `.inline-approval-card`（源码不存在，实际类名 `perm-surface`），JSON 恒报 exists:false，与截图实证（卡片完整渲染）矛盾。主张由截图成立，建议探针选择器改 `.perm-surface` 使定量 JSON 与视觉一致。
3. **F13 截屏伪影与探针编码脆弱**　f13-02 主窗口在 DWM 截屏中空白（开发端与本端一致），但 f13-01/f13-03 证明 UI 渲染、UIA 能枚举并点击 WebView 内按钮，判为模态时刻 WebView2 GPU 表面截屏伪影非白屏。另本机 PowerShell 5.1 默认输出 gb2312，探针按 UTF-8 解码致中文标题往返损坏，审核副本需在 param 块后显式置 UTF-8 才复跑通过；建议探针自带 `[Console]::OutputEncoding=UTF8` 以不依赖启动环境。
4. **F11 首跑 JSON 保留 step4 失败痕迹**　f11-ui-real-engines-result.json 的 errors 记录规划频道 step4 权限卡未现，开发端另以 strict 直连频道 step4 探针通过并在报告披露频道差异。证据诚实，建议报告明示首跑规划频道 step4 失败原因（频道信任档位差异），避免「4/4 全通」被误读为单探针一次通过。

### 未测项与剩余风险

- F10 macOS ⌘ 实键待 Mac 设备实机走查补录（清单已交付）。
- F11 opencode 无凭据未驱真实远端；abort_resume 非原生插话路径未驱真实不支持插话的 CLI（沿既有 m1-challenger + B 批回归覆盖）。
- F11 双引擎完整 UI 闭环本端未重驱（真实模型额度），以开发端 JSON+截图核验 + claude-code 底层冒烟独立复跑覆盖；F12/F13/F8/F9 均本端实机独立复跑。
- daemon 全量 m2-scan-bypass 在并行负载下超套件时限，单独复跑通过；2 项 POSIX-only 跳过为平台限制非回归。
- 用户业务仓库与默认 `~/.agent-delegate` 零触碰（F12 沙盒/F13 隔离 stateDir 均在 Temp，F13 文件夹对话框仅 Esc 取消零选择零写入，F11 一次性演示仓库）。

### 审核过程事故与披露

- 本端一次探查命令误将 `scripts/run-tests.mjs` 当模块 require，致在仓库根执行了根 `dist/`（git 忽略）内过期 manual-test-v2 快照测试，产生大量 ENOENT 失败输出；与工作树源码无关，未污染任何登记文件（git status 复核），该输出不作为审核证据。
- F13 副本复跑前两次失败均为审核副本环境问题（PS 输出编码 gb2312 + 首次修复把 UTF-8 行置于 param 块前破坏解析），最终仅在审核副本 PS 脚本 param 块后插 UTF-8 行，第三次通过。开发端脚本与证据未动。

PASS REALENV-T3

**放行记录**　2026-12-15T09:49:38Z · 用户原话「放行轨道3」。轨道 3 实机补验批（F8–F13 + T3-1/T3-2）经独立审核通过后由用户明确放行。本批为队列外小批，不操作 ui-flow 状态机（STATE 保持 complete 冻结）；放行以本记录为准。用户随后于同日明确指示「提交」，本次由 Codex 代为执行提交（协议不自动提交，本次为用户显式指示），沿轨道 1/2 拆分惯例分两笔：产品 `fix(daemon,desktop): resolve Track 3 real-environment defects (T3-1, T3-2)`（`claude-code-driver.ts` + `claude-code-auth-probe.track3.test.ts`、`commands.rs` + `track3-desktop-dialog.test.mjs`）；文档与证据为本记录所在提交（TRACK3-REALENV-TASK 任务卡 + ui-realenv-t3/review-realenv-t3 证据 + REVIEW/FOLLOWUPS 更新）。.scratch 过程草稿不入库。审核 4 项非阻塞观察（T3-1 隔离守卫恒真、F9 幻影选择器、F13 探针编码与截屏伪影、F11 首跑 step4 痕迹）留作后续可选小批，不阻止本批交付。

## 轨道 4 观察修复微批（O1–O3）· 2026-12-15 · 独立审核通过（队列外小批）

**结论**　O1、O2、O3 全部关闭，无阻塞项，独立只读核验通过。本批为三批 complete 后按 [FOLLOWUPS](../closeout/UI-REFACTOR-FOLLOWUPS.md) 与用户指示「开① 微批处理 O1–O3」启动的队列外小批，不操作 ui-flow 状态机（STATE 冻结于修订 65 complete，未修改）；审核记录以本节为准，放行由用户决定，提交由用户执行。证据见 [review-obs-t4](../evidence/review-obs-t4/REPORT.md) 与开发端 [ui-obs-t4](../evidence/ui-obs-t4/REPORT.md)。

### 版本归属与范围

- HEAD `cf85791`（feat/ui-refactor）。已跟踪改动恰 2 个文件：`packages/daemon/src/drivers/claude-code/claude-code-auth-probe.track3.test.ts`（唯一代码改动）与 `docs/design/closeout/UI-REFACTOR-FOLLOWUPS.md`（+14 行，轨道 4 节）。未跟踪新增仅 `TRACK4-OBS-TASK.md` 与 `ui-obs-t4/` 31 个文件（2 探针副本、2 PS 副本、4 diff、4 日志/文本、2 结果 JSON、14 PNG、REPORT.md）。
- `packages/web/src`、`packages/daemon/src`（除测试文件）、`scripts`、`STATE.json`、`ui-realenv-t3`、`review-realenv-t3` 工作树 diff（含未跟踪新增）全部为空。`claude-code-driver.ts` 的 `isHostHome &&` 隔离门在源码 :183-184 与 dist :68-69 均在位。测试无 `.only`/`.skip`/todo。
- 边界遵守：O4 未做（`probe-f11-ui-real-engines.mjs:398,420` 仍为 `.inline-approval-card`，未改未重跑）；未自动提交。

### 独立核验（只读）

- 本端复核环境无命令执行工具，**未重跑 build/测试/探针**；以源码与 dist 产物、日志、JSON 及截图直读核验，建议命令见 [review-obs-t4/REPORT.md](../evidence/review-obs-t4/REPORT.md) §8。
- **O1**　`writeAuthStatusStub`（`:8-22`）跨平台生成 host-login stub；测试 3（`:103-132`）先以 `os.homedir()` 对照断言 `authenticated`/`cli:oauth_token`，再以 `syntheticHome` 断言 `unauthenticated`。dist 测试含新断言且 `assert.equal(res.authStatus,'unauthenticated')` 位于第 99 行，与 `o1-mutation-red.log` 失败栈 `:99:20`（actual authenticated vs expected unauthenticated，仅测试 3 红）逐字吻合；`o1-delivered-green.log` 3/3、`o1-claude-code-suite.log` 77/77；`.scratch/claude-code-driver.ts.bak` 含隔离门，driver 零 diff。
- **O2**　`packages/web/src` 中 `.inline-approval-card` 0 命中；`.perm-surface` 为真实类名（`CenterEditorialStream.tsx:2682`、`workbench.css:1645`）。新旧探针全文件差异恰 4 处（注释、`out`、两条选择器）；新 `f8-f9-result.json` `errors: []`、`findings: []`，zoom 200 / dpr 2 / 712×402，`executionDark` `.perm-surface`（rect 21,-60,686,246）与 `.perm-surface .ui-btn--primary`（490,206,577,234）均 `exists/visible/inViewportX:true`，五屏 `root/body/appShellOverflowX` 全 0，`reviewCloseReturnedToStream/settingsEscReturnedToStream:true`；新截图端口 56053 vs 旧 54235 证明真复跑。截图直读 `f9-02` 三按钮完整、主按钮唯一实心、无横向溢出；卡片 `top:-60` 为纵向滚动（可见自「请求方」起），与轨道 3 旧截图一致、非本批引入，报告已如实披露。
- **O3**　两份 PS 副本在 `param` 后置 `[Console]::OutputEncoding = UTF8`（`win32-input.ps1:16`、`tauri-uia.ps1:14`；旧脚本未动）；`probe-f13` 副本关框后补拍 `f13-02b`（`:251-281`）。新结果 `errors: []`、`dialogTitle:"选择文件夹"`、`dialogOpened/dialogClosedCleanly:true`、`dialogMainWindowRecapture:"f13-02b-tauri-after-dialog-close.png"`、`desktopAliveAfterCleanup/daemonAliveAfterCleanup:false`，PID/临时 stateDir/hwnd 与轨道 3 全不同；`o3-f13-run.log` 中文往返正常并 PASSED(0 errors)。截图直读：`f13-02` 主窗口空白 + `#32770` 模态（DWM 伪影，与旧帧同质）；`f13-02b` 主窗口完整渲染引导页（标题、三项特性、主按钮、三个链接、路径输入、导入按钮），非空白。
- 证据完整性：REPORT 26 条 PROOF 全部存在（14 PNG）；新证据时间 `14:01:19Z`/`14:02:03Z`（+0800 22:01/22:02）晚于探针副本 mtime `22:00:57`；旧目录零覆盖。

### 逐项关闭

- **O1**　隔离守卫测试不再恒真：对照断言证明 stub 有效，隔离断言只能由 `isHostHome` 门压住；移除门的变异恰红于测试 3、恢复后绿；产品逻辑零改动。
- **O2**　幻影选择器消除：探针副本改 `.perm-surface` 与主按钮选择器后重跑 exit 0，定量 JSON 与截图实证一致（卡片与主按钮均存在、可见、横向屏内，五屏横向溢出 0），历史证据未动。
- **O3**　编码自足（PS 脚本自带 UTF-8，不依赖外部环境）、关框后主窗口补拍证明非白屏；原生对话框唤起/Esc 关闭/中文标题往返/进程回收全部成立；`f13-02` 伪影如实披露。

### 非阻塞观察

1. **新观察（既有产品交互缺陷，不阻塞 O1–O3）**　`f13-02b` 显示 Esc 取消原生文件夹对话框后，首次引导页误显「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」。根因：`commands.rs:27-43` 取消返回 `Ok(None)`，`desktop-bridge.ts:102-112` 与「非 Tauri 无选择器」都归一 `null`，`FirstRunView.tsx:76-85` 对 `null` 一律显示该降级提示。报告与 FOLLOWUPS 披露诚实、根因准确，建议列为 O5 另行立项（文案误导 Tauri 用户，建议优先处理）。
2. REPORT「改动文件清单」漏列已跟踪文档 `UI-REFACTOR-FOLLOWUPS.md`（实际存在且内容准确）；O1 日志无内嵌时间戳与命令行（由备份文件与 dist 产物交叉佐证）；F13 复用 `.scratch/tauri-t3-target` 既有 exe（本批源码零改动可接受）。
3. F9 200% 执行屏卡片 `top:-60` 为纵向滚动位置（三按钮完整可见），与轨道 3 一致、非本批引入；F13 对话框默认落点为用户上次路径（与轨道 3 相同），仅 Esc 取消零选择零写入。

### 未测项与剩余风险

- 本端未重跑 daemon build / 定向测试 / claude-code 套件与实机探针（环境无命令执行工具）；以源码、dist 产物、日志、JSON 与截图直读核验，复跑命令见 [review-obs-t4/REPORT.md](../evidence/review-obs-t4/REPORT.md) §8。未重跑 daemon 全量 880 项（唯一代码改动为测试文件）。
- 系统级 IME / 200% 缩放 / Tauri 对话框依赖真实 Windows 桌面会话，开发端本轮实机通过一次；未新增平台覆盖（macOS F10 仍待 Mac 设备）。O4（F11 首跑 step4 痕迹说明）保持开放。

PASS OBS-T4

**放行记录**　2026-12-15T16:12:00Z · 用户原话「放行并提交。然后给出提示词，先处理O5」。轨道 4 观察修复微批（O1–O3）经独立复核通过（`PASS OBS-T4`）后由用户明确放行并指示提交。本批为队列外小批，不操作 ui-flow 状态机（STATE 保持修订 65 `complete` 冻结）；放行以本记录为准。提交沿轨道 1/2/3 拆分惯例分两笔：测试 `6d3ae05`（`test(daemon): strengthen T3-1 auth isolation guard test (O1)`，仅 `claude-code-auth-probe.track3.test.ts`）；文档与证据为本记录所在提交（`TRACK4-OBS-TASK.md` 任务卡 + `UI-REFACTOR-FOLLOWUPS.md` + `ui-obs-t4` / `review-obs-t4` 证据 + 本记录）。`.scratch` 过程草稿不入库。O4（F11 首跑 step4 痕迹说明）保持开放；新观察 O5（取消原生文件夹选择器后误报降级提示）留待后续小批。

## 轨道 5 · O5 观察修复微批 · 2026-12-16 · 独立审核通过（队列外小批）

**结论**　轨道 4 新观察 O5（Tauri 桌面壳中按 Esc/取消原生文件夹选择器后误显「当前环境无法打开系统文件夹选择器，请粘贴项目路径。」并自动展开粘贴路径输入）已关闭，无阻塞项，独立复核通过（`PASS OBS-T5`）。本批为三批 complete 后按 [FOLLOWUPS](../closeout/UI-REFACTOR-FOLLOWUPS.md) 与用户指示先处理 O5 启动的队列外小批，不操作 ui-flow 状态机（STATE 冻结于修订 65 complete，未修改）；审核记录以本节为准，放行与提交由用户决定。证据见 [review-obs-t5](../evidence/review-obs-t5/REPORT.md) 与开发端 [ui-obs-t5](../evidence/ui-obs-t5/REPORT.md)。

### 版本归属与范围

- HEAD `a81b4762724e3d4845f608506c1dfc617a9473ed`（feat/ui-refactor）。交付增量中已跟踪代码改动仅 `packages/web/src/client/components/firstrun/FirstRunView.tsx`（+27 −3）；新增测试仅 `packages/web/src/track5-o5.test.tsx`；新增文档/证据仅 `docs/design/closeout/TRACK5-O5-TASK.md` 与 `docs/design/evidence/ui-obs-t5/`（17 文件）；本次审核另增 `review-obs-t5/` 与本记录。`git diff --check HEAD` exit 0；`.scratch` 下未跟踪项为既有过程草稿/隔离构建产物（协议排除），无越界。
- `desktop-bridge.ts`（`pickLocalFolder(): Promise<string | null>` 契约不变，:102–112）、`commands.rs`（取消返回 `Ok(None)`，:27–43）、`packages/daemon`、`packages/shared`、`STATE.json`、既有测试文件、`ui-realenv-t3` / `ui-obs-t4` / `review-realenv-t3` / `review-obs-t4` 全部零改动（diff 为空、无未跟踪新增）。开发端 `ui-obs-t5` 13 条 `PROOF:` 全部存在且非空；新测试无 `.only`/`.skip`/`todo`；本端复跑前后 `ui-obs-t5` 全量 SHA-256 与 mtime/size 一致，零覆盖。

### 独立复跑与语义核验

- **本端可执行命令且有桌面会话，已独立复跑并独立实机重跑**（输出仅写入 `review-obs-t5`）。
- typecheck exit 0；Web 全量 **78 套 326 项：326 过、0 失败、0 取消、0 跳过、0 todo**；Track 5 O5 套件 4/4。
- **先红后绿与变异**　交付 `o5-red.log`（16:23:56Z，exit 1，2/4，恰红于 Tauri 取消与抛错）早于 `FirstRunView.tsx` mtime（16:24:12Z），`o5-green.log`（16:25:20Z，4/4）晚于修改，时间线自洽。本端在隔离 dist 副本（用后删除，未触源文件）将 `FirstRunView.js` 替换为 `git show HEAD` 改前转译产物：交付版副本 4/4 绿；HEAD 变异副本 2 过 / 2 失败（取消断言 actual 降级文案 vs expected null；抛错 `Error: dialog backend busy`，栈 `FirstRunView.js:70`），与交付红日志逐字吻合，排除恒真断言。
- **四路径语义**　`FirstRunView.tsx:76–109`：`!isTauriDesktop()` 保留原文案并 `setPasteOpen(true)`（:80–84）；Tauri 路径先 `setPickNote(null)`（:86）清旧提示，`try/catch` 安全捕获 `await pickLocalFolder()`（:88–103）并兼容 `Error` 与字符串拒绝，空 reason 走通用失败文案且不误导、不展开表单、不导入；`picked === null` 静默 return（:104–107），不误报、不展开粘贴表单、不触发导入，手动「或粘贴路径」仍可用（测试 :273–281）；有效路径照常 `handleImport(picked)` 进入 `found`（:108，测试 :284–320）。

### 实机 Tauri WebView2 与截图

- 交付 `f13-tauri-desktop-result.json` UTF-8 自足（含中文「选择文件夹」）、`errors: []`；`dialogOpened/dialogClosedCleanly:true`、`#32770`；`postCancelFirstRunCheck`：`ok:true`、`descendantCount:31`、`pickButtonPresent:true`、`pasteButtonPresent:true`（树可读、非假阴性）、`fallbackNotePresent:false`、`matchedFallbackTexts:[]`、`pasteInputPresent:false`、`importButtonPresent:false`；shutdown 200 / exited true / desktop+daemon alive false（零孤儿）。
- **本端独立实机复跑**（探针副本仅重定向 `out` 至 `review-obs-t5`、临时前缀 `ad-review-obs-t5-tauri-`；PS 副本逐字节一致）：exit 0，`errors: []`；独立身份 PID 27128 / daemon 12772 / port 56843 / hwnd 3410038 / stateDir `ad-review-obs-t5-tauri-D0aF7V`、timestamp `2026-12-16T02:01:49Z`；对话框与 `postCancelFirstRunCheck` 各字段与交付逐项一致，shutdown 全清、无 `agent-delegate*` 残留。
- 截图逐帧目视（交付与本端复跑一致）：`f13-01` 首屏完整；`f13-02` 原生「选择文件夹」模态置顶（主窗口空白为已知 DWM 伪影，与轨道 3/4 同质）；**`f13-02b` 核心帧**主窗口完整渲染、焦点环清晰回到「选择项目文件夹」按钮、降级提示与粘贴输入/导入按钮全部消失；对照 `ui-obs-t4/f13-02b`（明确可见降级提示条、已聚焦路径输入与导入按钮）直接证明 O5 关闭；`f13-03/04/05` 工作台、Ctrl+K 面板、Ctrl+B 折叠均正常（Ctrl+K 灰遮罩与轨道 4 同帧一致，非本批引入）。
- 产物指纹：`app-NZSF2Y7Q.js` size 1523792，SHA-256 `f73fa3bf…`；本端复跑 test 仅重写 mtime，哈希名与字节数不变；隔离 exe size 18106368、mtime `2026-12-15T16:27:50.246Z`，二进制内嵌资产路径含 `/assets/app-NZSF2Y7Q.js` 与 `app-YXCELYTU.css`，与当前 dist 一致；未重编译 exe，直接以该匹配版本复跑通过。

### 非阻塞观察

1. F13 原生对话框默认落点显示本地路径 `D:\project\circus` 及目录名（与轨道 3/4 相同）；仅 Esc 取消，零选择零写入。
2. `f13-02` 模态时刻主窗口空白为已知 WebView2/DWM 截屏伪影；`f13-02b` 与 UIA 证明非白屏，报告已披露。
3. 交付报告称新增「busy 保护」：实现仅在入口检查既有 `busy`，未在原生对话框 await 期间置 busy；T3-2 的 `set_parent` 已使对话框模态，且选中路径后 `handleImport` 仍二次检查 busy，不影响验收，措辞可后续更精确。

### 未测项与剩余风险

- 未在真实 Tauri 壳中执行「真实选中目录并确认导入」与 Rust `pick_local_folder` 异常注入；分别由 `track5-o5.test.tsx` 用例 2/4 覆盖（报告已披露）。未重跑 daemon / Rust `cargo test` / F8/F9/F11/F12（本批未改动相关源码）；macOS F10 与 O4 保持开放。
- 实机验证全程隔离 stateDir/临时仓库/隔离 target，临时目录已清理，零孤儿进程，未触碰用户业务仓库与默认 `~/.agent-delegate`；本端未修改产品代码、开发测试、`STATE.json`、历史证据，未运行 `ui-flow` accept/return/approve，未自动提交/推送。

PASS OBS-T5

**放行记录**　2026-12-16T02:25:11Z · 用户原话「放行然后提交。告诉我下一步需要做什么」。轨道 5 O5 观察修复微批（O5）经独立复核通过（`PASS OBS-T5`）后由用户明确放行并指示提交。本批为队列外小批，不操作 ui-flow 状态机（STATE 保持修订 65 `complete` 冻结）；放行以本记录为准。提交沿轨道 1–4 拆分惯例分两笔：产品与回归测试 `ff92116`（`fix(web): handle Tauri folder picker cancel in FirstRunView (O5)`，`FirstRunView.tsx` + `track5-o5.test.tsx`）；文档与证据为本记录所在提交（`TRACK5-O5-TASK.md` 任务卡 + `ui-obs-t5` / `review-obs-t5` 证据 + `UI-REFACTOR-FOLLOWUPS.md` + 本记录）。`.scratch` 过程草稿不入库。O4（F11 首跑 step4 痕迹说明）保持开放；本次未推送远程。

## 轨道 6 · O4 观察修复微批 · 2026-12-16 · 独立复核未通过（队列外小批）

**结论**　`FAIL OBS-T6`。根因调查与真实运行材料支持选择器和等待缺陷的判断，独立红绿夹具结果符合预期；但修正版探针的请求关联与完成关联存在误绿路径，尚不能作为稳健的 O4 验收门槛。详见 [复核报告](../evidence/review-obs-t6/REPORT.md)。

### 版本归属与范围

- HEAD `a05167786e1d682842fa52a385d4b3141b0f1db9`，审核前 tracked diff 仅 FOLLOWUPS 新增轨道 6；任务卡和 `ui-obs-t6/` 未跟踪。产品源码、既有测试、STATE 与六套历史证据 status/diff 为空；140 个受保护文件清单前后一致且本端重算全符，`git diff --check HEAD` 通过。`.scratch/` 存在既有未跟踪草稿。34 项 PROOF 全存在；零差异 diff 文件为空，其余非空。

### 独立核验与阻塞项

- 本端可执行命令，独立复跑确定性夹具：旧版 exit 1（卡片 false、resolve 200、点击一次），新版 exit 0（迟到卡片通过；无卡片诚实失败且零点击）。双引擎最终日志与 JSON 的 Step 1–4 逐项一致，截图显示目标权限卡；源码支持两种配置使用同一 strict agent。**审核端未重驱真实引擎、未重跑完整探针**。
- **阻塞 1：审批未绑定。** pending 请求只按频道筛选，UI 取第一张卡；特定 requestId 的 resolve 等待结果被丢弃，最后任取 `/resolve` 的 200，亦不检查 body 的 requestId、allow_once 和 approved。其他请求的成功可能掩盖目标请求失败；报告关于记录对应响应的表述超出实现。需建立卡片、请求、响应及批准状态的闭环，并补充多请求及错误响应负例。
- **阻塞 2：回复未与本轮 run 正向关联。** 未见过的旧 runId 可能在 Step 4 user 消息之后产生回复，被误当作新一轮；旧步骤最多等待 60 秒后可继续。包含提示中的 `123456` 不能单独证明命令执行。需确保本轮 run 归属或证明隔离并覆盖竞态。

### 非阻塞观察、未测项与风险

旧首跑是否实际出现权限卡无法由后来实跑直接证明；Claude 截图请求方与先前捕获的 JSON 片段不同，可能为异步更新，无法确认。180 秒是外层等待条件而非硬截止；opencode 无凭据跳过、macOS F10 未测。交付运行使用既有 dist，本端未重建；日志和 JSON 来自同一探针，并非独立实跑。未操作 ui-flow，未修改交付物与历史证据。

FAIL OBS-T6

## 轨道 6 · O4 观察修复微批 · 2026-12-16 · 第二轮独立复核未通过（队列外小批）

**结论**　`FAIL OBS-T6`。补救版覆盖跨请求 200 与错误 body，但仍存在审批响应时间关联及旧 run 归属误绿路径。详见 [第二轮复核报告](../evidence/review-obs-t6-r2/REPORT.md)。

### 独立核验与阻塞项

- 本端独立复跑五案例夹具：旧版 exit 1、新版 A–E exit 0；双引擎交付 JSON 与日志 Step 1–4 一致。未重驱真实引擎、未重跑完整探针。
- **审批响应绑定仍有缺口**：搜索范围从 Step 4 开始，未排除点击前的同 requestId 响应，且优先选择任意合格 200；旧成功可掩盖后续失败，需绑定本次点击产生的响应并加负例。
- **本轮 run 归属未关闭**：只从频道 pending 获取 runId，再观察 Step 4 后同 run 事件，未证明 run 由 Step 4 消息启动。本端对抗夹具预置旧 run 的 pending 权限，再于 Step 4 后发其事件和回复，探针仍 PASS；Step 3 的新消息和空闲条件也未绑定 Step 3 run。

### 范围与剩余风险

本轮前后 `ui-obs-t6/` 46 文件 SHA 一致；六套历史证据的 140 项清单重算一致；35 项 PROOF 均存在，零差异 diff 为空属合理。产品源码、既有测试、STATE 与六套旧证据无改动，`git diff --check HEAD` 通过。FOLLOWUPS 仍保留补救前的两案例及 r3 最终运行口径；opencode 跳过，macOS F10 未测。未操作 ui-flow，未提交或推送。

FAIL OBS-T6

## 轨道 6 · O4 观察修复微批 · 2026-12-16 · 第三轮独立复核未通过（队列外小批）

**结论**　`FAIL OBS-T6`。七案例复跑符合预期，但本端对抗模型复现旧 run 归属及延迟重复响应误绿。详见 [第三轮复核报告](../evidence/review-obs-t6-r3/REPORT.md)。

### 独立核验与阻塞项

- 独立复跑旧版红、新版 A–G 全绿；双引擎最终 JSON 与日志 Step 1–4 逐项一致，关键绑定字段符合报告。未重驱真实引擎、未重跑完整探针。
- **旧 run 归属仍不充分**：空闲门禁仅依赖已观察 WS，未知旧 run 的迟到事件可能成为新消息后的首个 run，进而使旧 run 的新权限和回复误绿；本端模拟负例复现。Step 3 同样以时序选择 run，未把 steer runId 一致性作为通过条件。
- **重复 resolve 响应漏检**：首个合格响应到达即冻结结果，第二个同 ID 请求的延迟 500 即使在完成前出现仍可漏检；本端模拟负例复现。点击前同 ID 旧 200 + 本次 500 的 G 场景已正确失败。

### 范围与剩余风险

本端前后 ui-obs-t6 的 58 项 SHA 一致，六套历史证据 140 项重算一致；35 项 PROOF 存在，零差异 diff 为空属合理。产品源码、既有测试、STATE 与六套历史证据无改动，git diff --check HEAD 通过。FOLLOWUPS 仍是两案例及旧阶段口径；opencode 跳过、macOS F10 未测。未操作 ui-flow，未提交或推送。

FAIL OBS-T6

## 轨道 6 · O4 观察修复微批 · 2026-12-16 · 第四轮独立复核未通过（队列外小批）

第四版的全新频道隔离、Step 3 steer runId 校验以及完成前已到达的重复失败响应检查均有改善；独立复跑旧版红、最终版九案例绿。但新增对抗夹具表明，同次点击的第二个 resolve 请求已发出而尚未响应时，首个 200 可让探针在 600ms 沉降后误报成功；请求日志未与响应逐个对账。详见 [第四轮复核报告](../evidence/review-obs-t6-r4/REPORT.md) 和其中对抗日志。本轮未重驱真实引擎或重跑完整探针。

FAIL OBS-T6

## 轨道 6 · O4 观察修复微批 · 2026-12-16 · 第五轮独立复核通过（队列外小批）

独立复跑旧版红及第五版 A–J 十案例绿，并补测已登记的重复请求长期无响应和请求失败，均按预期失败关闭；逐项核验四轮阻塞、既有双引擎日志与 JSON、证据指纹和交付范围。未重驱真实外部引擎或完整探针。详情、限制和证据见 [第五轮复核报告](../evidence/review-obs-t6-r5/REPORT.md)。

PASS OBS-T6

**放行记录**　2026-12-16T08:56:00Z · 用户原话「如果codex复核通过，直接放行并提交」「当前任务在新的上下文中执行，你新开一个会话执行」。轨道 6 O4 观察修复微批（O4）经第五轮独立复核通过（`PASS OBS-T6`）后由用户明确授权放行并提交。本批为队列外小批，不操作 ui-flow 状态机（STATE 保持修订 65 `complete` 冻结）；放行以本记录为准。提交为本记录所在提交 `docs(design): record Track 6 O4 task, review, and evidence`（仅文档/证据：TRACK6-O4-TASK + ui-obs-t6 + review-obs-t6/r2/r3/r4/r5 + REVIEW/FOLLOWUPS；产品源码、既有测试、STATE 零改动）。`.scratch` 过程草稿不入库。F10 macOS `⌘` 实键走查保留为硬件待验（用户侧），其余代码/文档开发任务全部关闭。
