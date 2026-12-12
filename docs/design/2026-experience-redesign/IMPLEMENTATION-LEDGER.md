# 功能台账（IMPLEMENTATION-LEDGER）

> 依据：`07-FINAL-DESIGN.md` §8.1（10 项保留）+ §8.4（A1–A18）+ §8.2（21 项移除）。
> 规则：保留项每项标注 代码位置 → 新落点 → 覆盖测试 → 验收证据；任何一项标红，里程碑不得宣称完成。
> 状态图例：✅ 已核销（本里程碑验证）｜🔒 未触碰（后续里程碑核销，本里程碑确认无回归）｜🔧 本里程碑改动｜⏸ 属后续里程碑的移除/降级项（M0 不动）
> 基线：`feat/m0-hemostasis` 分支，基线提交 `43f99be`（含会话前遗留未提交改动，原样保留）。

## 一、保留项（28 项）

### §8.1 的 10 项

| # | 保留项 | 代码位置 | M0 状态 | 覆盖测试 / 证据 |
| :-- | :-- | :-- | :-- | :-- |
| K1 | Codex-calm 排版纪律（15px/1.7、零 emoji、lucide、发丝线、无紫渐变） | tokens.css / workbench.css | 🔒 未触碰；M0 新增 CSS 全部 ≥13px、lucide、无渐变 | codex-ui-redesign.test.tsx「6 Red Lines」✅；m3-diff-worktree.test.tsx 红线断言 ✅ |
| K2 | 文件引用 `‹/› parser.ts (line 2)` → 预览 + 行定位 + 外部编辑器 | path-linkifier.ts / MarkdownView.tsx / FileWorkbenchViewer | 🔒 未触碰 | file-workbench-e2e（基线即红，见遗留问题 P3，链路前半段已验证）；workbench.test.tsx Tauri editor ✅ |
| K3 | 回合工具聚合行 | TurnToolGroup.tsx / WorkTrace.tsx | 🔒 未触碰 | browser-smoke PASS（工具聚合展开断言）✅ |
| K4 | 限流卡 + 「使用 OpenCode 重试」热接力 | CenterEditorialStream（基线增强） | 🔒 未触碰（叠加保留） | engine-availability.test.ts ✅；executor-recovery.mjs PASS ✅ |
| K5 | 侧栏子任务树 | LeftSidebar.tsx | 🔒 未触碰 | browser-smoke PASS ✅；m0-green4 截图侧栏「改 a.ts ● 完成」✅ |
| K6 | 权限三选一 | CenterEditorialStream perm-surface | 🔒 未触碰 | tests/e2e T4-03（allow_once/deny）✅ |
| K7 | 计划自动批准开关（A10 同） | PlanApprovalCard.tsx | 🔒 未触碰 | w2-06 autoApprovePlans ✅ |
| K8 | 脏树快照基线（A11 同） | m5-plan-routes / 批准冲突流 | 🔒 未触碰（零后端改动） | w2-06 409 DIRTY_WORKING_TREE ✅ |
| K9 | 双层 worktree 与 GC | daemon worktree-manager | 🔒 未触碰 | w2-09 #1/#3/#4 ✅（#2 遗留红，见 P1） |
| K10 | 明暗双主题 + 「本地运行 · 零云端上传」+ 全部后端契约 | tokens.css / daemon | 🔒 未触碰；M0 零后端改动 | m0-visual 明暗截图 ✅；daemon 828 pass ✅ |

### §8.4 的 A1–A18

| # | 功能 | 代码位置 | M0 状态 | 覆盖测试 / 证据 |
| :-- | :-- | :-- | :-- | :-- |
| A1 | 置顶 / 重命名 / 删除对话 | LeftSidebar.tsx L505–645 | 🔒 未触碰 | left-center.test.tsx ✅ |
| A2 | 群成员管理 + 默认回复策略 | RoomMembersModal.tsx | 🔒 未触碰 | browser-smoke（RoomMembersModal + @所有人）✅ |
| A3 | 子任务暂停/续跑/换人抽屉（红线） | SubtaskDetailDrawer.tsx / DelegationList.tsx | 🔧 仅状态词中文化（Badge/运行日志行），干预按钮逻辑零改动 | w2-05 #2 pause/continue/reassign ✅；workbench.test.tsx pause ✅ |
| A4 | 角色工坊 CRUD | RosterView.tsx | 🔒 未触碰 | browser-smoke（5-field RosterView）✅ |
| A5 | 自由空间 / folder 模式 + 去 Git 化词汇（红线） | WorkspaceImportDialog / vocab.ts | 🔒 未触碰（vocab 零改动） | workbench.test.tsx folder vocab ✅；w2-09 #4 ✅ |
| A6 | 多工作空间 | LeftSidebar ws-block | 🔒 未触碰 | left-center.test.tsx ✅ |
| A7 | 撤销还原 undoDiff + 角色作用域契约 | RightWorkbench handleUndo / diff.ts | 🔒 逻辑未触碰（handleRevert/handleUndo 原样）；角色档下拉待契约（M1+） | m3-diff-worktree.test.tsx #1 还原+撤销 ✅ |
| A8 | 引擎重新扫描 / 刷新运行态 | EnginesView.tsx | 🔒 未触碰 | browser-smoke（doctor 已探测）✅ |
| A9 | 空线程 starter prompts | EmptyThreadStarter.tsx | 🔒 未触碰 | m0-visual/noplan-1440-light.png 两条 starter 可见 ✅ |
| A10 | 计划自动批准开关 | PlanApprovalCard.tsx | 🔒 未触碰 | 同 K7 ✅ |
| A11 | 脏树快照基线 | m5-plan-routes | 🔒 未触碰 | 同 K8 ✅ |
| A12 | 运行态总览裸指标行（移除项，见 #17） | EnginesView.tsx | ⏸ M4 核销（M0 不动设置页） | browser-smoke 仍断言 WebSocket LIVE（M4 移除时同步调整） |
| A13 | 取消计划 + 工作树回收（红线） | PlanApprovalCard L186 / CenterEditorialStream L1010 | 🔒 未触碰 | w2-03 cancel + cleanupWorktrees ✅ |
| A14 | 消息悬浮复制栏 + 代码块复制（红线） | CenterEditorialStream L1102/L1486 / MarkdownView L364 | 🔒 未触碰（内部消息收口不影响可见消息的复制栏） | m0-green4 对话流「复制」按钮可见 ✅ |
| A15 | 思考折叠头（红线） | TurnThinkingHeader.tsx | 🔒 未触碰 | browser-smoke ✅ |
| A16 | 引擎恢复横幅（红线，基线新功能） | UnifiedComposer L750/L1047 | 🔒 未触碰（叠加保留） | engine-availability.test ✅；遗留问题 P3 即此功能在 e2e 的时序问题（基线即红） |
| A17 | 完整文件树 + 快速搜索（红线） | FileExplorerSidebar / QuickFilePickerPopover | 🔧 仅 QuickFilePickerPopover aria-label 中文化；树与搜索逻辑零改动 | m0-green4 文件树可见 ✅；file-workbench-e2e 树断言段（P3 前的步骤）✅ |
| A18 | 窄屏「对话\|变更」切换 | Topbar L160–168 | 🔒 未触碰 | m0-visual/ready-900-dark.png split-pane 语义沿用 ✅ |

**M0 结论：28 项保留无一项标红。** 🔧 项仅为状态词中文化/aria-label，功能逻辑零改动；🔒 项由全量测试确认无回归。

## 二、移除项（21 项，理由沿用 07 §8.2）

| # | 移除项 | 理由（07 原文摘要） | M0 状态 / 测试调整 |
| :-- | :-- | :-- | :-- |
| 1 | 指挥台 | R1 致命 5：重复侧栏、交付挤出首屏 | ⏸ M2（现产品无指挥台，无需动作） |
| 2 | 侧聊 | R1 裁决 5：第二个会话模型 | ⏸ 本轮不做（无入口） |
| 3 | 圆桌调性/轮次/导演 UI | R1 致命 3：假开关，后端无契约 | ⏸ M3/M5（现产品无此 UI） |
| 4 | 资产中心只读列表 | R1 M8：改为可编辑记忆与规则 | ⏸ M3 |
| 5 | 外部会话库 | 本轮无入口价值（P2） | ⏸ 本轮不做 |
| 6 | 计划卡「查看右侧审阅」 | 指向可能为空的面板 | ⏸ M1（**计划卡按钮仍逐字为「查看右侧审阅」**，PlanApprovalCard.tsx:70，M1 改名；M0 已让「前往代码变更」横幅指向真实计划 diff。复核 F4 更正） |
| 7 | 证据台固定 460px 作为 diff 载体 | R1 致命 1：装不下 diff | ⏸ M1（M0 先让侧栏 diff 有真数据） |
| 8 | **状态枚举上屏** | P5 | ✅ M0 完成（**活渲染路径**）：FileWorkbenchViewer 任务进度、SubtaskDetailDrawer 状态 Badge/运行状态、QuickFilePicker/FileExplorerSidebar aria-label、页头 Worktree→工作树、LeftSidebar 图标 aria→工作树对话。死代码 DiffReviewPane（无生产 import，仅旧测试引用）仍含裸枚举，M1 删除或改接（复核 F8）。测试调整：left-center.test.tsx、browser-smoke.mjs（引 07 P5/§8.2#8）；DOM 白名单 lint 断言（m0-plan-review.mjs） |
| 9 | 「可随时 revert」空头承诺 | P6：三种可撤销语义 | ⏸ M1（M0 未新增任何撤销承诺文案） |
| 10 | 页头 # 前缀 / v4 徽标 / 口号 / 主题占顶栏 | 装饰性 cosplay | ⏸ M4 |
| 11 | 灰底白字禁用发送 / 11 种圆角 / 裸 hex 高亮 | 收敛 token | ⏸ M4 |
| 12 | 「未看的全部接受」场合入旁 | R2 M2：一键绕过先看过 | ⏸ M1（现产品无 hunk 批量接受） |
| 13 | 侧栏里的 diff 与 hunk 按钮 | R2 M1：第二个过 gate 的审阅面 | ⏸ M1（M0 侧栏 diff 是过渡态，M1 改摘要+跳转） |
| 14 | **系统日志浮层** | R2 M6：遮挡内容 → 停靠面板 | ✅ M0 完成：新建 SystemLogDock（布局流内，几何断言不遮挡输入框）；内部文本（唤醒/MCP 回执/计划回执/权限回执/裸 JSON/路由标记）全部收口。测试：internal-text.test.ts、m0-plan-review.mjs B 组断言 |
| 15 | 信任档 select | R2 M8：radio 组 | ⏸ M3/M4 |
| 16 | 引擎 chip 实现类文案（tool_use/app-server/SSE） | R2 M9 + P5 | ⏸ M4（引擎 chip 属白名单豁免区，M0 lint 已排除） |
| 17 | 设置页运行态裸指标行 | 运维视角（v1 §6.2 #12） | ⏸ M4（A12） |
| 18 | 悬浮「回到底部」按钮 | 遮挡内容（v1 §6.2 #14） | ⏸ M4 |
| 19 | 侧栏常驻「新建对话」 | 与 ⌘N 重复（v1 §6.2 #2） | ⏸ M2/M4 |
| 20 | 主区空态第二处引擎状态行 | 与侧栏重复（v1 §6.2 #3） | ⏸ M4 |
| 21 | 右栏重复计数块 | 与文件树重复（v1 §6.2 #4）；文件树保留（A17） | ⏸ M1/M4 |

## 三、M0 契约增量（07 §7 第一行）

- **计划作用域 diff**：`/api/plans/:id/diff` 已有，UI 不请求 → **仅前端接入**。
  落点：`RightWorkbench.loadPlanDiffIntoStore`（plan-store.loadPlanDiff → PlanDiffResponseSchema 校验 → planDiffToScopedDiff → all_plan 键）。
  默认作用域：存在活跃计划（非 cancelled）→ `all_plan`（计划总计）；用户显式选择优先；无计划 → working_tree。
  失败态：错误横幅 + 重试 + 查看日志；禁止「暂无文件变更」。
  合入 gate（M0 最小子集 = 计划状态道）：`resolvePlanMergeGate`，**与显示作用域解耦**（复核 F1 修复）：
  只要频道有活跃计划，任何作用域下都按真实计划状态把关；ready_to_merge ∧ 当前视图有改动才可合入，
  其余状态 disabled + 中文原因。完整五道 gate 属 M1。
  **REST/WS/MCP 零改动**（daemon/shared 源码零 diff）。

