# M5 后端契约补洞 · 实际任务书（基于 M0–M4 完成后的真实代码状态）

> 原 M5 提示词写于 M1 之前；M1 已经做掉了其中两条的大半，且会话期间出现了**在途的第三方 pi-RPC 审批改造**，直接影响 ⑥ 的设计前提。
> 本文按**当前代码事实**重排任务，标注每项是「全新 / 部分（补齐）/ 已实现（只补验证）」。
> 权威仍为 `07-FINAL-DESIGN.md`（§7 最小契约 / §9 决策记录 / §12 风险）；台账见 `IMPLEMENTATION-LEDGER.md §十一`。

---

## 0.0 owner 裁决（2026-12-12，M5 开工前）

| 议题 | 裁决 | 后果 |
| :-- | :-- | :-- |
| **⑥ `pi` 权限形态** | **A：等在途 pi-RPC 审批改造落地后再评估**（可能整条作废） | 本阶段**不写** `autoAllowed`、**不画** perm-auto 形态；07 §6/§13 的「pi 不能挂起」前提若被推翻，需回写决策记录 |
| **P0-1 / P0-2**（M4 的两条缺口：系统日志「共 N 条」口径、纯白断言单线采样） | **先不开** | 两条保持**已知未修**状态，M5 期间不宣称已修；风险：P0-1 是已上线 UI 的诚实性缺口（超长线程计数小于真实总量），P0-2 是验收机制盲区 |

> 两条 P0 的状态在本文件与台账中保持「登记未修」，不因 M5 推进而被静默覆盖。

## 0. 前置检查结论

| 项 | 结论 |
| :-- | :-- |
| M0–M4 | 已完成并复核；M4 三提交在 `feat/m4-polish`（`6b3c3e8` / `f1f4782` / `d2e05bc`） |
| M4 遗留 | **2 条属 M4 范围、我当时标 P3 推迟的缺口**（见 §1），必须在 M5 开工前或同 PR 内补掉 |
| 在途第三方改动 | `packages/daemon/src/drivers/pi/pi-rpc-*`、`permission-broker.ts`、`drivers/core/types.ts`、`test-harness/fake-pi`、`docs/design/PI-RPC-APPROVAL-DESIGN.md` —— **不是 M4/M5 产出，未提交**；与本阶段 ⑥ 直接重叠（见 §3.6） |
| 环境红 | `tests/e2e` T4-12、`executor-recovery` 在 **M3 基线 worktree 同样失败**（已冻结对照日志）；`pnpm -r test` 的 daemon 侧现有 1 条失败（`drivers-core` McpPermissionServer，权限 broker 区域 = 在途改动所在） |
| 分支 | 需从 `feat/m4-polish` 切 `feat/m5-contracts`；**只提交 M5 路径，不碰在途改动** |

## 1. M5 开工前必须先处理（不是 M5 范围，但不补就不该开新阶段）

| # | 事项 | 为什么现在做 | 成本 |
| :-- | :-- | :-- | :-- |
| **P0-1** | **系统日志「共 N 条」不诚实**：`SystemLogDock.tsx:114` 写「共 N 条」，但条目由已加载消息派生（`chat-store.ts:369` 初始 `limit: 200`）→ 超长线程会**小于真实总量**，搜索也只覆盖已加载窗口 | 违反 07 §5.8 诚实数据 / 铁律 3；属 M4 交付物的诚实性缺口 | 改文案为「已加载 N 条」+ 空态说明；零后端 |
| **P0-2** | **「无 >200px 纯白」断言有盲区**：`m4-polish.mjs:199` 只沿 `x = left + min(w/2, 400)` **一条竖线**采样 → 右侧列的纯白测不到 | 该断言是 M4 完成定义第 1 条的组成部分 | 改多列采样（左/25%/中/75%/右）取最大连续纯白带 |
| P1-1 | 交付卡撤销语义长句在 900/1440 换行后孤字 | 07 §5.4 要求文案完整不截断；纯排版 | `text-wrap` 或微调断行 |
| P1-2 | 死代码 `DiffReviewPane`（`expectedSha` + 409 `REVERT_CONFLICT` 覆盖的唯一来源） | M4 已加 lint 守卫防回流；删除需先迁移覆盖 | 迁覆盖 → 删文件 → 删旧断言 |
| P1-3 | `prototype/` 仍用旧 `--radius-*` | 原型是**冻结证据**（`evidence/prototype-v4` 有 sha256 清单），改它会让存证失效 | **不改**；在台账写明「原型冻结，不再同步」 |

