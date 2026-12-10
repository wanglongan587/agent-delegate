# M1 工作笔记（验收台：全宽审阅 + hunk 真决定 + 五道 gate + 回执 + 失败态 + 子任务抽屉）

> 权威依据：`07-FINAL-DESIGN.md` §4 S3/S4、§5.3/§5.4、§6、§7（hunk 决定 / 合入语义 / 冲突前置检测）、
> §8.2 #6/#7/#9/#12/#13/#21、§8.4 A3/A7/A13/A14/A15/A17、§10 M1、§11.1。
> 活规格：`prototype/app.js`（renderFullReview / planGate / totals / renderMergeDialog / renderDropDialog）+ `prototype/styles.css`。
> 前置：M0 已完成并三轮复核通过（feat/m0-hemostasis @ 007855c，37/37 断言，全量绿）。本分支从其切出。

## 0. 开工前现场盘点

- `git status`：工作区干净（仅 `.scratch/` 未跟踪，不入库）。M0 分支已把会话前遗留改动封存为基线提交 43f99be，
  其后 M0 提交全部叠加。**M1 继续遵守：不 revert / 不覆盖 / 不格式化掉任何遗留改动**（engine-availability / 恢复横幅 / 执行韧性）。
- 本次产出分支：`feat/m1-review-bench`。提交按逻辑里程碑切分（契约 → daemon → web → 测试调整 → 文档证据），禁止巨型 commit。

## 1. 范围锁定（本次只做 M1）

做：全宽审阅（⌘⇧\ / Esc）、hunk 级真决定（daemon 契约）、五道合入 gate、回执式确认（七栏）、
三种可撤销语义、交付三态（pending/merged/dropped）、失败态（验证失败 / 冲突）、子任务抽屉（A3）、
侧栏「变更」改摘要+跳转（§8.2 #7/#13）、计划卡按钮改名（#6）、批量接受移筛选行+显式确认（#12）、
撤销措辞收口（#9）、右栏重复计数块（#21，计划通道）、语法高亮 token 化、sig 色彩 token 迁移。

不做（M2–M5）：收件箱、在场三态全局化、圆桌、记忆与规则、命令面板、首启、动效打磨、
计划期重叠检测、房间调性、导演指令、pi 权限形态、移动端。

**契约缺口诚实处理**：`无进展`（stalled 判定）与 `计划需修订`（revising 状态）在 daemon 无契约
（07 §7 子任务实时进度行 / §12；07 §10 M1 失败态仅列「验证失败 / 冲突」）。按用户铁律
「契约未就绪的能力，前端一律不显示入口」，M1 不画这两个假入口；台账登记，留 M5 契约就绪后补。
`重跑验证 / 换人重跑` 复用既有 continueSubtask / reassignSubtask 契约（A3 红线，真实可用）。

## 2. 关键实现决策

### D1 · hunk 身份与共享解析器
hunkKey 沿用 M0 解析器键 `legacy-<filePath>-<index>`。把 `planDiffToScopedDiff` 从 RightWorkbench
抽到 shared（`parsePlanDiffToScopedDiff`），web 与 daemon 用同一解析器 → 键位一致，决定可跨端写回。
索引键在 diff 变化后可能失配：**合入时失配的 rejected 决定 → 409 HUNK_DECISION_ORPHANED，拒绝静默跳过**（诚实）。

### D2 · daemon 最小契约（07 §7 第 2/4 行，先写契约测试）
- `POST /api/plans/:id/hunks/:hunkId/decision`，hunkId = encodeURIComponent(hunkKey)（router 先分段后 decode，%2F 安全）。
  body `{ decision: 'accepted' | 'rejected' | null }`（null = 撤销决定回到未看）。
  仅 `ready_to_merge` 可写（其余 409）；键必须存在于当前计划 diff（否则 404）。
- `GET /api/plans/:id/review` → `{ planId, decisions[], mergeReadiness }`；
  mergeReadiness = `{ mainAhead, conflictFiles[], conflictCheckSupported, checkedAt }`
  （`git rev-list --count` + `git merge-tree --write-tree --name-only`，git ≥ 2.38；本机 2.54）。
  folder/virtual/工作树已回收 → mergeReadiness = null（不假装检测过）。
- 持久化：migration V8 `plan_hunk_decisions(plan_id, hunk_key, decision, updated_at)`，级联删除。
- `mergePlan` 增量：存在 rejected 决定时
  ① 仅支持 `merge_commit` + clean_head 基线（其余 409 HUNK_SKIP_UNSUPPORTED，诚实）；
  ② 重取 diff 校验全部 rejected 键（失配 409）；
  ③ 在 integration head 上建**临时 detached worktree**，reverse-apply 被拒 hunk 补丁 → delivery commit；
  ④ 合入 delivery commit；**integration 工作树原样保留**（被拒 hunk 仍在工作树，重跑验证不变）；
  ⑤ 响应增量字段 `skippedHunkCount` / `retainedIntegrationWorktreePath`（可选默认，向后兼容）。
  无 rejected 决定 → 走原路径，零行为变化。