## 四、M0 测试调整清单（旧断言变更，逐条引用）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| packages/web/src/left-center.test.tsx | 页头徽标断言 /Worktree/ → /工作树/；图标 aria-label 断言 ×2 → 工作树对话 | 07 P5 / §8.2 #8 |
| packages/web/src/workbench.test.tsx | 新增 M0 regressions describe（F1 gate 不随作用域绕过、F3 空数据失败态、无计划空态） | 复核 F1/F3 |
| packages/web/src/workbench.test.tsx | 新增 /api/plans/plan_1/diff mock；默认作用域断言；显式切回 working_tree；合入后空态 /计划已合入 main/ | 07 §7 P0 / §4 S4 / §5.5 |
| packages/web/src/m3-diff-worktree.test.tsx | 用例开头显式切回 working_tree（默认作用域已改） | 07 §7 P0 |
| packages/web/src/m3-diff-worktree.test.tsx | ChangedFilesStrip 用例改为验证现行基线行为（**非 07 移除**：频道级 strip 由会话前遗留改动移除，基线即红，见 P2） | 基线保护（遗留改动不可 revert） |
| packages/web/src/codex-ui-redesign.test.tsx | FileWorkbenchViewer 新增 4 个 props 传入 | 契约增量 |
| tests/e2e-wave2/browser-smoke.mjs | Worktree→工作树；空态文案 ×2 → /这个线程还没有计划/ | 07 P5 / §8.2 #8 / §4 S4 |
| tests/e2e-wave2/file-workbench-e2e.mjs | 空态文案 → /这个线程还没有计划/ | 07 §4 S4 |

## 五、遗留问题（基线即红，已用 stash 对照验证，非 M0 回归）

| # | 现象 | 证据 | 处置 |
| :-- | :-- | :-- | :-- |
| P1 | w2-05 #4 / w2-09 #2：create-pr 时 `git push exit 3221225477`（0xC0000005，git 崩溃） | M0 改动 stash 后重跑 w2-09 同样失败；M0 diff 零 daemon/shared 文件；系统 git push 正常 → harness 隔离环境问题 | 记录在案，M0 不修（超出范围）；建议 M5 排查 harness PATH |
| P2 | m3-diff-worktree「ChangedFilesStrip」用例基线即红 | stash 对照：基线构建同样失败；原因是会话前遗留改动移除了频道级 strip | 断言调整为现行基线行为（见四），不 revert 遗留改动 |
| P3 | file-workbench-e2e：发送按钮被引擎可用性禁用（「当前引擎不可用」） | stash 对照：基线同样失败；属基线 engine-availability 功能的 e2e 时序问题 | 记录在案，M0 不修；A16 功能本体保留 |

## 六、M0 验收证据索引（只增不改）

| 目录 | 内容 |
| :-- | :-- |
| evidence/m0-before/ | P0 复现：diag 网络日志（只轮询 working_tree，从不请求 plans diff）+ 截图 + 面板文本（「暂无文件变更」+ 裸 merged + Planner MCP 泄漏） |
| evidence/m0-red/ | 失败测试先红：E2E 在 P0 断言处超时（diff 文件块永不出现） |
| evidence/m0-green4/ | 绿：35/35 断言 + 四档视口截图 + network-log.txt |
| evidence/m0-green5/ | 复核修复后绿：**37/37** 断言（新增 gate 防绕过 + 合入后 gate 理由上屏） |
| evidence/m0-mutation-a/b/c/ | 变异验证（首轮）：A 改回 working_tree → P0 红；B 内部文本放回对话流 → 白名单 lint 红；C gate 改坏 → 合入按钮断言红 |
| evidence/m0-mutation-a2/b2/c2/ + 同名 -runner.log | 复核 F7 补强：三处变异重跑，**完整 runner 日志冻结**（超时/断言失败原文可查） |
| evidence/m0-baseline-checks/ | daemon-shared-diff.txt / -round2.txt（0 字节 = 零后端改动）；w2-09-baseline.log / file-workbench-baseline.log / m3-changedfilesstrip-baseline.log（基线即红的冻结产物） |
| evidence/m0-green6/ | N1/N2/N3 修复后绿：37/37 |
| evidence/m0-green7/ | N4/N5 修复后绿：37/37（最终） |
| evidence/m0-visual/ | 视觉走查：明暗 × 关键状态 × 四档，console-errors.json = [] |

## 七、独立复核轮（reviewer 只读复核 → 修复 → 待二次复核）

首轮复核结论：三大止血目标真实落地；1 条 P1 + 7 条 P2。处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| F1 (P1) | gate 可被作用域切换绕过 | ✅ 修复：gate 按 hasChannelPlan 计算、与显示作用域解耦；新增单元+E2E 断言（running 计划 working_tree 仍 disabled；ready 计划切 working_tree 视图无改动 → disabled+原因） |
| F2 (P2) | 「按频道记住显式选择」名不副实 | ✅ 修复：userScopeChoiceRef 改 Record<channelId, DiffScope>；二轮 N1 补切回恢复逻辑 + 往返用例 |
| F3 (P2) | 失败态计数位仍说「暂无改动文件」；空数据失败无测试 | ✅ 修复：diffError∧无缓存 → 「加载失败」；新增空数据失败态单元测试 |
| F4 (P2) | 台账 #6 注记不实 | ✅ 更正（见上表） |
| F5 (P2) | 两处 aria-label 裸枚举 | ✅ 修复：fileChangeStatusLabel 收口 status-dict，FileExplorerSidebar/QuickFilePicker 复用；LeftSidebar aria → 工作树对话 |
| F6 (P2) | thinking 流不过分类器；锚定正则漏混合文本 | ✅ 修复：thinking（持久+实时）过分类器，命中进系统日志不上屏；MCP 回执去锚定、计划回执多行行首；新增混合文本单元测试。lint 豁免清单（pre/code/.execution-failure-raw/.perm-cmd/.turn-meta）为操作化选择，记录在此待设计侧追认（07 冻结不改） |
| F7 (P2) | 证据链薄点 | ✅ 补强：变异重跑冻结 runner 日志；合入后断言改查 gate 理由文本；stash 对照产物冻结；空数据失败态单元测试补上负断言的真实 exercised 路径 |
| F8 (P2) | 死代码 DiffReviewPane 旧世界 | ⏸ M1 删除/改接；台账 #8 已注明「活渲染路径」 |
| F9 | 契约零回归待补证 | ✅ git diff 43f99be..HEAD -- daemon shared = 空（冻结产物） |

二轮复核（聚焦修复提交）新增 N1–N3，处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| N1 (P2) | F2 只防覆盖不恢复：切回频道不恢复显式选择 | ✅ 修复：默认作用域 effect 改为 `choice ?? default` 并应用；新增频道往返回归用例（A 选 working_tree → B 默认 all_plan → 切回 A 恢复 working_tree） |
| N2 (P2) | thinking 收口接线零测试；权限/路由正则锚定残留 | ✅ 补组件级用例（metadata.thinking 含 MCP 回执 → 折叠头展开无原文 + dock 有条目）；权限回执去锚定 + 混合用例；**路由标记 [rebuttal:] 保持行首锚定**（群聊多方内容可能内嵌，去锚定有误收风险）→ 登记 M1 评估 |
| N4 (P2) | 权限正则去锚定后英文 prose 误收口面 | ✅ 修复：括号内容收窄为真实决策 token（allow_once/allow_session/deny/once/always/accept/decline/reject）+ 英文 prose 负例 ×2 |
| N5 (P2) | 去重 trim 不对称 | ✅ 修复：thinking 与 m.content.trim() 比较 |
| N3 (P2) | 证据残留 + dock 重复条目 | ✅ content 与 thinking 同文时不重复入 dock；P2 基线对照日志冻结（m3-changedfilesstrip-baseline.log，含原始用例名 + assert.ok(docRow) 失败原文）；a2 超时形状已冻结可辨识（登记：P0 断言以 waitFor 超时形式红，与 m0-red 同形但日志可查）；E2E 负断言恒真问题由 F3 单元测试行使真实路径缓解（登记） |
---

## 八、M1 验收台核销（feat/m1-review-bench）

> 依据 07 §4 S3/S4、§5.3/§5.4、§6、§7、§8.2 #6/#7/#9/#12/#13/#21、§8.4、§11.1。
> 证据：evidence/m1-green7/（138/138，最终冻结）+ m1-red/ + m1-mutation-a/b/c/（+runner.log）+ m1-wave2.log。
> 全量：shared 65/65 · daemon 829 pass/0 fail/2 skip · web 142/142 · desktop 4/4 · tests/e2e 276/276 ·
> e2e-wave2 16/18（2=基线 P1）· browser-smoke/executor-recovery/resilience gate+verify PASS · M1 E2E pageerror/console.error=0。

### 8.1 M1 涉及保留项逐项核销（28 项中 M1 触碰/验证者）

| # | 保留项 | M1 状态 | 覆盖测试 / 证据 |
| :-- | :-- | :-- | :-- |
| K1 | Codex-calm 排版纪律 | ✅ 新增 UI 全 ≥13px（E2E 计算样式 min=13px）、lucide、零 emoji、无渐变；tok 高亮 token 化 | review-bench.test.tsx；m1-green7 字阶断言；DOM 白名单 lint |
| K2 | 文件引用预览+行定位+外部编辑器 | 🔒 单文件 diff/内容视图原样保留（FileWorkbenchViewer 单文件分支未动） | workbench.test.tsx Tauri editor ✅；file-workbench-e2e 树断言段 |
| K10 | 明暗双主题 + 全部后端契约 | ✅ sig/tok token 明暗四段；REST/WS/MCP 向后兼容（仅增量） | m1-green7 theme-light/dark；daemon 829 pass |
| A3 | 子任务暂停/续跑/换人抽屉（红线） | ✅ DAG 节点点击开 SubtaskDetailDrawer（chat-store.openSubtaskDrawer）；抽屉日志/暂停/续跑/换人逻辑零改动 | m1-green7 03-subtask-drawer + E2E「A3 抽屉含日志/换人/续跑」；w2-05 pause/continue/reassign ✅ |
| A7 | 撤销还原 undoDiff + 角色作用域 | 🔒 非计划通道侧栏还原/撤销原样保留；计划通道单文件视图还原/撤销保留 | m3-diff-worktree.test.tsx（非计划通道）还原+撤销 ✅ |
| A13 | 取消计划 + 工作树回收（红线） | ✅ 放弃交付 = cancelPlan(cleanupWorktrees:true)；待批准计划取消按钮原样保留 | m1-green7 E2E「放弃·工作树已回收」+「cancelled」；w2-03 cancel ✅ |
| A14 | 消息悬浮复制栏 + 代码块复制（红线） | 🔒 未触碰（交付卡/审阅不改动回合复制栏） | m0-green 复制栏 ✅；browser-smoke |
| A15 | 思考折叠头（红线） | 🔒 未触碰 | browser-smoke ✅ |
| A17 | 完整文件树 + 快速搜索（红线） | ✅ 侧栏摘要保留文件树入口 + 快速打开；树/搜索逻辑零改动 | m1-green7 E2E「A17 文件树入口/快速打开保留」；file-workbench-e2e |
| A1/A2/A4/A5/A6/A8/A9/A10/A11/A16/A18 | 其余保留项 | 🔒 M1 未触碰（置顶/重命名/删除、群成员、角色工坊、自由空间/folder、多工作空间、引擎重扫、starter、自动批准、脏树基线、恢复横幅、窄屏切换） | 全量测试绿确认无回归；left-center/workbench/browser-smoke/w2 套件 |

**M1 结论：28 项保留无一项标红。** A3/A13/A17 红线经 E2E 专项断言核销；其余 🔒 由全量测试确认无回归。

### 8.2 M1 移除/降级项核销（理由沿用 07 §8.2）

| # | 移除项 | 理由（07 原文摘要） | M1 处置 / 测试调整 |
| :-- | :-- | :-- | :-- |
| 6 | 计划卡「查看右侧审阅」 | 指向可能为空的面板 → 全宽审阅 | ✅ PlanApprovalCard 按钮改名「全宽审阅」（钴蓝），onInspectRight → openReview。E2E「计划卡不再写查看右侧审阅/有全宽审阅入口」 |
| 7 | 证据台固定 460px 作为 diff 载体 | R1 致命 1：装不下 diff → 侧栏只摘要 | ✅ 计划通道「全部更改」→ PlanChangesSummary（文件清单+计数+决定chip+DAG+全宽审阅跳转），不渲染 diff 行。E2E「侧栏摘要无 diff 行/无合入按钮」 |
| 9 | 「可随时 revert」空头承诺 | P6：三种可撤销语义 | ✅ 回执/交付卡/审阅脚注统一措辞：合入前按 hunk 部分合入（被拒仍留工作树）、合入后整批 git revert -m 1（不能单独撤子任务）、删工作树丢弃未合入全部。E2E「回执撤销只承诺整批 revert」 |
| 12 | 「未看的全部接受」场合入旁 | R2 M2：一键绕过先看过 | ✅ 移到筛选行；点击后 gate 增「批量接受已确认」道（显式 checkbox）；0 未看时 disabled。E2E「批量接受在筛选行/需显式确认」 |
| 13 | 侧栏里的 diff 与 hunk 按钮 | R2 M1：第二个过 gate 的审阅面 | ✅ 计划通道侧栏无 hunk 接受/拒绝按钮、无合入按钮；hunk 决定只在全宽审阅。E2E「侧栏摘要无 hunk 按钮/无合入按钮」；F1 改为结构性断言 |
| 21 | 右栏重复计数块 | 与文件树重复（文件树保留 A17） | ✅ 计划通道侧栏摘要单一计数（+N −M 同源），不再渲染旧 all_changes 重复计数块；文件树保留 |
| 8 | 状态枚举上屏（M0 已修活路径） | P5 | ✅ M1 新增 UI 全中文状态词（待你验收/已合入/已放弃/部分/未看）；死代码 DiffReviewPane 仍未接生产（无 import），登记 M4 清理 |