## 2. 07 §7 契约表 · 当前真实状态（这是本次最重要的修正）

| 07 §7 能力 | 07 当时的记录 | **当前代码事实** | M5 实际要做 |
| :-- | :-- | :-- | :-- |
| 计划作用域 diff | 已有，UI 不请求 | ✅ M0 接入 | — |
| **hunk 级决定** | **无** | ✅ **M1 已实现**：`POST /api/plans/:id/hunks/:hunkId/decision`（`m5-plan-routes.ts:302`）+ 合入按 hunk 跳过（`plan-service.ts:1349/1402/1511` `skippedHunkCount`）+ 409 `HUNK_DECISION_ORPHANED` / `HUNK_SKIP_UNSUPPORTED`（`plan-service.ts:1355/1367/1379`） | **只补验证**：拒绝后**重跑验证结果不受影响**的契约测试 + 变异（见 §3.3） |
| **计划期重叠检测** | 无 | ❌ 仍无（只有提示词让 planner 自己「non-overlapping」，`builtin-presets.ts:120`） | **全新**（§3.1） |
| **合入语义 / 冲突前置检测** | 部分 | ✅ **M1 已实现**：`GET /api/plans/:id/review` 返回 `mainAhead / conflictFiles / conflictCheckSupported`（`plan-service.ts:1196-1221`，`worktree-manager.ts:3663-3708` 用 `git merge-tree`）；gate 已在 UI 生效 | **部分补齐**：07 §7 要求「**`plan` 事件**带 `mainAhead`、`conflictFiles`」——`mainAhead` 目前只在 `/review` 响应里；事件侧只有 `WorktreeMergeConflictPayload.conflictFiles`（子任务级，不是计划级）（§3.2） |
| 子任务实时进度 | 有状态事件 | 部分（`currentAction` / `elapsed` / `stalled` 仍是 M2 裁决的「真实推导」） | 登记，不做 |
| 路由理由 | 服务端有 | ✅ M3 已实现（`reasonCode` + `turn_state.speakerId/reason`） | — |
| **房间调性** | DB 有列，API 无 | DB 列**已在**（`migrations.ts:175` `room_mode CHECK IN ('consensus','debate','roleplay')`）；**域模型 / API / 提示词分支全无** | **部分补齐 + 可区分性测试**（§3.4） |
| **导演指令** | 域模型有 `director` | 读侧已支持（`MESSAGE_SENDER_TYPES` 含 `'director'`、DB `sender_type` CHECK 允许、`delta-envelope.ts:255` 有 case、列表响应可解析 legacy director 消息）；**写侧显式拒绝**（`channels.ts:199` `senderType: z.literal('user')`，且 `api.test.ts:981` 断言 `director` → `success === false`） | **部分补齐**（§3.5） |
| 额度 | 设置页有 | ✅ M3 引擎卡 | — |
| 系统日志 | 事件总线有 `seq_id` | 前端用「消息派生 + 窗口」实现（M0/M4），**无 `GET /api/events?channelId=…&kind=internal`** | 与 P0-1 同源：真修需要这条契约（§3.7，可选） |
| **`pi` 权限形态** | 无 | ❌ 全仓无 `autoAllowed`；**但前提可能已被在途 pi-RPC 改造推翻**（§3.6） | **先裁决，再决定做不做** |

## 3. 本次实际任务（按建议优先级）

> 每项固定动作：**契约测试先红 → 实现到绿 → 变异验证（把实现改坏，断言必须变红）→ 全量回归**。
> **前端铁律**：契约未就绪的能力一律不显示入口（禁止假开关、假遥测）。

### 3.1 ① 计划期 allowPaths 重叠检测（全新 · 优先级最高）—— **上屏机制待裁决**

**发现的冲突（07 §6 与 §7 的字面不一致）**

- 07 §7 契约表：「`propose_plan` 校验 `allowPaths` 两两求交，**命中则拒绝并返回冲突对**」
- 07 §6 失败态表：「两个子任务改同一文件 → 用户看到 **计划卡**：「st_a 与 st_b 都会碰 src/engine/parser.ts」→ 用户能做什么：合并 / 串行化 / 缩小允许路径 → **计划期拦**」
- 代码事实：`planner-mcp-tools.ts:244` 的 `proposePlan` 对校验失败一律 `throw`（如 DAG 非法 `:291`），
  **没有任何事件/消息把"提案被拒"送到 UI**——它只作为 MCP 工具错误回到规划者 agent。
  也就是说：**只做"拒绝"，前端就没有卡片可画**；要画卡片，必须新增一条上屏契约。