### D3 · 前端全宽审阅
- 独立 surface 状态（review-store）：打开时侧栏/舞台/Topbar 让位，证据台拿满宽；Esc / 返回对话退出。
- 守卫：当前线程有计划才可进入（无计划 → toast 拒绝，快捷键不生效）。
- 数据自包含：进入时 loadPlanDiff + GET review + plan detail；hunk 决定写 daemon 后同步本地 state。
- 渲染完整性硬断言：每文件渲染行数 === 数据行数；每个 hunk 头在 DOM；评论框完整可见；四档视口。
- 代码行 `white-space: pre` + 横向滚动；双栏/统一切换；文件筛选；左侧大纲跳转；
  语法高亮复用 `renderHighlightedLine`（tok-* class，颜色 token 化）。
- 总计只统计未拒绝 hunk；文件状态由 hunk 推导（全接受/全拒绝/部分/未看）；数字同源（一个 selector）。
- 「未看的全部接受」在筛选行，点击后 gate 增加「批量接受已确认」道（显式 checkbox）。
- 合入五道 gate（顺序同原型 planGate）：交付态 → 计划状态 → 冲突 → 全部 hunk 已决定 → 验证失败 override → 批量确认。
- 回执七栏：目标/方式/内容/冲突/验证/批量/撤销；有 rejected 时如实写「工作树保留未回收」。
- 放弃交付 = `cancelPlan(cleanupWorktrees:true)`（ready_to_merge 可取消，已核实 plan-service L901）；
  回执三行（将丢弃/不可恢复/main 不受影响）；放弃后显示「已删除 · main 未被改动」，禁止「已合入」。
- 文件评论：提交后作为真实消息发给规划频道（POST messages，规划者下一轮可见），UI 留评论列表。不承诺不存在的机制。

### D4 · 侧栏与线程
- 计划通道的「全部更改」tab → 摘要（文件清单 +N −M + 决定 chip）+ 三层 DAG（节点点击开 SubtaskDetailDrawer，
  复用 chat-store.openSubtaskDrawer）+「全宽审阅」按钮；**不渲染 diff 行 / hunk 按钮 / 合入按钮**（#7/#13）。
- 单文件 diff 视图（文件 tab）保留：阅读 + 文件级还原/撤销还原（A7/K2/A17 不动）。
- 无计划通道：侧栏行为完全不变（零回归）。
- 线程 ready_to_merge 横幅 → 交付卡（证据三件套 + 失败行动 + gate + 全宽审阅 + 合入…）；
  merged → 合入回执行；cancelled（已批准过）→ 放弃回执行。历史计划卡不再永远「待批准」（现有 PlanApprovalCard 只在 awaiting 渲染，保持）。
- PlanApprovalCard「查看右侧审阅」→「全宽审阅」（#6）。

### D5 · 色彩与排版
- tokens.css 增 `--sig-verify/-solid/-attend/-add/-del` + soft 变体 + `--tok-*`（明暗四段同现有模式）；
  review.css 只用 token；workbench.css 的 tok-* 裸 hex → var(--tok-*)。
- `--sig-attend` 只用于「需要你」选择器（交付卡 chip / gate 冲突失败行 / 待验收标记）；自动 lint。
- 全部新 UI ≥13px；lucide 图标；零 emoji；动效只动 opacity/transform（入场 @starting-style，reduced-motion 退化）。

## 3. 验收与证据计划

- 红：`tests/e2e-wave2/m1-review-bench.mjs`（新）先对现有构建跑 → 全宽审阅不存在 → 红，冻结 evidence/m1-red/。
  单元红：shared 解析器 / daemon 契约 / web gate 矩阵测试先写先红。
- 绿：实现后 E2E 全绿（四档视口渲染完整性 + gate 逐道正反向 + 回执自洽 + 合入后刷新 + 放弃不显示已合入 + console/pageerror=0）。
- 变异（≥3 处）：① 代码行改回折行/overflow:hidden → 几何断言红；② 删冲突 gate 道 → gate 断言红；
  ③ hunk 状态写回原始数据（拒绝不生效）→ 真状态断言红。冻结 runner 日志。
- 全量：shared / daemon / web / desktop 单测 + tests/e2e + e2e-wave2 套件 + browser-smoke + executor-recovery + resilience gate。
- 视觉走查：四档 × 明暗 × 关键态截图，逐张审图（analyze_image），六项走查记录。
- 台账：IMPLEMENTATION-LEDGER.md 增 M1 列；28 保留逐项核销；移除 #6/#7/#9/#12/#13/#21 附理由与测试调整。
- 独立 reviewer（subagent 只读）：「声称改了 vs 实际改了」对照，问题清零后收尾。
- 旧断言调整（逐条引 07）：m0-plan-review.mjs 合入路径改经全宽审阅（#7/#13）；其余见台账。

## 4. 执行记录（追加式）

（开工后逐条追加）