### 8.3 M1 契约增量（07 §7，先写契约测试）

- `POST /api/plans/:id/hunks/:hunkId/decision`（hunkId=base64url(hunkKey)，避安全层编码斜杠拦截）：accept/reject/null；
  仅 ready_to_merge 可写（409）；键须存在于当前 diff（404 HUNK_NOT_FOUND）。
- `GET /api/plans/:id/review`：decisions + mergeReadiness（mainAhead / conflictFiles / conflictCheckSupported，git merge-tree 前置检测，不触碰工作树）。
- `mergePlan` 增量：被拒 hunk 合入时跳过（临时 detached worktree reverse-apply → delivery commit）；被拒 hunk 仍留集成工作树（工作树保留未回收）；
  失配 409 HUNK_DECISION_ORPHANED；非 merge_commit/dirty_snapshot 409 HUNK_SKIP_UNSUPPORTED；响应增量 skippedHunkCount/retainedIntegrationWorktreePath（可选默认，向后兼容）。
- 持久化 migration V8 plan_hunk_decisions（级联删除）。共享解析器 parsePlanDiffToScopedDiff（web/daemon hunk 身份一致）。
- **契约测试**：m5-hunk-review.test.ts（写回/404/409/合入跳过/工作树保留/冲突检测/失配/不支持策略/无决定零回归）。
- REST/WS/MCP 既有契约零破坏（daemon 829 pass，m5-plan-routes/worktree-manager/plan-service 全绿）。

### 8.4 M1 测试调整清单（旧断言变更，逐条引用）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| packages/daemon/src/db/db.test.ts | EXPECTED_TABLES 31→32（+plan_hunk_decisions） | 07 §7 V8 新表（机械计数） |
| packages/daemon/src/db/channel-adapter-override.test.ts | 最新迁移版本 7→8 | 07 §7 V8（机械计数） |
| packages/web/src/m3-diff-worktree.test.tsx | 首用例改非计划工作树通道（还原/撤销/双栏/合入/丢弃机制保留于非计划通道） | 07 §8.2 #7/#13 |
| packages/web/src/workbench.test.tsx | v4 RightWorkbench 用例改非计划通道；F1 改「计划通道侧栏无合入按钮」结构性断言；F2/N1 改非计划通道作用域恢复 | 07 §8.2 #7/#13 |
| tests/e2e-wave2/m1-review-bench.mjs | 新增 M1 验收 E2E（138 断言，四档视口） | 07 §11.1 |

### 8.5 M1 验收证据索引（只增不改）

| 目录 | 内容 |
| :-- | :-- |
| evidence/m1-red/ | 失败测试先红：现有构建无全宽审阅（计划卡仍「查看右侧审阅」） |
| evidence/m1-green7/ + -runner.log | 绿（首轮修复后）：138/138 + 四档视口截图 + 明暗 + 关键态 + network-log + ASSERTIONS.json |
| evidence/m1-green8/ + -runner.log | 复核 P2 修复后：145/145（+7 条 P2 回归断言） |
| evidence/m1-green9/ + -runner.log | 一轮 P2 修复后：145/145 |
| evidence/m1-green10/ + -runner.log | **最终冻结绿**：145/145（二轮修复后最终构建） |
| evidence/m1-green/2/3/4/5/6/7/8/ | 调试迭代（append-only 保留；m1-green10 为权威） |
| evidence/m1-mutation-a/b/c/ + 同名 -runner.log + mutation.diff | 三处变异变红原文 + 变异 diff 冻结（不折行/冲突gate/hunk真状态），恢复后 145/145 |
| evidence/m1-wave2.log | e2e-wave2 16/18（2=基线 P1 git push 崩溃原文） |

### 8.6 M1 独立复核（reviewer 只读 → 修复 → 二次复核）

首轮 reviewer（subagent 只读）结论：10 项核心声称全部在真实代码与证据中核实，无「假装改了」；
写回/跳过合入/工作树保留/409/五道 gate 都是真实链路。发现 5 条 P2（诚实性/边界缺口）+ 10 条 P3。处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| P2-1 | 批量确认道可退出再进绕过（bulkAccepted 仅前端） | ✅ 服务端 via_bulk 持久化（V9）+ /review bulkAccepted；acceptAllPending 写 viaBulk，refreshReadiness 取回；E2E「退出再进批量确认道仍在」×3 |
| P2-2 | 待批准计划进全宽审阅误标「待你验收」+暴露放弃 | ✅ chip 用 planStatusWord（待你批准）；readOnly + 非 ready 隐藏放弃按钮；E2E×2 |
| P2-3 | 同面板文件行用原始 +/- 与头部总计不同源 | ✅ 文件行（审阅+摘要）改 per-file computeReviewTotals（相加===总计）；E2E×2 |
| P2-4 | 重跑/换人/看终端三按钮同一动作（未调契约） | ✅ 重跑验证→continueSubtask；换人/看终端→抽屉；逐失败子任务分行 |
| P2-5 | diff 截断在全宽审阅不可见（gate 仍放行） | ✅ truncated 警告横幅 + gate 禁用合入（无法完整审阅）；单测 |
| P3-1 | detail 未到时短暂回落旧面板（弱 gate 面） | ✅ 计划通道 detail 缺失渲染加载态摘要，不回落旧面板 |
| P3-2 | loadReview 并发竞态（A 结果写进 B） | ✅ set 前校验 planId 仍相同 |
| P3-3 | countVerifyFailures 含已取消可选子任务 | 登记：口径已在注释说明（失败真实发生且未修复，需 override）；设计侧待确认 |
| P3-4 | E2E 验证失败道负向断言被冲突道掩盖 | 登记：验证失败道正反向由 merge-gate.test.ts gate5 区分性覆盖（单测） |
| P3-5 | 变异日志未冻结变异 diff | ✅ 补 m1-mutation-a/b/c/mutation.diff |
| P3-6 | 双栏视图行数≠数据行数（配对）只断言存在 | 登记：双栏为配对视图，完整性以统一视图为准（设计 S3 双栏为对比辅助） |
| P3-7 | 字阶断言仅覆盖 #review-full | 登记：交付卡/回执/摘要 CSS 均 --fs-code=13px；M4 补全面字阶 lint |
| P3-8 | mainAhead 返回但 UI 未展示 | 登记：M2 收件箱/在场展示 mainAhead（契约已备） |
| P3-9 | 台账漂移 DiffReviewPane M1→M4 | ✅ 登记：DiffReviewPane 死代码（无生产 import）清理推迟 M4，M1 不动 |
| P3-10 | git<2.38 conflictCheckSupported=false 永久不可合入 | 登记：诚实降级（不假装无冲突）；本机 git 2.54 支持；M5 补降级提示 |

修复后：web 143/143；daemon 829 pass/0 fail/2 skip；M1 E2E **145/145**（evidence/m1-green9/，新增 7 条 P2 回归断言）；
console/pageerror=0。P2 全部清零；P3 除 P3-1/2/5/9 已修外余者登记在案（不阻塞）。

二次复核（subagent 只读，聚焦 P2 修复）：P2-1/2/3/5 全部「已核实」（服务端 bulk 持久化真从 /review 恢复、
待批准状态词如实、文件行同源、截断门禁）；P2-4 降为 P3（重跑已区分，换人/看终端同开抽屉→文案改「换人」）。
新发现 1 条 P2（P3-1 引入的侧栏永久加载态回归）+ 3 条 P3。处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| P2（二轮） | 计划通道侧栏 detail 永不到达时永久停「正在加载」（多计划频道选 plan 不一致 / selectPlan 失败） | ✅ 加载分支主动 loadPlanDetail + 错误/重试；RightWorkbench channelOwnedPlan 取最后一个计划（与 stream 一致） |
| P3（二轮） | loadReview catch 路径无 planId 竞态守卫 | ✅ catch 前校验 planId |
| P3（二轮） | acceptAllPending 中途失败留半 bulk 态 | ✅ try/finally 刷新审阅态 |
| P3（二轮） | 「换人重跑」名不副实（只开抽屉） | ✅ 文案改「换人」（抽屉含改派区，不承诺重跑） |

修复后：web 143/143；M1 E2E **145/145**（evidence/m1-green10/，最终冻结）；browser-smoke PASS；tests/e2e 276/276；
daemon 829 pass/0 fail/2 skip（二轮仅 web 改动）。**P2 全部清零**；余 P3（P3-3/4/6/7/8/10）登记在案，不阻塞 M1。
M1 收尾标准达成：功能零回归（28 保留无标红）、五道 gate + 回执 + 三态 + 失败态 + 子任务抽屉落地、变异验证、独立复核问题清零。

**owner 裁决点闭环**：待批准计划卡保留「全宽审阅」入口（方案 A），已确认。进入后如实「待你批准」、只读、不暴露放弃按钮、合入被 gate 拦。见 M1-PR.md §九。

---

## 九、M2 收件箱与在场核销（feat/m2-inbox-presence）

> 依据 07 §2 落地页规则 / §3.3 在场标记 / §4 S1 收件箱 · S8 真首启 / §5.2 在场三态 / §5.5 状态词典 /
> §6 失败态 / §8.1 §8.2 §8.4 / §11.1 #9 #12 #13 #14 #15 #20 #21；裁决见 `M2-WORKNOTES.md §5`（owner：全部按推荐）。
> 证据：`evidence/m2-green10/`（98/98，最终冻结）+ `m2-red/` + `m2-mutation-a/b/c/` + `m2-unit-all.log` + `m2-wave2.log` +
> `m2-e2e-tier.log` / `m2-e2e-tier4-retry.log` + `m2-browser-smoke.log` + `m2-executor-recovery.log` + `m2-resilience.log`。
> 全量：shared 65/65 · desktop 4/4 · web 176/176 · daemon 829 pass/0 fail/2 skip · tests/e2e 275/276（T4-12 整套并发 flaky，
> 单独重跑 12/12；daemon/CLI-only，与 M2 纯前端改动无关）· e2e-wave2 16/18（2 = 基线 P1）·
> browser-smoke / executor-recovery / resilience gate 全 PASS · M2 E2E pageerror=0、console.error=0。

### 9.1 M2 涉及保留项逐项核销（28 项）

| # | 保留项 | M2 状态 | 覆盖测试 / 证据 |
| :-- | :-- | :-- | :-- |
| K1 | Codex-calm 排版纪律（≥13px / 零 emoji / lucide / 无渐变） | ✅ 新增 UI 全部 ≥13px（E2E 计算样式断言）、lucide、零 emoji、零渐变 | `m2-green10` 字阶断言（真首启 + 收件箱） |
| K2 | 文件引用预览 + 行定位 + 外部编辑器 | 🔒 未触碰 | workbench.test.tsx / file-workbench-e2e |
| K3 | 回合工具聚合行 | 🔒 未触碰 | browser-smoke PASS |
| K4 | 限流卡 + 「使用 OpenCode 重试」热接力 | 🔒 未触碰（收件箱不复制该机制） | executor-recovery PASS（4 checks） |
| K5 | 侧栏子任务树 | 🔒 未触碰（侧栏仅新增收件箱入口与在场标记） | left-center.test.tsx ✅ |
| K6 | 权限三选一 | 🔧 三选一保留；**主按钮由「本会话允许」改为「仅允许本次」**（07 §4 S1 / §11.2 #18，D6） | `m2-green10`「权限卡 · 主按钮唯一且为仅允许本次」；变异 C 反证 |
| K7 / A10 | 计划自动批准开关 | 🔒 未触碰 | w2-06 ✅ |
| K8 / A11 | 脏树快照基线 | 🔒 未触碰（收件箱批准走 plan-store，409 DIRTY_WORKING_TREE 如实提示并指向线程计划卡） | stores.test.ts ✅ |
| K9 | 双层 worktree 与 GC | 🔒 未触碰 | w2-09 ✅ |
| K10 | 明暗双主题 + 全部后端契约 | ✅ 零后端改动（仅读取既有端点）；sig token 沿用 M1 | `m2-unit-all.log`（daemon 829 pass） |
| A1 | 置顶 / 重命名 / 删除对话 | 🔒 未触碰（侧栏行结构保留） | left-center.test.tsx ✅；browser-smoke PASS |
| A2 | 群成员管理 + 默认回复策略 | 🔒 未触碰 | browser-smoke（RoomMembersModal + @所有人）✅ |
| A3 | 子任务暂停/续跑/换人抽屉（红线） | ✅ 越界卡「看这个文件」与冲突/失败行动复用子任务抽屉入口（`openSubtaskDrawer`），抽屉逻辑零改动 | m1-green10 + `m2-green10` |
| A4 | 角色工坊 CRUD | 🔒 未触碰 | browser-smoke（5-field RosterView）✅ |
| A5 | 自由空间 / folder 模式 + 去 Git 化词汇（红线） | ✅ 真首启新增「新建自由空间」次级路径（virtual），folder 词汇映射零改动 | `m2-green10`「自由空间发现清单」×2；workbench.test.tsx folder vocab ✅ |
| A6 | 多工作空间 | 🔒 未触碰（收件箱跨工作区聚合，不改侧栏工作区树） | left-center.test.tsx ✅ |
| A7 | 撤销还原 + 角色作用域 | 🔒 未触碰 | m3-diff-worktree.test.tsx ✅ |
| A8 | 引擎重新扫描 / 刷新运行态 | 🔒 未触碰 | browser-smoke ✅ |
| A9 | 空线程 starter prompts | ✅ 保留并被首启意图落点复用（空线程/空圆桌渲染 starter，不崩溃） | `m2-green10`「意图落到新建空线程/空圆桌」；变异 B 反证 |
| A13 | 取消计划 + 工作树回收（红线） | ✅ 收件箱计划卡「取消计划」带后果确认（`cancelPlan(cleanupWorktrees:true)`）；放弃交付复用 M1 回执 | w2-03 ✅；`m2-green10` 冲突卡三行动 |
| A14 | 消息悬浮复制栏 + 代码块复制（红线） | 🔒 未触碰 | m0-green ✅；browser-smoke ✅ |
| A15 | 思考折叠头（红线） | 🔒 未触碰 | browser-smoke ✅ |
| A16 | 引擎恢复横幅（红线） | 🔒 未触碰 | engine-availability.test.ts ✅；executor-recovery PASS |
| A17 | 完整文件树 + 快速搜索（红线） | 🔒 未触碰（收件箱不渲染文件树） | file-workbench-e2e ✅ |
| A18 | 窄屏「对话\|变更」切换 | 🔒 未触碰 | `m2-green10` 900 档「舞台占满宽」✅ |

