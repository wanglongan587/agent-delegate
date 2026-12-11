# M3 圆桌与资产 · PR 说明（feat/m3-roundtable-assets）

> 基线：`feat/m2-inbox-presence`（M0–M2 已完成并复核）。本 PR 只做 M3，不做 M4/M5。
> 权威：`07-FINAL-DESIGN.md`。活规格：`prototype/`。台账：`IMPLEMENTATION-LEDGER.md §十`。笔记：`M3-WORKNOTES.md`。
> 裁决：owner 回复「全部按推荐」= C1 A / C2 A / C3 A / C4 A / C5 A / C6 A / C7 A / C8 A（见 `M3-WORKNOTES.md §5`）。

## 一、改动清单

### 1. `docs(m3)` —— 侦察（`a13d56c`）
- `M3-WORKNOTES.md`：现场盘点 + 前置检查（`turn_started` 无 speakerId/reason）+ 8 条设计↔后端冲突（每条含 file:line 证据 + 候选 + 推荐）+ 裁决表。**未改生产代码。**

### 2. `feat(m3)` —— 实现（`c2aed76`）

**契约增量（先写契约测试，向后兼容）**
- `shared`：`GROUP_ROUTING_REASON_CODES`（10 值）+ `GroupRoutingDecision.reasonCode`（**可选**）；
  `group.turn_state` 增 **可选** `speakerId / reasonCode / reason`；`RequirementCard` 域模型 + REST DTO；
  `MessageMetadata.requirementCardId`（**可选**）；`parseAgentMentions / parseEveryoneMention` 移到 `shared/src/domain/mentions.ts`（逐字迁移，daemon 重新导出）。
- `daemon`：迁移 **V10**（`requirement_cards.unresolved_json`，只加一列）；`RequirementCardsRepository`；
  `RequirementCardService`（真实派生 + 转交新建干净规划频道）；`m4-routes` 三条需求卡路由；`group-service` / `group-router` 发射 `reasonCode` 与 `turn_state` 的 speaker/reason。

**前端**
- 圆桌：`room-model.ts`（下一位 / 未回应 / 未决 / 理由词典）；`RoomQueueBar`（下一位 + 理由 + 点名）；
  未回应 chip（中性 + 斜体）+ 未决区块；`RoomRequirementCard`（五栏 + 转交 + 交接单 + 回到圆桌原发言）；
  `RoomProductsPanel`（证据台「本房间产物」）；`room-store.ts`。
- 记忆与规则：`MemoryRulesView`（工作区记忆 / 角色备忘可编辑；审计只显示最后修改时间 · 来源 · 谁在用）。
- 引擎：`engine-consequences.ts` + `EnginesView`（两条后果 chip + 额度条 + 折叠详情；A8 两按钮保留）。
- 角色工坊：3 档信任 radio + 备忘字段；修掉「无关 store 更新冲掉正在编辑的表单」。
- A2：群聊头部 `Auto` 胶囊移除（默认回复策略仍在成员管理弹窗内）。

### 3. `fix(m3)` —— 措辞（`e5ed186`）
- 信任档与引擎详情行改用「工作区内放行」，守住基线红线「产品 UI 不得出现 沙箱 / Sandbox」。

### 4. `test(m3)` / `docs(m3)` —— 测试与证据（本提交）
- 新增：`packages/shared/src/m3-room-contracts.test.ts`、`packages/daemon/src/group/m3-room-contracts.test.ts`、
  `packages/web/src/m3-room-model.test.ts`、`tests/e2e-wave2/m3-roundtable-assets.mjs`。
- 证据：`evidence/m3-red/`、`m3-green1..4/`、`m3-mutation-a/b/c/d/`、`m3-baseline-checks/`、全量日志。

## 二、对应 07 条目

§4 S5 圆桌（只上屏「下一位+理由」与「需求卡+转交」）· §4 S6 记忆与规则（可编辑 + 审计字段）·
§4 S7 设置（引擎两条后果 chip / 角色工坊信任档 radio + 人设与备忘拆字段）· §5.5 状态词典 · §7 最小契约（路由理由 / 需求卡）·
§8.2 #3 #4 #8 #15 #16 · §8.4 A2 / A4 / A8 · §11.1 #10 #18 #19 #20 #21 · §9 决策记录（圆桌本轮范围 / 需求卡只读+转交 / 记忆审计三字段）。

## 三、断言结果

