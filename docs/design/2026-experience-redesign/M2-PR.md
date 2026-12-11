# M2 收件箱与在场 · PR 说明（feat/m2-inbox-presence）

> 基线：`feat/m1-review-bench`（M0 + M1 已完成并复核）。本 PR 只做 M2，不做 M3–M5。
> 权威：`07-FINAL-DESIGN.md`。活规格：`prototype/`。台账：`IMPLEMENTATION-LEDGER.md §九`。笔记：`M2-WORKNOTES.md`。
> 裁决：owner 回复「全部按照推荐」= D1 A / D2 A / D3 A / D4 A / D5 A / D6 改（见 `M2-WORKNOTES.md §5`）。

## 一、改动清单（按里程碑切分）

### 1. `feat(m2)` —— 实现（纯前端，零后端改动）
- `client/lib/inbox-kinds.ts`（新）：收件箱 kind 注册表（6 类），**首启承诺枚举由它派生**（承诺集合 === kind 集合）。
- `client/lib/inbox-model.ts`（新）：纯推导——卡 / 「能不能不管」排序 / 在场三态 / 「正在跑」单行条 / 简报 / 20 分钟无进展阈值；
  含「为什么被拦」只在可计算时出现、越界卡只对 pi、无进展只在权威最近输出时间已知时出现等诚实边界。
- `client/stores/inbox-store.ts`（新）：跨工作区拉真实状态（权限全状态 / 计划 / 详情 / diff / 审阅态 / 事件尾部 + driver-run 权威详情）、
  就地完成动作（批准 / 拒绝 / 批准计划 / 取消计划 / 让 agent 解冲突 / 插话 / 停止 / 放弃交付走 M1 回执）、离开时长与落地页规则。
- `client/components/inbox/{InboxView,InboxCardView,SteerInline}.tsx`（新）：收件箱 surface（需要你 / 可以先不管 / 正在跑 / 简报 / 空态）。
- `client/components/firstrun/FirstRunView.tsx`（新）：真首启（无侧栏 / 无仓库 / 无引擎数；三承诺；选择文件夹 / 粘贴路径 / 自由空间；
  发现清单；三条意图 → 新建空线程 / 空圆桌）。
- `client/components/ui/PresenceMark.tsx`（新）：8px 在场标记三态（脉冲 / 灰点 / 琥珀缺口 / 空闲）。
- `client/styles/inbox.css`（新）+ `workbench.css`（`@import`）：只用 token、≥13px、4 个圆角 token、8px 栅格；
  `--sig-attend` 只出现在「需要你」选择器；本文件不使用 `--sig-add`（不新增语义组）。
- `App.tsx` / `LeftSidebar.tsx` / `Topbar.tsx` / `stores/types.ts` / `stream/CenterEditorialStream.tsx`：收件箱视图与入口、
  在场三态（并修「工作树线程吞掉脉冲」）、真首启早于壳层、离开时长与落地页、权限卡主按钮（D6）。

### 2. `test(m2)` —— 测试
- `packages/web/src/inbox-model.test.ts`（新）：纯推导 33 断言（含 20 分钟阈值 19/20/21 边界、注入 `now`）。
- `tests/e2e-wave2/m2-inbox-presence.mjs`（新）：M2 验收 E2E **98 断言**（四档视口 + 三个守护进程覆盖三条意图路径）。
- `tests/e2e-wave2/browser-smoke.mjs` / `executor-recovery.mjs`：按真首启调整（见 §四）。

### 3. `docs(m2)` —— 文档与冻结证据
- `M2-WORKNOTES.md`（侦察 + 裁决 + 执行记录）、`IMPLEMENTATION-LEDGER.md §九`、`evidence/m2-*`（只增不改）。

## 二、对应 07 条目
- §2 落地页规则（有「需要你」且离开 ≥30 分钟 → 收件箱；否则续上次线程）· §3.3 在场标记 · §4 S1 收件箱 · §4 S8 真首启 ·
  §5.2 在场三态（只有琥珀允许打断）· §5.5 状态词典 · §5.6 破坏性操作说明后果 · §6 失败态（冲突 / 越界已放行 / 无进展）·
  §8.2 #8（枚举不上屏）· §11.1 #9 #12 #13 #14 #15 #20 #21。