**M2 结论：28 项保留无一项标红。** 🔧 项仅 K6（主按钮语义，设计 mandated，三选一保留）与 A5（首启新增自由空间入口）；
其余 🔒 由全量测试 + browser-smoke / executor-recovery / resilience 确认无回归。

### 9.2 M2 移除/降级项核销（理由沿用 07 §8.2）

| # | 移除项 | 理由（07 原文摘要） | M2 处置 / 测试调整 |
| :-- | :-- | :-- | :-- |
| 8 | 状态枚举上屏 | P5 | ✅ 收件箱/首启/在场全部走 `status-dict` 与 kind 注册表的中文词；E2E DOM 白名单 lint（收件箱 / 真首启 / 权限卡） |
| 14 | 系统日志浮层 | R2 M6：遮挡内容 → 停靠面板 | 🔒 M0 已完成；M2 未新增浮层 |
| 19 | 侧栏常驻「新建对话」 | 与收件箱新对话、⌘N 重复 | ⏸ **部分**：收件箱头部已提供「新对话 / 新圆桌」入口；侧栏常驻按钮留 M4（避免破坏既有创建流断言） |
| 20 | 主区空态第二处引擎状态行 | 与侧栏重复且格式不一 | ⏸ M4（真首启首屏已无引擎数；壳层空态行未动） |
| 1–7、9–13、15–18、21 | 其余移除项 | 见 07 §8.2 | ⏸ M1 已核销或属 M3/M4；M2 未新增任何被移除形态（无指挥台/侧聊/调性/资产中心/外部会话库/浮层日志/信任档 select/裸 hex） |

### 9.3 M2 契约（零后端改动）

- REST / WS / MCP **零改动**；M2 只读取既有端点（`/api/permissions` 全状态、`/api/plans`（按工作区）、`/api/plans/:id`、`/diff`、`/review`、
  `/api/workspaces/:id/channels`、`/api/events` 尾部、`/api/driver-runs/:runId`），动作全部走既有写契约。
- 契约缺口按裁决诚实处理（不上屏）：计划需修订（D1）、`stalled/currentAction/elapsed`（D2，改用真实推导）、
  pi `autoAllowed`（D3，改用真实 `outOfScopePaths`）、权限策略原因（D4）、系统通知（D5）、计划期重叠检测（不上屏）。

### 9.4 M2 测试调整清单（旧断言变更，逐条引用）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `tests/e2e-wave2/browser-smoke.mjs` | 全新守护进程先等真首启出现（断言无侧栏），再走「先进入工作台」出口回到壳层 | 07 §4 S8 / §11.2 #21（真首启无侧栏/无仓库/无引擎数） |
| `tests/e2e-wave2/executor-recovery.mjs` | 冷启动块改为「加载完成后进入真首启（无侧栏、无导入对话框）」；导入改走首启粘贴路径 + 「先进入工作台」 | 07 §4 S8（首启导入入口）+ 冷启动竞态语义保留 |
| `packages/web/src/client/components/stream/CenterEditorialStream.tsx` | 线程权限卡主按钮由「本会话允许」改为「仅允许本次」（三选一保留） | 07 §4 S1 / §11.2 #18（D6） |
| `tests/e2e-wave2/m1-review-bench.mjs` | 全新守护进程先等真首启，导入改走首启粘贴路径（后续选择器同构） | 07 §4 S8（真首启无侧栏） |
| `tests/e2e-wave2/m2-inbox-presence.mjs`（新） | M2 验收 E2E（99 断言，四档视口） | 07 §11.1 #9 #12 #13 #14 #15 #20 #21 + M2 完成定义 |
| `packages/web/src/inbox-model.test.ts`（新） | 纯推导单测（33 断言，含 20 分钟阈值边界与注入 `now`） | 07 §6 / §5.2 / §11.1 #12 |

### 9.5 M2 验收证据索引（只增不改）

| 目录 / 文件 | 内容 |
| :-- | :-- |
| `evidence/m2-red/` | 单元红（模块不存在）+ E2E 红（M1 构建首条断言红，detail 含旧壳「4/4 引擎可用」） |
| `evidence/m2-green11/` + `m2-green11-runner.log` | **最终冻结绿（复核修复后）**：99/99 + 四档视口截图 + 关键态截图 + `ASSERTIONS.json` + `network-log.txt` |
| `evidence/m2-m1-regression/` + `-runner.log` | M1 E2E 回归 **145/145**（verify 标签同源改动 + 真首启导入路径调整后） |
| `evidence/m2-green` … `m2-green9` | 调试迭代（append-only 保留） |
| `evidence/m2-mutation-a/b/c/` | 三处变异变红原文 + `mutation.diff`（守卫拒绝收件箱 / 空 transcript 崩溃 / 合入按钮可点） |
| `evidence/m2-unit-all.log` | 全量单测（shared/desktop/web/daemon） |
| `evidence/m2-e2e-tier.log` + `m2-e2e-tier4-retry.log` | tests/e2e 275/276 + tier4 单独重跑 12/12 |
| `evidence/m2-wave2.log` | e2e-wave2 16/18（2 = 基线 P1） |
| `evidence/m2-browser-smoke.log` / `m2-executor-recovery.log` / `m2-resilience.log` | 冒烟 / 执行韧性 / resilience gate 全 PASS |

### 9.6 M2 独立复核（reviewer 只读 → 修复 → 结论）

首轮 reviewer（subagent 只读）：**未发现「声称改了但没改」**；4 条 P2 + 6 条 P3。逐条处置见 `M2-WORKNOTES.md §7.8`。
关键修复：① 收件箱交付卡补 M1 同款空-diff 有界重试（不再闪现 `+0 −0`）；② 越界卡只在「该 run 仍为最新 + 子任务仍失败」时上卡
（续跑成功 / 已取消后不说假话）；③ E2E 增加「全宽审阅与收件箱卡同一组 +N −M」断言并重拍截图；④ 验证摘要同源改为
「尚未运行验证命令 / 验证通过 / N 个失败」（收件箱 + 线程两处）；⑤ 「为什么被拦」支持工作区内绝对路径还原；⑥ 简报措辞降级；
⑦ 事件窗口提到 5000；⑧ 四档几何断言扩展到「正在跑」条与简报；⑨ 「本次共叫你 N 次」E2E 改为按 API 实算值断言。

修复后：**M2 E2E 99/99**（`m2-green11`）· **M1 E2E 145/145**（`m2-m1-regression`）· web **182/182** · 全量单测与
browser-smoke / executor-recovery / resilience gate 保持绿。**P2 全部清零**；P3 除「按 run 维度查询活跃 run」（需 M5 契约）外全部修复或登记。

**M2 收尾标准达成**：功能零回归（28 项保留无标红）、收件箱就地完成 + 在场三态 + 正在跑单行条 + 简报 + 真首启落地、
三处变异验证、独立复核问题清零、四档截图走查、全量测试绿 + console/pageerror=0。

---

## 十、M3 圆桌与资产核销（feat/m3-roundtable-assets）

> 依据 07 §4 S5 圆桌 · S6 记忆与规则 · S7 设置（引擎两条后果 chip / 角色工坊信任档）· §5.5 状态词典 ·
> §7 最小契约（路由理由 / 需求卡）· §8.1 §8.2 §8.4 · §9 决策记录 · §11.1 #10 #18 #19 #20 #21；
> 裁决见 `M3-WORKNOTES.md §5`（owner：全部按推荐 = C1 A / C2 A / C3 A / C4 A / C5 A / C6 A / C7 A / C8 A）。
> 证据：`evidence/m3-green8/`（**128/128**，最终冻结；`m3-green1..7` 为迭代与复核修复过程，append-only 保留）+ `m3-red/`（红）+ `m3-mutation-a/b/c/d/`（变异）+ `m3-baseline-checks/`（基线对照）。
> 全量：shared 83/83 · desktop 4/4 · web 197/197 · daemon 838 pass/0 fail/2 skip · `tests/e2e` **276/276** ·
> e2e-wave2 套件 16/18（2 = 基线 P1 `git push` 崩溃）· browser-smoke PASS · M1 E2E 145/145 · M2 E2E 99/99 ·
> M3 E2E **128/128**（console.error=0、pageerror=0）；resilience gate 与 executor-recovery 的波动见 §10.7。

### 10.1 M3 涉及保留项逐项核销（28 项）

| # | 保留项 | M3 状态 | 覆盖测试 / 证据 |
| :-- | :-- | :-- | :-- |
| K1 | Codex-calm 排版纪律（≥13px / 零 emoji / lucide / 无渐变） | ✅ 新增 UI 全部 ≥13px、lucide、零 emoji、零渐变；走查断言「间距 4/8px 栅格」「动效只动 opacity/transform/grid-template-rows」「循环动画只允许在场脉冲」 | `m3-green4` 字阶 / 栅格 / 动效断言（圆桌 + 记忆与规则 + 深色） |
| K10 | 明暗双主题 + 全部后端契约 | ✅ 深色走查截图（`room-1440-dark.png` / `assets-1440-dark.png` / `engines-1440-dark.png`）+ 深色字阶/白名单 lint；REST/WS/MCP 仅**可选增量** | `m3-green4`「明暗主题 · 切到深色」；`m3-room-contracts.test.ts` 旧载荷兼容断言 |
| A2 | 群成员管理 + 默认回复策略 | 🔧 **头部 Auto 胶囊移除**（07 §8.4 A2）；成员弹窗内的默认回复策略（auto / 指定成员）零改动 | `m3-green4`「A2 · 头部不再渲染 Auto 胶囊」「成员管理弹窗保留默认回复策略」；browser-smoke 断言同步调整 |
| A4 | 角色工坊 CRUD（新建 / 停用·启用 / 删除 / 保存） | 🔧 保留全部动作；新增信任档 radio + 备忘字段；修掉「无关 store 更新冲掉正在编辑的表单」 | `m3-green4`「角色工坊 · 信任档保存后 API 生效 / 备忘保存后 API 生效」；`m2-stream-settings.test.tsx` 更新 |
| A8 | 引擎重新扫描 / 刷新运行态 | ✅ 两个按钮原样保留（卡片重构只动内容区） | `m3-green4`「引擎 · A8 两个按钮保留」；browser-smoke PASS |
| A1 / A3 / A5 / A6 / A7 / A9 / A13 / A14 / A15 / A16 / A17 / A18 / K2–K9 | 其余保留项 | 🔒 M3 未触碰 | 全量测试 + M1 E2E 145/145 + M2 E2E 99/99 + browser-smoke / resilience gate 确认无回归 |

**M3 结论：28 项保留无一项标红。** 🔧 项仅 A2（Auto 胶囊，设计 mandated 移除）、A4（新增字段 + 表单冲掉修复）、K10（深色走查）。

### 10.2 M3 移除/降级项核销（理由沿用 07 §8.2）

