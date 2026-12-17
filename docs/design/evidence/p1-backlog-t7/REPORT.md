# 轨道 7 · P1 产品待办小批交付报告

**状态**：完成（Feature Council `verify` 最终结论 `verified`，2026-12-16）
**基线**：`5276e50`（开发在 `feat/ui-refactor` 工作树进行，未提交）

## 1. 交付范围（对应审计 §6 P1 四项）

| 项 | 实现 | 关键文件 |
|---|---|---|
| A. 失败诊断分类 | `presentExecutionFailure` 细分为 `auth/quota/model_access/permission/timeout/network/unknown`，各自标题、指引、恢复动作与图标；显式 `failureReason` 优先；分类顺序处理 quota / permission / timeout / auth / model_access / network 的重叠信号；持久化失败卡片读取 `metadata.failureReason`；实时失败流与已有部分输出的失败流均渲染统一诊断卡 | `packages/web/src/client/lib/engine-availability.ts`、`CenterEditorialStream.tsx`、`packages/shared/src/domain/channels.ts`、`packages/daemon/src/group/group-service.ts` |
| B. 会话标题自动生成 | 本地确定性 3–8 字标题（不增加模型调用）；仅替换占位标题（新对话/新任务/新问题/新圆桌/工作树对话/群聊等）；取首条非 offstage 用户消息；清理中英文客套、@提及（含引号/全角/紧邻中文/中文名边界）、/skill、URL、Markdown 与内联代码；过短或纯代码返回 null；群聊与 DagOrchestrator 规划/直连专家落库后触发并发布 `channel.updated`；历史读取有界（开头 50 条 + 最近 5 条） | `packages/daemon/src/services/auto-title.ts`、`group/group-service.ts`、`planner/dag-orchestrator.ts` |
| C. 花名册引擎多样性 | 预置角色在可用引擎间按最少使用次数 + 偏好顺序分配（4 个可用时 ≥3 个品牌、单品牌 ≤2；主规划者仍限 MCP 兼容引擎）；配额阻塞/确认不可用引擎触发重绑并保留用户自定义字段；零可用引擎、`auth_unknown` 不抖动绑定；同适配器重绑不覆盖用户模型（仅空模型补默认）；非主规划者仅在全局零可用时允许 installed 回退 | `packages/daemon/src/services/builtin-presets.ts`、`preset-initializer.ts` |
| D. 群聊失效成员治理 | 失效 = 角色停用或注入的可用性解析返回不可用（无探测结果 / `auth_unknown` / 全局 0 可用 / 解析抛错均保守视为可用）；创建弹窗与成员管理提示并禁用不可用成员；提交时重新校验至少 2 位可用；快捷开圆桌与首跑评审意图仅选可用角色；路由跳过/替换不可用成员、被 @ 的停用成员与不可用接力成员均发系统提示；原始 Lead 不可用时明确 `lead_unavailable` 并在真实发言者开始运行时只发一次降级提示；零成员/全员停用也保留消息并发提示；中途替换保留 `relayHop` | `packages/daemon/src/group/group-service.ts`、`services/agent-availability.ts`、`cli/m5-serve-config.ts`、`packages/shared/src/domain/channels.ts`、`packages/web/src/client/lib/room-model.ts`、`RoomMembersModal.tsx`、`LeftSidebar.tsx`、`FirstRunView.tsx`、`stores/channel-actions.ts` |

## 2. 验证证据

### Feature Council 独立复核（blind dual review + mutation）
- 配置与最终报告：[council-verify-report.json](council-verify-report.json)、[council-verify-config.json](council-verify-config.json)、[council-verify-run16.log](council-verify-run16.log)
- 最终结论：`status: "verified"`、`ok: true`，门禁 **86/86** 通过，构建检查通过。
- 双评审：`reviewer`（`magpie/jiahao2/glm-5.4`）与 `riskReviewer`（`magpie/jiahao2/qwen4-max`）均 `accept`，仅余非阻塞 minor 观察；`multiModelDiversity: true`。
- 变异门禁：2/2 变异体均被测试杀死（`auto-title-min3`、`group-disabled-mention`），无 surviving mutant。
- 过程：多轮独立复核（历史日志 `council-verify-run1..15.log` 与最终 `run16`）发现并修复了真实边界缺陷：零可用引擎误禁用、`auth_unknown` 绑定抖动、Lead 降级提示预告未发言者/重复、`@everyone`/接力/停用 @ 漏提示、中文紧邻提及吞字、失败分类信号优先级、`readyAdapterCount` 与适配器行不一致、失败回合 `failureReason` 元数据等。

### 仓库原生测试（最终源码）
- Shared：**102/102 通过**（[green-shared-test.log](green-shared-test.log)）
- Web：**337/337 通过**（[green-web-test.log](green-web-test.log)）
- Daemon：**905 通过 / 2 跳过 / 0 失败**（2 条为既有 POSIX-only 跳过；[green-daemon-test.log](green-daemon-test.log)）
- 先红后绿日志：[red-web-typecheck.log](red-web-typecheck.log)、[red-daemon-typecheck.log](red-daemon-typecheck.log)（实现前新增测试编译失败；随后实现转绿）。

## 3. 明确未纳入 / 边界说明
- 不含审计 P1-6「队列语义」（需用户拍板入队时配置 vs 执行时配置）。
- 不含 macOS F10 实键走查与 opencode 无凭据 F11 补验。
- 不含 P2 体验项与正式发布/签名/安装包流程。
- 复核剩余均为 minor：如 ASCII 标题按 8 字符截断的可读性、少量未单测的 UI 边缘态、路由 `router_disposed` 命中 acting Lead 时的 reasonCode 文案、零可用引擎下已停用预置角色不自动重启用等。
- 工作树中同时存在另一会话/任务的并行改动（`plan-service.ts`、`dag-orchestrator.ts` 引擎覆盖修复、`m5-serve-config.ts` session disposal、`tier1-direct-routing.test.ts` 引擎覆盖测试、`TEST-REPORT.md`、`docs/design/closeout/FIX-ENGINE-OVERRIDE-ROUTING.md`）；本报告仅对轨道 7 的改动负责，council 复核基线已将上述无关 dag-orchestrator 改动从差异中排除。未执行 git commit/push。
