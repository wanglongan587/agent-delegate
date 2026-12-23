# Agent Delegate · 原有功能与新版（Presence v6）功能映射清单

> 对应重构任务 §10、§14 #3。本清单系统核对正式产品中所有既有业务能力在新版前端中的入口、组件位置与安全边界，特别标记了「v6 静态原型未完整展示、但正式产品已具备并完整保留」的能力。

## 1. 全局导航、认证与系统级能力

| 原有功能 | 新版入口 | 核心组件 / 状态 | 原型是否覆盖 | 备注与安全边界 |
| --- | --- | --- | --- | --- |
| Daemon Token 认证门禁 | 启动未鉴权时自动拦截 / URL `#token=` 引导 | `auth/TokenGate.tsx`、`App.tsx` | 未覆盖（生产独有） | 保留 `sessionStorage` 与 hash 引导及失败重试 |
| 首次启动引导 | 无工作区时自动进入 | `firstrun/FirstRunView.tsx` | 部分覆盖 | 零配置导入本地项目/目录并检测 4 个本地引擎就绪状态 |
| 左侧四表面导航 | 左栏顶部分类：收件箱 / 线程 / 圆桌 / 记忆与规则 | `layout/LeftSidebar.tsx` | 已覆盖 | 快捷键 `⌘/Ctrl+1/2/3/4`，保持待处理数字仅统计阻塞项 |
| 搜索与命令面板 | 左栏 `#btn-sidebar-search` 或 `Ctrl/⌘K` | `command/WorkspaceCommandPalette.tsx` | 已覆盖 | 统一检索待办、线程、文件、工作区与动作；保留中文 IME 护栏 |
| 左栏顶部待处理/运行胶囊 | 左栏 `#btn-sidebar-attend` / `#btn-sidebar-activity` | `layout/LeftSidebar.tsx`、`inbox/TodoDrawer.tsx` | 生产增强 | 点击直达阻塞待办或 `TodoDrawer`；收起按钮移至 `.v6-brand` 防截断 |
| 工作区导入与树管理 | 左栏「工作区 + 导入」及各工作区菜单 | `layout/LeftSidebar.tsx`、`layout/WorkspaceImportDialog.tsx` | 已覆盖 | 保留本地工作区 / Git 仓库、新建本地对话、新建工作树对话、新建圆桌、置顶/重命名/删除确认 |
| 引擎就绪状态入口 | 左栏底栏「设置 + 4/4 引擎可用」 | `layout/LeftSidebar.tsx` | 已覆盖 | 点击进入设置·引擎诊断，不再重复堆砌裸指标行 |
| 离开简报条 | 返回页面且离开期间有新增待办时出现 | `inbox/AwayLandingBanner.tsx`、`inbox/InboxView.tsx` | 已覆盖 | 仅统计真实会话阻塞与新增事项，支持「知道了」关闭 |
| WebSocket 断连/离线恢复条 | 顶层断连或浏览器 offline 时出现 | `App.tsx` (`[data-testid="connection-status-banner"]`) | 生产增强 | 从 `LIVE` 断开或 `navigator.onLine === false` 时平滑提示并提供立即重连 |
| 未保存改动保护弹窗 | 存在脏表单时切换视图拦截 | `modals/UnsavedChangesDialog.tsx` | 未覆盖（生产独有） | 通过 `requestGuardedAction` 防止丢失设置/记忆草稿 |
| 明暗主题切换 | 收件箱顶栏快捷切换 + 设置·通用三态（跟随系统/浅色/深色） | `inbox/InboxView.tsx`、`settings/GeneralView.tsx` | 已覆盖 | 无刷新响应系统主题及多标签页同步 |

---

## 2. 收件箱（方案 A 双栏队列）