| # | 移除项 | 理由（07 原文摘要） | M3 处置 / 测试调整 |
| :-- | :-- | :-- | :-- |
| 3 | 圆桌调性 / 轮次安全阀 / 导演指令 UI | R1 致命 3：假开关、假遥测；后端无契约 | ✅ **不上屏**（无 `roomMode` / `director` 入口）；圆桌只上屏「下一位+理由」与「需求卡+转交」 |
| 4 | 资产中心只读列表 | R1 M8：只读博物馆不产生复利 | ✅ 改为**可编辑的记忆与规则**（三份真实文档），不再是只读列表 |
| 8 | 状态枚举上屏 | P5 | ✅ 路由理由走 `reasonCode → 中文词典`（`routingReasonWord`），裸枚举不上屏；DOM 白名单 lint 覆盖圆桌 / 记忆与规则 / 深色 |
| 15 | 信任档 `<select>` | R2 M8：四档后果无法并排比较 | ✅ 新增 **3 档 radio 组**（名称 + 后果 + 适用场景）；注：基线其实**没有** select（RosterView 硬编码 `sandbox_smart`），台账此前记法已更正 |
| 16 | 引擎 chip 里的实现类文案（`tool_use` / `app-server` / `SSE`） | R2 M9 + P5 | ✅ 引擎卡只留两条后果 chip + 额度条；版本/模型/推理强度/路径/探测时间/备注进折叠详情，详情行无实现类文案 |
| 21 | 右栏重复计数块 | 与文件树重复（文件树保留 A17） | 🔒 M1 已核销；M3 圆桌侧栏只加「本房间产物」一块（07 §4 S4 要求），不新增重复计数 |
| 1–2、5–7、9–14、17–20 | 其余移除项 | 见 07 §8.2 | ⏸ M1/M2 已核销或属 M4；M3 未新增任何被移除形态 |

### 10.3 M3 契约增量（07 §7，先写契约测试）

- **路由理由（C2-A）**：`GroupRoutingDecision.reasonCode`（可选枚举 10 值）+ `group.turn_state` 增可选 `speakerId / reasonCode / reason`；
  daemon 在 L0（@所有人 / @点名 / 默认回复者 / 默认回复者不可用）、relay（`relay_mention`）、router（L1/L2 `router_model`、fallback `lead_fallback` 等）全部发射。
  **原 `reason` 字段一字未改**（英文原话仍可取用）；旧载荷继续通过（`m3-room-contracts.test.ts` 断言）。
- **需求卡（C4-A）**：`RequirementCard` 域模型 + REST DTO；`POST /api/channels/:id/requirement-cards`（空 body，服务端真实派生）、
  `GET /api/channels/:id/requirement-cards?role=source|target`、`POST /api/requirement-cards/:id/handoff`（新建干净规划频道 + `handed_off` + 载体消息）。
  迁移 **V10** 只加一列 `unresolved_json`；`MessageMetadata.requirementCardId` 可选。
- **mention 解析同源（C1-A）**：`parseAgentMentions` / `parseEveryoneMention` 从 daemon 移到 `shared/src/domain/mentions.ts`（逐字迁移，daemon 重新导出），
  前端推导与 daemon 路由用**同一实现**；daemon 既有单测（envelope-router）全绿。
- **契约测试**：`packages/shared/src/m3-room-contracts.test.ts`（18 断言）、`packages/daemon/src/group/m3-room-contracts.test.ts`（9 断言：reasonCode / turn_state / V10 / 派生 / 转交 / 404 / 409 / 路由层）。
- **诚实边界（不上屏）**：调性 / 轮次 / 导演指令 / 圆桌立场标签 / 规则停用·启用·新增 / 修改者 / 影响回合数 / 本轮是否注入 / 信任档「只读」档。

### 10.4 M3 测试调整清单（旧断言变更，逐条引用）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `packages/daemon/src/db/channel-adapter-override.test.ts` | 最新迁移版本 9 → 10 | 07 §7 V10（机械计数） |
| `packages/web/src/left-center.test.tsx` | 群聊头部 `/Auto/` 断言 → 断言头部**不含** Auto | 07 §8.4 A2（Auto 胶囊移除） |
| `packages/web/src/m2-stream-settings.test.tsx` | RosterView「5-field / 无 memo」→ 信任档 3 档 radio + 备忘字段；并保留「无 沙箱/Sandbox」红线 | 07 §4 S7 + C7-A/C8-A |
| `tests/e2e-wave2/browser-smoke.mjs` | 群聊头部 `Auto` 可见性断言 → 断言**不**渲染 Auto 胶囊 | 07 §8.4 A2 |
| `tests/e2e-wave2/m3-roundtable-assets.mjs`（新） | M3 验收 E2E（115 断言，四档视口 + 深色 + 走查兜底） | 07 §4 S5/S6/S7 + M3 完成定义 |
| `packages/shared/src/m3-room-contracts.test.ts` / `packages/daemon/src/group/m3-room-contracts.test.ts` / `packages/web/src/m3-room-model.test.ts`（新） | 契约与纯推导单测 | 07 §7 + C1/C2/C4/C6 |

### 10.5 M3 验收证据索引（只增不改）

| 目录 / 文件 | 内容 |
| :-- | :-- |
| `evidence/m3-red/` | 红：shared（缺符号）/ daemon（缺模块）/ web 单测（缺模块）/ E2E 对**基线构建**跑（`#room-queue` 永不出现） |
| `evidence/m3-green1..8/` + `*-runner.log` | 绿：最终冻结 **`m3-green8`（128/128）**；含四档视口 + 深色 + 关键态截图 + `ASSERTIONS.json` + `network-log.txt` |
| `evidence/m3-mutation-a/b/c/d/`（首轮）+ `m3-mutation-a3/b3/c3/d3/`（复核修复后重跑） | 变异：`mutation.diff` + `runner.log`（A 静态队列 / B 理由 nowrap / C 引擎 chip 照设计原文 / D 需求卡编造已敲定）——两轮四处全部变红 |
| `evidence/m3-baseline-checks/` | 基线对照：`file-workbench-baseline.log`（与 M3 同形失败 = 基线即红）、`executor-recovery-baseline-flake.log`（基线同样 flaky）、`e2e-tier3-baseline.log` |
| `evidence/m3-unit-{web,daemon}.log` / `m3-e2e-tier.log` / `m3-wave2.log` / `m3-browser-smoke.log` / `m3-resilience.log` | 全量测试与门禁日志 |
| `evidence/m3-m1-regression/` / `m3-m2-regression/` | M1 E2E 145/145 · M2 E2E 99/99 回归 |

### 10.6 已知波动与遗留（登记，不阻塞 M3）

| 编号 | 事项 | 证据 / 处置 |
| :-- | :-- | :-- |
| M3-P3-1 | `executor-recovery` 偶发失败（等「使用 Pi 重试」后的 agent 回合体） | **基线同样失败**：早期基线 2/3 通过、M3 4/4 通过；复核修复后当前负载下 **M3 与基线各 3/3 失败**（同断言同阶段、无 pageerror）。判定为环境/负载相关波动，非 M3 回归（详见 §10.7） |
| M3-P3-2 | `tests/e2e` T3-17 在高负载下偶发失败（CLI `run` 退出码 null） | 单独跑与整套重跑均 **276/276**；基线同样通过。登记为负载相关波动 |
| M3-P3-3 | `file-workbench-e2e` 基线即红（发送按钮被引擎可用性禁用） | 与 M0 记录的 P3 同形；M3 基线对照确认非回归 |
| M3-P3-4 | e2e-wave2 套件 2 条失败 = 基线 P1（`git push` 0xC0000005） | 与 M0/M1/M2 记录一致 |
| M3-P3-5 | 视觉模型（analyze_image）本轮不可用 → 四档/深色截图**未做人眼逐张走查** | 已用可判定断言兜底（字阶 / 间距栅格 / 语义色 / 动效动机 / 无 >200px 纵向死白 / 无横向溢出 / 理由不截断）；截图已冻结待人眼复核 |
| M3-P3-6 | 需求卡「相关路径」在真实回合里常为空（fake CLI 无 file 工具轨迹时） | 如实显示「本轮没有记录到相关路径」，不编造；E2E 按 API 实算值断言同源 |
| M3-P3-7 | 转交**不自动触发规划者回合**（`triggerTurnLoop: false`） | 诚实选择：不承诺「转交即开始规划」；新频道只有卡，用户发消息才开工 |

### 10.7 M3 独立复核（reviewer 只读 → 修复 → 复核问题清零）

首轮 reviewer（subagent 只读，未运行构建/测试，结论基于源码逐行核对 + 冻结证据）：
**存在「声称改了但没改」** —— 2 条 P1 + 3 条 P2 + 6 条 P3。逐条处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| **P1-1** | 引擎「越界后果」chip 被 `.chip{white-space:nowrap;height:22px}` + 网格 `overflow:hidden` 裁切，诚实文案用户读不到；E2E 只断言 textContent → 假通过 | ✅ 修复：新增 `.chip.chip--wrap`（可换行 / 自动高度 / `overflow-wrap:anywhere`）；E2E 增加 chip 几何断言（`scrollWidth ≤ clientWidth` 且非 nowrap/ellipsis/hidden） |
| **P1-2** | 信任档「完全信任」文案与 `permission-policy` 事实相反（daemon_token 在 full_trust 不再特殊保护；OpenCode 外部目录仍 ask） | ✅ 修复：RosterView 与 engine-consequences 同步改写为事实文案；E2E 增加「完全信任档文案与事实一致」断言 |
| **P2-1** | 真实路由理由从未上屏（`routingReasonWord` 是死代码），台账却写「已上屏」 | ✅ 修复：队列条下方新增「最近一次真实路由」（中文词典词 + 路由器原话），数据来自 `group.turn_state` / `group.routing_decision`；刷新后内存态丢失则不显示；E2E 断言中文词 + 原话 + 发言者一致 |
| **P2-2** | 备忘保存后被旧值覆盖（GET/PUT 竞态 + effect 依赖对象身份）→ 再点保存会静默清空 | ✅ 修复：备忘 effect 只依赖选中角色 id；保存后用 PUT 响应回填；内容无改动不 PUT；备忘失败**非致命**且不谎称已保存；E2E 增加「保存后输入框仍显示刚保存的内容」 |
| **P2-3** | 记忆与规则「谁在用」是伪审计字段（把全局名册说成「该工作区里启用中的角色」，且重名重复） | ✅ 修复：改为「注入范围（按注入机制推导，非使用记录）」；工作区记忆写「与具体角色无关」，角色备忘写「该角色的每个回合」；表头说明同步；E2E 断言措辞与「不列全局名册」 |
| P3-1 | 队列条把预测当事实 | ✅ 队列条增加「预测 · 实际由默认回复策略或路由模型决定」+ E2E 断言 |
| P3-2 | 点名状态不与草稿绑定（手工删掉 @成员 后仍显示「你点名了 X」） | ✅ 草稿不含该 token 即失效 + E2E 断言（清空草稿后失效、可重新点名） |
| P3-3 | 名册未就绪时队列条写「没有可用成员」（假话） | ✅ `membersLoading` 纳入「名册为空」判定 |
| P3-4 | 冻结证据与代码不同步 | ✅ 修复后重跑：`m3-green7`（128/128）→ 复核修复提交 `c99c379` → 变异重跑 `m3-mutation-a3/b3/c3/d3` → 最终 `m3-green8`（128/128） |
| P3-5 | E2E 覆盖缺口（未断言无停用/启用/新增；引擎视图不在 lint roots 且无几何；未断言无立场标签） | ✅ 三条断言全部补上 |
| P3-6 | 死代码 `memberDisplayName`；未回应推导前后端各一份 | ✅ `memberDisplayName` 现有真实调用方（真实路由理由行）；前后端推导重复**登记**（两侧各有单测，E2E 断言卡片未决与 UI 同源） |

复核结论：**P1/P2 全部清零**；P3 除「前后端未回应推导重复」（登记，不阻塞）外全部修复。
复核同时确认：核心链路（下一位推导 / 未回应 / 需求卡真实派生 / 转交 / 契约可选增量 / 保留项 A2·A4·A8 / 无假开关假遥测）**为真**。

**复核后重跑**：web 197/197 · M3 E2E **128/128**（`m3-green8`）· 变异 a3/b3/c3/d3 全部变红 ·
browser-smoke PASS · M1 E2E 145/145 · M2 E2E 99/99 · tests/e2e 276/276 · e2e-wave2 16/18（2 = 基线 P1）·
shared 83 · daemon 838 pass/0 fail/2 skip · desktop 4。

**executor-recovery 波动（如实记录）**：复核前后多次观测——M3 早期 4/4 通过、基线 2/3 通过；
复核修复后在**当前机器负载**下 M3 与**基线各 3/3 失败**（同一断言、同一阶段、无 pageerror/console.error）。
基线对照产物：`evidence/m3-baseline-checks/executor-recovery-baseline-now.log`。
结论：环境/负载相关波动，非 M3 回归；resilience gate 曾在同一代码上 PASS（`m3-resilience.log` 早期版本）。

