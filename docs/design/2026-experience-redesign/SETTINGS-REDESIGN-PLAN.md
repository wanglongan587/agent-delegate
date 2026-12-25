# 设置页重设计计划（Presence v6 · Settings Redesign）

> 日期：2026-12-25。范围：`packages/web/src/client/components/settings/*`、`components/views/SettingsView.tsx`、新增 `styles/presence-settings.css` 与真机 E2E 资产 `scripts/desktop-e2e/*`。
> 本文是「计划」本体：第 1 节是问题基线，第 2 节是业界/开源证据，第 3 节是设计决策，第 4 节是**可机检的验收断言**（`scripts/desktop-e2e/settings-e2e.mjs` 在真实 Tauri WebView2 中逐条断言），第 5 节是诚实边界。

## 1. 问题基线（真实 Tauri 截图 + CDP 计算值，2026-12-25）

证据：`ad-worktrees/e2e-evidence/baseline/settings-current-{engines,roster,general}-viewport.png`、`report-current.json`（1440×900，light，dpr 1，Tauri 2 WebView2）。

| 编号 | 页面 | 问题 | 实测 |
| --- | --- | --- | --- |
| P-01 | 引擎 | 状态无语义色：可用 = 黑色 ✓，不可用 = 6px 灰点，扫视无法区分 | `.v6-engine-check{color:var(--text-primary)}` |
| P-02 | 引擎 | 「额度耗尽」与「已用 0%」同卡并列且无解释，可信度冲突 | Codex 卡 |
| P-03 | 引擎 | 2×2 卡片高度失衡（192px vs 305px），「详情」不在同一水平线 | 卡片实测 381×192 / 381×305 |
| P-04 | 引擎 | 同类操作三种形态（裸文字+图标 / 裸文字 / ▶ 折叠行），可点击性不可预测 | 标题行、告警框、折叠行 |
| P-05 | 引擎 | 四张卡逐字重复「可接受新任务 · 已登录 / 该引擎不提供额度窗口 / 2 枚能力 chip」，增量信息被淹没 | 4 卡 |
| P-06 | 引擎 | 告警红框埋在卡中部，长句折行出现孤字，「重新探测」是无容器裸文字 | Codex 卡 |
| P-07 | 引擎/通用 | 左导航选中态仅「白底 + 极浅描边」，在 `#F9FAFB` 画布上几乎不可辨 | tab 背景 `rgb(255,255,255)`，无阴影 |
| P-08 | 引擎 | 内容在 720px 处结束，其下 180px 死白；网格列间距 10px < 行间距 16px | `scrollHeight 836` |
| P-09 | 角色工坊 | 三栏并列（设置导航 200 + 角色列表 264 + 详情），详情区被挤压 | grid `200px 762px` |
| P-10 | 角色工坊 | 分段控件溢出被裁切；「权限模式」选项文字强制折行成孤字 | 详情面板右缘 |
| P-11 | 角色工坊 | 核心长文本（适用任务范围）用单行 input 被裁切，无法阅读 | `#roster-specialty-input` |
| P-12 | 角色工坊 | 表单无分组；保存/删除操作在长表单底部，视觉上「操作闭环缺失」 | 无 sticky 底栏 |
| P-13 | 角色工坊 | 破坏性操作（停用/删除）与普通次级按钮同样式；恢复动作无优先级 | 顶部按钮 |
| P-14 | 角色工坊 | 异常态与控件脱节（引擎下拉无错误态），列表异常红字与右侧横幅冗余 | 3 张卡 + 横幅 |
| P-15 | 通用 | 快捷键键帽列宽随字符数变化，说明文字起始 x 逐行漂移 | `.general-shortcut-row .kbd{min-width:56px}` |
| P-16 | 通用 | 开发自述文案外泄（「低频设置放这里，不占首屏」「本轮不支持自定义」「来自本地守护进程」） | 文案 |
| P-17 | 通用 | 主题分段把动态状态塞进选项标签（「跟随系统（当前亮色）」），三段不等宽且切换后跳变 | 主题行 |
| P-18 | 全局 | 页标题 17px 与区标题 15px 层级压缩，层级主要靠灰度 | h2 17px / h3 15px |

