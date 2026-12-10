# 2026 体验重构：让 agent-delegate 变成「值得每天打开」的软件

> 一份**产品设计交付物**，不是实现计划。包含：现状批判 → 竞品研究 → 设计方案 → 可交互原型 → 与王者级产品专家的三轮对抗评审 → 最终设计定稿。
> 结论先行：**当前界面"干净但无菌"，且核心交付闭环在 UI 上是断的（计划完成后无法审阅总 Diff、无法合入）。** 详见 `01-CRITIQUE.md` §1。

## 目录

| 文件 | 内容 |
| :-- | :-- |
| `01-CRITIQUE.md` | 现状批判：44 张真机截图 + API/网络层交叉验证，10 条 P0/P1/P2 问题 + 评分表 |
| `02-RESEARCH.md` | 竞品与 craft 研究：Codex / Antigravity 2.0 / Claude Code 桌面端 / Cursor / Devin / Aider / 编排工具 + LLM UI Smells + Xyne Code 案例 |
| `03-DESIGN-V1.md` | 设计方案 v1「在场（Presence）」：命题、5 原则、IA、视觉语言、10 个界面规格、交互语法、保留/移除/新增、验收标准（**已被 R1 否决，保留作历史**） |
| `04-REVIEW-ROUND-1.md` | **对抗评审 R1**：王者级专家全文 + 我的逐条回应与决议（接受 5 个致命问题、4 条保留意见） |
| `05-DESIGN-V2.md` | 修订版设计（收件箱 / 全宽审阅 / hunk 真实状态 / 合入 gate / 失败态 7 行 / 圆桌只上屏两件事） |
| `06-REVIEW-ROUND-2.md` | **对抗评审 R2**（有条件通过）+ 我的逐条回应与决议（含我承认的四处不实陈述） |
| `07-FINAL-DESIGN.md` | **最终设计方案（v4 定稿）**：6 原则、IA、视觉 token、8 个界面规格、交互语法、失败态 8 行、后端契约、保留/移除、决策记录、迁移路线、44 条验收断言、定稿声明 |
| `08-REVIEW-ROUND-3.md` | **对抗评审 R3（终审）**：有条件定稿 + 5 条必做项 + 我的逐条回应（含我又犯的证据覆盖错误） |
| `prototype/` | 可交互原型 v4（双击 `index.html` 即用），见 `prototype/README.md` |
| `evidence/current/` | 现状 44 张截图（真机跑通） |
| `evidence/README.md` | **证据目录说明 + 三次证据丢失的如实记录**（必读） |
| `evidence/prototype/` | 当前原型（v4）截图 + `evidence/prototype-v4/MANIFEST.json` + `evidence/prototype-v4/ASSERTIONS.json`（44 条自动断言） |
| `evidence/prototype-v4/` | R3 必做项修复后的冻结快照（27 张 + `evidence/prototype-v4/MANIFEST.json` + `evidence/prototype-v4/ASSERTIONS.json` 44/44） |
| `evidence/prototype-v1/` | R1 评审的原型 v1 截图（**不完整：15/16，3 张关键图被覆盖**） |
| `evidence/prototype-v2-partial/` | R2 评审的原型 v2 截图（**严重不完整：仅剩 2 张**） |
| `evidence/scripts/` | 复现脚本：现状走查、计划 Diff 诊断、原型截图 |

## 复现现状走查

```bash
node evidence/scripts/ui-tour.mjs        # 首启 → 线程 → 群聊 → 设置（截图到 .scratch/shots）
node evidence/scripts/ui-tour3.mjs       # 流式 → 计划 → 审批 → 权限 → 限流 → 主题
node evidence/scripts/plan-ui-diag.mjs   # P0 证据：UI 从不请求 /api/plans/:id/diff
node evidence/scripts/proto-shots.mjs    # 原型截图
```

（走查脚本用隔离 stateDir + 4 个 fake CLI，不触碰你的真实 `~/.local/state/agent-delegate-v2`。）

## 一句话设计命题

> **「活儿都在场，只有需要你的时候才叫你。」**

设计语言名：**在场（Presence）**。核心符号是一个 8px 的在场标记，三种状态：在跑（脉冲）、完成（灰点）、**需要你（琥珀缺口，唯一允许打断你）**。