---

## 十一、M4 打磨核销（feat/m4-polish）

> 依据 07 §3.2 动效 / §4 S2 系统日志 · S7 设置·通用 / §5.1 输入框三态 / §5.7 键盘 /
> §8.2 #10 #11 #17 #18 #19 #20 / §11.1 #19 #21 / §11.2 #16；裁决见 `M4-WORKNOTES.md §4`（C1–C7）与 §7（owner：全部按推荐 = 1A + 2A）。
> 证据：`evidence/m4-green14/`（**195/195**，最终冻结）+ `m4-red/` + `m4-mutation-a/b/c`（首轮）+ `m4-mutation-a2/b2/c2`（复核后对最终 E2E 重跑）+ `m4-regression/` + `m4-contrast-audit*/`。
> 全量（`m4-regression/unit-all-final.log`）：shared 83/83 · desktop 4/4 · web **228/228** ·
> daemon **895/898**（1 fail = `drivers-core` McpPermissionServer，权限 broker 区域 = **第三方未提交改动**所在；M4 零 daemon/shared 改动；早一轮 `unit-all.log` daemon 838 pass/0 fail）·
> `tests/e2e` 275/276（唯一失败 T4-12 **基线同样失败**，见 §11.6）· e2e-wave2 16/18（= 基线 P1）·
> M1 E2E 145/145 · M2 E2E 99/99 · M3 E2E 128/128 · browser-smoke PASS · M4 E2E **195/195**（pageerror=0、console.error=0）。

### 11.1 M4 涉及保留项逐项核销（28 项）

| # | 保留项 | M4 状态 | 覆盖测试 / 证据 |
| :-- | :-- | :-- | :-- |
| K1 | Codex-calm 排版纪律（≥13px / 零 emoji / lucide / 无渐变） | ✅ 新增 UI 全部 ≥13px、lucide、零 emoji；**渐变清零**（删 shimmer）；圆角收敛到 4 个 token | `m4-polish-lint.test.ts`（10 条静态纪律）+ M4 E2E 字阶断言（四档 × 明暗） |
| K2 | 文件引用预览 + 行定位 + 外部编辑器 | 🔒 未触碰 | workbench.test.tsx / file-workbench-e2e |
| K3 | 回合工具聚合行 | 🔒 未触碰（`rotate` → `transform` 仅改过渡属性） | browser-smoke PASS |
| K4 | 限流卡 + 「使用 OpenCode 重试」热接力 | 🔒 未触碰 | executor-recovery（基线同断言失败，见 §11.6） |
| K5 | 侧栏子任务树 | 🔒 未触碰（侧栏顶部按钮换成「搜索 ⌘K」） | left-center.test.tsx ✅；M4 E2E 侧栏断言 |
| K6 | 权限三选一 | 🔒 未触碰 | M2 E2E 99/99 |
| K7 / A10 | 计划自动批准开关 | 🔒 未触碰 | w2-06 ✅ |
| K8 / A11 | 脏树快照基线 | 🔒 未触碰（零后端改动） | stores.test.ts ✅ |
| K9 | 双层 worktree 与 GC | 🔒 未触碰 | w2-09（基线 P1 除外） |
| K10 | 明暗双主题 + 全部后端契约 | ✅ **零后端改动**；明暗四档对比度断言（含暗色实心蓝按钮）；`--bg-sunken` 画布 token 新增 | M4 E2E `lintContrast`（亮/暗 × 线程/全宽审阅/命令面板）；daemon 838 pass |
| A1 | 置顶 / 重命名 / 删除对话 | 🔒 未触碰 | left-center.test.tsx ✅；browser-smoke PASS |
| A2 | 群成员管理 + 默认回复策略 | 🔒 未触碰 | M3 E2E 128/128 |
| A3 | 子任务暂停/续跑/换人抽屉（红线） | ✅ 新增的交付仪式子任务 chip **点击即开同一抽屉**（`onOpenSubtaskDrawer`），抽屉逻辑零改动 | M4 E2E 仪式断言 + M1 E2E 145/145 |
| A4 | 角色工坊 CRUD | 🔒 未触碰 | M3 E2E ✅ |
| A5 | 自由空间 / folder 模式 + 去 Git 化词汇（红线） | 🔒 未触碰（vocab 零改动） | workbench.test.tsx ✅；browser-smoke PASS |
| A6 | 多工作空间 | 🔒 未触碰 | left-center.test.tsx ✅ |
| A7 | 撤销还原 + 角色作用域 | 🔒 未触碰 | m3-diff-worktree.test.tsx ✅ |
| A8 | 引擎重新扫描 / 刷新运行态 | ✅ 两个按钮原样保留（只删裸指标行） | browser-smoke PASS |
| A9 | 空线程 starter prompts | 🔒 未触碰（仅删除第二处引擎状态行） | phase3-ux.test.tsx（断言改为「不再有」） |
| A13 | 取消计划 + 工作树回收（红线） | 🔒 未触碰 | w2-03 ✅；M1 E2E ✅ |
| A14 | 消息悬浮复制栏 + 代码块复制（红线） | 🔧 仅把 `.turn-hover-action` 的 muted 改 secondary（4.40 → 6.88:1）；机制零改动 | M4 E2E 对比度断言 |
| A15 | 思考折叠头（红线） | 🔒 未触碰 | browser-smoke PASS |
| A16 | 引擎恢复横幅（红线） | 🔒 未触碰 | engine-availability.test.ts ✅ |
| A17 | 完整文件树 + 快速搜索（红线） | 🔧 只改空态文案（补「这里会出现什么」）；树与搜索逻辑零改动 | file-workbench-e2e（基线即红，见 §11.6） |
| A18 | 窄屏「对话\|变更」切换 | 🔒 未触碰 | M4 E2E 900 档「舞台占满宽」✅ |

**M4 结论：28 项保留无一项标红。** 🔧 项仅为视觉/文案层（A14 对比度、A17 空态、K1 圆角与渐变）。

### 11.2 M4 移除/降级项核销（理由沿用 07 §8.2）

| # | 移除项 | 理由（07 原文摘要） | M4 处置 / 测试调整 |
| :-- | :-- | :-- | :-- |
| 10 | 页头 `v4` 徽标 / 主题切换占顶栏 | 装饰性 cosplay / 低频 | ✅ 删 `brand-version`（顶栏与设置侧栏页脚）；主题三态移到 **设置·通用**（07 §4 S7）。测试调整：`left-center.test.tsx`（设置导航 2→3 项 + 主题入口）、`browser-smoke.mjs`（同 + `#btn-toggle-theme` 不再存在） |
| 11 | 禁用态灰底白字发送 / 11 种圆角 / 裸 hex 高亮 | 收敛到 token | ✅ 圆角实测 14 种写法 → **4 个 token**（`--r-xs 6 / --r-sm 10 / --r-md 14 / --r-lg 20`，仅保留 `50%` 表示圆）；语法高亮 token 化由 lint 持续守卫。测试调整：新增 `m4-polish-lint.test.ts` 圆角/裸 hex 断言 |
| 17 | 设置页「运行态总览」裸指标行（A12） | 运维视角 | ✅ 删除（WebSocket/并发/轮次/Token + Host/Git/SQLite WAL）；**并发保留在引擎卡**（`当前并发 N 个回合`，按 `perAdapterActive`）；额度条原样保留。测试调整：`m2-stream-settings.test.tsx`（额度断言改到引擎卡）、`browser-smoke.mjs`（`WebSocket: LIVE` → `当前并发`） |
| 18 | 悬浮「回到底部」按钮 | 遮挡内容 | ✅ 删除；改为**输入框上沿的细条提示**（布局流内，紧贴输入框上沿，点击回到底部）。测试调整：M4 E2E 几何断言（滚动到顶后出现、高度 ≤32px、非 fixed/absolute、位于输入框上方） |
| 19 | 侧栏常驻「新建对话」 | 与 ⌘N / 收件箱 / 命令面板重复 | ✅ 删除；侧栏顶部改为 **「搜索 ⌘K」**（07 §2 信息架构）。测试调整：`executor-recovery.mjs`（`newChannel` 改 ⌘N；冷启动门禁改由命令面板「新对话」项验证） |
| 20 | 主区空态第二处引擎状态行 | 与侧栏引擎胶囊重复 | ✅ 删除（`EmptyThreadStarter` 不再接收 `doctorReport`）。测试调整：`phase3-ux.test.tsx`（断言改为「不再出现引擎就绪」）、`m2-stream-settings.test.tsx`（移除 `doctorReport` prop） |
| 1–9、12–16、21 | 其余移除项 | 见 07 §8.2 | 🔒 M0–M3 已核销；M4 未新增任何被移除形态（无指挥台/侧聊/调性/资产中心/外部会话库/浮层日志/信任档 select/裸 hex） |
| — | 死代码 `DiffReviewPane`（M0 F8 / M1 P3-9） | — | ⏸ **本轮不删**：它是 `expectedSha` + 409 `REVERT_CONFLICT` 语义的唯一覆盖，删除会掉回归覆盖；改为**加 lint 守卫**（不得有生产 import），删除推迟到覆盖迁移之后（登记 M5） |

### 11.3 M4 契约（零后端改动）

- REST / WS / MCP **零改动**；`⌘Enter` 插话复用既有 `POST /api/channels/:id/steer`；新建对话/圆桌复用既有 `POST /api/workspaces/:id/channels`。
- **不上屏**任何无契约能力（调性 / 导演指令 / 重叠检测 / 移动端 / 规则停用·新增）。
- 说明：本次会话期间工作区出现了**另一方的未提交 daemon 改动**（`permission-broker.ts`、`fake-pi`、`pi-rpc-*.ts`、`docs/design/PI-RPC-*`）——**不是 M4 产出，M4 未触碰、未提交这些文件**；`pnpm -r test` 重建 daemon 时会带上它们，见 §11.6。

### 11.4 M4 测试调整清单（旧断言变更，逐条引用 07）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `packages/web/src/left-center.test.tsx` | 设置导航 2 项 → 3 项（含「通用」）；主题入口从顶栏移到设置·通用 | 07 §4 S7 / §8.2 #10 |
| `packages/web/src/m2-stream-settings.test.tsx` | `EmptyThreadStarter` 去掉 `doctorReport` prop；额度断言从「运行态总览」改到引擎卡 | 07 §8.2 #17 #20 |
| `packages/web/src/phase3-ux.test.tsx` | 空态断言由「有 2/4 引擎就绪」改为「不再出现引擎状态行」 | 07 §8.2 #20 |
| `tests/e2e-wave2/browser-smoke.mjs` | 设置导航 3 项；`WebSocket: LIVE` → `当前并发`；主题切换改走设置·通用 | 07 §8.2 #10 #17 |
| `tests/e2e-wave2/executor-recovery.mjs` | 新建对话改 ⌘N；冷启动门禁改由命令面板「新对话」项验证 | 07 §8.2 #19 / §5.7 |
| `packages/web/src/m4-polish-lint.test.ts`（新） | 静态纪律 lint（圆角/字阶/动效/渐变/裸 hex/红线/移除项/空态/未定义 token/语义色/对比度 token） | 07 §3.1 §3.2 §8.2 #10 #11 #17 #18 #20 + 铁律 |
| `packages/web/src/m4-palette-model.test.ts`（新） | 命令面板纯模型（分组/过滤/最近置顶/键盘走位/disabled） | 07 §5.7 / §11.1 #16 |
| `packages/web/src/m4-polish-ui.test.tsx`（新） | 命令面板 / 设置·通用 / 系统日志组件级断言 | 07 §5.7 §4 S2 S7 |
| `tests/e2e-wave2/m4-polish.mjs`（新） | M4 验收 E2E（195 断言，四档 × 明暗） | 07 §11.1 #19 #21 / §11.2 #16 + M4 完成定义 |
| `packages/web/src/client/components/inbox/InboxView.tsx` | **行为变更登记**：收件箱「新对话」改为与 ⌘N / 命令面板同源（带默认角色 + 可用引擎覆盖）——原实现只建频道不带 `plannerAgentId` | 07 §5.7（同源，不各写一份）；executor-recovery「被封引擎不得成为新对话默认」依赖此行为 |

### 11.5 M4 验收证据索引（只增不改）