| 原有功能 | 新版入口 | 核心组件 / 状态 | 原型是否覆盖 | 备注与安全边界 |
| --- | --- | --- | --- | --- |
| 三分类视图（需要你 / 稍后查看 / 已处理） | 收件箱顶部分类 Tab | `inbox/InboxView.tsx`、`stores/inbox-store.ts` | 已覆盖 | 仅真正阻塞项计入待处理数量 |
| 排序切换（优先级 / 最新优先） | 收件箱分类栏右侧 `desk-sort` | `inbox/InboxView.tsx` | 已覆盖 | 切换优先级 / 时间倒序，不改变已处理历史 |
| 键盘队列导航 | `↑` / `↓` 切换待办事项 | `inbox/InboxView.tsx` | 已覆盖 | 在输入框/弹窗打开或中文 IME 组合期间自动静默 |
| 权限请求审批 | 队列选中权限卡 → 右栏决策卡 | `inbox/InboxDecisionPanel.tsx`、`inbox/InboxConfirmDialog.tsx` | 已覆盖 | 高亮展示命令、复制命令（仅复制不执行）、目标路径、允许路径、路径越界检查；主按钮「仅允许本次」，「本会话允许…」走原生 `<dialog>` 二次确认并说明不扩大子任务允许路径；支持过期/重复操作 409/410 报错提示 |
| 计划审批与修订 | 队列选中计划卡 → 右栏决策卡 | `inbox/InboxDecisionPanel.tsx` | 已覆盖 | 展示分工、允许路径与验证命令；支持「批准执行」「要求调整」（回填原线程输入框）「取消计划…」二次确认；支持 `DIRTY_WORKING_TREE` 脏工作树基线选择（纯净 HEAD / 继承未提交改动快照） |
| 交付验收入口 | 队列选中交付卡 → 「全宽审阅」 | `inbox/InboxDecisionPanel.tsx` | 已覆盖 | 展示改动统计、子任务通过/失败数、冲突提示与叫你次数；钴蓝「全宽审阅」直达完整审阅门禁 |
| 合并冲突处理 | 队列选中冲突卡 → 委派解决 / 查看改动 / 放弃交付 | `inbox/InboxDecisionPanel.tsx` | 已覆盖 | 展示集成工作树分支、main 领先提交数与冲突文件列表；严禁绕过审阅自动合入 |
| 长时间无进展提醒 | 「稍后查看」队列 → 插话 / 停止 / 知道了 | `inbox/InboxDecisionPanel.tsx`、`inbox/SteerInline.tsx` | 已覆盖 | 支持内联插话与带排队感知的停止确认 |
| 越界已放行提醒 | 「稍后查看」队列 → 查看线程 / 知道了 | `inbox/InboxDecisionPanel.tsx` | 部分覆盖 | 如实标注引擎不支持运行期挂起的事实，列出越界文件路径 |
| 底部「正在运行」智能体条 | 收件箱底部可折叠单行条 | `inbox/InboxRunningStrip.tsx` | 已覆盖 | 显示真实运行中 Agent、当前动作、所属线程直达、运行耗时、插话与停止（带待发队列清空提示） |
| 处理后自动定位下一项 | 完成权限/计划/冲突/忽略操作后自动切换 | `inbox/InboxView.tsx` (`advanceSelectionAfter`) | 已覆盖 | 同步更新侧栏计数与「已处理」记录 |
| 侧栏快捷待办抽屉 | 点击侧栏 `#btn-sidebar-activity` 或 `⌘/Ctrl+1` | `inbox/TodoDrawer.tsx` | 生产保留 | 便于在不离开当前线程时快速查看后台运行与待办 |
| 不完整扫描 / 失败空态诚实契约 | 收件箱队列为空且存在扫描上限截断、过期快照或请求失败 | `inbox/InboxQueueList.tsx`、`inbox/InboxRunningStrip.tsx`、`stores/inbox-store.ts` | 生产增强 | 仅完整扫描无阻塞后才显示「需要你的事都处理完了」；扫描不完整时显示「已扫描范围内无待处理」，计数徽标附 `?` 与说明，紧邻结论提供原因及「继续加载更早历史」/「重新扫描」；失败时显示「暂时无法确认待处理事项」与「重试」 |

---

## 3. Agent 输出、对话流与任务执行

