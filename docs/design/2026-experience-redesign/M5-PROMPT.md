# M5 执行提示词（精简版 · 可直接复制）

你是 agent-delegate 的总架构师兼首席体验官。本次是 **M5：后端契约补洞**。仓库 `D:/project/agent-delegate`。
**前端不新增假入口**；每项能力 **契约测试先红 → 实现到绿 → 变异验证（改坏实现，断言必须变红）→ 全量回归**。
owner 不缺 token 与时间，**优先保证最终呈现效果**：逐张读图走查、独立复核、诚实文案，一样都不能省。

## 1. 必读
1. `docs/design/2026-experience-redesign/07-FINAL-DESIGN.md`（唯一权威：§3.1 §3.2 §4 S2/S7 §5.1/§5.7/§5.8 §6 §7 §8 §9 §11 §12）
2. `docs/design/2026-experience-redesign/IMPLEMENTATION-LEDGER.md`（§十一 = M4 核销）、`M4-PR.md`
3. `docs/design/2026-experience-redesign/M5-PLAN.md`（本次任务书 + 07 §7 逐项现状表）
4. `docs/design/2026-experience-redesign/M5-PROMPT.md`（本文的完整版，含更多细节）

## 2. 现场事实（先 `git log --oneline -6 && git status --short` 核对）
- 分支 `feat/m5-contracts`：`6b3c3e8`/`f1f4782`/`d2e05bc` = M4（已完成已复核）；**`2d0cbe3` = 同事的 pi-RPC 原生审批**（已提交，且**卷走了我未提交的 M5 ① 事件契约改动**：`shared/src/events/domain-events.ts` 的 `plan.proposal_rejected` + `events.test.ts` 事件数 15→16）。
- **工作区有我未提交的 M5 ① 成果，不要重做**：`shared/src/mcp/allow-path-overlap.ts` + 测试（18 条）、`shared/src/mcp/index.ts`、`daemon/src/planner/planner-mcp-tools.ts`、`daemon/src/planner/m5-allow-path-overlap.test.ts`（7 条）、`M5-PLAN.md`、`evidence/m5-red/`、`evidence/m5-mutation-a..d/`、`evidence/scripts/m5-overlap-mutations.mjs`。现状：重建后 25 条契约测试全绿，变异 4 处全红。
- **同事的产出不要改、不要提交**：`daemon/src/drivers/pi/*`、`drivers/core/{permission-broker,types}.ts`、`test-harness/fake-pi*`、`docs/design/PI-RPC-*`、`shared/src/api/driver-runs.ts`、`daemon/src/planner/startup-reconciler.ts`。
- **环境已知红（不算你的）**：`tests/e2e` T4-12、e2e-wave2 `executor-recovery` 在 M3 基线 worktree 同样失败（`evidence/m4-regression/*-baseline-m3.log`）；e2e-wave2 16/18 = 基线 P1。

## 3. 已裁决（按建议执行，不要再问）
- **⑥ `pi` 权限形态：取消**。07 §6/§13 的「pi 不能挂起」前提已被 pi-RPC 推翻（probe 按 binary 认证返回 `interactiveApproval: cert.certified`）。**不写 `autoAllowed`、不画 perm-auto**；改为核实现有「越界卡」与引擎后果 chip 在**认证/未认证**两种 pi 下都如实（chip 已数据驱动），并把 07 的前提回写进台账决策记录。
- **① 三处偏差：认可**（① 只拦**可能并行**的对，串行豁免——否则 §6 的「串行化」补救自相矛盾；② `update_plan_dag` 也拦，防绕过；③ 前端卡片 = 「提案被拦」+ 三动作）。
- **分支边界**：从 `d2e05bc`（M4 收尾）切 M5 分支，把我在 `domain-events.ts` / `events.test.ts` 的改动**从 `2d0cbe3` 摘出来重放**，再叠加工作区未提交的 M5 ① 成果；**M5 PR 不得包含同事的 pi-RPC 提交**。切完必须重跑 shared + daemon 契约测试。
- **② 事件形状**：`plan.status_changed` 载荷加**可选** `readiness: { mainAhead, conflictFiles, conflictCheckSupported }`，进入 `ready_to_merge` 时计算并发出；旧载荷继续通过。
- **① 卡片持久化**：落成 `senderType:'system'` 消息（`metadata.planProposalRejected`），**重载不丢**；前端渲染为卡片而非裸文本（守住 07 P5：内部文本不上屏）。