## 2. 业界与开源证据（检索日期 2026-12-25）

| 来源 | 关键规则 | 链接 |
| --- | --- | --- |
| Zed `crates/settings_ui/src/settings_ui.rs`（开源） | 设置行 = 左「标题 + 小字说明」（`max_w_2_3`）+ 右控件，`justify_between`；行内可选「Reset to Default」图标按钮与 `— Modified in X` 弱化标签；`SettingItem` 统一 `px_8` + 底部 `Divider::horizontal()` | https://github.com/zed-industries/zed/blob/main/crates/settings_ui/src/settings_ui.rs |
| Zed `components/section_items.rs` | 区标题 = 小号 muted 标签（可带图标）+ 一条 faded divider，标题在分组之外 | https://github.com/zed-industries/zed/blob/main/crates/settings_ui/src/components/section_items.rs |
| Zed `pages/llm_providers_page.rs`（AI 供应商设置） | 每个 provider 一个 section：header（图标 + muted 名称 + divider）→ body；「已配置」态收敛为 `ConfiguredApiCard`（绿色 ✓ + 文案 + `Reset Key` 按钮）；未配置态为「左标题/说明（`max_w_1_2`）+ 右输入框」；表单页底部固定操作条（`border_t_1`） | https://github.com/zed-industries/zed/blob/main/crates/settings_ui/src/pages/llm_providers_page.rs |
| Zed 官方博客《How We Rebuilt Settings in Zed》 | 设置是「大表单 + 结构化控件」，需要清晰的焦点导航与分区组织；设置与工作区是不同概念空间 | https://zed.dev/blog/settings-ui |
| VS Code Settings editor（开源 + 官方文档） | 顶部搜索 + 作用域筛选；行 = 标签/说明 + 控件，按类别分组并支持「Modified」筛选；设置 ID / JSON 可复制 | https://code.visualstudio.com/docs/configure/settings 、 https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/preferences/browser/media/settingsEditor2.css |
| agent-foundation `console-design-guidelines.md` | Settings = 上下文导航（搜索 + 返回工作区）+ 居中 1040px 栏；标题在分组外、用留白分隔；分组为 outlined group，行内左标签/说明、右控件 + 内部 hairline | https://github.com/converge-ai-labs/agent-foundation/blob/release/a13n-harness-ui-v0.34.3/spec/frontend/console-design-guidelines.md |
| Linear Preferences / Settings | 设置以搜索为首要入口；左导航按语义分组；**一次性保存所有待提交改动**并在头部提示未保存；行用「标题 + 说明 + 控件」 | https://www.saasframe.io/examples/linear-preferences-settings 、 https://crossframe.co/sites/linear/flows/settings |
| Cursor Settings → Models（官方论坛答复） | 模型/供应商列表用「每行一个开关」表达启用态；API Key 区域按 provider 分组、每组一个字段 + 一个开关 | https://forum.cursor.com/t/default-model-list-in-cursor/157514 |
| Raycast Settings v2 / AI Models | 「已配置 / 已验证 / 账号态」分离；刷新失败保留 last-known-good 并暴露错误 | https://manual.raycast.com/ai |
| Warp Settings | 同步/错误用图标 + tooltip；自定义端点走「编辑 → 校验 → 保存」，失败可回退 | https://docs.warp.dev/features/settings |
| GitHub Desktop Preferences | 账号/配额快照用独立卡片；无数据与 unlimited 明确区分；破坏性操作确认 | https://docs.github.com/desktop |
| Apple HIG（macOS 26 列表规范整理） | 设置 = 侧栏 + inset grouped 列表；macOS 26 行高 28pt、圆角 10pt；分组之间用 section header 而非卡片阴影 | https://sumonos.rohi-lab.org/docs/research/2026-10-18-mac-gui-design/02-hig-tahoe-golden-gate/ |
| macOS Settings Window Guidelines（usagimaru） | 设置窗口惯例：侧栏分类、分组表单、底部动作区、破坏性操作与普通操作区分 | https://zenn.dev/usagimaru/articles/b2a328775124ef?locale=en |
| shadcn/ui settings blocks | 侧栏切换 section、卡片内分组、窄屏侧栏折叠为顶部切换；按钮 36/32/24px 基线 | https://shadcnexamples.com/settings-page |
| Radix UI / WAI-ARIA | tabs / radiogroup / disclosure 的真实控件语义、可见 focus ring、Esc 逐层关闭 | https://www.radix-ui.com/primitives/docs/overview/accessibility |