| 原有功能 | 新版入口 | 核心组件 / 状态 | 原型是否覆盖 | 备注与安全边界 |
| --- | --- | --- | --- | --- |
| Codex 舒适排版与 Markdown 渲染 | 线程主内容区（`810px` / `15.5px` / `1.78`） | `stream/CenterEditorialStream.tsx`、`ui/MarkdownView.tsx` | 已覆盖 | 安全 Markdown 渲染（不信任原始 HTML）、多级标题、嵌套列表、语法高亮代码块+复制、Codex 无竖线横向可滚动表格、工作区文件路径链接与本地图片渲染 |
| 紧凑单行回合头与合一过程抽屉 | 每条 Agent 回复顶部 `.v6-agent-turn-head` | `stream/CenterEditorialStream.tsx`、`stream/TurnToolGroup.tsx`、`stream/TurnThinkingHeader.tsx` | 已覆盖 | 单一触发器合一展示思考过程与工具列表（不拆双按钮）；按读取→编辑→搜索→命令→网页→工具固定顺序量化；Daemon 与前端提取 `pattern`/`query`/`glob`/`regex` 等检索词（脱敏），缺失参数显式标记「参数不可用」；所有工具行独立展开查看参数/输出/复制（含 410 `OUTPUT_EVICTED` 降级）；成功 Shell 默认折叠为单行三列（仅运行中/失败展开）；工具列表限高滚动且 >12 项提供分类/失败筛选 |
| 实时流式输出与插话分段 | 运行中线程自动展示实时脊柱与流式块 | `stream/LiveTurnExecutionSpine.tsx`、`stream/CenterEditorialStream.tsx` | 已覆盖 | 使用 `.v6-fold` 平滑折叠，展开内含自动贴底思考流与实时 `TurnToolGroup` 行；支持运行中插话分段、落库中（`settling`）状态与落库失败保留可复制输出 |
| 历史阅读滚动保护与回到最新 | 上滚查看历史时保持位置，不强制拉回底部；出现单一「回到最新」入口 | `stream/CenterEditorialStream.tsx` | 部分覆盖（原型无此控件，任务书要求） | 仅在用户主动回到底部、点击「回到最新」或发送消息时恢复跟随 |
| 计划底栏（PlanDock） | 有活动计划的线程底部（输入框上方） | `stream/PlanDock.tsx` | 已覆盖 | 默认单行折叠展示标题、完成/失败计数与「全宽审阅」；展开可点击任意子任务打开 `SubtaskDetailDrawer` |
| 子任务详情与实时日志抽屉 | 点击 PlanDock / DelegationList 子任务项 | `stream/SubtaskDetailDrawer.tsx` | 生产保留 | 展示子任务日志、验证输出、暂停/继续/重试/改派成员等完整操控 |
| 流内计划审批 / 拒绝 / 交付卡 | 线程消息流内对应计划节点 | `stream/PlanApprovalCard.tsx`、`stream/PlanProposalRejectedCard.tsx`、`stream/PlanDeliveryCard.tsx` | 已覆盖 | 保留自动批准开关、`DIRTY_WORKING_TREE` 基线恢复、修改建议回填与验证状态 |
| 改动文件条（ChangedFilesStrip） | Agent 回复下方关联改动文件 | `stream/ChangedFilesStrip.tsx` | 生产保留 | 位于折叠工具组外，点击高亮并定位右侧证据台对应文件 Diff |
| 失败诊断卡 | 执行失败 / 限流 / 认证异常回合 | `stream/CenterEditorialStream.tsx` (`FailureDiagnosticCard`) | 未覆盖（生产独有） | 分类诊断原因并保留原始错误折叠与重试引导 |
| 统一输入框（UnifiedComposer） | 线程与圆桌底部（810px 对齐） | `stream/UnifiedComposer.tsx`、`ui/ComposerShell.tsx` | 已覆盖 | 自适应高度、上下文触发器（实时 HEAD 分支 vs 默认分支明确区分）、附件与更多入口常驻 `opacity: 0.75`、空输入禁用发送钮呈灰态；角色/引擎/模型弹窗支持 `↑/↓/Home/End`/`Esc` 归还焦点、选中态 `aria-checked`、不可用引擎标示及「仅对当前会话生效并自动保存」说明；支持图片上传、草稿持久化、发送/停止/排队/插话与中文 IME 保护 |
| 消息复制与悬停桥接 | 用户与 Agent 消息底部 `.turn-hover-toolbar` | `stream/CenterEditorialStream.tsx` | 生产增强 | 支持 `::before` 8px 防断触桥接、键盘 Tab `:focus-within` 可达、`navigator.clipboard` + `execCommand` 兜底、`已复制`/`复制失败` `aria-live` 反馈及 1800ms 自动复位；含图片附件用户消息图文分离并支持灯箱放大 |
| 实时 Git HEAD 新鲜度 | 左侧栏工作区、收件箱顶栏、阶段顶栏、输入框与上下文弹层 | `services/workspace-service.ts`、`lib/vocab.ts`、`stores/app-store.ts`、`App.tsx` | 生产增强 | Daemon 实时探测 `gitHeadState`（`branch`/`detached`/`unborn`/`not_git`/`error`）、`currentBranch` 与 `gitHeadSha`，与创建期 `defaultBranch` 明确区分；在初次加载、窗口 `focus`、`visibilitychange`、回合结束与 Diff 刷新时更新；游离 HEAD、非 Git、读取失败均诚实标示，不回退过期分支名 |
| 系统日志底栏 | 流内内部回执入口或系统日志开关 | `stream/SystemLogDock.tsx` | 未覆盖（生产独有） | 隔离守护进程内部事件与 MCP 回执，不污染正文阅读 |
| 空线程引导 | 新建空白线程画布 | `stream/EmptyThreadStarter.tsx` | 已覆盖 | 保留 2 个高频任务示例按钮，常显「点击示例仅填入下方输入框，不会自动发送」（含已有草稿不覆盖提示），覆盖键盘与触屏场景 |
| 返回收件箱面包屑 | 从收件箱跳转至线程后顶栏出现 | `layout/StageHeader.tsx`、`stores/ui-actions.ts` | 已覆盖 | 一键返回原收件箱上下文 |