## 4. 待做（建议顺序）
1. **① 前端「提案被拦」卡 + 三动作**（合并 / 串行化 / 缩小路径 = 给规划者 agent 的 **steer 指令**，不做直接编辑 DAG/allowPaths 的 UI）。数据来自 system 消息 + `plan.proposal_rejected` 事件；要有组件 + E2E 断言（含「重载后仍在」）。
2. **② plan 事件带 `mainAhead` / `conflictFiles`**（`mainAhead` 现只在 `/review` REST 响应里）+ 端到端同源断言（收件箱 / 证据台 / gate 同一组数字）。
3. **③ 「被拒 hunk 仍在工作树、重跑验证结果不变」契约测试 + 变异**（实现 M1 已有，缺这条验证）。
4. **⑤ 导演写侧**：`POST /api/channels/:id/messages` 接受 `senderType:'director'`、信封标场外、不触发回合；**改 `shared/src/api/api.test.ts` 那条 `director → success===false` 旧断言（引用 07 §7）**。
5. **④ 房间调性契约**：`Channel.roomMode`（可选）+ REST DTO + 提示词分支 + **可区分性测试硬门禁**（同一输入三种调性各跑 5 次，对抗「同意」率 <30%）。**本阶段不上屏**，并加反向断言（页面无调性控件）。
6. **⑦ 移动端最小面**：本地 HTTPS + 一次性配对码 + 短时效 token，只做「看 + 批准/拒绝」，**不做 diff**；**先出安全评审记录**（配对码熵与有效期、token 轮换吊销、Origin/CSRF、越权面）。
7. **M4 遗留（owner 决定 P0 先不开 → 必须保持「登记未修」，不得静默丢失）**
   - P0-1 系统日志「共 N 条」不诚实（`chat-store.ts` 初始 `limit:200`，超长线程小于真实总量）→ 违反 07 §5.8
   - P0-2 「无 >200px 纯白」断言只沿**一条竖线**采样（`m4-polish.mjs` 的 `lintBlank`）
   - P1-1 撤销语义长句孤字；P1-2 死代码 `DiffReviewPane`（先迁 `expectedSha`+409 覆盖再删，已有 lint 守卫）；P1-3 `prototype/` 旧 `--radius-*`（**冻结证据，不要改**，只写明「冻结不同步」）

## 5. 完成定义
1. 每项契约测试**先红后绿** + **变异验证**（变异必须可编译，否则是假存活）；全量测试绿（环境红/同事改动导致的失败**附基线对照**）。
2. **前端无假入口** + 反向断言。
3. **功能台账更新**：新增能力登记（非移除），旧断言调整**逐条引用 07 条目**。
4. **独立复核清零**（reviewer 只读，对照台账 + 契约测试 + 证据，专找「声称改了但没改」）。
5. **视觉走查**：四档视口 × 明暗逐张读图（`analyze_image` 不可用就用 `read` 直接看 PNG），按「层级/对齐/间距/字阶/色彩语义/动效动机」六项记录。

## 6. 交付
独立 PR（只含 M5 路径）· 契约文档更新（07 §7「现状」回写 `M5-PLAN.md` 与台账，**不改 07 的决策**）· 安全评审记录（移动端）· 完成后停下输出**整体验收报告 + M5 backlog**。

## 7. 铁律
零 node-gyp / 零原生二进制 / 零 Tailwind / 零 Vite；React 19 + esbuild-wasm + 原生 CSS token；禁全局 `-webkit-font-smoothing: antialiased`；零 emoji 图标；UI 文本 ≥13px。
REST/WS/MCP 向后兼容，新字段一律可选，先写「旧载荷继续通过」断言。
内部枚举/工具回执/JSON/daemon 日志不进对话流；**回执只说真话**；同一交付在收件箱/线程/全宽审阅/日志显示同一组数字。
证据目录**只增不改**；复核期间不改被复核的证据。
遇到设计与后端事实冲突：**停下来**给证据 + 两个候选，等 owner 确认，**不要自行改设计**。