**归纳出的可执行规则**（本计划采纳）：

1. 分组外壳：区标题在分组外（小号 muted + hairline），分组本身是「描边 + 内部 hairline」的 inset group，而不是每条信息一张卡。
2. 行解剖：左「标签 + 说明」，右「控件」，两端对齐；内容列偏窄时改为上下堆叠，绝不把控件挤到裁切/折行。
3. 状态语义：颜色必须配文字（Zed `ConfiguredApiCard` 的 ✓ + 文案）；「可用」与「需处理」用不同语义色 + 文案 + 图标。
4. 长说明折叠：详情/后果类长文放 disclosure，默认收起，保持行面可扫读。
5. 破坏性操作与恢复动作分级：危险按钮用危险描边；长表单底部固定动作条承载「未保存状态 + 还原 + 保存」。
6. 搜索优先：列表型设置（角色列表）提供过滤入口。

## 3. 设计决策

### 3.1 外壳（保持 ADJ-05 契约）

- 隐藏应用左栏；顶部 `#stage-header` 承接搜索与 `Esc 返回`（返回来源视图）。
- 正文 `200px` 粘性竖排三分类 + 右侧内容，总宽 `1000px`，`≤860px` 切横排 —— **不变**。
- 分类项：**保持纯文字（无图标）**，以满足 `prototype-parity` 契约；高度 `34px → 36px`，选中态加强为「surface 底 + hairline 描边 + `--v6-paper-shadow` + 600 字重」，未选中透明底；导航上方加一个 `设置` 分组标签（非 button，不破坏 3 项计数）。
- 页头：标题 `20px / 600`，副标题 `14px` 次级色（`text-wrap: pretty` 防孤字）；页头操作改为**次级表面按钮**（`.btn.btn--sm`，描边可见），消除「裸文字按钮」歧义。

### 3.2 引擎页（单列分组行，替代 2×2 卡片）

- 区标题右侧**聚合提示**（`data-engines-overview`）：`N / 4 可接受新任务 · 最近探测 <相对时间>`，消除 P-05 的重复信息。
- 四个引擎放进**同一个 inset group**（`.v6-set-group` 包裹 `.engine-list`），每引擎一行，行间 hairline：
  - 行头：引擎品牌图标（`EngineBrandIcon`）+ 名称 + 副行（`已登录 · 运行中 N 个回合 · 版本`）+ 右侧状态胶囊（`可接受新任务` 绿 ✓ / `额度耗尽`·`未安装`·`未登录`·`待验证`·`探测失败` 红 ⚠；携带 `data-engine-status` 与 `data-engine-pill`）。
  - 事实栅格：三列（模型 · 推理强度 · 路径），列内标签在上、等宽值在下，允许自然换行；凭证来源、并发、诊断等长记录只在「详情」。
  - 额度：有窗口时渲染 6px 进度条（`role="progressbar"` + `aria-valuemin/max/now` + `aria-label`）与 `窗口 · 已用 X% · 重置 …`；**当状态为 `quota_blocked` 但读数 <100% 时追加诚实说明**（`data-quota-contradiction`），消除 P-02。
  - 能力：每行保留 2 枚短 chip（`data-chip` 契约不变）；负面能力 chip（不能挂起）改用 `--sig-del-soft` / `--sig-del` 风险配色；共享长说明上提为分组下方唯一注释（`data-engines-shared-note`）。
  - 告警：`3px` 左条 + `--sig-del-soft` 底 + 图标 + 文案 + `.btn.btn--sm` 动作按钮（`.engine-recovery-row`，仅异常行渲染）。
  - `详情` disclosure：默认收起；展开为 96px 标签列两列 `dl` + 后果/备注长文。