**候选方案**

| | A · 严格拒绝 + 新增上屏事件 | B · 计划照建 + 阻塞批准 |
| :-- | :-- | :-- |
| 与 07 §7 字面 | ✅ 完全一致 | ❌ 冲突（不拒绝） |
| 与 07 §6「计划卡显示 + 三动作」 | 需要**新卡片形态**（提案被拦卡）；三动作 = 让 agent 改计划（steer） | ✅ 复用现有计划卡；三动作可直接改 DAG / allowPaths |
| 契约增量 | 新事件 `plan.proposal_rejected`（含冲突对）+ 前端新卡 | 计划级 `overlaps` 持久化 + 批准 gate 新增一道 + 计划卡扩展 |
| 风险 | 「计划期拦」成立，但用户看到的是"没有计划"的新形态 | 可能出现"能批准但会冲突"的中间态，需要 gate 兜住 |

**我的建议：A**（07 §7 是契约表，优先级高于 §6 的界面描述；且"计划期拦"更符合 §6 的"不能不管"列）。
裁决前我不动 ① 的实现。

### 3.1.1 ① 契约核心（两种方案都需要，可先做）

- 现状：`propose_plan` 不校验；重叠只在真实执行后以 `merge_conflict` 暴露（太晚）。
- 要做：
  - 契约测试（红）：两子任务 `allowPaths` 两两求交命中 → **拒绝 propose**并返回冲突对 `{ a, b, paths }`；不重叠 → 正常通过；边界（`src/a.ts` vs `src/a.ts.bak`、目录 vs 文件、通配）各有断言。
  - 实现：`propose_plan` 校验（建议在 shared 放纯函数 `findAllowPathOverlaps`，daemon 调用，便于前端同源展示）。
  - 前端：计划卡显示「st_a 与 st_b 都会碰 src/engine/parser.ts」+ **合并 / 串行化 / 缩小允许路径**三个动作（07 §6 失败态表）。
  - 变异：把求交改成「只比完全相等」→ 重叠用例必须变红。
- 前端入口条件：契约就绪（返回冲突对）后才上屏；未就绪前**不画按钮**。

### 3.2 ② 冲突前置检测（部分 · 只补事件载荷 + 端到端断言）
- 已做（M1）：`/review` 的 `mainAhead / conflictFiles / conflictCheckSupported`（`git merge-tree`，不碰工作树）+ 五道 gate。
- 仍缺：07 §7 明确要求「`plan` 事件带 `mainAhead`、`conflictFiles`」——现在 `mainAhead` 只在 REST 响应里。
- 要做：
  - 契约测试（红）：计划进入待验收时发出的 `plan.*` 事件载荷含 `mainAhead` 与 `conflictFiles`（向后兼容：可选字段，旧载荷继续通过）。
  - 实现：事件载荷增量（**可选字段**，不破坏既有契约）。
  - 端到端：main 前进制造冲突 → 事件带 `conflictFiles` → 收件箱/证据台/gate 三处同源（07 §11.1 #6）。
  - 变异：事件里去掉 `conflictFiles` → 断言变红。
- 登记不做：`git < 2.38` 的降级提示（`conflictCheckSupported=false` 时诚实禁用合入，M1 P3-10）。

### 3.3 ③ hunk 跳过语义（已实现 · 只补验证）
- 已做（M1）：decision 端点、合入时跳过被拒 hunk、被拒 hunk 仍留集成工作树、409 `HUNK_DECISION_ORPHANED` / `HUNK_SKIP_UNSUPPORTED`、响应 `skippedHunkCount` / `retainedIntegrationWorktreePath`。
- 仍缺：07 §5.4 承诺「被拒绝的 hunk **仍留在工作树**（不丢弃，**重跑验证结果不变**，下一轮可再处理）」——目前有「不丢弃」的实现与测试，**「重跑验证结果不变」缺契约测试**。
- 要做：
  - 契约测试（红）：拒绝一个 hunk → 触发重跑验证 → 验证结果与拒绝前一致（且被拒内容仍在工作树）。
  - 变异：把「跳过」改成「丢弃」或让重跑读取被拒内容 → 断言变红。
- **不做**：hunk 决定 UI（已在 M1 全宽审阅上线）。

