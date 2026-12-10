# M0 工作笔记（止血：P0 diff 接入 + 内部文本收口 + 状态中文化）

> 权威依据：`07-FINAL-DESIGN.md` §7（计划作用域 diff 仅前端接入）、§8.2 #8/#14/#16、§10 M0、§11.1 #11/#21、P5。
> 本笔记记录现场保护、复现证据、实现决策与验收结果。证据目录只增不改。

## 0. 开工前现场盘点（2026-12-10，main @ 7fb2146）

会话前遗留未提交改动（**不是本次任务的产出，也不是设计要移除的**，一律叠加、禁止 revert/覆盖）：

### 已跟踪文件修改（24 个，+611 −147）
| 文件 | 遗留改动内容（摘要） |
| :-- | :-- |
| README.md | +4 行（执行韧性相关说明） |
| package.json | +1（`test:resilience` 脚本） |
| packages/daemon/src/cli/m5-commands.test.ts | 测试适配 |
| packages/daemon/src/db/migrations.ts | +12（迁移增量） |
| packages/daemon/src/db/repositories/channels.ts | +30（channel 仓储扩展） |
| packages/daemon/src/doctor/doctor-service.ts(+test) | doctor 扫描调整 |
| packages/daemon/src/doctor/m6-scan-budget.test.ts | 测试适配 |
| packages/daemon/src/group/envelope-router.test.ts | 测试适配 |
| packages/daemon/src/group/group-service.ts | +12 |
| packages/daemon/src/group/phase2-group-l1-and-ux.test.ts | 测试适配 |
| packages/daemon/src/planner/dag-orchestrator.ts | +36（执行韧性） |
| packages/daemon/src/server/m5-routes.test.ts | 测试适配 |
| packages/daemon/src/services/builtin-presets.ts | +6 |
| packages/shared/src/api/channels.ts、domain/channels.ts | +2/+1（契约增量字段） |
| packages/shared/src/drivers/index.ts | +1（导出 availability） |
| packages/web/.../LeftSidebar.tsx | +43（引擎可用性相关） |
| packages/web/.../EnginesView.tsx | ±32（engine-availability 接入） |
| packages/web/.../CenterEditorialStream.tsx | +195（恢复/韧性 UI） |
| packages/web/.../UnifiedComposer.tsx | +219（**A16 引擎恢复横幅**，07 §8.4 明确保留） |
| packages/web/.../app-store.ts | +52（runtime run 计数去重、限流刷新） |
| packages/web/.../workbench.css | +57（恢复横幅样式） |
| tests/e2e-wave2/browser-smoke.mjs | +22（seedAuth、发送按钮诊断） |

### 未跟踪新文件
- `.scratch/`（临时诊断产物，**不入库**）
- `docs/design/2026-experience-redesign/`（设计定稿 + 原型 + 证据，13MB）
- `docs/design/EXECUTION-RESILIENCE-AND-PRODUCT-AUDIT.md`
- `packages/daemon/src/db/channel-adapter-override.test.ts`
- `packages/shared/src/drivers/availability.ts(+test)`
- `packages/web/src/app-runtime-status.test.ts`、`packages/web/src/engine-availability.test.ts`
- `packages/web/src/client/lib/engine-availability.ts`
- `scripts/run-pnpm-command.mjs`、`scripts/verify-execution-resilience.mjs`
- `tests/e2e-wave2/executor-recovery.mjs`、`tests/execution-resilience.gate.test.mjs`

### 保护策略
1. 新建分支 `feat/m0-hemostasis`。
2. 先把上述遗留改动原样做成一个**明确标注的基线提交**（`chore(baseline): preserve pre-session uncommitted work`），
   不声称是本次产出；`.scratch/` 不入库。此后 M0 的每个提交都只含本次改动，diff 干净可审。
3. 对任何文件的修改都在遗留改动之上叠加；不动 engine-availability / 恢复横幅 / 执行韧性逻辑。

## 1. P0 复现（证据：evidence/m0-before/）