- 本地集成探测：保留 `details.v6-engines-readonly-details`（默认收起），内部为 inset group 两行（状态胶囊 + 等宽路径）。

### 3.3 角色工坊（列表 + 详情两栏、分组表单、粘性动作条）

- 列表列 `280px`，新增**过滤输入框**（`#roster-filter-input`，`aria-label="搜索角色"`，按名称/缩写/引擎/模型/任务范围过滤）；列表行：徽标 + 名称 + meta（引擎 · 模型）+ 异常时红点 + 文案；选中态保持墨色描边 + raised shadow。
- 详情列：标题区（角色名 `20px/600` + 副标题 + 右侧停用/启用按钮）+ 4 个分组（`data-settings-group`）：
  1. `identity` 身份与引擎：角色名称 / 绑定 CLI 引擎 / 默认模型 / 推理强度 / 可担任 Planner。
  2. `capability` 能力与范围：适用任务范围（**textarea**）/ 权限模式 / 执行通道 / 圆桌默认立场 / 已绑定技能。
  3. `persona` 人设与备忘：人设与系统提示词 / 备忘。
  4. `trust` 信任档位：三档 radio 卡 + 只读边界说明。
- 表单行**上下堆叠**（标签/说明在上、控件占满整行）：实测 772px 内容列减去 280px 列表与 24px 间距后详情列只有 458px，若沿用 180px 标签列，控件只剩约 240px，导致下拉截断、5 档推理强度分段折行（第一轮真机截图实测）。堆叠后控件列约 426px，所有控件单行完整。
- 底部 **sticky 动作条**（`.roster-save-bar`）：左「删除角色（`btn--danger`）+ 未保存/已保存/部分失败状态」，右「还原修改（ghost）+ 取消（新建时）+ 保存修改（primary）」；删除确认在原位展开。动作条 `margin-bottom: 64px`：滚动容器底部有 56px 装订线留白，sticky 底边以内容盒为界；不给同量外边距时滚到底会被动作条压住信任档位说明（B9 真机实测 39px 重叠，加 64px 后无重叠）。
- 引擎不可用横幅：图标 + 标题 + 说明 + 两个动作（`前往引擎` 链接按钮 / `切至 X` 次级按钮）。
- 破坏性分级：`停用角色` 用 `btn--danger`（`启用角色` 为次级），`删除角色` 用 `btn--danger`。

### 3.4 通用页（分组行）

- 三个区标题在分组外（`data-settings-group` = `appearance` / `shortcuts` / `version`）；分组为 inset group。
- 主题行：左「主题 + 说明（含当前系统外观）」，右等宽三段 segmented（选项文案固定，不含动态状态）。
- 快捷键：两列网格（键帽列固定 `200px`，键帽等宽 `112px` 居中），说明文字起始 x 一致；`Esc` 长说明拆为「主句 + 次级说明」。
- 版本行：左标签 + 右等宽版本号 + 说明。
- 文案去开发术语：不出现「本轮」「不占首屏」「来自本地守护进程」（空态仍保留测试要求的「未知（未获取到守护进程版本）」兜底）。

### 3.5 跨页纪律

- 只用语义色 `--sig-add` / `--sig-del`（琥珀 `--sig-attend*` 受 lint 白名单限制，设置页不使用）；颜色必配文字 + 图标。
- 字号全部 ≥13px；圆角只用 9 档 token；零渐变；transition 只用白名单属性；无 emoji（图标用 `lucide-react` / `EngineBrandIcon`）。
- 所有既有测试契约（`data-engine-row`、`data-chip`、`data-quota`、`data-engine-concurrency`、`data-nosuspend-warning`、`#roster-*` id、`input[name="roster-trust"]`、`[data-settings-section]`、`.settings-category-bar`、`.roster-role-row__meta`、`.roster-planner-field`、`.roster-engine-alert`、`[data-theme-option]`、`[data-shortcut]`、`[data-version]` 等）保持不变。
- 设置页样式从 `presence-surfaces.css` 迁出到新 L2 文件 `presence-settings.css`（紧随 surfaces 加载），并在 `settings-redesign-contract.test.ts` 中守卫「不双写」。