---

## 4. 证据台与全宽代码审阅

| 原有功能 | 新版入口 | 核心组件 / 状态 | 原型是否覆盖 | 备注与安全边界 |
| --- | --- | --- | --- | --- |
| 证据台（计划 / 变更 / 文件 / 终端 / 产物） | 线程顶栏「证据台」切换；宽屏 (`≥1660px`) 待验收线程自动展开 | `layout/RightWorkbench.tsx`、`workbench/EvidenceTabsBody.tsx`、`workbench/FileExplorerSidebar.tsx`、`workbench/FileWorkbenchViewer.tsx` | 已覆盖 | 严格绑定当前 `workspaceId`/`channelId`/`planId`/`subtaskId` 作用域；「终端」按来源展示（实时运行/计划验证/对话终端），解析 `[exit N]`，无退出码时明示「已结束（退出码未采集）」（不把「已执行」等同成功），支持折叠、限高与复制；「产物」空态说明来源与生成条件；「文件」明确多标签、预览/源代码/变更对比与外部打开边界 |
| 工作区级内联变更与还原边界 | 非计划作用域（`working_tree` / `last_turn` / `role:*`）下侧栏变更视图 | `workbench/FileWorkbenchViewer.tsx`、`layout/RightWorkbench.tsx` | 生产增强 | 明确展示来源提示条（工作区全部未提交更改不一定由本对话产生）与独立「全宽查看」入口（区别于外部编辑器「打开」菜单）；点击「还原」/「还原此块」必须经确认弹窗（注明直接修改磁盘且不同于计划审阅「拒绝」），成功后提供「撤销还原」并处理 `409 REVERT_CONFLICT` 自动刷新 |
| 独立全宽代码审阅视图 | PlanDock / 交付卡 / 证据台「全宽审阅」 | `layout/RightWorkbench.tsx`、`diff/DiffFileBlock.tsx`、`diff/UnifiedDiffTable.tsx`、`diff/SplitDiffGrid.tsx` | 已覆盖 | 状态机：未审 ↔ 已接受 / 已拒绝（再次点击同状态回退未审），跨文件与筛选保留全计划进度计数；「接受全部未审改动」仅在「计划总计」且无筛选词时可用（禁用给出明确原因）；文件级评论绑定当前文件并作为下一轮 steer 输入；代码行永不折行；合入门禁校验冲突、验证失败确认、批量接受确认、无有效改动与截断状态 |
| 弹层后开先关与 Esc 优先级 | 变更/文件「打开」「视图模式」、侧栏与页头菜单 | `ui/Popover.tsx`、`hooks/useStudioNavigation.ts`、`FileWorkbenchViewer.tsx`、`LeftSidebar.tsx`、`CenterEditorialStream.tsx` | 生产增强 | 全部菜单接入 `registerOverlayLayer`（LIFO）：首次 `Esc` 仅关闭最上层弹层并归还焦点至触发按钮，保留证据台；再次 `Esc` 才收起证据台；外点关闭、父面板关闭/切频道自动复位，支持 `↑/↓/Home/End` 键盘导航 |
| 安全合入、放弃交付与回执 | 全宽审阅底栏操作触发 | `review/ReviewDialogs.tsx`、`review/MergeReceiptDialog.tsx`、`review/DropDeliveryDialog.tsx`、`lib/merge-gate.ts` | 已覆盖 | 严格遵守后端合入条件与 `expectedSha` / `409 REVERT_CONFLICT` 校验；展示最终处理回执 |

---

## 5. 圆桌讨论