| 目录 / 文件 | 内容 |
| :-- | :-- |
| `evidence/m4-baseline-checks/` | 开工基线（web 197/197） |
| `evidence/m4-red/` | 红：静态 lint（5 条失败原文）+ palette model（模块缺失）+ E2E（`#cmd-palette` 永不出现） |
| `evidence/m4-green1..9/` | 调试迭代（append-only 保留；**`m4-green10` 为权威**：185/185 + 四档 × 明暗截图 + ASSERTIONS.json + network-log.txt） |
| `evidence/m4-contrast-audit*/` | 对比度全量盘点（owner 裁决前的证据：实心蓝 4.499:1、attend 文字 3.70:1）与「入场中间帧」诊断 |
| `evidence/m4-mutation-a/b/c/` | 首轮三处变异（`mutation.diff` + `runner.log` + `VERDICT.txt`）：加回 overflow:hidden / 删冲突 gate / 理由 nowrap —— 四档全部变红（跑在 153 断言版 E2E 上） |
| `evidence/m4-mutation-a2/b2/c2/` | **复核后对最终 E2E（195 断言）重跑**，三处仍四档全部变红 |
| `evidence/m4-regression/` | 全量回归日志：unit-all / e2e-tier / e2e-tier4-retry / **e2e-tier4-t412-baseline-m3.log** / wave2 / m1 / m2 / m3 / browser-smoke / resilience / **executor-recovery-baseline-m3.log** |
| `evidence/scripts/m4-mutations.mjs` | 变异运行器（可重放；含 CRLF 归一化与 no-op 变异自检） |

### 11.6 已知波动与遗留（登记，不阻塞 M4）

| 编号 | 事项 | 证据 / 处置 |
| :-- | :-- | :-- |
| M4-P1 | `tests/e2e` T4-12 失败（`git rev-parse` exit null / run 停在 `running`） | **基线同样失败**：独立 worktree 检出 M3 提交 `69f4b45`（无 M4 改动、无第三方 daemon 改动）跑同一条用例，同样失败（`e2e-tier4-t412-baseline-m3.log`）。M4 diff 零 daemon/shared 文件、tier4 不加载 web 客户端 → 非 M4 回归 |
| M4-P2 | e2e-wave2 16/18（w2-05 #4 / w2-09 #2 create-pr 502） | 与 M0–M3 记录的基线 P1（`git push` 0xC0000005）同两条用例 |
| M4-P3 | `executor-recovery` 在「使用 Pi/OpenCode 重试」后等 agent 回合体超时 | **基线同样失败**（`executor-recovery-baseline-m3.log`，同一断言同一阶段）；与 M3 记录的波动一致。M4 对该脚本的 2 处改动（⌘N / 命令面板门禁）已使其越过冷启动与新建对话阶段 |
| M4-P4 | M3 E2E 128/128 通过但 teardown 挂起（脚本被 timeout 终止） | 断言全绿；teardown 挂起在 M4 前后一致，非 M4 引入 |
| M4-P5 | 视觉模型 `analyze_image` 本轮不可用 | 四档 × 明暗截图**逐张由我直接读图走查**（`read` 工具），走查记录见 `M4-PR.md §五`；可判定部分另有断言兜底（字阶 / 栅格 / 纯白 / 竖排 / 对比度 / 动效 / 语义色） |
| M4-P6 | 死代码 `DiffReviewPane` 未删（见 §11.2） | 登记 M5：先迁移 `expectedSha` + 409 覆盖，再删 |
| M4-P7 | 交付卡撤销语义长句在 900/1440 下换行后出现孤字 | 07 §5.4 要求文案完整，不做截断；登记为文案排版待办（不阻塞） |
| M4-P8 | 会话期间出现第三方未提交 daemon 改动（pi RPC） | 未触碰、未提交；`pnpm -r test` 重建 daemon 会带上它们。提交 M4 时**只提交 M4 路径** |

### 11.7 M4 反自嗨机制执行记录

1. **红 → 绿**：静态 lint（5 红）、palette model（模块缺失）、E2E（`#cmd-palette` 永不出现）先红后绿。
2. **变异验证**：三处变异在 **900/1280/1440/1920 四档全部变红**（`VERDICT.txt`）。首轮两处变异是 **no-op**（同规则后声明覆盖 / `.scroller-xy` 后定义覆盖），运行器如实报 `MISSING`，改用「替换已有声明 / 更高特异性」后重新验证 —— no-op 变异本身被记录在案。
3. **独立复核**：见 `M4-PR.md §七`（reviewer 只读，对照台账 + 截图 + 断言，专找「声称改了但没改」）。
4. **自检发现的假改动**：`--bg-sunken` 一度是**未定义 token**（无效声明 = 假改动），由视觉走查 + 新增的「不许引用未定义 token」lint 抓出并修复。


### 11.8 M4 独立复核（reviewer 只读 → 修复 → 结论）

首轮 reviewer（subagent 只读，未运行构建/测试，结论基于源码逐行核对 + 冻结证据）：
**无 P1**；A/B/C/D/E/F/G/H 全部「已核实」，无「台账写了但代码找不到」或「旧断言被改成恒真」；发现 **2 条 P2 + 13 条 P3**。

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| **P2-1** | 新增「设置·通用」整页无 CSS：`.general-theme-group/-option/-label/-hint`、`.general-shortcuts/-row`、`.general-version`、`.settings-general-wrap` 在全仓 CSS 里一条规则都没有 → 三个主题项渲染成裸文字，**选中态无法分辨**；且设置页没有纳入四档×明暗走查 | ✅ 补 token 化样式（选中态 = 描边 + 底色 + 字重三重区分）；E2E 新增「选中态可辨（计算样式）」「快捷键清单有样式」断言 + **设置页四档×明暗截图**；`light-settings-*.png` / `settings-general-1440-{light,dark}.png` 已冻结 |
| **P2-2** | 台账写 web 227/227，但其引用的 `unit-all.log` 是 226/226，且缺「未定义 token」lint（最终代码没被完整回归覆盖） | ✅ 重跑 `pnpm -r test` → `unit-all-final.log`（web **228/228**）；台账改为指向新日志并说明 daemon 侧 1 条失败属第三方改动 |
| P3-1 | 交付仪式状态机就地永远停在 `playing`（idle→playing 触发 cleanup 取消 done 定时器；计数 interval 不清除） | ✅ 拆成两个 effect（idle→playing / playing→done），定时器不再被取消 |
| P3-2 | 仪式触发条件比裁决 C6 宽（merged / cancelled 也播） | ✅ 只在 `plan.status === 'ready_to_merge'` 时 armed |
| P3-3 | 仪式把「非 merged」一律标成需要你（琥珀） | ✅ 只有 `failed / merge_conflict / changes_requested / awaiting_review` 用琥珀；其余用中性灰点 |
| P3-5 | ⌘Enter 插话丢弃 steer 响应（`abort_resume` 时 UI 无说明） | ✅ `mode === 'abort_resume'` 时如实提示「已插话（中止并续跑）」 |
| P3-6 | 文件树搜索空态未补；lint 的空态断言是**白名单式**（扫不到未覆盖的空态） | ✅ 补文案；lint 增加**全量禁令**（活代码里不许再出现裸「暂无 / 无匹配 / 未找到匹配」，死代码 `DiffReviewPane` 除外） |
| P3-7 | 全宽审阅空态在「计划真的 0 文件」时说了假话（写「筛选无匹配」+ 无效的清除筛选按钮） | ✅ 分支：`files.length === 0` → 「这个计划还没有产生文件改动」；否则才是筛选空态 |
| P3-8 | E2E lint 覆盖偏弱：transition 白名单跑在「选择器 :: 属性」整串上（选择器含 color 会误放行）、`transition: all` 被跳过、`lintBlank` 单线采样、正文列量的是容器 | ✅ 白名单只查属性列表 + `transition: all` 视为违规；正文列改量 `.stream-inner`。`lintBlank` 仍是一条竖线采样（**登记**：多列采样留 M5） |
| P3-9 | 变异 `runner.log` 是 153 断言版（早于亮色四档） | ✅ 对最终 E2E 重跑三处变异 → `m4-mutation-a2/b2/c2/`，仍四档全红 |
| P3-10 | 台账/笔记数字小误差（lint 10 条 → 实为 13 条；组件 7 → 6） | ✅ 已更正为 13 / 11 / 6（web 合计 228） |
| P3-11 | 重构残留死代码（`LeftSidebar` 三个 useMemo + import；`Topbar` 格式） | ✅ 已清理（保留 `enabledAgents`——群成员弹窗仍在用） |
| P3-12 | 收件箱「新对话」行为被顺带改了，未登记 | ✅ 已登记（§11.4 最后一行） |
| P3-13 | 语义色 lint 比 07 §3.1 白名单宽（模糊正则） | ✅ 收紧为 07 显式白名单 + 4 个显式登记的 M4/M1/M2 选择器 |
| P3-4 / P3-8b | 系统日志「共 M 条」口径是「已加载消息派生」（初次 limit 200）；`lintBlank` 单线采样 | ⏸ 登记 M5（需要服务端事件窗口口径 + 多列采样） |

复核后重跑：**M4 E2E 195/195**（`m4-green14`）· web **228/228** · 三处变异四档全红（`a2/b2/c2`）·
M1 145/145 · M2 99/99 · M3 128/128 · browser-smoke PASS。**P2 全部清零**；P3 除两条登记 M5 外全部修复。

---

## 十二、M5 后端契约补洞核销（feat/m5-backend-contracts）

> 依据 07 §6 失败态 / §7 最小契约 / §9 决策记录 / §11.1 #6 / §12.4 安全评审 / §5.4 可撤销语义；
> 任务书 `M5-PLAN.md`；PR 见 `M5-PR.md`；安全评审见 `M5-MOBILE-SECURITY-REVIEW.md`。
> 证据：`evidence/m5-red/` `m5-red2/`（红）+ `m5-mutation-*/`（变异）+ `m5-room-mode-distinguishability/`（可区分性测量）
> + `m5-green5/`（最终绿 46/46 + 16 张走查截图）+ `m5-regression/`（全量回归）。
> 全量：shared 101/101 · desktop 4/4 · web 233/233 · daemon 874 pass/0 fail/2 skip ·
> tests/e2e tier3 23/24（T3-17 单独重跑通过）+ tier4 11/12（T4-12 基线红）· e2e-wave2 16/18（= 基线）·
> M1 145/145 · M2 99/99 · M3 128/128 · M4 195/195 · browser-smoke PASS · resilience PASS · **M5 E2E 46/46**。

### 12.1 M5 新增能力登记（**非移除**）

| # | 能力 | 07 依据 | 代码位置 | 契约测试 | 变异 | 状态 |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| N1 | 计划期 allowPaths 重叠检测（只拦**可能并行**的对，串行豁免） | §7 / §6 | `shared/src/mcp/allow-path-overlap.ts`；`daemon/src/planner/planner-mcp-tools.ts`（`propose_plan` + `update_plan_dag`） | shared 18 + daemon 7 | a/b/c/d | ✅ |
| N2 | 「提案被拦」卡片持久化（system 消息 + `metadata.planProposalRejected`，重载不丢） | §6 / P5 | `planner-mcp-tools.ts` `rejectProposalForAllowPathOverlap` | daemon 3 | e/f | ✅ |
| N3 | 「提案被拦」卡 + 三动作（合并 / 串行化 / 缩小路径 = 发指令给规划者） | §6 | `web/.../stream/PlanProposalRejectedCard.tsx` + `CenterEditorialStream` | web 4 + E2E（含「重载后仍在」「旧卡降级」） | g | ✅ |
| N4 | `plan.status_changed` 可选 `readiness: { mainAhead, conflictFiles, conflictCheckSupported }` | §7 | `planner-mcp-tools.ts` `submitFinalDelivery` | daemon 4 + E2E 同源 | h | ✅ |
| N5 | 被拒 hunk 仍在工作树、重跑验证结果不变 | §5.4 | M1 已有实现 | daemon 1（真实 git + 真实验证执行器，三次重跑一致） | i/j | ✅ **补验证** |
| N6 | 房间调性契约 `Channel.roomMode`（可选）+ REST DTO + 落库往返 + 提示词分支 | §7 / §4 S5 | `shared` 域/枚举/DTO；`db/repositories/channels.ts`；`group/delta-envelope.ts` | daemon 5 | m | ✅ 契约就绪，**不上屏** |
| N7 | 调性可区分性硬门禁（同一输入 × 3 调性 × 5 次；对抗「同意」率 <30%） | §4 S5 / §12.5 | `evidence/scripts/m5-room-mode-{prompts,measure}.mjs` + 测试断言冻结测量 | daemon 1（断言测量产物） | — | ✅ 实测 0% / 100% / 40% |
| N8 | 导演指令写侧（`senderType:'director'` + 信封标场外 `metadata.offstage` + 不触发回合） | §7 | `shared/api/channels.ts`；`group/group-service.ts` | daemon 3 | k/l | ✅ 写侧打通，**不上屏** |
| N9 | 移动端最小面（本地 HTTPS + 一次性配对码 + 短时效 token；只看 + 批准/拒绝） | §9 / §12.4 | `daemon/src/mobile/*`；`cli/m5-serve-config.ts`（默认不启） | daemon 12 + 真实 daemon 接线 1 | n/o/p-r2 | ✅ |
| N10 | gate / 证据台 / 收件箱同源显示冲突文件 + main 前进数 | §11.1 #6 | `web/lib/merge-gate.ts`、`PlanDeliveryCard`、`PlanChangesSummary` | E2E 断言 | — | ✅ |

### 12.2 M5 决策记录（含被否方案）