## 4. 可机检验收断言（真实 Tauri E2E）

运行方式（见 `scripts/desktop-e2e/run-desktop-e2e.mjs`）：
1. `pnpm --filter @agent-delegate/web build` → `cargo build`（debug）；
2. 以隔离 `AGENT_DELEGATE_STATE_DIR` + 独立 `WEBVIEW2_USER_DATA_FOLDER` + `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` 启动真实 `agent-delegate-desktop.exe`；
3. `node scripts/desktop-e2e/settings-e2e.mjs --plan scripts/desktop-e2e/settings-plan.json --theme light|dark`：通过 CDP 真实鼠标点击 / 键盘事件 / 截图，并在实时 WebView2 DOM 上执行 `getComputedStyle` 断言；
4. 产物：`<out>/<theme>/{report-*.json, plan-results-*.json, settings-*.png}`。

| 编号 | 断言 |
| --- | --- |
| A1 | 1440×900 下 `documentElement.scrollWidth === clientWidth`（零横向溢出）；settings shell 为 `grid-template-columns: 200px <content>`，`gap: 28px`，`padding-top: 24px` |
| A2 | 三个分类 tab 均为纯文字（无 `svg`）、高 `36px`、`font-size: 14px`；选中项背景 = `--bg-surface` + `font-weight: 600` + 非透明 border，未选中项背景透明 |
| A3 | 页标题 `h2` 计算字号 `20px`、字重 `600`；副标题 `14px` |
| A4 | 页头两个操作按钮均为 `.btn` 次级表面：`border-width: 1px` 且背景 = `--bg-surface`，高 30px |
| A5 | 引擎页：4 个引擎行同宽（宽度差 ≤1px）、同属一个 `.v6-set-group`（1px 描边 + 圆角 ≥10px）、行间 hairline（首行 0，其余 1px） |
| A6 | 每个引擎行都有状态胶囊（含图标与文字）：可用行文字含「可接受新任务」且颜色 = `--sig-add`；不可用行文字非空且颜色 = `--sig-del` |
| A7 | 存在唯一一条 `[data-engines-shared-note]` 共享能力注释，且每行 chip 数 ≤2 |
| A8 | 额度条高 `6px` 且带 `role="progressbar"` + `aria-valuemax=100`；当 `data-engine-status="quota_blocked"` 且 `aria-valuenow < 100` 时，行内存在 `[data-quota-contradiction]` 说明 |
| A9 | 不可用行的告警框：`border-left-width: 3px` 且内含 `.btn` 动作按钮 |
| A10 | `详情` 默认收起；展开后行宽不变（±1px），详情为 96px 标签列两列 `dl` |
| A11 | 本地集成探测：`details.v6-engines-readonly-details` 默认收起，含 2 行且每行有状态文字 |
| B1 | 角色工坊两栏：列表 280px±1 + 详情 ≥450px，无第三栏，零横向溢出 |
| B2 | 列表存在 `#roster-filter-input`（`aria-label="搜索角色"`）；真实输入 `codex` 后列表行数减少且全部匹配；清空恢复 |
| B3 | 详情表单 4 个 `data-settings-group`（identity / capability / persona / trust），每组为 1px 描边 + 圆角 ≥10px 的 inset group |
| B4 | 角色表单行上下堆叠：控件列宽 ≥420px，下拉宽 ≥380px；任一分段按钮 `scrollWidth <= clientWidth + 1` 且高 ≤34px |
| B5 | `#roster-specialty-input` 为 `TEXTAREA`、`rows ≥ 2`、高 ≥48px |
| B6 | 底部动作条 `position: sticky` / `bottom: 0px` / `border-top ≥1px`，首屏无需滚动即可见（`rect.bottom <= innerHeight + 1`）且含保存按钮 |
| B7 | 删除角色带 `btn--danger`；停用角色带 `btn--danger`（若为「启用角色」则不带） |
| B8 | 切换到 codex 绑定角色（额度耗尽）后出现 `.roster-engine-alert`：含图标、标题、说明与 2 个动作按钮；随后还原选中角色 |
| B9 | 滚到底时粘性动作条不与末尾分组重叠：信任档位说明完整可见且最后一行 `bottom <= barTop + 1` |
| C1 | 通用页 3 个分组（外观 / 快捷键 / 版本），区标题在分组外，每组 1px 描边 + 圆角 ≥10px |
| C2 | 主题分段 3 项等宽（±1px），选项文案不含「当前」 |
| C3 | 快捷键 10 行说明文字起始 x 极差 ≤1px，键帽等宽（±1px） |
| C4 | 通用页文本不含「本轮」「不占首屏」「来自本地守护进程」 |
| D1 | 三页全量扫描：所有可见文本节点计算字号 ≥13px |
| D2 | 三页全量扫描：非禁用文本节点 `opacity ≥ 0.55` |
| D3 | 全流程 `console.error` / 未捕获异常数为 0 |
| D4 | `Esc` 从设置返回进入前的来源视图（`data-active-view` 变为 `workspaces`） |
| D5 | 真实点击引擎 tab 后聚焦该 tab、真实派发 `ArrowDown`：选中项、tabpanel 与焦点同步切到角色工坊 |
| D6 | `data-theme="dark"` 下全部结构断言成立（期望颜色按 CSS 变量实时解析），分组背景 `rgb(30, 33, 39)`、画布 `rgb(17, 19, 23)` |
| D7 | 1180×820 视口：分类导航保持竖排（断点 860px）、零横向溢出 |
| D7b | 820×820 视口：分类导航切顶横排、零横向溢出 |

