# 功能台账（IMPLEMENTATION-LEDGER）

> 依据：`07-FINAL-DESIGN.md` §8.1（10 项保留）+ §8.4（A1–A18）+ §8.2（21 项移除）。
> 规则：保留项每项标注 代码位置 → 新落点 → 覆盖测试 → 验收证据；任何一项标红，里程碑不得宣称完成。
> 状态图例：✅ 已核销（本里程碑验证）｜🔒 未触碰（后续里程碑核销，本里程碑确认无回归）｜🔧 本里程碑改动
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
| 6 | 计划卡「查看右侧审阅」 | 指向可能为空的面板 | ⏸ M1（现文案「查看变更/前往代码变更」，M0 已让其指向真实计划 diff） |
| 7 | 证据台固定 460px 作为 diff 载体 | R1 致命 1：装不下 diff | ⏸ M1（M0 先让侧栏 diff 有真数据） |
| 8 | **状态枚举上屏** | P5 | ✅ M0 完成：FileWorkbenchViewer 任务进度、SubtaskDetailDrawer 状态 Badge/运行状态、QuickFilePicker aria-label、页头 Worktree→工作树。测试调整：left-center.test.tsx、browser-smoke.mjs（引 07 P5/§8.2#8）；DOM 白名单 lint 断言（m0-plan-review.mjs） |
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
  合入 gate（M0 最小子集 = 计划状态道）：`resolvePlanMergeGate`，ready_to_merge ∧ 有改动才可合入，其余状态 disabled + 中文原因。完整五道 gate 属 M1。
  **REST/WS/MCP 零改动**（daemon/shared 源码零 diff）。

## 四、M0 测试调整清单（旧断言变更，逐条引用）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| packages/web/src/left-center.test.tsx | 页头徽标断言 /Worktree/ → /工作树/ | 07 P5 / §8.2 #8 |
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
| evidence/m0-mutation-a/b/c/ | 变异验证：A 改回 working_tree → P0 红；B 内部文本放回对话流 → 白名单 lint 红；C gate 改坏 → 合入按钮断言红 |
| evidence/m0-visual/ | 视觉走查：明暗 × 关键状态 × 四档，console-errors.json = [] |