运行 `node scripts/plan-ui-diag.mjs`（evidence/scripts/plan-ui-diag.mjs 的逐字副本，
因原脚本相对路径按仓库根一级目录设计，复制到 scripts/ 下运行；冻结证据文件未改）：

- `plan status ready_to_merge`；API `GET /api/plans/:id/diff` 有数据：`src/a.ts +2 -1`。
- 浏览器网络日志：全程只轮询 `/api/workspaces/:id/diff?scope=working_tree`（全部空），
  **从不请求 `/api/plans/:id/diff`**。
- 作用域下拉只有「所有更改 | 上一轮更改」，value=working_tree。
- 面板文本：「当前工作区暂无文件变更。」+ 裸枚举 `merged` + 对话流泄漏
  `Planner MCP phase complete (...)` / `Planner MCP turn acknowledged.`。

## 2. 实现决策

1. **计划 diff 接入走 `/api/plans/:id/diff`**（07 §7 明文）：plan-store.loadPlanDiff →
   PlanDiffResponseSchema 校验 → 既有 planDiffToScopedDiff 解析 → 写入 all_plan 作用域键。
   后端另有 `/api/workspaces/:id/diff?scope=all_plan`（更富的 hunks/canApply），未采用：
   设计指定 plans 路由，且 M0 不动后端；M1 可评估切换。
2. **默认作用域**：有活跃计划（非 cancelled）→ all_plan；用户显式选择按频道记住；
   无计划 → working_tree。纯函数 resolveDefaultDiffScope 可单测。
3. **合入 gate（M0 最小）**：只做「计划状态」一道（resolvePlanMergeGate）；
   完整五道 gate 需 hunk/冲突契约，属 M1，不画假开关。
4. **内部文本分类器保守整条收口**：命中即整条进系统日志，不做部分可见猜测；
   用户消息永不过分类器。新增 plan_receipt（daemon formatPlanProposalMessage 的
   「Proposed Execution Plan / Plan ID / Status」回显，结构化计划卡已由 PlanApprovalCard 渲染）。
5. **系统日志停靠**：布局流内 flex 兄弟节点（stream 与 composer 之间），几何断言保证不遮挡；
   搜索/类型过滤/复制全部（clipboard + execCommand  fallback）。
6. **状态词典**：STATUS_DICT 逐字沿用 prototype/data.js；后端枚举→中文映射收口在 status-dict.ts；
   子任务 merged 译「已完成」（与既有侧栏/DelegationList 一致），计划 merged 译「已合入」。
7. **遗留改动保护**：基线提交 43f99be 原样封存会话前未提交工作；M0 全部叠加。
   发现三处基线即红（P1 git push 崩溃 / P2 ChangedFilesStrip / P3 引擎禁用发送），
   均用 stash 对照验证非 M0 回归，记录在台账第五节。

## 3. 验收记录

### 红→绿
- 单元红：internal-text.test.ts / status-dict.test.ts 导入不存在模块，typecheck 报 TS2307（已留输出）。
- E2E 红：evidence/m0-red/ —— 点击「前往代码变更」后 diff 文件块永不出现（TimeoutError）。
- 绿：web 119/119；M0 E2E **35/35**（evidence/m0-green4/）。

### 变异验证（三处，全部变红后恢复）
- A：默认作用域改回 working_tree → P0 断言红（diff 永不出现，evidence/m0-mutation-a/）。
- B：分类器失效（内部文本放回对话流）→ DOM 白名单 lint 红（Proposed Execution Plan / Plan ID / Planner MCP，evidence/m0-mutation-b/）。
- C：ready_to_merge gate 改坏 → 「合入按钮可用」断言红（evidence/m0-mutation-c/）。

### 全量测试
- shared 59/59；daemon 828 pass/0 fail/2 skip；web 119/119；desktop 4/4。
- tests/e2e：276/276。
- e2e-wave2 套件：16/18（2 红为基线遗留 P1，stash 对照验证）。
- browser-smoke PASS；executor-recovery PASS；execution-resilience gate + verify PASS。
- file-workbench-e2e：基线遗留 P3（stash 对照验证）。
- M0 E2E 运行期 pageerror=0、console.error=0（故障注入的资源错误已排除）。