**实测结果（2026-12-25，真实 Tauri debug 构建，隔离状态目录 `ad-worktrees/e2e-state`）**：

| 运行 | 数据态 | light | dark | 覆盖点 | 证据（已入库） |
| --- | --- | --- | --- | --- | --- |
| 基线（改动前） | Codex 额度耗尽 | 截图基线 | — | P-01..P-18 问题基线 | `evidence/settings-redesign/baseline/` |
| 最终轮（`final`） | 4 引擎全部可用 | 31 / 31 | 29 / 29 | 全部结构 / 可访问性 / 键盘 / Esc / 窄屏 / 暗色；（A9、B8 因无不可用引擎按设计记为 skipped） | `evidence/settings-redesign/latest/{light,dark}/` |
| 额度耗尽轮（`after8`，与最终轮同一份 CSS，仅晚于 `box-shadow` 令牌替换） | Codex `quota_blocked` + 有额度窗口 | 31 / 31 | 29 / 29 | A6 红胶囊（`rgb(180,35,24)`）、A8 进度条 `6px` + `role=progressbar` + `aria-valuenow=0` + `[data-quota-contradiction]`、A9 告警框 + `重新探测` 按钮、B8 角色页引擎不可用横幅 + `前往引擎`/`切至 Claude Code`、B9 无重叠 | `evidence/settings-redesign/quota-blocked-run/light/` |

两轮均满足：`consoleErrors = 0`、`exceptions = 0`、`afterEscActiveView = "workspaces"`。

> 复跑命令：`node scripts/desktop-e2e/run-desktop-e2e.mjs --theme both --out <证据目录>`（默认重建 web + cargo 并按 `scripts/desktop-e2e/settings-plan.json` 断言）。

## 5. 诚实边界

- 本计划只改前端呈现层（TSX + CSS），不改守护进程契约、不改任何 API 字段、不新增后端能力。
- 引擎「额度读数与状态不一致」的说明是**前端对既有数据的诚实呈现**，不是新的探测能力。
- 角色列表过滤是纯前端过滤，不改变后端分页语义。
- 「可担任 Planner 已勾选 + 绑定引擎不支持」这类矛盾组合仍由既有业务规则决定（保存按钮禁用 + 红框说明），本次不改业务语义。
- 断言 D6/D7 覆盖结构与 token，不覆盖像素级美术判断；像素级判断以截图人工复核为准（截图随交付提供）。
- 复跑需要先准备隔离状态目录（可复制现有 `state.sqlite` 快照，或空目录走首启后再进入设置）。
