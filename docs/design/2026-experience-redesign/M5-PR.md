# M5 后端契约补洞 · PR

> 分支：`feat/m5-backend-contracts`（从 `d2e05bc` = M4 收尾切出，**不含**同事的 pi-RPC 提交 `2d0cbe3`）
> PR：https://github.com/wanglongan587/agent-delegate/pull/2 —— **base = `feat/m4-polish`**（堆叠 PR：
> M5 只含 M5 路径；M0–M4 不在 `main` 上，所以 base 不能是 `main`。`feat/m4-polish` 已同时推到 origin 以便评审）
> 权威：`07-FINAL-DESIGN.md`；任务书：`M5-PLAN.md`；安全评审：`M5-MOBILE-SECURITY-REVIEW.md`；台账：`IMPLEMENTATION-LEDGER.md §十二`

---

## 一、做了什么（每项：契约测试 → 实现 → 变异 → 回归）

| # | 能力（07 依据） | 契约测试 | 变异 | 状态 |
| :-- | :-- | :-- | :-- | :-- |
| ① | 计划期 allowPaths 重叠检测（§7 / §6） | shared 18 + daemon 7 + 卡片持久化 3 + web 组件 4 | a/b/c/d（原有）+ e/f/g（卡片） | ✅ |
| ② | `plan.status_changed` 带 `readiness`（§7「plan 事件带 mainAhead、conflictFiles」） | daemon 4 + E2E 同源 | h | ✅ |
| ③ | 被拒 hunk 仍在工作树、重跑验证结果不变（§5.4） | daemon 1（真实 git + 真实验证执行器） | i / j | ✅（**补验证**：实现 M1 已有，不是先红后绿） |
| ④ | 房间调性契约 + 提示词分支 + 可区分性硬门禁（§7 / §4 S5） | daemon 5（含冻结测量断言） | m | ✅ 契约就绪；**本阶段不上屏** |
| ⑤ | 导演指令写侧（§7） | daemon 3 + shared api.test 调整 | k / l | ✅ 写侧打通；**不上屏** |
| ⑥ | `pi` 权限形态 | — | — | **取消**（见 §三） |
| ⑦ | 移动端最小面（§9 / §12.4） | daemon 12 + 真实 daemon 接线 1 | n / o / p-r2 | ✅ 默认不启（`AGENT_DELEGATE_MOBILE=1`） |
| P1-1 | 撤销语义长句孤字 | 视觉走查 | — | ✅ `text-wrap: pretty` |
| P1-2 | 死代码 `DiffReviewPane` | 先迁覆盖（`m5-revert-conflict.test.tsx`）再删 | q / r-r2 | ✅ |
| P1-3 | `prototype/` 旧 `--radius-*` | — | — | **不改**（冻结证据）；台账写明「原型冻结，不再同步」 |
| P0-1 / P0-2 | 系统日志「共 N 条」/ 纯白断言单线采样 | — | — | ⏸ **保持登记未修**（owner 裁决先不开） |

## 二、分支边界（owner 裁决）

- 从 `d2e05bc` 切 `feat/m5-backend-contracts`；我在 `domain-events.ts` / `events.test.ts` 的改动从 `2d0cbe3` **摘出来重放**（`git diff 2d0cbe3^ 2d0cbe3 -- <两个文件> | git apply --3way`）。
- 工作区未提交的 M5 ① 成果原样叠加。
- **PR 不含同事的 pi-RPC 提交**（`git log d2e05bc..HEAD` 只含 M5 路径；切完已重跑 shared + daemon 契约测试）。
- 同事的产出未改、未提交：`daemon/src/drivers/pi/*`、`drivers/core/{permission-broker,types}.ts`、`test-harness/fake-pi*`、`docs/design/PI-RPC-*`、`shared/src/api/driver-runs.ts`、`daemon/src/planner/startup-reconciler.ts`。

## 三、⑥ `pi` 权限形态：取消（前提已被推翻）

07 §6/§13 的前提是「`pi` 越界**不能挂起** → 事件标 `autoAllowed: true`，前端显示『已放行，验收时可见』」。
pi-RPC 原生审批落地后，probe 按 binary 认证返回 `interactiveApproval: cert.certified` —— `pi` **可以**挂起，
「已放行」形态会变成假话。因此：**不写 `autoAllowed`、不画 perm-auto**；E2E 加了反向断言
（页面上不出现「越界已放行 / 已放行 / autoAllowed」）。前提回写见台账 §十二 决策记录。

## 四、前端无假入口（反向断言）

M5 E2E（`tests/e2e-wave2/m5-contracts.mjs`，46 条断言）逐条断言页面上**不存在**：
调性 / consensus / debate / roleplay / 导演 / 轮次安全阀 / 越界已放行 / 已放行 / autoAllowed。
调性与导演的契约已在后端就绪（④ ⑤），但**本阶段不上屏**（07 §9 决策记录）。

## 五、视觉走查（逐张读图：四档视口 × 明暗，共 16 张）

证据：`evidence/m5-green5/card-{900,1280,1440,1920}-{light,dark}.png` +
`delivery-{900,1280,1440,1920}-{light,dark}.png`（最终绿，含对比度断言）。
逐张读图记录（按 层级 / 对齐 / 间距 / 字阶 / 色彩语义 / 动效动机 六项）：