### 视觉走查（evidence/m0-visual/，逐张人工审图）
- 层级：待验收态右侧面板 diff/任务进度/合入按钮清晰；系统日志停靠层级分明。✓
- 对齐/间距：四档无横向溢出（E2E 几何断言）；停靠头在窄中栏自动换行（功能正常，M4 打磨）。✓
- 字阶：新增 UI 全部 ≥13px（--fs-code/--fs-ui）。✓
- 色彩语义：diff 红绿语义正确；未引入新语义色；暗色对比可读。✓
- 内部文本：对话流零泄漏；裸枚举零上屏（白名单 lint）。✓
- 动效动机：M0 未新增动效（停靠面板静态出入）。✓
- 遗留观感问题（M4 范围，不阻塞 M0）：中栏/右栏大面积死白；页头 #/v4 装饰仍在。

### 功能台账
- 28 项保留无一项标红；M0 相关移除项 #8/#14 已核销；其余移除项属 M1–M4。
- 见 IMPLEMENTATION-LEDGER.md。
## 4. 独立复核轮（只读 reviewer → 修复 → 二次复核）

首轮 reviewer（subagent，只读）结论：三大止血目标真实落地、证据链成立；
发现 1 条 P1（F1：合入 gate 可被作用域切换绕过）+ 7 条 P2（F2–F8）+ 1 条补证请求（F9）。
全部处置见 IMPLEMENTATION-LEDGER.md §七。修复后：

- web 单测 123/123（新增 F1/F3 回归用例 + 混合回执用例）。
- M0 E2E **37/37**（evidence/m0-green5/，新增 gate 防绕过与合入后理由上屏断言）。
- 三处变异重跑并冻结完整 runner 日志（evidence/m0-mutation-a2/b2/c2 + *-runner.log），全部变红后恢复。
- 基线对照产物冻结（evidence/m0-baseline-checks/）：daemon/shared diff = 0 字节；
  w2-09 与 file-workbench-e2e 基线即红原文日志。
- browser-smoke 复跑 PASS。

### 二轮复核（聚焦修复提交）与 N1–N3 处置
- N1：F2 恢复逻辑闭环（choice ?? default 并应用）+ 频道往返回归用例。
- N2：thinking 收口组件级用例（codex-ui-redesign.test.tsx 新增 describe）；
  权限回执去锚定 + 混合用例；路由标记保持锚定登记 M1。
- N3：dock 同文去重；P2 基线对照日志冻结（临时恢复 4 个基线文件重跑，跑完立即恢复，
  非产品 revert）；a2 超时形状与 E2E 负断言恒真两项登记在台账（已有缓解）。
- 修复后：web 126/126；M0 E2E 37/37（evidence/m0-green6/）；daemon/shared diff 仍 0 字节。

### 三轮复核与 N4/N5 处置（最终）
- 三轮结论：N1/N2/N3 关闭，无新回归；新登记 N4（权限正则英文 prose 误收口面）/N5（trim 不对称）。
- N4：正则收窄为真实决策 token + 英文负例 ×2；N5：trim 对称比较。
- 最终：web 126/126；M0 E2E 37/37（evidence/m0-green7/）；browser-smoke PASS；
  daemon/shared 零改动。P0/P1 清零；余下登记项（a2 超时形状、E2E 负断言恒真已有单测缓解、
  路由标记锚定留 M1）均在台账在案、不阻塞。

### 最终全量复跑（最终构建 7e8f719）
- tests/e2e：276/276。
- e2e-wave2 套件：16/18（2 红 = 基线遗留 P1，冻结日志在 m0-baseline-checks/）。
- web 126/126；shared 59/59；daemon 828 pass/0 fail/2 skip；desktop 4/4（daemon/shared 零改动，沿用本轮早前结果）。
- browser-smoke / executor-recovery / execution-resilience gate+verify：PASS。
- M0 E2E：37/37（m0-green7）。
