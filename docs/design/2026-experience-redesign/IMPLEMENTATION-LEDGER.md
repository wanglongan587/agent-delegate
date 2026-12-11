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
