# agent-delegate 工作台重构契约 · 交互复核版

**进度**　Phase 0 已归档。现采用[三批次执行协议](execution/MASTER-PLAN.md)。当前状态见[工作断点](execution/CHECKPOINT.md)。历史报告中的等待放行与旧批次顺序仅作归档。

**使用顺序**　第三节定义用户能完成的任务，第四节定义实施批次和验收。第一、二节是改造前的源码与截图基线，其中的数值、行号、归因和删除建议须对照当前工作区复核。第五节保留历史裁决及当时的测试报告。中断后的新证据见[起点记录](execution/BASELINE.md)。

## 本次复核的关键发现

| 优先级 | 可核查的证据 | 对执行方案的修改 |
| --- | --- | --- |
| P0 | [待办模型](../../packages/web/src/client/lib/inbox-model.ts) 的 `channelId` 可为空，`attentionCount` 只数阻塞项。[启动逻辑](../../packages/web/src/client/stores/inbox-store.ts) 和 [快捷键](../../packages/web/src/client/stores/ui-actions.ts) 仍跳转到旧视图。 | 删除收件箱导航前先迁移六类事项、回访、快捷键与无会话兜底。避免 2A 删入口、2C 才补命令的空档。 |
| P0 | [ComposerShell](../../packages/web/src/client/components/ui/ComposerShell.tsx) 先截取右侧子项再截左侧。[现有测试](../../packages/web/src/step1-primitives.test.tsx) 明确要求第五项 A4 消失。[业务输入框](../../packages/web/src/client/components/stream/UnifiedComposer.tsx) 运行中可点击排队，[停止处理](../../packages/web/src/client/components/stream/CenterEditorialStream.tsx) 提示清空队列。 | 四个常驻入口只能约束布局。超额控件不得消失，停止和排队不得混淆。先修原语及测试。 |
| P0 | [计划审阅](../../packages/web/src/client/stores/review-store.ts) 写入审阅决定。[工作区回滚协议](../../packages/shared/src/api/v4-diff.ts) 在缺少 `hunkKey` 时默认 `__file__`。[服务实现](../../packages/daemon/src/planner/diff-revert-service.ts) 处理磁盘变动及二进制限制。 | 共享审阅视图，分开写操作。确认范围、版本和真实块键后才允许回滚。保留合入与放弃确认。 |
| P1 | [Topbar](../../packages/web/src/client/components/layout/Topbar.tsx) 还承担窄窗切页与侧栏开关。[命令面板](../../packages/web/src/client/components/ui/CommandPalette.tsx) 的 `open-role` 未使用目标角色，文件跳转依赖旧审阅 DOM。 | 先做可返回的导航，再删顶栏。在移除旧审阅 DOM 的同一批次迁移文件定位。 |
| P1 | 由 [现有 Token](../../packages/web/src/client/styles/tokens.css) 按 sRGB 分通道合成、四舍五入至 8 位后计算，暗色 `--text-muted` 落在 Canvas 约 3.26∶1，亮色约 2.47∶1。亮色 Surface 和 Overlay 同为白色。 | 透明度无法保证小字可读。四个名称代表四种用途，允许同色，靠位置、边线及必要的浮层阴影区分。复核实际样式。 |
| P1 | [预览探针](evidence/step1-primitives/optical-probe-step1.json) 的切换记录覆盖按钮宽、页头和页脚高度，主应用另有挂载检查。 | 这些读数不能证明真实会话不跳位、聚合待办可达或整屏像素达标。验收须回到业务页。 |

**视觉取舍**　[空会话](evidence/phase0-ui-audit/01-empty-thread-dark.png) 的示例在上方，输入在底部，两边都在提示如何开始。[执行中](evidence/phase0-ui-audit/02b-multi-tool-delegation-stream-dark.png) 同一任务左侧“待验收”、正文“待审阅”。[审阅](evidence/phase0-ui-audit/03d-right-diff-all-changes-dark.png) 四栏挤掉会话名和模型名。[角色编辑](evidence/phase0-ui-audit/04b-settings-roster-dark.png) 同时占用两列导航。对应改为就近起草、同源状态文案、按需文件树和单列角色导航。先解决这些具体问题，再调边线与圆角。

---

## 一、源码病灶静态扫描（`packages/web/src/client/`）

全量扫描 `packages/web/src/client/` 下 **8 个 `.css` 文件（`164,404 B` / `7,279 行`）**、**55 个 `.tsx` 文件**（入口 [main.tsx](../../packages/web/src/client/main.tsx) + **54 个 UI 组件文件**）与 **34 个 `.ts` Store/Lib 文件**。

### 1.1 样式表全量盘点与死样式审计