| 原有功能 | 新版入口 | 核心组件 / 状态 | 原型是否覆盖 | 备注与安全边界 |
| --- | --- | --- | --- | --- |
| 多 Agent 讨论流 | 左栏「圆桌」或各工作区圆桌线程 | `stream/CenterEditorialStream.tsx` (`data-channel-type="group"`) | 已覆盖 | 810px 舒适阅读排版，字母徽标 + 名称区分参与者，无聊天气泡卡片堆砌 |
| 路由与下一位发言者说明 | 圆桌顶部单行路由条 | `room/RoomRoutingSpine.tsx` | 已覆盖 | 宽屏单行展示「下一位 + 选择理由 + 预测标记 + 点名」；预测如实标注为预测，不伪造排队（`RoomQueueBar.tsx` 已删除，无引用） |
| 未回应问题追踪 | 发言下方 `.room-unanswered` 标记 | `stream/CenterEditorialStream.tsx`、`lib/room-model.ts` | 已覆盖 | 自动标出尚未得到回应的质疑点 |
| 成员管理与默认回复策略 | 圆桌顶栏成员入口 | `modals/RoomMembersModal.tsx` | 生产保留 | 管理成员列表、角色分工与自动/指定回复策略 |
| 共识提炼、需求卡与转交规划 | 圆桌产物面板与流内需求卡 | `room/RoomProductsPanel.tsx`、`room/RoomRequirementCard.tsx` | 已覆盖 | 生成结构化需求卡（目标/共识/排除范围/未决问题/关联路径），转交规划时创建独立新规划线程并保留来源链接 |

---

## 6. 记忆与规则、设置及运维管理

| 原有功能 | 新版入口 | 核心组件 / 状态 | 原型是否覆盖 | 备注与安全边界 |
| --- | --- | --- | --- | --- |
| 记忆与规则管理 | 左栏「记忆与规则」(`#sidebar-assets`) | `assets/MemoryRulesView.tsx` | 已覆盖 | 工作区共享记忆、关联仓库文档（如 `AGENTS.md`）与各角色备忘编辑、脏状态保护与保存 |
| 通用设置（主题与偏好） | 左栏底栏「设置」→ 通用 | `views/SettingsView.tsx`、`settings/GeneralView.tsx` | 已覆盖 | 明/暗/跟随系统主题切换与全局偏好 |
| 引擎管理与诊断 | 左栏底栏「设置 / 引擎状态」→ 引擎（隐藏应用侧栏，已与原型同步） | `settings/EnginesView.tsx`、`views/SettingsView.tsx` | 已覆盖 | Claude Code / Codex / OpenCode / Pi 安装与鉴权诊断、模型探测、能力矩阵；保留生产能力（刷新、重新扫描、本地桌面应用区）；顶栏提供搜索（`Ctrl+K`）与 `Esc 返回` 原视图 |
| 角色名册与权限/信任配置 | 设置 → 角色与权限 | `settings/RosterView.tsx` | 已覆盖 | 创建/编辑/启停角色、绑定引擎/模型/推理强度、配置默认信任边界、技能与 MCP 引用 |

---

## 7. 如实展示的能力边界（不模拟、不伪造）

| 原型/任务书里的能力 | 产品现状 | 处理方式 |
| --- | --- | --- |
| 「计划需修订」收件箱卡（批准修订 / 看修订 diff / 中止计划） | 后端**没有**计划级修订状态：`ExecutionPlan.status` 只有 `draft / awaiting_approval / running / paused / ready_to_merge / merged / failed / cancelled`，也没有 revise 接口；`propose_plan` 只能覆盖未开始的待批准计划 | 不实现假卡片；现有「要求调整」回填线程输入框，由规划者重新提案（真实流程）。已在 `lib/inbox-kinds.ts` 注释说明 |
| 圆桌「反驳 / 立场」语义 | 只有角色级 `defaultStance`（正方/反方/中立）来自真实后端契约；逐条发言的反驳关系没有后端概念 | 仅在有真实立场数据时上屏；不伪造反驳链 |
| 记忆与规则的「新增 / 停用 / 删除」 | 没有规则实体契约 | 不画按钮；页面只展示真实记忆/备忘/仓库文档 |
| 滚动渐隐遮罩 | 07-FINAL-DESIGN 明令禁止渐变（lint 强制） | 故意不实现 |
| 原型里的布局切换器、演示场景按钮、模拟控制台、固定数据 | 不属于产品 | 一律不实现（生产代码中无原型数据引用） |
| 合入、冲突处理、拒绝改动 | 真实后端能力 | 全部走真实接口与门禁，不模拟成功 |