| 图 | 层级 | 对齐 | 间距 | 字阶 | 色彩语义 | 动效动机 |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| card-900-light | 活跃卡（琥珀边 + 需要你）与历史卡（中性）一眼可分 | 卡片内容与系统通知头同左边线；按钮左对齐换行 | why 块内 8/12px；按钮行 gap 8px | 标题 15 / 正文 14 / 提示 13，无 <13px | 琥珀只出现在「需要你」相关；主按钮墨黑；无钴蓝混用 | 卡片静态（无新增动画，符合「只有三种有动机的动效」） |
| card-900-dark | 同上（深色下徽标琥珀字） | 同上 | 同上 | 同上 | 主按钮白底墨字；提示文字继承按钮色（0.78 透明度） | 同上 |
| card-1280-light / dark | 同上 | 同上 | 同上 | 同上 | 同上 | 同上 |
| card-1440-light / dark | 同上 | 同上 | 同上 | 同上 | 同上 | 同上 |
| card-1920-light / dark | 同上；宽屏下卡片不拉伸变形 | 同上 | 同上 | 同上 | 同上 | 同上 |
| delivery-900-light / dark | 冲突条（红底 alert）最醒目；gate 原因紧贴 disabled 的「合入 main…」 | 冲突条左文右按钮 | 正常；900 档仍同行 | ≥13px | 冲突 = `--sig-del`；待你验收 = 琥珀；钴蓝只用于「全宽审阅」 | 无新增动画 |
| delivery-1280 / 1440 / 1920（明暗） | 同上 | 同上 | 同上 | 同上 | 同上 | 同上 |

**走查中发现并已修复（3 条）**：
1. 三动作指令文案含内部字段名 `dependsOn`（07 P5 违规）→ 改纯中文表述（走查读图发现）。
2. 深色主题下主按钮内的说明文字（`--text-secondary` 压白底）对比度不足 → 改为继承按钮文字色；
   并在 E2E 增加**卡片对比度硬断言**（明暗都 ≥4.5:1，`lintCardContrast`）。
3. 历史卡最初仍带琥珀描边 + 琥珀底 why（误导「需要你」）→ 降级为中性（`data-proposal-superseded`）。

**走查结论**：16 张图六项均无遗留问题；无 emoji 图标；无内部枚举 / JSON / 工具回执上屏；
同一交付在收件箱 / 线程 / 证据台 / gate 显示同一组数字（冲突文件 + main 前进数）。

## 六、全量回归（环境红附基线对照）

| 套件 | 结果 | 对照 |
| :-- | :-- | :-- |
| shared | 101/101 | — |
| desktop | 4/4 | — |
| web | 233/233 | M4 基线 228 + M5 新增 5 |
| daemon | 874 pass / 0 fail / 2 skip | M4 基线 895/898（含同事未提交改动）；本分支不含 pi-RPC |
| `tests/e2e` | tier1+2 全绿；tier3 23/24（**T3-17**）；tier4 11/12（**T4-12**） | T3-17 = M3 记录的负载波动（**单独重跑通过**，`e2e-tier3-t317-retry.log`）；T4-12 = M4 已冻结的基线红（`m4-regression/e2e-tier4-t412-baseline-m3.log`） |
| e2e-wave2 | **16/18** | = 基线（2 条 create-pr `git push` 0xC0000005，M0–M4 一直是这 2 条） |
| M1 E2E | 145/145 | 回归 |
| M2 E2E | 99/99 | 回归 |
| M3 E2E | 128/128（teardown 挂起 = M4 记录的 M4-P4） | 回归 |
| M4 E2E | 195/195 | 回归 |
| browser-smoke | PASS | 回归 |
| resilience gate | PASS | 回归 |
| **M5 E2E** | **46/46** | 新增 |

**由 M5 ① 引起、已按新契约调整的既有测试（逐条引用 07）**：
`tests/e2e-wave2/suites/w2-05` #3 原用例用「两个并行子任务改同一文件」制造执行期 merge_conflict，
而 07 §6/§7 现在要求这种情况在**计划期**就被拦下。调整为：两个子任务**串行**（`dependsOn`）放行，
再由**集成工作树**上的冲突提交制造执行期冲突 → `worktree.merge_conflict` + continue（AUD-P1-04）覆盖保留。
（daemon 侧同路径另有两处单测：`planner-mcp-tools.test.ts` review_subtask 分支、`worktree-manager.test.ts` AUD-P1-04。）

## 七、诚实边界（不做 / 没做 / 登记未修）

- **P0-1 / P0-2 保持登记未修**（owner 裁决先不开）：系统日志「共 N 条」口径、纯白断言单线采样。
- **④ 调性 / ⑤ 导演**：契约就绪但**不上屏**；调性可区分性实测 0%（对抗）vs 100%（共识）vs 40%（角色扮演）。
- **⑥ 取消**（前提被 pi-RPC 推翻）。
- **⑦ 移动端**默认不启；未做证书钉扎 UI、扫码入口、推送通知。
- **① 只拦可能并行的对**（串行豁免）、`update_plan_dag` 同样拦（防绕过）。
- 计划卡**不写**「允许路径不重叠（已校验）」：M5 之前落库的历史计划没跑过这道检查，不说假话。
- ③ 是**补验证**（实现 M1 已有），不是先红后绿——如实记录。
- 可区分性测量的应答器是 pi 子代理（worker profile），不是产品内真实引擎；样本量 5/模式（07 原文要求）。