顶层由 [workbench.css](../../packages/web/src/client/styles/workbench.css#L1-L7) 串行 `@import` 汇总，v3 遗留样式、v4 Studio 样式与 M0–M5 补丁样式三代叠床架屋，其中经全仓 `.ts/.tsx` 交叉核验确认 **0 引用死样式高达 `~862 行`（`>18 KB`）**：

| 样式文件 | 体积 | 行数 | 关键病灶与 0 引用死样式定位 |
| :--- | ---: | ---: | :--- |
| [workbench.css](../../packages/web/src/client/styles/workbench.css) | `77,704 B` (75.9 KB) | 3,923 | **超巨石主样式表**：混装全局 Reset、`Topbar`、双态 `LeftSidebar`、聊天气泡、过程折叠块、`UnifiedComposer`、`RightWorkbench` 多层工具栏、源码行号查看器、Markdown 代码卡、`FileExplorerSidebar` 与 `SystemLogDock`。含 **`~756 行` 0 引用死样式**：`.work-trace*`（L1078–1174，仅死组件 `WorkTrace.tsx` 引用）、`.rebuttal-quote`/`.consensus-surface`（L1192–1200, L1356–1364）、`.scenario-rail*`/`.receipt-popover*`/`.composer-anchors`/`.anchor-pill`（L1424–1569）、`.diff-line-add-btn`/`.diff-inline-comment*`（L1911–1936, L1981–2012）、外部会话与旧表格 `.session-filter-*`/`.session-detail-*`/`.scan-roots-*`/`.subtabs`/`.data-table*`（L2081–2113, L2134–2352, L2390–2413；注：L2114–2132 `.session-row` 仍被 `RosterView.tsx:373` 借用，不可盲删）、M5 资产矩阵/备份/冲突 `.backup-popover*`/`.conflict-grid*`/`.matrix-table*`/`.guardrail-grid`/`.memory-split-grid*`（L2520–2692）。 |
| [components.css](../../packages/web/src/client/styles/components.css) | `22,702 B` (22.2 KB) | 1,031 | **双轨类名方言 + 裸色泄漏 + 业务侵入**：并存 `.btn-primary`/`.btn--primary`、`.btn-sm`/`.btn--sm`、`.btn-ghost`/`.btn--ghost`（L93–144）；含 **7 处裸 `rgba(...)`**（L131, 266, 271, 273, 280, 331, 587）；混入业务专属 `.member-manage-row`（L461）、`.general-theme-*`（L881–965）、`.proposal-rejected-card*`（L969–1031）；含 **`~106 行` 0 引用死样式**（L432–460 `.tabs-row`/`.tab-pill`/`.preview-pane`；L792–868 `.matrix-pill*`/`.env-key-chip`/`.receipt-chip*`）。 |
| [tokens.css](../../packages/web/src/client/styles/tokens.css) | `20,989 B` (20.5 KB) | 503 | **海拔坍缩 + 实心粗边 + 五重重复声明**：① `--bg-surface: var(--bg-canvas)` 与 `--bg-input: var(--bg-canvas)`（L141–143）使表面层与画布零明度差；② `--bg-overlay: rgba(9,9,11,0.42)`（L145）被模态遮罩占用，导致第 4 级不透明弹出层表面海拔缺失，浮层只能退回 `--bg-canvas` 加厚重阴影；③ `--border-hairline-dark: #232329`（L27）为不透明实心 Hex（等效 ~12% 白），违反 `rgba(255,255,255,0.07)` 半透明细边规范，亮色 `rgba(17,24,39,0.09)` 超出 `0.06` 50%，且 `--border-default` 直接指向粗重 `--border-strong`（L149）；④ 同一批明暗变量在 `:root` / `@media` / `[data-theme='dark']` / `[data-theme='light']` / `@supports (light-dark)` 重复声明 5 遍，其中 `:root[data-theme=*]`（L273–345）漏写 `--bg-sunken`，`--status-*-border`（L178–184）写死亮色 `rgba` 暗色未覆盖；⑤ 亮色采用 `#FFFFFF` 纯白背景与偏蓝 Slate 中性色（`#111827`/`#EAEEF2`），与暗色纯正无色差冷灰（`#0D0D0D`/`#141414`）色温割裂。 |
| [review.css](../../packages/web/src/client/styles/review.css) | `16,710 B` (16.3 KB) | 598 | **平行审阅样式体系**：另起 `.chip*`、`.btn--verify`（L55/58/59/60 含 **2 处裸 `#FFFFFF` + 2 处裸 `black`**）、`.review-file` 全宽审阅样式及 `220ms + index*60ms` 错峰交付动画（L513–598）。 |
| [inbox.css](../../packages/web/src/client/styles/inbox.css) | `12,504 B` (12.2 KB) | 558 | 为 `InboxView` 与 `FirstRunView` 另建 `.inbox-card` / `.why` / `.inbox-confirm` / `.run-strip` / `.firstrun-card` 边框卡片体系，与中央流审批卡重复维护。 |
| [assets.css](../../packages/web/src/client/styles/assets.css) | `5,692 B` (5.6 KB) | 288 | 混放 `MemoryRulesView` 双层框（`.assets-doc` 套 `.assets-doc__body`）、花名册 `.trust-radio` 边框行与引擎页 `.chip.chip--wrap` 多行大胶囊框（L275–283）。 |
| [room.css](../../packages/web/src/client/styles/room.css) | `4,996 B` (4.9 KB) | 229 | 群聊顶部三层叠放横幅（`.room-routing` + `.room-queue` + `.room-pick`）及 `.room-card` / `.room-products` 卡片框。 |
| [palette.css](../../packages/web/src/client/styles/palette.css) | `3,107 B` (3.0 KB) | 142 | `Cmd+K` 命令面板：`160ms` 过渡超 `150ms` 上限；`.palette` → `.palette-item.is-active` → `.kbd` 构成 **3 层闭合边框**；`:focus-visible` 使用 `2px` 亮蓝内框。 |

---

### 1.2 `>15KB` 巨石组件盘点与职责混杂诊断

`packages/web/src/client/` 下共 **23 个文件 `>15KB`**，除上述 4 个样式文件与 7 个 Store/Client 文件（`app-store.ts` `66.1KB`、`chat-store.ts` `56.8KB`、`plan-store.ts` `37.9KB`、`api-client.ts` `31.7KB`、`workbench-store.ts` `25.4KB`、`inbox-model.ts` `24.9KB`、`inbox-store.ts` `21.1KB`）外，**12 个 `>15KB` 巨石 UI 组件**（及紧邻阈值的臃肿模块）职责混杂点如下：

| # | 组件路径 | 体积 / 行数 | 职责混杂点与架构反模式 |
| :-: | :--- | ---: | :--- |
| 1 | [CenterEditorialStream.tsx](../../packages/web/src/client/components/stream/CenterEditorialStream.tsx) | `92,857 B` (**90.7 KB**) / 2,380 行 | **超级上帝组件（直连 7 个 Store）**：单文件混装 `<thinking>` 正则清洗与内部文本分类器（L81–111, L470–513, L753–815）、流式 `markers` 分段状态机 `buildLiveStreamSegments`（L186–278）、工作区已知路径集合索引（L986–1044）、副顶栏 `#center-header` + `.stream-subbar` + PR 横幅（L1481–1646）、群聊路由条 + `RoomQueueBar` + 点名状态同步 + `RoomRequirementCard`（L524–671, L1542–1571, L2280–2309）、右对齐用户气泡、过程折叠组件、审批卡、交付卡、内联 `.perm-surface` 权限卡、引擎故障切换重试、排队消息条、系统日志抽屉、子任务详情抽屉及群成员弹窗。 |
| 2 | [RightWorkbench.tsx](../../packages/web/src/client/components/layout/RightWorkbench.tsx) | `50,642 B` (**49.5 KB**) / 1,383 行 | **模块顶层猴子补丁篡改 Store + 双倍网络请求 + 阉割块级回滚**：① L74–251 内嵌 178 行 Unified Diff 解析器 `planDiffToScopedDiff`；② L272–363 `ensureSafeLoadWorkspaceDiff()` 在模块 `import` 顶层与每次组件 render（L404）直接执行 `useAppStore.subscribe(...)` 并覆写 `useAppStore.setState({ loadWorkspaceDiff })`；③ 计划通道打开右栏时，L665 先拉取 `/api/plans/:id/diff` 写入 `app-store`，旋即被 `FileWorkbenchViewer` 早退丢弃并由 `PlanChangesSummary` 二次请求同一接口；④ L1000/L1045 写死 `hunkKey: '__file__'`，掐断后端已支持的 Hunk 块级回滚能力。 |
| 3 | [FileWorkbenchViewer.tsx](../../packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx) | `46,511 B` (**45.4 KB**) / 1,277 行 | 混装 4 套异构视图：`SingleFileViewerPane`（源码行号表格、Markdown 预览、鉴权图片、Tauri 外部编辑器菜单 L155–820）、`PlanChangesSummary` 早退分支（L894–941）、空状态 `QuickFilePicker`（L944–963）与 `.wb-all-changes-pane`（L1023–1276，其中 L1118 `all_plan` 选项、L1150 `mergeGateReason` 与 L1160–1212 子任务进度块因 L895 早退成为 **100% 不可达死分支**）。 |
| 4 | [UnifiedComposer.tsx](../../packages/web/src/client/components/stream/UnifiedComposer.tsx) | `37,587 B` (**36.7 KB**) / 1,090 行 | ① L70–325 内嵌 255 行 `@mention` / `/skill` 词法扫描器；② L807–984 内嵌 4 层大体积配置菜单（引擎列表 + 角色列表 + 模型 `<select>` + 推理强度 `.segmented` + 设置跳转）；③ 运行态输入首个字符时（L1043 `hasDraftText`）动态插入第二个 `排队` 按钮，导致底栏胶囊水平位移跳动（违反 Streaming 态 Zero CLS）。 |
| 5 | [LeftSidebar.tsx](../../packages/web/src/client/components/layout/LeftSidebar.tsx) | `35,231 B` (**34.4 KB**) / 988 行 | 混装工作区会话树、`activeView === 'settings'` 整套设置侧栏（L418–468）、子任务树 `.subagent-tree`（L632–671）、页脚重复的双设置入口（L867–897）及内嵌新建群聊居中 `<Modal>`（L899–986，含 3 层闭合边框嵌套）。 |
| 6 | [FileExplorerSidebar.tsx](../../packages/web/src/client/components/workbench/FileExplorerSidebar.tsx) | `29,064 B` (**28.4 KB**) / 802 行 | 变更树构建 `buildChangedFilesTree`（L74–137）、防抖搜索 API、懒加载目录树 API、定位高亮滚动与重复的 Worktree「合入主分支 / 丢弃」操作区（L650–673）耦合在同一组件。 |
| 7 | [RosterView.tsx](../../packages/web/src/client/components/settings/RosterView.tsx) | `26,905 B` (**26.3 KB**) / 665 行 | 自带 `320px` `.list-column`（与外层 `260px` 设置侧栏叠加成 **580px 双左栏**）+ 右侧 7 字段大表单 + 独立 `AgentMemo` 异步读写；保存新角色时硬编码 `skillIds: []`（L245），丢失角色技能绑定入口。 |
| 8 | [App.tsx](../../packages/web/src/client/App.tsx) | `22,284 B` (**21.8 KB**) / 642 行 | 根组件耦合 Hash Token 鉴权引导、离开时长可见性轮询（L192–215）、窄屏媒体查询同步、112 行全局快捷键与 `Esc` 手工分发栈（L267–378，漏掉 `activeView === 'assets'` 与桌面端右栏/文件树退回）、工作区/频道/计划/Diff/Worktree 级联拉取与 Toast 渲染。 |
| 9 | [TurnToolGroup.tsx](../../packages/web/src/client/components/stream/TurnToolGroup.tsx) | `21,531 B` (**21.0 KB**) / 722 行 | 混装 3 种新旧工具数据结构适配、语义聚类、完整终端输出按需拉取 API（`getToolCallFullOutput`）与 `.codex-shell-card` 渲染。 |
| 10 | [MarkdownView.tsx](../../packages/web/src/client/components/ui/MarkdownView.tsx) | `20,441 B` (**20.0 KB**) / 649 行 | 位于 `components/ui/` 原语目录，却直接耦合工作区鉴权图片 API `AuthenticatedWorkspaceImage` 与业务文件路径芯片 `.md-file-chip`。 |
| 11 | [InboxCardView.tsx](../../packages/web/src/client/components/inbox/InboxCardView.tsx) | `15,734 B` (**15.4 KB**) / 424 行 | 平行重写权限卡、计划审批卡、交付卡、冲突卡、停滞卡、越界卡 6 套卡片（含 `.inbox-card` → `.inbox-confirm` → `.btn` 3 层闭合边框），与中央流审批/交付卡双份维护。 |
| 12 | [EnginesView.tsx](../../packages/web/src/client/components/settings/EnginesView.tsx) | `15,394 B` (**15.0 KB**) / 366 行 | Doctor 与 Models 双源探针拼装（L84–143）、配额条、并发回合数、8 个多行闭合边框盒 `.chip--wrap` 与只读 IDE 探测列混排。 |

*(紧邻 15KB 阈值模块：[RoomMembersModal.tsx](../../packages/web/src/client/components/modals/RoomMembersModal.tsx) `14.9 KB / 406 行`、[SubtaskDetailDrawer.tsx](../../packages/web/src/client/components/stream/SubtaskDetailDrawer.tsx) `14.6 KB / 411 行`、[PlanDeliveryCard.tsx](../../packages/web/src/client/components/stream/PlanDeliveryCard.tsx) `14.2 KB / 345 行`、[FullReviewSurface.tsx](../../packages/web/src/client/components/review/FullReviewSurface.tsx) `13.4 KB / 292 行`、[MemoryRulesView.tsx](../../packages/web/src/client/components/assets/MemoryRulesView.tsx) `13.3 KB / 356 行`；另确认 [WorkTrace.tsx](../../packages/web/src/client/components/stream/WorkTrace.tsx) `7.8 KB / 232 行` 全仓 **0 外部引用**，为纯死代码。)*

---

### 1.3 四大定量工程不变量违例统计与原语缺口清单

1. **硬编码色值与内联样式**：
   - 非 `tokens.css` 样式文件共检出 **14 处硬编码色值**（`.ts/.tsx` 0 处裸 Hex/`rgb`）：
     - **3 处 `#FFFFFF`**：[review.css:55,60](../../packages/web/src/client/styles/review.css#L55-L60)（`.btn--verify`）、[workbench.css:1919](../../packages/web/src/client/styles/workbench.css#L1919)（死选择器 `.diff-line-add-btn`）；
     - **2 处命名颜色 `black`**：[review.css:58,59](../../packages/web/src/client/styles/review.css#L58-L59)（`color-mix(in oklab, var(--sig-verify-solid) 88%, black)`）；
     - **9 处 `rgba(...)`**：[workbench.css:1574](../../packages/web/src/client/styles/workbench.css#L1574)（`rgba(0,0,0,0.05)`）、[workbench.css:2729](../../packages/web/src/client/styles/workbench.css#L2729)（`rgba(9,9,11,0.34)`）、[components.css:131,266,271,273,280,331,587](../../packages/web/src/client/styles/components.css#L131)。
   - `tokens.css` 内部缺陷：[tokens.css:12,41](../../packages/web/src/client/styles/tokens.css#L12) 使用纯白 `#FFFFFF`；[tokens.css:178-184](../../packages/web/src/client/styles/tokens.css#L178-L184) `--status-*-border` 写死亮色透明度未适配暗色。
   - `.tsx` 内联 `style={{...}}` 共 **54 处**（分布于 15 个文件：`RosterView:8`、`WorkTrace:8`、`FileExplorerSidebar:7`、`EnginesView:6`、`CenterEditorialStream:4`、`UnifiedComposer:4`、`LeftSidebar:3`、`EmptyThreadStarter:3`、`SubtaskDetailDrawer:3`、`FileWorkbenchViewer:3` 等）。

2. **同心圆角公式（$R_{\text{outer}} = R_{\text{inner}} + \text{Padding}$）系统性失配**：
   - [tokens.css:221-224](../../packages/web/src/client/styles/tokens.css#L221-L224) 仅定义 `6px / 10px / 14px / 20px` 四档，缺失 `4px / 8px / 12px` 推导阶梯，造成全仓嵌套圆心错位：
     - `.composer-box`（[workbench.css:1572,1605,1625](../../packages/web/src/client/styles/workbench.css#L1572)）：外框 `14px`，底栏 `padding: 6px 10px 8px`，内部胶囊 `6px`（水平 $6 + 10 = 16 \neq 14$，顶边 $6 + 6 = 12 \neq 14$）；
     - `.segmented`（[components.css:474-483](../../packages/web/src/client/styles/components.css#L474-L483)）：外框 `6px`，`padding: 2px`，内按钮 `6px`（应为 $6 - 2 = 4\text{px}$）；
     - `.studio-popover`（[components.css:679-700](../../packages/web/src/client/styles/components.css#L679-L700)）：外框 `10px`，`padding: 6px`，菜单项 `6px`（$6 + 6 = 12 \neq 10$）；
     - `.sidebar-action-btn` / `.sidebar-back-btn` 嵌 `.kbd`（[workbench.css:252,281](../../packages/web/src/client/styles/workbench.css#L252)）：外框 `10px`，水平内边距 `10px`，内 `.kbd` `6px`（$6 + 10 = 16 \neq 10$）；
     - `.palette-item` 嵌 `.kbd`（[palette.css:91-93](../../packages/web/src/client/styles/palette.css#L91-L93)）：外项 `6px`，`padding: 6px 8px`，内 `.kbd` `6px`；
     - `.firstrun-card` 嵌 `.intent`（[inbox.css:398-400,496](../../packages/web/src/client/styles/inbox.css#L398-L400)）：外卡 `14px`，`padding: 24px`，内卡 `10px`。

3. **`box-shadow` 滥用（共 `19` 处声明，其中 2 处位于死选择器）**：
   - 主视口常驻容器 `.composer-box`（[workbench.css:1574](../../packages/web/src/client/styles/workbench.css#L1574)）违规挂载 `0 4px 20px rgba(0, 0, 0, 0.05)` 模糊黑阴影；
   - `14` 处引用 `--float-shadow`（暗色 `0 20px 44px -12px rgba(9,9,11,0.56)` 扩散极重，且被用于 `.token-gate-card`、`.drawer-slide`、窄屏 `.left-sidebar`/`.file-explorer-sidebar` 等非浮层菜单；其中 L1482 `.receipt-popover` 与 L2535 `.backup-popover` 为死样式）；
   - `4` 处 `inset` 阴影（含 `.settings-nav-item.is-active` 左侧 `2px` 亮蓝条 [workbench.css:333](../../packages/web/src/client/styles/workbench.css#L333)）。

4. **三级文字对比度失衡与 `tabular-nums` 缺口**：
   - 明暗双主题第 3 级弱元数据均未退隐至 `36%`（暗色 `#8E8E95` ~56% 紧贴第 2 级 `#A1A1AA` ~64%；亮色 `#6B7280` ~55% 紧贴第 2 级 `#4B5563` ~66%），时间戳、模型后缀与正文争抢层级；
   - 全仓仅 **5 处**声明 `font-variant-numeric: tabular-nums`（`.mono`、`.diff-stat-add`、`.diff-stat-del`、`.diff-code-table`、`.diff-split-grid`）。缺失 `tabular-nums` 的高频动态数字包括：[TurnThinkingHeader.tsx:92](../../packages/web/src/client/components/stream/TurnThinkingHeader.tsx#L92) 思考秒表、[workbench.css:3275](../../packages/web/src/client/styles/workbench.css#L3275) `.wb-source-ln` 源码行号列、[LeftSidebar.tsx:710,894](../../packages/web/src/client/components/layout/LeftSidebar.tsx#L710) 角标计数与运行中/引擎计数、[EnginesView.tsx:254](../../packages/web/src/client/components/settings/EnginesView.tsx#L254) 并发回合数、[SystemLogDock.tsx:114](../../packages/web/src/client/components/stream/SystemLogDock.tsx#L114) 日志计数、[InboxView.tsx:86,195](../../packages/web/src/client/components/inbox/InboxView.tsx#L86) 待办计数。

5. **物理反馈曲线与过渡时长双向越界（共 14 处越界）**：
   - 全局曲线 `--ease-studio: cubic-bezier(0.22, 1, 0.36, 1)`（[tokens.css:219](../../packages/web/src/client/styles/tokens.css#L219)）偏离目标 `cubic-bezier(0.16, 1, 0.3, 1)`；
   - **低于 `120ms` 或使用 `linear`（7 处）**：`100ms`（`workbench.css:3720`、`review.css:492`、`inbox.css:536`）、`110ms`（`workbench.css:2941,3417,3447,3659`）；
   - **高于 `150ms` 或仪式感慢动画（7 处）**：`160ms`（`review.css:481`、`inbox.css:523`、`palette.css:37`）、`180ms`（`workbench.css:1137`、`review.css:549`）、`200ms`（`workbench.css:2716`）、`220ms + N*60ms` 错峰落位 + `1400ms` 仪式定时器 + `70ms` 滚字动画（[PlanDeliveryCard.tsx:79,105](../../packages/web/src/client/components/stream/PlanDeliveryCard.tsx#L79) & [review.css:534-550](../../packages/web/src/client/styles/review.css#L534-L550)）。

6. **`components/ui/` 原语现状与缺失清单**：
   - 现存 8 个组件中，3 个被业务逻辑污染：[Badge.tsx](../../packages/web/src/client/components/ui/Badge.tsx#L38) 内置 `adapterId` 蓝点与 `purple` 变体；[CommandPalette.tsx](../../packages/web/src/client/components/ui/CommandPalette.tsx#L16-L27) 直连 5 个业务 Store 与 DOM 查询；[MarkdownView.tsx](../../packages/web/src/client/components/ui/MarkdownView.tsx) 直连工作区鉴权图片接口；仅 `Button`、`Modal`、`Drawer`、`EmptyState`、`PresenceMark` 保持相对无业务状态。
   - **缺失的 10 个核心无业务原子原语**：`Surface`（4 级海拔表面）、`ComposerShell`（同心圆角输入舱外壳）、`ExecutionSpine`（四合一单行脉冲轨迹条）、`PillSelect`（紧凑键盘优先胶囊选择器）、`SegmentedTabs`（同心圆角分段切换器）、`ResizableSplit`（`1px` 细线可拖拽分隔条）、`DiffStatBadge`（等宽防抖 `+M -N · K files` 触发微标）、`CommandDialog`（纯受控无 Store 命令面板外壳）、`Popover`（轻量锚定浮层）、`EllipsisText`（单行省略 + 全称提示）。

7. **被历史改版静默掐断的后端/Store 核心能力（UI 0 调用断线审计）**：
   - **Hunk 块级 Diff 回滚**：后端 `DiffRevertService` 已完整支持按 `hunkKey` 还原与撤销（见 [v4-diff-routes.test.ts:439](../../packages/daemon/src/server/v4-diff-routes.test.ts#L439)），但 `RightWorkbench.tsx:1000,1045` 硬编码 `hunkKey: '__file__'`，导致 `DiffFileBlock.tsx:118` 的块级回滚状态悬空；
   - **Worktree 快照恢复**：`App.tsx:465` 每次切换工作区均拉取 `loadWorkspaceWorktrees`，[app-store.ts:871](../../packages/web/src/client/stores/app-store.ts#L871) 已实现 `restoreWorktreeSnapshot`，但前端 **0 组件暴露快照恢复入口**；
   - **单子任务 Diff 过滤**：点击子任务「变更」调用 `selectSubtask(sub.id)`，但 `PlanChangesSummary` 完全忽略 `selectedSubtaskId`，`loadSubtaskDiff` 在 UI 中 **0 调用**；
   - **Skills 角色绑定与管理 / 工作区编辑删除 / 整计划暂停恢复与 PR 创建**：`scanLocalSkills`、`importLocalSkills`、角色 `skillIds` 选择（`RosterView.tsx:245` 写死 `[]`）、`syncWorkspaceMemory`、`updateWorkspace`/`deleteWorkspace`、`pausePlan`/`resumePlan`/`createPlanPr` 均在 Store 就绪但 UI **0 调用**。

---

## 二、实机截图视觉取证（4 大核心截面 · 12 张实机截图 + DOM 光学探针）

以下基于 `1440×900` 视口实机采集的 12 张截图与 [optical-probe.json](evidence/phase0-ui-audit/optical-probe.json) 逐截面指出违例位置：

### 截面 1：空会话引导页
- **取证样本**：[00-default-landing-dark.png](evidence/phase0-ui-audit/00-default-landing-dark.png)、[01-empty-thread-dark.png](evidence/phase0-ui-audit/01-empty-thread-dark.png)
- **违例诊断**：
  1. **双顶栏叠架 + 同一环境元数据首屏四重重复（违反 L3 红线 #2/#3）**：`y=0..44px` `Topbar` 渲染 `AD agent-delegate | repo / 空会话引导演示 · main`；紧贴下方 `y=44..92px` `#center-header` 再次渲染 `⑂ 空会话引导演示` + 蓝色闭合胶囊 `<Badge variant="info">工作树</Badge>`（`1,601 px²`）；左侧栏当前行已有 `⑂` 图标，中央引导区第 2 行又写 `当前工作空间：repo (main)`——同一上下文首屏重复 **4 次**。
  2. **`Idle` 静默态永久泄漏行级操作图标（违反五态生命周期 #1）**：在 `01` 左栏选中行 `空会话引导演示` 上，鼠标并未悬停，但行尾 `📌 ✏️ 🗑️` 3 个操作按钮依然常驻可见。根因是 [workbench.css:493](../../packages/web/src/client/styles/workbench.css#L493) 使用了 `.thread-row:focus-within .thread-row-actions { opacity: 1 }`——点击会话后按钮保留 DOM `:focus`，导致离开后永远停留在唤醒态。
  3. **底部海拔倒置断层带（违反不变量 3.1）**：中央滚动区 `.stream-scroll` 为 `--bg-sunken`（`#090A0C`），底部 `.composer-wrap` 突变为 `--bg-canvas`（`#0D0D0D`）横贯全宽形成浅黑托盘，而 `.composer-box` 自身背景同为 `#0D0D0D` 零明度差，只能靠 `#34343D` 实心粗框 + `0 4px 20px` 模糊黑阴影硬描边界。
  4. **L2 入口侵占 L0 + 相邻双重复按钮（违反 L2 法则与 L3 红线 #1）**：左栏顶部常驻 `收件箱`、`记忆与规则`，页脚并排渲染 `⚙ 设置` 与绿点 `● 4/4 引擎可用`（两者点击均调用 `openSettings('engines')`，同一操作 2 个相邻可见入口）；空会话无任何日志与文件改动时，副顶栏右上仍常驻 `系统日志` 与 `文件` 两个按钮。

### 截面 2：主控智能体多工具 / 子任务执行流与阻塞审批
- **取证样本**：[02a-plan-approval-and-tools-dark.png](evidence/phase0-ui-audit/02a-plan-approval-and-tools-dark.png)、[02b-multi-tool-delegation-stream-dark.png](evidence/phase0-ui-audit/02b-multi-tool-delegation-stream-dark.png)、[02c-tool-group-expanded-dark.png](evidence/phase0-ui-audit/02c-tool-group-expanded-dark.png)
- **违例诊断**：
  1. **单卡四色按钮焦点打架（违反不变量 3.2 单一主焦点与色彩节制）**：`02a` 的 `PlanApprovalCard` 内同时出现 ① 琥珀黄 `待批准` 胶囊、② 高饱和钴蓝实心 `全宽审阅`（`#2B63F2`）、③ 暗红危险按钮 `取消计划`（`#2D1215` 底 + `#F87171` 字）、④ 纯白反色按钮 `批准执行计划`；叠加底部输入框整圈亮蓝 `:focus-within` 描边（`#3B82F6`，周长像素 `1,860 px²`）、左栏琥珀角标 `1` 与页脚绿点，全屏 5 处高对比视觉锚点同时抢夺注意力。
  2. **过程态 5 块垂直碎片化 + 同一子任务状态四处渲染且语义自相矛盾（违反 L1 `ExecutionSpine` 与 L3 红线 #3）**：`02b` 单轮执行在中央流堆叠 `● 生成中 claude-code` + `执行中 · 0s >` + 3 条骨架横条 + `DelegationList` 共 **4~5 个独立块**；3 个子任务状态同时在左栏 `.subagent-tree`、中央 `DelegationList`、运行态 `.stream-subbar` 与页脚 `● 1 运行中` 闪烁 8 颗彩点；且同一 `pending/ready` 态在左栏画灰点 `排队`（`LeftSidebar.tsx:53`），在中央流代码路径却映射为琥珀告警点 `status-dot--warn`（`DelegationList.tsx:24`）。
  3. **右对齐聊天气泡框与重复环境标签（违反无框文档流与 L3 红线 #2）**：`02a`/`02b`/`02c` 用户提问均包裹在 `14px` 圆角深色气泡框 `.turn-entry--user` 中；`02b` 生成头与 `02c` 消息底栏重复印出静态 `claude-code · claude-sonnet-4-5`。

### 截面 3：右侧 Diff 审阅展开态
- **取证样本**：[03a-right-workbench-plan-summary-dark.png](evidence/phase0-ui-audit/03a-right-workbench-plan-summary-dark.png)、[03b-full-review-surface-dark.png](evidence/phase0-ui-audit/03b-full-review-surface-dark.png)、[03c-right-diff-review-expanded-dark.png](evidence/phase0-ui-audit/03c-right-diff-review-expanded-dark.png)、[03d-right-diff-all-changes-dark.png](evidence/phase0-ui-audit/03d-right-diff-all-changes-dark.png)
- **违例诊断**：
  1. **四栏并排挤压主对话流 + 50~58 个控件平铺过载**：`FileExplorerSidebar` 在 `≥1280px` 默认常驻展开，将 `1440px` 切成 `260px 左栏 + 400px 中央流 + 515px 查看器 + 244px 右侧文件树` 四列（`03a` 同屏 58 个交互控件、`03d` 50 个交互控件）；`03d` 中央标题被挤截断为 `多工具与代...`，输入舱胶囊被迫丢掉模型名退化为 `Main Planner v`。
  2. **6 层水平工具栏叠床架屋 + 同一开关同屏 3 个入口（违反不变量 3.1 与 L3 红线 #1）**：`03d` 右半屏从顶到底依次跨越 ① `Topbar`（右上 `收起变更 2`）→ ② `.wb-topbar`（`全部更改 (+3 -2) ×` + `+` `⤢` `[蓝底侧栏图标]` `×` 第二个关闭钮，左侧紧邻 `#center-header` 的 `文件` 第三个开关！）→ ③ `.diff-header`（再次重复 `代码变更 +3 -2` + `合入主分支` + 红色 `丢弃变更`）→ ④ `.diff-toolbar`（粗框 `<select> 所有更改` + 第 4 次重复 `2 个改动文件` + 非同心 `[统一视图|双栏对比]`）→ ⑤ `.diff-file-head` → ⑥ `.diff-hunk-bar`，累计消耗 `256px` 垂直高度才露出第一行代码。
  3. **双轨审阅割裂 + 同屏三栏画三遍子任务 + 文件树钴蓝污染**：
     - 计划通道打开右栏（`03a`）被 `PlanChangesSummary` 拦截，不展示任何代码 Diff，反而用带闭合外框的 `.plan-dag-node` + 内层闭合方框 `[PI]/[CO]/[OP]` `.monogram` 把左栏与中央流已有的 3 个子任务**同屏画第 3 遍**；
     - 点击蓝色 `全宽审阅`（`03b`）则完全卸载主对话流跳入 `FullReviewSurface`，点击 `合入 main...` 又弹出居中 `MergeReceiptDialog` Modal；
     - `03a`/`03c`/`03d` 右侧文件树将所有修改文件名、目录圆点、`M↓` 图标与右侧 `[•]` 闭合方框全部染成高饱和钴蓝（`03a` 检出 29 个着色节点），并在文件树内重复挂载一套合入/丢弃按钮。

### 截面 4：引擎 / 花名册配置态
- **取证样本**：[04a-settings-engines-dark.png](evidence/phase0-ui-audit/04a-settings-engines-dark.png)、[04b-settings-roster-dark.png](evidence/phase0-ui-audit/04b-settings-roster-dark.png)、[04c-settings-roster-light.png](evidence/phase0-ui-audit/04c-settings-roster-light.png)
- **违例诊断**：
  1. **外框网格内嵌 8 个多行说明胶囊盒（`04a`）**：`EnginesView` 在 `.runtime-primary-grid` 闭合边框 + 十字分割线内，每个引擎块上下堆叠 2 个闭合边框盒 `.chip.chip--wrap`（共 8 个内层框），配额与并发数字缺失 `tabular-nums`。
  2. **580px 双左栏 + 10 颗重复蓝点徽章列 + 亮色纯白眩光坍缩与视口下沿裁切（`04b` / `04c`）**：
     - `260px` 设置侧栏（选中项带 `2px` 亮蓝左竖条）紧贴 `320px` 角色列表栏（选中项**又带一条 `2px` 亮蓝左竖条**），导航区吞噬 `580px` 水平宽度；
     - 角色列表每行右侧重复挂载带蓝点闭合边框 `<Badge adapterId>`（`• claude-code` ×6、`• codex` ×2、`• opencode`、`• pi`），单列制造 10 颗装饰蓝点 + 10 个边框胶囊；
     - 亮色 `04c` 中顶栏、设置侧栏选中项、角色选中项、右侧编辑画布与全部输入框背景均为 `#FFFFFF`，明度海拔彻底归零；底部 `.trust-radio.is-on`（`工作区内放行`）在 `900px` 视口高度下被屏幕底边截断。

### 补充专项：全仓 5 处真实 `≥3 层` 四边闭合边框（Box-in-Box-in-Box）定位
除 `03d`（6 道水平分割栏堆叠）与 `04a`（`.runtime-primary-grid` → `.chip--wrap` 2 层闭合框 + 顶/侧分割线）外，源码与交互浮层中存在 **5 处严格的 `≥3 层` 四边闭合边框嵌套**，必须在 Step 1/2 彻底剥离：
1. **`CommandPalette`（`Cmd+K`）**：`.palette`（第 1 层闭合框）→ `.palette-item.is-active` / `:focus-visible`（第 2 层闭合框）→ `.kbd`（第 3 层闭合框）；
2. **`InboxCardView`**：`.inbox-card`（第 1 层闭合框）→ `.inbox-confirm` / `.run-strip`（第 2 层闭合框）→ `.btn`（第 3 层闭合框）；
3. **`LeftSidebar` 新建群聊弹窗**：`.modal-dialog`（第 1 层闭合框）→ `.check-row`（第 2 层闭合框）→ `<Badge>`（第 3 层闭合框）；
4. **`RoomMembersModal`**：`.modal-dialog`（第 1 层闭合框）→ `.check-row.member-manage-row`（第 2 层闭合框）→ `.select` / `<Badge>`（第 3 层闭合框）；
5. **`UnifiedComposer` 配置菜单浮层**：`.studio-popover.mention-popover`（第 1 层闭合框）→ `.segmented` / `<select>` / `<Badge>`（第 2 层闭合框）→ 内嵌选中胶囊/焦点框（第 3 层）。

---

## 三、L0–L3 功能与入口分配表

Phase 0 按 54 个组件文件盘点，下面保留原始索引。L0–L3 用来分配**特定场景中的动作**。一个文件可以同时承载多层动作。按“任务安全与真实状态 → 能找到、能操作、能返回 → 信息层级 → 视觉数值”的次序消解冲突。

### 3.1 L0 · 工作面与当前决策

| 原有组件 | 目标容器 | 可观察的交互 |
| :--- | :--- | :--- |
| [App.tsx](../../packages/web/src/client/App.tsx) | `AppShell` | 侧栏 + 对话为默认布局。标题起点保留侧栏打开入口，侧栏隐藏时仍能用鼠标恢复。窄窗保留对话与审阅切换。右栏是否打开按会话记忆，首次无变更时默认收起。弹层遵守实际打开顺序。 |
| [LeftSidebar.tsx](../../packages/web/src/client/components/layout/LeftSidebar.tsx) | `LeftSidebar` | 项目、会话、搜索及设置形成稳定导航。新建可发现。行操作在悬停、键盘聚焦或打开菜单时显示，触屏提供可点击的更多入口。标题和行尾预留空间，选中态与悬停态分开。待办入口迁移见 3.6。 |
| [PresenceMark.tsx](../../packages/web/src/client/components/ui/PresenceMark.tsx) | `PresenceMark`（双态） | 在会话树中**仅渲染 `attend`（待裁决阻塞单点）与 `run`（运行中微脉冲）**；`done` / `idle` 态返回 `null` 零像素留白，消灭满屏常驻灰点。 |
| [CenterStream.tsx](../../packages/web/src/client/components/layout/CenterStream.tsx) + [CenterEditorialStream.tsx](../../packages/web/src/client/components/stream/CenterEditorialStream.tsx) | `EditorialStream` + `TurnArticle` | 标题保留可辨的项目、会话和执行环境，危险操作前展示完整目标。正文、指令、摘要、审批与输入区共用对齐线。用字重、留白和身份区分发言，群聊始终保留说话人。路径与历史模型按需查看。标题处保留文件入口，有变更时显示同范围统计。 |
| [PlanApprovalCard.tsx](../../packages/web/src/client/components/stream/PlanApprovalCard.tsx) + [PlanProposalRejectedCard.tsx](../../packages/web/src/client/components/stream/PlanProposalRejectedCard.tsx) + `CenterEditorialStream` 内联 `.perm-surface` | 决策区域 | 共享排版，分开处理计划审批、路径重叠和权限。先显示请求方、目标、影响与作用范围，再给动作。保留脏树基线选择、调整、取消和明确的自动批准选项。权限可拒绝、仅本次或本会话，不预选扩大授权。路径重叠只发重新规划指令，过期提案转历史。每个决策最多一个强调按钮。 |
| [UnifiedComposer.tsx](../../packages/web/src/client/components/stream/UnifiedComposer.tsx) | `UnifiedComposer` + `ComposerShell` | 保留角色与模型、推理强度或群聊点名、运行操作、发送或停止四个位置。只读状态不占操作名额。支持 @、/ 补全、引擎故障恢复和排队提示。动作矩阵见 3.7。 |
| [EmptyThreadStarter.tsx](../../packages/web/src/client/components/stream/EmptyThreadStarter.tsx) + [FirstRunView.tsx](../../packages/web/src/client/components/firstrun/FirstRunView.tsx) + [TokenGate.tsx](../../packages/web/src/client/components/auth/TokenGate.tsx) | 零状态与鉴权 | 未鉴权显示 TokenGate，无工作区提供导入。空会话示例与输入区靠近，点击只填入可编辑草稿，已有草稿不得直接覆盖。 |

---

### 3.2 L1 · 在任务发生处展开

| 原有组件 | 目标容器 | 要保留的能力 | 展开与收起 |
| :--- | :--- | :--- | :--- |
| [TurnThinkingHeader.tsx](../../packages/web/src/client/components/stream/TurnThinkingHeader.tsx) + [TurnToolGroup.tsx](../../packages/web/src/client/components/stream/TurnToolGroup.tsx) + [DelegationList.tsx](../../packages/web/src/client/components/stream/DelegationList.tsx) + [SubtaskDetailDrawer.tsx](../../packages/web/src/client/components/stream/SubtaskDetailDrawer.tsx) | `ExecutionSpine` + 详情 | 保留产品已公开的过程记录、真实耗时、工具入参与按需完整输出、DAG 进度、单任务暂停、续跑、改派、日志及变更定位。 | 每轮一条摘要，展开定位具体任务与时间线。任务失败、等待审批和需要干预的原因留在正文。避免流式重排和重复计数。 |
| [ChangedFilesStrip.tsx](../../packages/web/src/client/components/stream/ChangedFilesStrip.tsx) + [PlanDeliveryCard.tsx](../../packages/web/src/client/components/stream/PlanDeliveryCard.tsx) | `DiffStatBadge` + 交付摘要 | 保留文件定位、待验收、冲突预检、请求解冲突、验证失败确认、合入与放弃。 | 区分本轮与全部改动。待验收时直接展示结论和审阅动作，避免滚字或延时。没有证据时显示加载中或不可用。 |
| [RightWorkbench.tsx](../../packages/web/src/client/components/layout/RightWorkbench.tsx) + [FileWorkbenchViewer.tsx](../../packages/web/src/client/components/workbench/FileWorkbenchViewer.tsx) + [DiffFileBlock.tsx](../../packages/web/src/client/components/diff/DiffFileBlock.tsx) + [UnifiedDiffTable.tsx](../../packages/web/src/client/components/diff/UnifiedDiffTable.tsx) + [SplitDiffGrid.tsx](../../packages/web/src/client/components/diff/SplitDiffGrid.tsx) + [ReviewFileBlock.tsx](../../packages/web/src/client/components/review/ReviewFileBlock.tsx) + [ReviewDiffLines.tsx](../../packages/web/src/client/components/review/ReviewDiffLines.tsx) + [ReviewDialogs.tsx](../../packages/web/src/client/components/review/ReviewDialogs.tsx) + [MergeReceiptDialog.tsx](../../packages/web/src/client/components/review/MergeReceiptDialog.tsx) + [DropDeliveryDialog.tsx](../../packages/web/src/client/components/review/DropDeliveryDialog.tsx) + Store 断线能力 `restoreWorktreeSnapshot` / `loadSubtaskDiff` / Hunk `revertDiff` | `RightWorkbench` + `DiffReviewPane` + `FileContentPane` | 保留统一与双栏对比、语法和行号、文件筛选、行内意见、逐块与批量决定、审阅回执、文件撤销与恢复、源码、Markdown、鉴权图片和本地编辑器。块回滚、快照恢复、子任务过滤按 3.8 接通。 | 统计打开对应 Diff，路径直达文件。最大化沿用同一上下文。工具栏宽度不足先收低频动作。合入、放弃与覆盖性恢复保留能完整审阅影响的确认界面。 |
| [FileExplorerSidebar.tsx](../../packages/web/src/client/components/workbench/FileExplorerSidebar.tsx) + [QuickFilePickerPopover.tsx](../../packages/web/src/client/components/workbench/QuickFilePickerPopover.tsx) | 按需折叠文件树抽屉 & 快速跳文件 `Popover` | 100% 保留变更文件树、工作区懒加载目录树、防抖搜索与虚拟工作区外部引用文件列表。 | **全分辨率默认收起**（废除 `≥1280px` 默认占第 4 栏挤压主对话流的设定），仅点击审阅台文件树开关或按快捷键时展开；**剥离文件树内全部钴蓝文件名染色与 `[•]` 边框方盒**，改用无框等宽单字符 `A / M / D` 标记状态；移除与审阅台顶栏重复的合入/丢弃按钮区。 |
| [RoomQueueBar.tsx](../../packages/web/src/client/components/room/RoomQueueBar.tsx) + [RoomRequirementCard.tsx](../../packages/web/src/client/components/room/RoomRequirementCard.tsx) + [RoomProductsPanel.tsx](../../packages/web/src/client/components/room/RoomProductsPanel.tsx) | `RoomRoutingSpine`（单行路由脉冲条）+ 按需交接单卡 | 100% 保留真实路由理由（`lastRealRouting`）、下一位发言者预测、`@点名` 预填、未回应/未决追踪、圆桌需求提炼（`createRoomCard`）与一键转交规划频道（`handoffRoomCard`）。 | 将 `.room-routing` + `RoomQueueBar` + `.room-pick` 三层顶部叠放横幅**合并为单行静音路由摘要条**，`@点名` 下沉至底部 `UnifiedComposer` 的 `PillSelect` / `@` 补全；`RoomRequirementCard` 仅在生成交接单后按需内联展示，`RoomProductsPanel` 归入按需展开的右侧工作台。 |

---

### 3.3 L2 · 设置与命令

| 原有组件 | 目标容器 | 入口与返回 |
| :--- | :--- | :--- |
| [CommandPalette.tsx](../../packages/web/src/client/components/ui/CommandPalette.tsx)（迁至业务容器层） | `WorkspaceCommandPalette` | 由业务容器组装 `CommandDialog`。搜索按钮和快捷键打开同一命令面板。待办、引擎与配额、角色、技能、记忆规则、工作区、建会话、群成员、文件、系统日志与主题均指向真实动作。角色按 ID 选择，文件按工作区与路径定位，禁用时显示原因。 |
| [SettingsView.tsx](../../packages/web/src/client/components/views/SettingsView.tsx) + [EnginesView.tsx](../../packages/web/src/client/components/settings/EnginesView.tsx) + [RosterView.tsx](../../packages/web/src/client/components/settings/RosterView.tsx) + [GeneralView.tsx](../../packages/web/src/client/components/settings/GeneralView.tsx) + [MemoryRulesView.tsx](../../packages/web/src/client/components/assets/MemoryRulesView.tsx) | `SettingsSurface` | 顶部切分类，下方最多一列角色导航和可滚的编辑区。引擎用列表展示连接、配额、并发及恢复动作。允许精确定位角色并保存 `skillIds`，保留现有配置、记忆与规则、工作区导入和通用设置。长表单末项和保存反馈必须可达。 |
| [RoomMembersModal.tsx](../../packages/web/src/client/components/modals/RoomMembersModal.tsx) | L2 群聊成员配置抽屉 / `Popover` | 从 `#center-header` 撤出平铺按钮，统一由群聊标题菜单或 `Cmd+K`（`管理群成员与回复策略`）唤起；剥离 `.modal-dialog` → `.check-row` → `.badge/.select` 的 3 层闭合边框与重复蓝点徽章。 |
| [WorkspaceImportDialog.tsx](../../packages/web/src/client/components/layout/WorkspaceImportDialog.tsx) | 工作区导入面板（`Cmd+K` / 项目树 `+` 唤醒） | 保留本地 Git / 普通目录探测、Tauri 原生选目录与自由空间创建；剥离厚重 `--float-shadow`，补齐 `Cmd+K` 一键唤起。 |
| [SystemLogDock.tsx](../../packages/web/src/client/components/stream/SystemLogDock.tsx) | L2 诊断日志抽屉（零顶栏常驻按钮） | 100% 保留内部事件分类过滤、关键词检索与复制剪贴板；**从 `#center-header` 撤出常驻 `系统日志` 按钮**，统一由 `Cmd+K`（`系统日志`）或异常恢复条上的按需链接唤醒，日志计数强制 `tabular-nums`。 |
| [SteerInline.tsx](../../packages/web/src/client/components/inbox/SteerInline.tsx) | L2 后台运行态快捷插话/停止行内控件 | 仅在跨会话后台运行列表或子任务详情抽屉中按需挂载，零主视口常驻占位。 |

---

### 3.4 基础 UI 原语层保留与无业务净化（其余 6 个 `components/ui/*.tsx`）

| 现有 `components/ui/` 文件（其余 6 个） | 净化契约 |
| :--- | :--- |
| [Button.tsx](../../packages/web/src/client/components/ui/Button.tsx) | 统一主次、危险和静默按钮。按下反馈可用明度变化。允许对独立图标微缩，减少动效模式取消位移动画。 |
| [Badge.tsx](../../packages/web/src/client/components/ui/Badge.tsx) | 删除 `adapterId` 蓝点逻辑与 `purple` 变体，退化为纯语义微标原语（仅限阻塞告警/状态语义，严禁用于静态驱动名或沙箱名装饰）。 |
| [Modal.tsx](../../packages/web/src/client/components/ui/Modal.tsx) & [Drawer.tsx](../../packages/web/src/client/components/ui/Drawer.tsx) | 浮层使用语义表面，保留焦点管理。模态用于导入、复杂决策及高风险写操作的确认。普通菜单和可撤销选择就地展示。 |
| [EmptyState.tsx](../../packages/web/src/client/components/ui/EmptyState.tsx) | 服务于 `Boundary` 零状态无框排版引导。 |
| [MarkdownView.tsx](../../packages/web/src/client/components/ui/MarkdownView.tsx) | 将业务耦合的 `AuthenticatedWorkspaceImage` 抽离为外部注入 `renderImage` 回调，回归纯渲染原语（保留流式未闭合代码块修补、GFM 表格与代码一键复制）。 |

---

### 3.5 L3 · 待移除的呈现与迁移条件

下表是候选清单。仅当同一范围、对象、结果和使用场景完全等价时才可合并。打开与关闭、发现与执行、不同输入方式、不同回合的入口分别验收。先让替代路径通过，再删除原路径。文件大小和重复次数用于调查，不能单独作为删除依据。

| 候选对象 | 重复线索 | 移除条件 |
| :--- | :---: | :--- |
| 1. [WorkTrace.tsx](../../packages/web/src/client/components/stream/WorkTrace.tsx)（`7.8 KB`）及 `.work-trace*` 样式 | 历史遗留 | 复核静态、动态、样式与测试引用。无消费者且过程摘要覆盖相关场景后，按本批范围清理。 |
| 2. [Topbar.tsx](../../packages/web/src/client/components/layout/Topbar.tsx)（`7.0 KB` / `44px` 全局顶栏） | 多处标题与开关 | 折叠后恢复、窄窗切换、设置返回、无变更打开文件、选定会话环境和切换工作区均可达后才移除重复栏。 |
| 3. [PlanChangesSummary.tsx](../../packages/web/src/client/components/workbench/PlanChangesSummary.tsx)（`7.0 KB`） | 计划状态重复 | 保留子任务导航和过滤，计划页可直达正确 Diff，再移除拦截层。相同查询在同一刷新周期内去重。 |
| 4. [FullReviewSurface.tsx](../../packages/web/src/client/components/review/FullReviewSurface.tsx)（`13.4 KB`）及全部蓝色 `全宽审阅` 按钮及相关子组件 | 平行审阅界面 | 通过 3.8 的计划与工作区双路径，迁移旧全宽快捷键、命令定位、收件箱和交付卡调用，再移除旧路由和无消费者的渲染器。 |
| 5. [InboxView.tsx](../../packages/web/src/client/components/inbox/InboxView.tsx)（`9.5 KB`）+ [InboxCardView.tsx](../../packages/web/src/client/components/inbox/InboxCardView.tsx)（`15.7 KB`）+ 左栏常驻 `收件箱` 导航项 | 待办与会话状态部分重合 | 以 3.6 为准。六类任务、后台运行及简报全部可达后可退出独立整页。仍承担独有操作的组件保留复用。 |
| 6. [LeftSidebar.tsx:632-671](../../packages/web/src/client/components/layout/LeftSidebar.tsx#L632-L671) 左栏内嵌 `.subagent-tree` 子任务树 | 重复进度 | 展开摘要能定位原子任务、控制运行并查看该任务变更后，才撤左侧子树。 |
| 7. [LeftSidebar.tsx:879-896](../../packages/web/src/client/components/layout/LeftSidebar.tsx#L879-L896) 左栏页脚 `● 4/4 引擎可用 / 1 运行中` 按钮 | 相邻入口 | 设置可达引擎页、运行列表可达任务、不可用时输入区能直接恢复后，合并相同动作。 |
| 8. [CenterEditorialStream.tsx:1491-1493](../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L1491-L1493) 顶栏蓝色 `<Badge variant="info">工作树</Badge>`、每条消息尾部的 `adapterId · model · effort` 标签（L1781, L1960, L2044）及 `RosterView` / 弹窗中的 `<Badge adapterId>` 蓝点胶囊 | 静态标签重复 | 移除重复装饰，保留可读的执行环境、历史详情、群聊身份、模型覆盖值和异常提示。单一图标不足以区分同名分支或不同工作树。 |
| 9. [CenterEditorialStream.tsx:1573-1595](../../packages/web/src/client/components/stream/CenterEditorialStream.tsx#L1573-L1595) `.stream-subbar`「N 个子任务执行中 · 查看变更」横幅 | 重复横幅 | 正文能展示真实状态，离开当前阅读位置时也能发现待处理项，变更入口可达后撤下。 |
| 10. [FileExplorerSidebar.tsx:650-673](../../packages/web/src/client/components/workbench/FileExplorerSidebar.tsx#L650-L673) 文件树内重复的「合入主分支 / 丢弃」按钮区 + 待核实的历史 CSS | 重复写操作 | 确认目标、作用范围和行为一致再合并。仅清理本批已验证无引用的样式，检查动态类、暗亮主题和窄窗。 |

### 3.6 待办如何从全局抵达具体任务

沿用 [六类事项注册表](../../packages/web/src/client/lib/inbox-kinds.ts) 与 `deriveInbox`，不另算角标。默认搜索面板顶部列出“待你处理 N”，有阻塞时在已有搜索入口旁显示可点击的文字与计数，侧栏收起时在现有标题导航处承接。展开后按工作区与会话标明对象。非阻塞事项归“稍后查看”，后台运行和返回简报按需进入。无待办时保留通往这些分组的鼠标路径。

| 事项 | 默认层级与落点 | 必须能完成 |
| --- | --- | --- |
| `permission` | 阻塞，当前审批或独立请求详情 | 查看请求内容与范围，拒绝、仅本次、本会话，已过期不可重复处理 |
| `plan` | 阻塞，计划审批 | 查看分工、选择允许的基线、批准、要求调整、确认取消 |
| `delivery` | 阻塞，交付审阅 | 查看验证、差异和待决块，进入带确认的合入或放弃 |
| `conflict` | 阻塞，冲突详情 | 定位冲突文件、请求 Agent 处理、复查或确认放弃 |
| `stalled` | 非阻塞，运行详情 | 查看最后输出，有可操作会话时插话或停止，可选稍后 |
| `escape` | 非阻塞，越界事实 | 显示已发生的改动和路径，查看子任务、确认知悉，不伪装成待授权 |

- 以 `card.id` 识别事项，按 `attentionCount` 计数。同一计划可同时有交付与冲突，同一会话可有多条权限请求。一次裁决只更新对应项，刷新后按真实结果重算。
- 按工作区 → 会话 → 计划或子任务 → 具体事项定位。缺少会话或目标已失效时在事项详情提供原可用动作、刷新或明确失效说明，严禁借用当前会话。跨区返回要恢复原草稿和阅读位置。
- 将 `Mod+1`、离开至少 30 分钟后首次有阻塞的落地规则、简报关闭、后台运行、刷新重试和首启承诺一起迁移。自动落地显示摘要，不抢正在编辑的焦点。保留原来的新建会话与群聊入口能力。

### 3.7 输入、执行和返回

`Mod` 在 Windows/Linux 为 Ctrl，在 macOS 为 Cmd。以下按 [现有输入处理](../../packages/web/src/client/components/stream/UnifiedComposer.tsx) 约束，界面文案应随平台变化。

| 条件 | 键盘 | 指针操作及真实结果 |
| --- | --- | --- |
| 输入法组字、候选词或补全中 | 先交给输入法。补全接管选择键和 Esc，事件只处理一次 | 点击候选写回原位置，保留其余草稿。禁止顺带发送 |
| 空闲 | Enter 或 Mod+Enter 发送，Shift+Enter 换行 | 主按钮发送。空白、不可用或提交中禁止重复提交，失败保留内容和引用 |
| 运行中 | Enter 排队，Mod+Enter 插话，Shift+Enter 换行 | 固定位置“停止”，相邻“运行操作”提供排队与插话。无草稿时禁用依赖文本的动作。引擎返回 `abort_resume` 时明确“已中止原回合并续跑” |
| 停止 | 提供可聚焦的停止按钮。Esc 不停止任务 | 有待发项时确认“停止并清空 N 条待发消息”，数量未知时提示可能清空。取消无副作用。失败保留状态并允许重试 |
| 提交中、断线、切换会话 | 不重复提交，不让全局快捷键穿过模态层 | 按会话和请求标识核对回执。成功只清除已提交版本的草稿，后续新输入不受影响。结果未知先刷新核对 |

**可直接用于排版检验的内容样例**（使用测试数据，生产文案取真实值）

```text
repo / main    拆分解析与渲染                            +32 −8 · 3 个文件
─────────────────────────────────────────────────────────────────────
你    拆分解析器，并补齐边界测试。

      解析器拆分 · 2/3 完成 · 1 项待验收                       展开 ›
      两个模块已拆开。空输入用例仍缺断言。

      需要你处理 · 补齐边界测试
      申请写入 tests/parser.test.ts，超出本次允许范围。
      拒绝                          仅允许本次      允许本会话
```

正文、执行摘要和审批内容共享起始线。先读结论，再读证据。短摘要省略无数据的段落。长摘要优先保留任务名、失败或等待原因。只在当前回合确有事件时展示过程。历史审批保留结果，失效动作禁用。群聊区分真实发言者、实际路由与下一位预测，保留点名、未决事项、提炼与交接。

**返回顺序**　局部补全与最上层弹层优先，之后按实际打开顺序退出最大化、审阅或设置。一次 Esc 只消费一层，焦点回原触发器，触发器消失时回到所属标题或列表。模态层限制焦点，普通侧栏允许回正文。输入法组合、已处理事件与可编辑区的局部快捷键优先。关闭有未保存更改的编辑区时保留草稿或提供确认。

### 3.8 审阅与写入边界

| 操作 | 数据与回执 | 不允许的行为 |
| --- | --- | --- |
| 计划审阅 | 计划 ID + 真实块键，沿用 `setHunkDecision` 和清除决定。保留批量接受、批量确认、文件意见、筛选和未决数 | 将“拒绝合入”调用为磁盘回滚，或把子任务过滤结果当作整个计划 |
| 工作区回滚与撤销 | `revertDiff` / `undoDiff` 带原作用域、文件和对应键。仅整文件操作使用 `__file__`。保留适用的 channel、plan、snapshot 标识及回滚时可用的 `expectedSha` | 缺失真实键、二进制、无可写目标或不支持的范围禁用块操作。遇到版本冲突刷新原范围，禁止自动重试覆盖 |
| 快照恢复 | 核对工作区、快照 ID、时间、目标和覆盖后果。选择可用 Popover，执行前明确确认。完成后刷新受影响的树、标签与差异 | 把任意一行改动或任意回合描述为可恢复快照 |
| 合入与放弃 | 保留 `MergeReceiptDialog`、`DropDeliveryDialog` 的影响清单。沿用冲突预检、验证失败确认、批量确认、不可合入原因和结果回执 | 通过强制选项绕过冲突，默认聚焦破坏动作，或在请求完成前显示成功 |

选择子任务使用 `selectedSubtaskId` 与 `loadSubtaskDiff`。请求按工作区、会话、计划、子任务、范围、快照与数据粒度区分。相同并发读可去重，统计和完整数据不可互换。快速从 A 切到 B 时，A 的迟到结果不能改写 B。把 `ensureSafeLoadWorkspaceDiff` 的兼容责任迁回显式数据适配层，验证旧数据、无文件、已清理、失败和重试后再去掉全局补丁。

## 四、施工顺序与验收

### 4.1 任务边界与三批放行

执行范围以当前任务卡为限。A 批负责设计定稿，B 批负责核心工作台，C 批负责审阅、设置与收尾。每个内部任务单独保存断点、改动与验收证据，通过检查后在同批继续。仅整批交接 Codex 独立审核并由用户决定放行。关键阻塞按[执行协议](execution/MASTER-PLAN.md)处理。共享原语缺口回归原责任任务，不跨层混改。保留现有工作树。

| 内部任务 | 允许的范围 | 完成前必须证明 |
| --- | --- | --- |
| Phase 0 已归档 | 源码只读，按需补截图与契约 | 记录实际基线版本、视口、数据来源和复现步骤。仅补缺口 |
| 1A 断点核查 | 只读现有实现并记录证据 | 源码、测试基线与 A4 复现已完成。实机余项分配至以下三批 |
| 1B-1 输入区修正 | ComposerShell、预览、输入区原语样式及相关测试 | 操作超额时主操作保留，其他操作可从更多菜单触发，键盘焦点可返回 |
| 1B-2 文字与焦点 | Token、相关原语样式、预览和测试 | 逐背景核对文字和焦点，保留明暗层级。不得改业务视图 |
| 1C 实机补验 | 只读代码，按[任务卡](ANTIGRAVITY-UI-STEPS.md)补实机证据 | 分开验证预览和主应用。剩余共享层问题独立返工，未通过不进入 2A |
| 2A-0 四屏预演 | 仅生成预演与证据，不改产品代码 | 完成 4.3 的四个画面与窄窗取舍，交付 A 批审核 |
| 2A-1 导航 | `App.tsx`、布局、导航 Hook、命令业务适配与对应视图状态 | 先接通搜索、待办分组、侧栏恢复、窄窗切换、设置返回和完整快捷键。旧待办详情、记忆与规则、子任务树保留到对应路径通过，再退出重复栏 |
| 2B 对话与待办 | `stream/`、`room/`、`inbox/`、输入解析、会话状态及相关导航接线 | 验证 3.6、3.7，保留后台操作和简报。按流事件解析、回合渲染、执行详情、审批、输入分别拆职责。通过逐项等价验证后退出独立收件箱。依赖 2C 的旧审阅入口暂由旧实现承接 |
| 2C-1 审阅 | `layout/RightWorkbench`、`workbench/`、`diff/`、`review/`、审阅相关 Store 与调用方 | 通过 3.8。同步迁移命令文件定位、交付、冲突及 `Mod+Shift+\`。确认没有消费者再移除平行渲染器。2B 与本批分别迁出鉴权图片业务依赖 |
| 2C-2 设置 | 设置、角色、群成员、记忆规则、工作区及对应命令 | 以角色 ID 打开非首个角色，绑定和解除 Skills，保存重载核实。检验引擎故障恢复、群成员、系统日志与 `Mod+4` 旧入口。此时才移除被替代的独立入口 |
| 3 独立验收 | 默认只读并记录证据，修正归属到对应批次 | 正常、异常、返回和窄窗均通过。遗漏焦点、确认或入口必须修复，不受“只减不增”约束。清理临时预览生产入口需归回独立原语批 |

业务批允许修改本批相关局部样式、接线、选择器和测试。沿用现有 Token 与原语，可使用语义 HTML 和业务布局。文件字节数只用于定位复杂职责。禁止借重构更改 daemon、共享协议或权限默认值。历史表中提到的新增 PR、整计划暂停恢复、工作区删除等若仅有 Store 方法，单列为能力缺口，先核实已有入口及授权范围，勿顺带扩大功能。

### 4.2 Step 1 复核与设计基准

以当前 `components/ui/` 导出类型和 `styles/tokens.css` 为接口依据。十个原语为 Surface、ComposerShell、ExecutionSpine、PillSelect、SegmentedTabs、ResizableSplit、DiffStatBadge、CommandDialog、Popover、EllipsisText。保留现有按钮、标识、对话框、抽屉、空态、状态点和 Markdown 渲染。识别 `CommandPalette`、`legacy-workspace-image` 等过渡依赖，迁移消费者后再清理。

1. **操作预算**　按可见且独立可操作的目标计数，输入域和只读文字不计，展开中的补全、错误恢复和临时菜单另验。业务层提供优先级与显式更多菜单，操作过多时报告契约错误并提供可达兜底。禁止 `slice` 静默丢弃或包进一个节点规避计数。超额测试要实际打开菜单并触发原 A4 对应动作，停止始终可用。检查长模型名、群聊、排队及窄窗。
2. **文字和层级**　以当前 15px 正文、14px 控件、13px 代码、17px 标题、880px 阅读宽度上限为起点。正文、说明、时间、代码注释、快捷键等可读小字对比目标至少 4.5∶1，必要控件边界和焦点至少 3∶1。逐背景、选中、hover、双主题测量，不能把弱文字当作装饰豁免。选中和失败不用颜色单独表达。
3. **形状**　优先用节奏与对齐分组。普通区域以最多两层可见闭合容器为目标，排除焦点轮廓、单边分隔和内容自身的表格网格。等距嵌套可用外圆角约等于内圆角加实际间距，按可见轮廓复核。输入外壳 12、内距 6、内控件 6 是基准。1px 分栏线扩大命中区，支持键盘调宽和重置，粗指针提供足够点击面积。
4. **反馈**　静默、意图、按下、进行中和边界是检查维度，按组件职责选用。异步流程另测空、加载、成功、失败、重试、取消、过期及断线。可逆本地切换即时反馈。写操作立即显示等待并防重复，收到回执才确认结果。常规过渡 120–150ms，键入、拖动与减少动效可即时响应。不得为达标强加缩放或动画。
5. **流式稳定性**　使用 `tabular-nums` 并预留位数。相同窗口与草稿下，首字、发送转停止和秒表跨位时，固定按钮宽度与底栏高度变化目标 0 CSS px。另测 9→10、59s→1m、长输出、代码块补全和错误提示。正文允许增高，贴底时跟随，上滚后保持当前可见消息与偏移，不逐字朗读流式更新。

### 4.3 四个画面要做出的取舍

在 2A 改动导航前，先用已有原语和脱敏数据给出以下画面的同尺寸布局草图。保留长中文和失败状态。草图用来发现冲突，验收仍看主应用。以下尺寸是起点，按实测字宽和缩放调整。

| 画面 | 第一眼应该看见什么 | 排版及空间不足时的处理 |
| --- | --- | --- |
| 空会话 | 当前项目和可以立即编辑的输入区 | 首屏只有一行上下文。把“概览这个仓库”“定位一个缺陷”放在输入区上方，使用两行轻文本按钮。输入区与首轮消息共用同一宽度和底部位置，发送后示例退出，不搬动输入框。无项目时优先展示导入动作 |
| 运行与阻塞 | 当前任务的具体进展，或必须处理的请求 | 同一回合内以 8–12px 分隔过程和结果，回合间从 24px 起。任务名称靠左，统计靠右。需要处理时，把关注点从脉冲移到请求方、动作、目标与后果，避免等待提示和审批卡同时闪动。失败例用“解析测试失败 · 查看日志”，避免只写“异常” |
| 审阅 | 目标范围、文件名和首个变更块 | 1440px 窗口可从左栏 260px、对话约 560px、审阅约 620px 起排，分隔线计入列宽。对话预留左右内距。文件树按需覆盖或替换列表区。空间不足先收文件树、再允许收左栏，仍不足就单面板切换。文件名、范围和返回优先，双栏代码放不下时提供统一视图或最大化。避免压缩到看不清执行对象 |
| 角色与引擎 | 正在编辑的角色、绑定的引擎及保存结果 | 分类位于顶行，角色列表和编辑区组成主从布局。选中行用背景与字重，故障行给出文字原因。窄窗切到编辑详情后可回原列表位置。保存反馈靠近所改字段，底部信任选项可滚动聚焦 |

截图评审时先遮掉颜色，检查能否分辨用户、执行者、等待操作、失败和完成。再只用指针从空态走到首次审阅并返回。若必须知道快捷键、猜测圆点含义或重复打开抽屉才能确定下一步，优先修正信息位置和文案。

### 4.4 验收记录

| 场景 | 最短验收路径 | 失败条件举例 |
| --- | --- | --- |
| 初次使用与空会话 | 鉴权 → 导入测试目录 → 建会话 → 示例写入草稿 → 中文补全 → 发送 | 示例直接发出、误触两次、找不到实际目标 |
| 多任务与审批 | 两个并行任务 → 查看失败详情 → 处理另一会话权限 → 返回原位置 | 提示互相矛盾、无会话请求丢失、已处理请求仍可点击 |
| 运行与群聊 | 排队 → 插话 → 取消停止 → 切换会话 → 点名 → 交接 | 草稿串会话、队列被误清、预测当事实 |
| 变更与审阅 | 标题统计 → 指定文件 → 子任务过滤 → 最大化 → 返回 → 在隔离仓库测试块回滚及撤销 | 范围错、整文件被改、409 后覆盖、返回丢草稿 |
| 交付与异常 | 模拟失败验证、冲突、批量接受、放弃取消、快照恢复失败 | 未经确认即写入、失败显示成功或无法恢复 |
| 配置与导航 | 搜索角色 → 修改并重载 → 引擎不可用 → 进入设置 → 返回 | 总打开第一人、末项不可达、焦点落到隐藏区域 |

- **验证范围**　每批覆盖所改路径。最终用同一组脱敏数据在 1440×900 明暗主题复拍空态、执行与阻塞、可见代码的 Diff、设置表单。另测 1280×720、1024/1023px 临界宽度与 200% 缩放，窄窗切单主面板，代码区独立横滚。背景请求可用模拟，需注明。禁止在用户仓库执行真实合并、丢弃或恢复。
- **输入方式**　用鼠标、纯键盘与无悬停环境走通。检查 `Mod+K`、`Mod+B`、`Mod+\`、`Mod+Shift+\`、`Mod+N`、`Mod+1…4`、Tab、Shift+Tab、方向键、Enter、Esc 和中文组字。浏览器或系统保留快捷键须记录环境并提供可点击入口。长路径可通过聚焦或点击获得全称。
- **自动化**　从仓库根执行 `pnpm --filter @agent-delegate/web run typecheck` 与 `pnpm --filter @agent-delegate/web test`。先记录原有失败，补行为测试再迁移过时选择器。重点回归 `step1-primitives`、`inbox-model`、`left-center`、`m2-stream-settings`、`m3-diff-worktree`、`review-bench`。不能以静态匹配替代真实点击、请求参数与返回结果。
- **视觉指标**　扫描本批新增样式值，复核别名、主题映射和合理例外。非语义色占比 3% 仅作排查线索。报告像素比例须提供原图、像素阈值、分母、遮罩与脚本，剔除代码、图片、告警与 Diff 后同口径比较。DOM 矩形面积只标为估算。删除 CSS 前检查动态类和响应式分支。
- **放行记录**　逐项记录“基线 → 新入口 → 调用参数 → 成功/失败与返回 → 证据路径 → 通过/失败/未测”。原操作不可达、目标错误、误授权、丢稿、回滚扩大范围或焦点困死均阻止放行。预览截图和历史测试数量不能替代本批验证。

## 五、历史裁决与 Step 1 交付记录

以下为旧版记录。裁决的产品目标保留，执行顺序、替代路径和安全条件按第三、四节执行。中断后已重跑 Web 类型检查和测试，未重跑历史浏览器探针。新版结果单独见[断点报告](evidence/step1-review/REPORT.md)。

### 5.1 Phase 0 已确认的三项方向

1. 收起独立收件箱，保留会话树阻塞提示和命令面板置顶。补充条件见 3.6，六类事项全部可达后再去除旧视图。
2. 接通真实块键回滚、工作树快照恢复、子任务过滤和角色 Skills 绑定。按 3.8 与 4.1 实施，保留高风险操作的确认。
3. 同步迁移旧 DOM 和 Token 断言，保持原行为覆盖，增加真实操作与失败路径测试。

### 5.2 Step 1 交付清单与实机双主题光学探针证据

- **白名单边界核验**：当时记录的范围包括 `styles/tokens.css`、新增 `styles/primitives.css`、净化并扩充 `components/ui/*`（新增 `Surface`、`ComposerShell`、`ExecutionSpine`、`PillSelect`、`SegmentedTabs`、`ResizableSplit`、`DiffStatBadge`、`CommandDialog`、`Popover`、`EllipsisText` 及独立预览页 `KitchenSinkPreview`）、在 `main.tsx` 通过 `?ui-preview=1` 旁路挂载预览页，并同步更新 Token 宪法静态断言与新增 `step1-primitives.test.tsx`（全套 **65 Suites / 243 Tests 100% 通过**）。`layout/`、`stream/`、`workbench/`、`diff/`、`review/`、`inbox/`、`room/`、`assets/`、`settings/`、`modals/`、`views/` 下全部业务组件 **0 修改**。
- **实机取证归档目录**：[docs/design/evidence/step1-primitives/](evidence/step1-primitives/)
  - 暗色首屏与底部截面：[01-kitchen-sink-dark.png](evidence/step1-primitives/01-kitchen-sink-dark.png)、[06-markdown-and-split-dark.png](evidence/step1-primitives/06-markdown-and-split-dark.png)
  - 亮色首屏与底部截面：[02-kitchen-sink-light.png](evidence/step1-primitives/02-kitchen-sink-light.png)、[07-markdown-and-split-light.png](evidence/step1-primitives/07-markdown-and-split-light.png)
  - 局部浮层与命令面板截面：[03a-pill-select-open-dark.png](evidence/step1-primitives/03a-pill-select-open-dark.png)、[03b-popover-open-dark.png](evidence/step1-primitives/03b-popover-open-dark.png)、[04-command-dialog-dark.png](evidence/step1-primitives/04-command-dialog-dark.png)、[05-command-dialog-light.png](evidence/step1-primitives/05-command-dialog-light.png)
  - 自动化 DOM 光学探针报告：[optical-probe-step1.json](evidence/step1-primitives/optical-probe-step1.json)（10 组明暗与浮层状态实测：`maxClosedBorderDepth === 2`、`nonSemanticColorPct === 0% (< 3%)`、`ComposerShell` `12px = 6px + 6px` 且 `boxShadow: none`、`SegmentedTabs` `8px = 2px + 6px`、`PillSelect`/`Popover`/`CommandDialog`/`MarkdownView(.md-code-card)` `10px = 4px + 6px`、`Modal` `12px = 6px + 6px`、`CommandDialog` 内 `.kbd` 闭合框 `0` 个、`EllipsisText` 动态双段中间路径省略文件名尾部 100% 完整可见、`Streaming` `发送 -> 停止` 切换按钮宽度与底栏高度位移 `0px`、全部计数器/秒表/微标 `tabular-nums` 生效、主业务应用 `/` 实机挂载与命令面板向后兼容零报错）。