### 3.4 ④ 房间调性契约（部分 · 有硬门禁）
- 现状：DB 列已在，域模型 / API / 提示词分支全无。
- 要做：
  - 契约：`Channel.roomMode`（`consensus | debate | roleplay`，**可选**，旧载荷兼容）+ REST DTO + 提示词分支。
  - **可区分性测试（硬门禁）**：同一输入、三种调性、各跑 5 次；判据 = 对抗模式「同意」出现率 **< 30%**（07 §4 S5 / §12.5）。测试不过 → **不上屏**。
  - 变异：把三种调性的提示词分支改成同一份 → 可区分性断言必须变红。
- 前端：**本阶段不上屏**（07 §9 决策记录：调性/轮次/导演本轮不做 UI）；只有可区分性测试通过后，才在 M5 之后的阶段考虑入口。

### 3.5 ⑤ 导演指令（部分 · 写侧打通）
- 现状：读侧全通；写侧 `PostChannelMessageRequestSchema.senderType` 是 `z.literal('user')`，**显式拒绝 director**，且 `packages/shared/src/api/api.test.ts:981` 有一条断言 `director → success === false`（旧断言，需按 07 §7 调整并逐条列出）。
- 要做：
  - 契约测试（红）：`POST /api/channels/:id/messages` 接受 `senderType: 'director'`；信封**标场外**（不触发回合、不进"谁在说话"推导）；`user`/`agent`/`system` 行为不变。
  - 实现：schema 放宽 + 路由透传 + 信封标记。
  - 旧断言调整：更新 `api.test.ts` 那条拒绝断言（引用 07 §7）。
  - 变异：把 director 当成普通用户消息触发回合 → 断言变红。
- 前端：**不上屏**（无导演指令 UI）。

### 3.6 ⑥ `pi` 权限形态 —— **owner 已裁决 A：本阶段不做，等 pi-RPC 落地再评估**
- 事实：
  - 全仓无 `autoAllowed`；07 §6/§13 的前提是「`pi` 越界**不能挂起** → 事件标 `autoAllowed: true`，前端显示「已放行，验收时可见」」。
  - **但工作区有在途的第三方改造**（`docs/design/PI-RPC-APPROVAL-DESIGN.md` + `pi-rpc-{process,protocol,turn}.ts` + `permission-broker.ts` + `fake-pi`）：目标是让 `pi` 通过 RPC **在任何工具执行前接入现有 PermissionBroker 审批闭环**。若它落地，`pi` **就能挂起**，07 的前提被推翻，「已放行」形态变成**假话**。
- **裁决 = A**：等 pi-RPC 落地后再评估 ⑥（可能整条作废，或改成「pi 也支持事前审批」的正面形态）。
- 本阶段：**不写 `autoAllowed`、不画 perm-auto 形态**；台账登记「⑥ 依赖 pi-RPC 结论」。
- 触发条件：pi-RPC 改造落地（或 owner 明确放弃）→ 重新评估 06/§13 的前提是否成立。

### 3.7 ⑦ 移动端最小面（全新 · 风险最高）
- 现状：全无（无 HTTPS、无配对码、无移动端面）。
- 要做（先安全评审，再实现）：
  - 本地 HTTPS（自签证书 + 指纹展示）+ **一次性配对码** + 短时效 token；只做「看 + 批准/拒绝」，**不做 diff**。
  - 安全评审记录（必交付）：配对码熵与有效期、token 轮换与吊销、CSRF/Origin 约束、证书信任链、越权面（只读 + 批准是否可能被用来改文件）。
  - 契约测试：配对码一次性失效、token 过期、越权路径 403。
- 依赖：daemon 现在的鉴权是 `daemon_bearer`；新增配对流属于**新契约**，需评估与既有 token 的关系。

### 3.8 可选：系统日志服务端事件查询
- 若做 P0-1 的**真修**（而非只改文案），需要 07 §7 的 `GET /api/events?channelId=…&kind=internal`（按 `seq_id` 游标）。
- 建议：**M5 先只改文案**（P0-1），服务端查询登记为后续；避免把 M5 撑大。

## 4. 协调与风险

| # | 风险 | 处置 |
| :-- | :-- | :-- |
| R1 | **在途 pi-RPC 改造与 ⑥ 同区域**（`permission-broker.ts` / `drivers/core/types.ts` / `fake-pi`） | 开工前确认归属与进度；**不修改、不提交**这些文件；⑥ 先裁决（§3.6） |
| R2 | 在途改动已让 daemon 侧 1 条单测变红（`drivers-core` McpPermissionServer） | 记录在案；M5 的"全量测试绿"需说明这条归属（对照 M4 的做法） |
| R3 | T4-12 / executor-recovery 基线即红 | 沿用 M4 的**基线 worktree 对照**做法，不把环境红算到 M5 头上 |
| R4 | 契约扩容可能破坏旧载荷 | 所有新字段**可选**；先写「旧载荷继续通过」的兼容断言（沿用 M3 `m3-room-contracts.test.ts` 做法） |
| R5 | 前端假入口 | 调性 / 导演 / `autoAllowed` 未就绪一律不画；E2E 加**反向断言**（页面上不存在这些控件） |

