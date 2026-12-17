# 轨道 7 · P1 产品待办小批任务卡（失败诊断 / 会话标题 / 花名册引擎多样性 / 群聊失效成员治理）

- **状态**：COMPLETE（2026-12-16 用户指示「按你的建议直接开发」；实现、先红后绿、Feature Council `verify` 独立复核 `verified` 均完成）
- **交付报告与证据**：[REPORT.md](../evidence/p1-backlog-t7/REPORT.md)、[council-verify-report.json](../evidence/p1-backlog-t7/council-verify-report.json)
- **来源**：[EXECUTION-RESILIENCE-AND-PRODUCT-AUDIT.md §6 P1](../EXECUTION-RESILIENCE-AND-PRODUCT-AUDIT.md) 的 4 个独立小项；不含需用户拍板的「队列语义」，不含 macOS F10，不含 P2。
- **基线**：`main` @ `5276e50`（工作树干净；产品代码未改动）。
- **边界**：只做这 4 项；不操作 `docs/design/execution/STATE.json`；不改 UI 重构历史证据；不新增任何原生二进制依赖 / 不改 `pnpm-workspace.yaml`。

## 范围与验收（编码前冻结）

### A. 失败诊断分类（P1-5）
- 纯函数 `presentExecutionFailure(content, adapterId?, failureReason?)` 将失败归类为 `auth | quota | model_access | permission | timeout | network | unknown`，每类有独立标题、处置指引、恢复动作与图标键。
- 已落库的失败卡片（system/agent 消息）与实时失败流（`RunStreamBuffer` status=failed）都展示分类后的标题/指引/图标；旧版 quota/通用失败文案断言保持兼容。
- 显式 `failureReason`（`rate_limited`/`timed_out`/`aborted` 等）优先于文本启发式。

### B. 会话标题自动生成（P1-4）
- **决策（本地确定性，不增加模型调用）**：首次成功回复后，仅当频道标题仍是占位标题（新对话/新任务/新问题/新圆桌/工作树对话/群聊）时，从首条用户消息生成 3–8 字标题。
- 标题不得包含 Markdown 围栏、`@` 提及、`/skill` 命令或 URL；用户已手动重命名（非占位标题）时绝不覆盖；同一频道首次更新后发出 `channel.updated`。
- 群聊（GroupService）与规划/直连（DagOrchestrator）落库 agent 回复后均触发。

### C. 花名册引擎多样性（P1-1）
- 预置角色首次绑定时，在可用引擎（已安装 + 已认证 + 未被配额阻塞）之间按最少使用次数 + 角色偏好顺序分配，避免全部落到同一品牌；仅有一个可用引擎时才全部绑它。
- 重绑（`rebindDisabledPresets` / 显式 `rebindDisabledPresets: true`）在启用引擎变为不可用（如配额耗尽）时也能把预置角色重绑到仍可用的引擎，同时保留用户自定义的显示名等非绑定字段。
- 主规划者仍只绑定支持 Planner MCP 的引擎。

### D. 群聊失效成员治理（P1-2）
- **失效定义**：角色被停用，或该角色绑定的引擎不可用（未登录/已安装但未认证/额度耗尽/探测失败等）。约束：无探测结果、`auth_unknown`（探测无法判定凭据）、或 doctor 报告全局 0 个可用引擎时不得误判为不可用（避免冷启动/不可靠探测把可运行成员全部静默）。
- **创建时提示**：新建群聊弹窗/快捷开圆桌时列出并禁用不可用成员；可用成员不足 2 时如实提示，不静默创建空转房间。
- **发言前自动跳过或替换**：路由只选可用成员；被 @ 但不可用的成员被跳过并留下系统提示；队列中的成员在发言前失效时自动替换为下一位可用成员并提示。
- **Lead 不可用时明确降级**：原始 Lead（首位成员）不可用时，路由理由码为 `lead_unavailable`，发出系统提示并明确由首位可用成员接替；全部成员不可用时消息照常落库并明确提示无人可发言。

## 验证门禁
- 先红后绿：新增回归测试在实现前失败、实现后通过，日志留在 `docs/design/evidence/p1-backlog-t7/`。
- `pnpm --filter @agent-delegate/shared test`、`pnpm --filter @agent-delegate/daemon typecheck`、`pnpm --filter @agent-delegate/daemon test`、`pnpm --filter @agent-delegate/web typecheck`、`pnpm --filter @agent-delegate/web test` 全绿（daemon 既有 2 条 POSIX-only skip 保持）。
- Feature Council `verify` 独立复核（盲审 + 变异门禁），报告归档本目录；全部通过后状态更新为完成。