- **M3 E2E 128/128**（`evidence/m3-green8/`，最终冻结）：下一位 ≠ 最后发言者 · 理由 `scrollWidth ≤ clientWidth` 且无 nowrap/ellipsis（1440 + 四档）·
  未回应 chip 中性色 · 未决由未回应推导 · 点名=预填 @成员（发出后真实路由生效、状态失效）· 契约事件带 `reasonCode` / `speakerId` ·
  需求卡五栏（已敲定/排除范围如实为空、未决与相关路径与 API 同源）· 生成后证据台不再写「未生成」·
  转交落到新频道（只有一条载体消息、不重复渲染正文）且可回到圆桌 · A2 无 Auto 胶囊且弹窗保留默认回复策略 ·
  记忆与规则审计字段更新且不上屏无契约字段 · 引擎 chip 按事实（pi 不能挂起 / 越界不事前拦 / 回合后校验判失败）·
  信任档 3 档保存后 API 生效 · 四档视口 + 深色 + 走查兜底（字阶 / 栅格 / 语义色 / 动效 / 死白）· `pageerror=0` `console.error=0`。
- **契约/单测**：shared 83 · daemon 838 pass/0 fail/2 skip · web 197 · desktop 4。
- **全量**：`tests/e2e` 276/276 · e2e-wave2 套件 16/18（2 = 基线 P1）· browser-smoke PASS · resilience gate PASS ·
  M1 E2E 145/145 · M2 E2E 99/99。
- **变异 4 处全部变红**：静态队列 / 理由 nowrap / 引擎 chip 照设计原文 / 需求卡编造已敲定。
- **红**：单元与契约红（缺模块）+ E2E 对基线构建红（`#room-queue` 永不出现）。

## 四、旧断言调整（逐条引用 07）

| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `packages/daemon/src/db/channel-adapter-override.test.ts` | 最新迁移版本 9 → 10 | 07 §7 V10（机械计数） |
| `packages/web/src/left-center.test.tsx` | 群聊头部 `/Auto/` → 断言头部不含 Auto | 07 §8.4 A2 |
| `packages/web/src/m2-stream-settings.test.tsx` | RosterView「5-field / 无 memo」→「信任档 3 档 radio + 备忘字段」，并保留「无 沙箱/Sandbox」红线 | 07 §4 S7 + C7-A/C8-A |
| `tests/e2e-wave2/browser-smoke.mjs` | 头部 `Auto` 可见性 → 断言不渲染 Auto 胶囊 | 07 §8.4 A2 |

## 五、诚实边界（明确不做）

- **不上屏**：调性 / 轮次安全阀 / 导演指令 / 圆桌立场标签 / 规则停用·启用·新增 / 修改者 / 影响回合数 / 本轮是否注入 / 信任档「只读」档。
- **需求卡**：已敲定决策与排除范围**无可靠来源 → 如实为空**；转交**不自动触发规划者回合**（不承诺「转交即开始规划」）。
- **引擎 chip**：按后端事实改写（越界不事前拦截、四引擎都回合后校验判失败、pi 无执行前裁决），**不使用** 07 原文的「越界时停下来问你 / 越界已放行，验收时由你发现」。
- **记忆与规则**：审计三字段只落地「最后修改时间」；页面明写「修改者与影响回合数还没有后端记录，所以不显示」。

## 六、已知波动与遗留

见 `IMPLEMENTATION-LEDGER.md §10.6`（executor-recovery 基线同样 flaky · T3-17 负载相关波动 · file-workbench 基线即红 ·
视觉模型不可用导致**未做人眼逐张走查** · 相关路径常为空 · 转交不自动开跑）。

## 七、独立复核

首轮 reviewer（subagent 只读）：**存在「声称改了但没改」** —— 2 条 P1 + 3 条 P2 + 6 条 P3，全部处置见
`IMPLEMENTATION-LEDGER.md §10.7`。关键修复：
- P1-1 引擎后果 chip 被 CSS 裁切 → `.chip--wrap` + 几何断言；
- P1-2 信任档「完全信任」文案与 `permission-policy` 事实相反 → 按事实改写；
- P2-1 真实路由理由从未上屏 → 新增「最近一次真实路由」（中文词典词 + 路由器原话）；
- P2-2 备忘保存后被旧值覆盖 → effect 只依赖角色 id + PUT 响应回填 + 失败非致命；
- P2-3 「谁在用」是伪审计字段 → 改为「注入范围（按注入机制推导，非使用记录）」。
修复后：M3 E2E 128/128 · 变异 a3/b3/c3/d3 全红 · 全量套件重跑通过 · P1/P2 清零。