## 三、断言结果
- **M2 E2E 99/99**（`evidence/m2-green11/`，复核修复后最终冻结；`m2-green10` 为修复前冻结）：不跳转完成一次批准与一次拒绝 · 交付卡能进全宽审阅 · 合入恒 disabled + 写明必须进全宽审阅 ·
  首启三条意图路径无 pageerror · 承诺集合 === kind 集合（首启 + 空收件箱）· 演示数据一致性（待批准计划无执行动作 / 无权限请求 /
  同一线程不同时有计划卡与交付卡）· 排序与分区 · 在场三态（选中项不无条件进行中）· 简报与落地页（42 分钟出现 / 29 分钟不出现）·
  四档视口几何（无横向溢出 / 无裁切 / 无竖排 / 正文列 ≥560px / 900 舞台占满宽）· DOM 白名单 lint · `--sig-attend` 白名单 ·
  `--sig-add` ≤3 语义 · 字阶 ≥13px · **pageerror=0、console.error=0**。
- **单元 39/39**（含复核修复新增 6 条）；**M1 E2E 回归 145/145**（`evidence/m2-m1-regression/`）；**变异验证 ×3**（守卫拒绝收件箱 / 空 transcript 崩溃 / 合入按钮可点）全部变红后恢复。
- **全量**：shared 65/65 · desktop 4/4 · web 176/176 · daemon 829 pass/0 fail/2 skip · tests/e2e 275/276（T4-12 整套并发 flaky，
  单独重跑 12/12；daemon/CLI-only，与本 PR 无关）· e2e-wave2 16/18（2 = 基线 P1）· browser-smoke PASS ·
  executor-recovery PASS · resilience gate PASS。

## 四、测试调整（逐条引 07）
| 文件 | 变更 | 依据 |
| :-- | :-- | :-- |
| `browser-smoke.mjs` | 全新守护进程先等真首启（断言无侧栏）再走「先进入工作台」 | 07 §4 S8 / §11.2 #21 |
| `executor-recovery.mjs` | 冷启动块改为「加载完成后进入真首启（无侧栏、无导入对话框）」；导入走首启粘贴路径 | 07 §4 S8 |
| `CenterEditorialStream.tsx` | 线程权限卡主按钮改为「仅允许本次」（三选一保留） | 07 §4 S1 / §11.2 #18 |
| `m1-review-bench.mjs` | 全新守护进程先等真首启，导入改走首启粘贴路径 | 07 §4 S8 |

## 五、契约缺口诚实处理（不画假入口）
计划需修订（后端无契约，承诺枚举随之少一项）· 无进展（改用持久化事件 + 权威 run 详情推导）· pi 越界已放行（用真实
`outOfScopePaths`，文案按事实改写为「已判失败 / 未合入」）· 权限卡「为什么被拦」（只在可计算时出现）· 系统通知（不做）·
计划期重叠检测（计划卡不承诺「已校验」）。详见 `M2-WORKNOTES.md §7.7`。

## 六、四档截图 + 关键态（`evidence/m2-green11/`）
`inbox-900/1280/1440/1920.png` · `01-first-run` · `02-first-run-found` · `03-empty-thread` · `04-inbox-permission` ·
`05-inbox-delivery` · `06-review-from-inbox` · `07-inbox-conflict` · `08-inbox-escape` · `09-inbox-running` · `10-inbox-brief` ·
`11-empty-inbox-review/plan`。
走查记录（analyze_image 逐张，六项）见 `M2-WORKNOTES.md §7.5`；遗留观感登记于 §7.6（8px 标记辨识度、侧栏蓝点不一致、
全新安装加载期先渲染壳层）。

## 七、复核记录
首轮独立 reviewer（只读）：未发现「声称改了但没改」；4 条 P2 + 6 条 P3，全部修复或登记（详见 `M2-WORKNOTES.md §7.8` 与
`IMPLEMENTATION-LEDGER.md §9.6`）。修复后 M2 E2E 99/99、M1 E2E 145/145、web 182/182。

**M2 完成，停下，不开始 M3。**