## 5. 完成定义（沿用原提示词 + 补充）

1. 每项契约测试**先红后绿** + **变异验证**（把实现改坏，断言必须变红）；全量测试绿（环境红与在途改动导致的失败需附基线对照）。
2. **前端无假入口**：调性 / 导演在可区分性测试通过前不上屏；`autoAllowed` 在 ⑥ 裁决前不写不画。
3. **功能台账更新**：新增能力登记（非移除）；旧断言调整逐条引用 07。
4. **独立复核清零**（reviewer 只读，对照台账 + 契约测试 + 证据，专找"声称改了但没改"）。
5. 补充：P0-1 / P0-2 两条 M4 缺口必须先补；⑥ 的裁决结论写进决策记录。

## 6. 交付

- 独立 PR（`feat/m5-contracts`），**只提交 M5 路径**。
- 契约文档更新：07 §7 表按实现回写「现状」列（07 是定稿文档，**不改其决策**，只在本文件与台账记录落地情况）。
- 安全评审记录（移动端，必交付）。
- 整体验收报告（完成后输出）。

## 6.1 07 §7 契约表 · **M5 落地后现状**（回写，07 的决策一字未改）

| 07 §7 能力 | M5 前 | **M5 后现状** | 证据 |
| :-- | :-- | :-- | :-- |
| 计划作用域 diff | ✅ M0 | ✅ 不变 | — |
| hunk 级决定 | ✅ M1 | ✅ 不变；**补「重跑验证结果不变」契约** | `m5-hunk-rerun.test.ts` |
| 计划期重叠检测 | ❌ 无 | ✅ **已实现**（只拦可能并行的对；`update_plan_dag` 同拦）+ 卡片持久化 + 前端三动作 | `allow-path-overlap.*` / `m5-allow-path-overlap.test.ts` / `m5-proposal-rejected-card.test.ts` / `PlanProposalRejectedCard.tsx` |
| 合入语义 / 冲突前置检测 | ✅ M1（/review） | ✅ **plan 事件也带** `mainAhead / conflictFiles / conflictCheckSupported`（可选 `readiness`）；gate / 证据台 / 收件箱同源 | `m5-plan-readiness.test.ts` / M5 E2E |
| 子任务实时进度 | 部分 | 登记，不做（与 M2 裁决一致） | — |
| 路由理由 | ✅ M3 | ✅ 不变 | — |
| 房间调性 | DB 列有，API/提示词无 | ✅ **`Channel.roomMode`（可选）+ REST DTO + 落库往返 + 三分支提示词**；可区分性实测 0/100/40%（对抗 <30% PASS）；**本阶段不上屏** | `m5-room-mode.test.ts` / `evidence/m5-room-mode-distinguishability/` |
| 导演指令 | 读侧通、写侧拒绝 | ✅ **写侧打通**（落库 + 信封标场外 + 不触发回合）；`api.test.ts` 旧断言按 07 §7 调整；**不上屏** | `m5-director.test.ts` |
| 额度 | ✅ M3 | ✅ 不变 | — |
| 系统日志 | 事件总线有 seq_id | 前端仍用「消息派生 + 窗口」；**P0-1 保持登记未修**（真修需要服务端事件查询） | — |
| `pi` 权限形态 | 无 | ⛔ **取消**（07 §6/§13 的「pi 不能挂起」前提已被 pi-RPC 推翻） | 台账 §12.2 决策记录 + E2E 反向断言 |

## 7. 建议顺序（按 owner 裁决调整后）

1. ① allowPaths 重叠检测（全新，收益最大：把失败从执行期提前到计划期）
2. ② plan 事件载荷 + ③ 重跑验证契约测试（都是补齐，风险低）
3. ⑤ 导演写侧（写侧打通 + 旧断言调整）
4. ④ 调性契约 + 可区分性测试（**不上屏**，纯后端 + 测试）
5. ⑦ 移动端（先安全评审，再实现）
6. P1-1 / P1-2 收尾（死代码删除需先迁覆盖）

**本阶段不做**：⑥（裁决 A）· P0-1 / P0-2（owner 决定先不开，保持登记未修）