| 议题 | 采纳 | 被否 | 理由 |
| :-- | :-- | :-- | :-- |
| ⑥ `pi` 权限形态 | **取消** | 写 `autoAllowed` + 画 perm-auto | 07 §6/§13 的「pi 不能挂起」前提已被 pi-RPC 推翻（probe 按 binary 认证返回 `interactiveApproval: cert.certified`）；「已放行」形态会变成假话。E2E 加反向断言。**07 的前提在此回写为「已不成立」** |
| ① 三处偏差 | 认可 | — | ① 只拦可能并行的对（否则 §6 的「串行化」补救自相矛盾）；② `update_plan_dag` 也拦（防绕过）；③ 前端卡片 = 「提案被拦」+ 三动作 |
| ① 卡片持久化 | `senderType:'system'` 消息 + `metadata.planProposalRejected` | 只发事件 | 事件不持久 → 重载即丢；卡片正文是中文事实摘要，内部文本不上屏（P5） |
| ② 事件形状 | `plan.status_changed` 加**可选** `readiness` | 新事件 | 向后兼容；旧载荷继续通过；检测失败/非 Git 计划**不发**该字段（不编造「无冲突」） |
| ④ 调性 | 契约 + 提示词分支 + 可区分性测试；**本阶段不上屏** | 做 UI | 07 §9：调性/轮次/导演本轮不做 UI；假开关比没有更糟 |
| ⑦ 移动端 | 只读 + 批准/拒绝；`allow_once`/`deny`；默认不启 | 完整移动端 / PWA | 零构建零部署；不放大授权面（不提供本会话允许）；无 diff（07 §9） |
| P0-1 / P0-2 | **先不开**（保持登记未修） | M5 顺手修 | owner 裁决；两条在 M5 期间不宣称已修 |
| P1-2 死代码 | 先迁覆盖 → 再删 | 直接删 | 删了会掉 `expectedSha` + 409 `REVERT_CONFLICT` 的网页覆盖 |
| P1-3 原型 | **不改** | 同步 token | `prototype/` 是冻结证据（sha256 清单），改它会让存证失效；**原型冻结，不再同步** |

### 12.3 M5 测试调整清单（旧断言变更，逐条引用 07）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `packages/shared/src/api/api.test.ts` | `PostChannelMessageRequestSchema` 的 `director → success === false` 旧断言 → **接受**（`senderType` 仍默认 `user`；`agent`/`system` 继续拒绝） | 07 §7「导演指令：POST messages 接受 `senderType:'director'`」 |
| `packages/shared/src/events/events.test.ts` | M5 事件数 15 → 16（+`plan.proposal_rejected`） | 07 §7 计划期重叠检测 |
| `packages/daemon/src/planner/m5-allow-path-overlap.test.ts` | 「被拒不得产生副作用」的 fake `messagesRepo.create` 由 `unexpected` 改为记录（卡片消息是唯一允许的副作用） | 07 §6（计划期拦 + 用户要能看见） |
| `packages/web/src/m2-ws-diff-remediation.test.tsx` | AD-14 用例名 `DiffReviewPane` → `RightWorkbench`（渲染目标本来就是活路径） | 07 §8.2 #7/#13 |
| `packages/web/src/m4-challenger-web.test.tsx` / `m4-ux-remediation.test.tsx` | 渲染目标 `DiffReviewPane` → `RightWorkbench` | 07 §8.2 #7/#13（P1-2 覆盖迁移） |
| `packages/web/src/m3-diff-worktree.test.tsx` | 文件清单去掉已删除的 `DiffReviewPane.tsx` | 同上 |
| `packages/web/src/m4-polish-lint.test.ts` | 死代码守卫由「不得有生产 import」改为「文件不得存在 + 不得回流」；空态禁令去掉 DiffReviewPane 豁免 | 同上 |
| `packages/web/src/merge-gate.test.ts` | 冲突 gate 原因断言 → 带冲突文件 + main 前进数 | 07 §11.1 #6（同源数字） |
| `tests/e2e-wave2/suites/w2-05…` #3 | 「两个并行子任务改同一文件制造执行期冲突」→ 改为**串行** + 集成工作树冲突提交（保留 `worktree.merge_conflict` + continue 覆盖） | 07 §6/§7（计划期拦截优先） |
| `tests/e2e-wave2/browser-smoke.mjs` | 注释/断言文案里的 `DiffReviewPane` → 「侧栏 diff 面板」 | 同 P1-2 |
| `tests/e2e-wave2/m5-contracts.mjs`（新） | M5 验收 E2E（46 断言，四档 × 明暗 + 反向断言 + 对比度硬断言） | 07 §6 §7 §11.1 #6 §4 S5 P5 |

### 12.4 M5 验收证据索引（只增不改）

| 目录 | 内容 |
| :-- | :-- |
| `evidence/m5-red/` | ① 重叠检测红（shared / daemon） |
| `evidence/m5-red2/` | 卡片持久化红 · plan readiness 红 · 导演写侧红 · 调性红（缺符号）· 移动端红（模块缺失）· E2E 调试截图 |
| `evidence/m5-mutation-a..d/` | ① 重叠检测四处变异（原工作区产物，原样冻结） |
| `evidence/m5-mutation-e/f/g/h/i/j/k/l/m/n/o/p/q/r*/` | M5 各能力变异（含两处**运行器缺陷**的诚实记录：`e-r2` 单行红判据漏检、`g` 增量构建把变异判为最新 → 改为干净重建 + 失败块判据后重跑 `e-r3`/`g-r2` 全红） |
| `evidence/m5-room-mode-distinguishability/` | prompts.json（真实代码路径生成的提示词）+ runs/（15 份独立提示）+ replies.json（15 次真实模型回复）+ results.json + VERDICT.txt |
| `evidence/m5-green1..5/` | M5 E2E 绿（`m5-green5` 为最终冻结：46/46 + 16 张四档×明暗截图 + ASSERTIONS.json + network-log.txt） |
| `evidence/m5-regression/` | unit-all / wave2 / wave2-final / e2e-tier / e2e-tier3-retry / e2e-tier3-t317-retry / e2e-tier4 / m1 / m2 / m3 / m4 / browser-smoke / resilience |
| `evidence/scripts/` | `m5-overlap-mutations.mjs`（原有）+ `m5-mutations.mjs`（M5 全量变异运行器）+ `m5-room-mode-prompts.mjs` / `m5-room-mode-measure.mjs` |

### 12.5 M5 独立复核（reviewer 只读 → 修复 → 结论）

首轮 reviewer（subagent 只读，未跑测试，逐行核对源码 + 冻结证据）：**未发现「声称改了但没改」，
也未发现「旧断言被改成恒真」**；P0-1/P0-2 正确保持登记未修；分支不含同事的 pi-RPC 提交（reflog 佐证）。
发现 1 条 P1 + 3 条 P2 + 2 条 P3，逐条处置：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| **P1-1** | 移动端 Origin 守卫用**绑定地址**（默认 `0.0.0.0`）做全等比较 → 手机以 LAN IP 访问时所有写操作与 `/m/pair` 都会 403 `CROSS_ORIGIN`；测试只测了恶意 Origin，从未测合法同源 | ✅ 修复：期望 origin 改为由**本次请求的 Host 头**推导（跨站请求的 Host 由浏览器固定为攻击目标，仍会 403）；补契约用例「合法同源 Origin → 放行 + 伪造跨站 Origin 仍 403」；安全评审 §6 同步 |
| **P2-2** | 安全评审 §1 T7 写了「每 token 速率限制；配对端点独立限流」，实现里**没有**限流 | ✅ 文档订正为如实：请求体 16 KiB 上限 + 配对码 5 次错误作废，**无速率限制** |
| **P2-3** | ⑥ 取消后，「越界已放行」卡（M2/M3 D3=A）仍在产品里且**未登记**；M5 E2E 的反向断言只查线程/圆桌，看不到收件箱 | ✅ 修复：卡片改为**数据驱动**——只有 doctor `capabilities.interactiveApproval === false`（确知不能挂起）才上屏；能挂起 / 能力未知 → 不上屏（不说假话）。新增单测 2 条（能挂起不上卡、能力未知不上卡）；E2E 反向断言扩到 `#inbox-view`；台账登记见 §12.6 |
| **P2-4** | 事件 readiness 的注释写「让收件箱/证据台/gate 在第一帧就拿到」，但 Web 侧仍以 `/review` 为权威（事件无前端消费者） | ✅ 注释订正为如实（事件侧同值，供非 Web 消费者/审计；Web 以 `/review` 为准） |
| P3-5 | 「提案被拦」卡对 `update_plan_dag` 被拒不准确（正文写「计划没有改动」，卡片恒写「没有创建」） | ✅ metadata 增加可选 `planStillExists`，卡片据此切换文案 |
| P3-6 | reviewer 无法执行 `git log --stat` / `git ls-files` | ✅ 主代理复核：`git diff --name-only d2e05bc..HEAD` 共 377 个文件，**零** 命中 `drivers/pi / permission-broker / driver-runs / startup-reconciler / PI-RPC / fake-pi` |

复核后重跑：shared 101/101 · desktop 4/4 · web **235/235** · daemon **875 pass / 0 fail / 2 skip** ·
M5 E2E **50/50**（`evidence/m5-green6`）· M2 E2E 99/99（越界卡改为数据驱动后回归）· 其余见 `M5-PR.md §六`。

**第二轮复核（聚焦首轮修复，只读）**：5 条修复的**实现全部核实**；指出 8 条「测试锁定 / 文档同步 / 防御性」问题，
全部已修（无 P0/P1 运行时问题）：

| 编号 | 问题 | 处置 |
| :-- | :-- | :-- |
| R2-1 (P2) | P1-1 的新用例 Host ≡ 绑定地址（都用 127.0.0.1），回归到旧实现照样绿 | ✅ 用例改为**绑定 0.0.0.0 + 客户端连 127.0.0.1**（Host ≠ 绑定地址）；变异 n-r3 复核仍红 |
| R2-2 (P2) | 越界卡新 gate 架空了两条旧用例（不传能力 → 断言恒真） | ✅ 两条用例补 `interactiveApprovalByAdapter: { pi: false }` |
| R2-3 (P3) | M5 E2E 反向断言命名与实际视图不符（⌘1 是收件箱不是线程） | ✅ 断言与注释改为如实按视图命名 |
| R2-4 (P2) | `planStillExists === true` 分支零覆盖 | ✅ daemon 补断言（update_plan_dag 被拒落库 metadata + 正文「计划没有改动」）；卡片单测补 true / undefined 两条 |
| R2-5 (P3) | `planStillExists` 未知时卡片写「没有创建」（对历史 update_plan_dag 卡是错的） | ✅ 未知时不下结论：「计划是否已创建，以线程里的实际状态为准。」 |
| R2-6 (P3) | inbox-store 直接解引用 `capabilities.interactiveApproval`（缺字段会让整次 refresh 报错） | ✅ 改可选链（缺失 = 未知 = 不上卡） |
| R2-7 (P2) | 安全评审 §1 T4 / §4 仍写「Origin 必须等于本服务自身 origin」 | ✅ 两处同步为「等于 `https://<本次请求 Host 头>`」+ DNS rebinding 防线说明 |
| R2-8 (P3) | 评审文档的用例计数过期（12 → 实际更多） | ✅ 已更正 |

**二轮复核后重跑**：web **237/237** · daemon 875/0/2skip · shared 101/101 · desktop 4/4 ·
M5 E2E **50/50**（`evidence/m5-green7`）。**复核问题清零**（无遗留 P1/P2）。

### 12.6 M5 遗留（登记，不阻塞）

| 编号 | 事项 | 处置 |
| :-- | :-- | :-- |
| M5-P0-1 | 系统日志「共 N 条」口径不诚实（初始 limit 200） | **保持登记未修**（owner 裁决）；真修需要 07 §7 的 `GET /api/events?channelId=…&kind=internal` |
| M5-P0-2 | 「无 >200px 纯白」断言单线采样 | **保持登记未修**（owner 裁决） |
| M5-P3-1 | 调性 / 导演契约已就绪但无 UI 入口 | 登记；是否上屏由后续里程碑决定（07 §9 本轮不做） |
| M5-P3-5 | 「越界已放行」卡已改为数据驱动（只有确知引擎不能挂起才上屏）；本分支 pi 确实不能挂起，pi-RPC 落地后该卡会自动不再上屏 | 已处置（复核 P2-3）；无需再手工改 |
| M5-P3-2 | 移动端未做证书钉扎 UI / 扫码入口 / 推送 | 登记；本轮只做「看 + 批准/拒绝」 |
| M5-P3-3 | ① 之后「并行改同一文件」的执行期 merge_conflict 只能由历史计划/外部改动触发 | E2E 改为串行 + 集成冲突；daemon 单测仍覆盖该路径 |
| M5-P3-4 | 可区分性测量的应答器是 pi 子代理（worker profile），非产品内真实引擎 | 如实登记；重跑脚本已冻结 |
