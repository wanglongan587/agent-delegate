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

### 4.1 红→绿
- 单元红：shared 解析器 / merge-gate / review-bench 组件测试先写（引用未实现模块）。
- E2E 红：`evidence/m1-red/` —— 现有构建计划卡仍写「查看右侧审阅」，全宽审阅不存在（首条断言红）。
- 绿：`evidence/m1-green7/` **138/138**（最终冻结）；runner 日志 m1-green7-runner.log。
  中间调试迭代 m1-green/2/3/4/5/6 保留（append-only），m1-green7 为权威绿快照。
- 修复的三个真实缺陷（非测试调整）：
  ① review-store.loadReview 先 loadPlanDetail 再 loadPlanDiff（否则读到提案期陈旧 plan、工作树路径 null 误判已回收）；
  ② prepare 空 diff 不作有效缓存（待批准→待验收转换时侧栏摘要缓存的空 diff 会阻止重加载）；
  ③ 待验收计划集成工作树 HEAD 短暂落后 ref → loadReview 有界重试（5×400ms）避免交付卡闪现 +0。

### 4.2 变异验证（三处，全部变红后恢复，runner 日志冻结）
- A：代码行改回 pre-wrap/break-all → 「不折行·压力行 white-space=pre」红（whiteSpace=pre-wrap, singleLine=false）。evidence/m1-mutation-a/ + -runner.log。
- B：删冲突 gate 道（if(false&&…)）→ 「全宽审阅·冲突 gate 原因」红（gate 理由变成「还有1个hunk未决定」）。evidence/m1-mutation-b/ + -runner.log。
- C：hunkDecisionState 忽略真实决定恒返 pending → 「hunk真状态·接受后=accepted」红。evidence/m1-mutation-c/ + -runner.log。
- 恢复后重跑全量 E2E 138/138（m1-green7）。

### 4.3 全量测试（最终构建）
- shared 65/65；daemon 829 pass/0 fail/2 skip；web 142/142；desktop 4/4。
- tests/e2e 276/276。
- e2e-wave2 16/18（2 红 = 基线遗留 P1：w2-05#4 / w2-09#2 create-pr git push exit 3221225477，与 M0 基线一致，冻结 m1-wave2.log）。
- browser-smoke PASS；executor-recovery PASS（exit 0）；execution-resilience gate PASS + verify PASS（首跑子进程超时为 flaky，重跑 exit 0）。
- M1 E2E 运行期 pageerror=0、console.error=0。
- 测试调整（逐条引 07）：db.test EXPECTED_TABLES 31→32 / channel-adapter-override 迁移版本 7→8（V8 新表，机械计数）；
  m3-diff-worktree / workbench 计划通道侧栏断言改为非计划通道（#7/#13 侧栏不再承载计划 diff/合入）；F1 改为「计划通道侧栏无合入按钮」结构性断言。

### 4.4 视觉走查（analyze_image 逐张审图，evidence/m1-green7/）
六项：层级 / 对齐间距 / 字阶 / 色彩语义 / 动效动机 / 无死白裁切。

- **review-1440 / review-900（全宽审阅）**：五区层级清晰（顶栏→统计/视图→筛选→大纲+代码→合入区）；
  8px 栅格对齐良好；代码行不折行（120列压力行延伸至卡片右缘横向滚动，几何断言 scrollerScroll>scrollerClient 证实）；
  900px 大纲退化横向 chip、代码占满宽、底部合入+说明完整。✓
  - 字阶：模型目测「待验收chip/hunk头/说明 ~12px」为估算误差——E2E 计算样式断言实测 min=13px（worst=chip--attend:待你验收），全部 ≥13px。✓
  - 色彩：琥珀仅「待你验收」；绿/红限 diff 增删与接受/拒绝；钴蓝限审阅/合入动作。hunk「已接受」按钮钴蓝（动作）vs 文件级「已接受」绿chip（状态）为原型既定双轨，非误用。✓
  - 模型指「左栏下部死白」为 2 文件演示数据边界（真实多文件计划填满）；「未看的全部接受 0未看无禁用态」→已修复（disabled when pending=0）。
- **05-merge-receipt（回执）**：目标/方式/内容/冲突/批量/撤销六标签栏+拒绝hunk处置补充段（验证栏条件出现，失败态见08）；
  数字自洽（2接受1拒绝·+2−2，与统计条/文件hunk一致）；撤销诚实（整批 git revert -m 1、不能单独撤子任务）；无「自动解冲突」类假承诺；弹窗完整对齐。✓
- **08-failure-conflict（失败态）**：验证失败四件套（重跑/换人/看终端/override）+冲突三件套（让agent解/看冲突/放弃）齐全；
  失败行一眼「发生什么+做什么+能不能不管」（冲突不可绕过，gate强制）；合入disabled+琥珀gate原因；红/琥珀克制。✓
  （模型指「两条重复气泡」为 E2E 轻推消息真实重发，非渲染bug；对话区下部留白为少消息演示边界。）
- **11-thread-dropped（放弃）**：「integration/… 已删除 · 改动已丢弃 · main 未被改动 · 不可恢复（除非让agent重做）」；全图无「已合入」字样；中性灰信息条语义准确。✓
- **theme-dark-thread（暗色）**：主文字近白on近黑对比充足；琥珀警告徽章突出；无纯白刺眼块/裁切/溢出；合入回执绿勾可辨。
  模型指小号次要灰字（「变更」「已完成」「4/4引擎可用」）对比 ~4.0–4.8:1 临界——这些是**基线既有元素**（DelegationList/侧栏引擎胶囊），
  属 §11.1 #21 明暗对比度打磨（M4 范围）；M1 新增元素（chip/gate-why/delivery）用 sig token 对比达标。「发送」灰on灰为输入空禁用态，语义正确。
- **动效动机**：M1 仅 review-file 入场 160ms opacity/transform，prefers-reduced-motion 退化；无循环动画。✓

走查结论：M1 新增界面六项达标；遗留观感（基线次要灰字对比、少消息死白）属 M4 打磨范围，不阻塞 M1。

### 4.5 独立复核
首轮 reviewer（subagent 只读）：10 项核心声称全部核实为真（无假装改了）；5 条 P2 + 10 条 P3。
P2-1..P2-5 全部修复（服务端 bulk 持久化 V9 / 待批准状态词如实 / 数字同源 / 失败行动真调契约 / 截断门禁）；
P3-1/2/5/9 已修，余 P3 登记在案。修复后 web 143/143、daemon 829 pass/0 fail、M1 E2E 145/145（m1-green9，+7 P2 回归断言）。
详见台账 §8.6。二次复核聚焦 P2 修复是否真实落地。