# 由本地 CLI 挂载内置编排 MCP 充当规划者，并采用事件驱动的非阻塞唤醒循环

- **Status**: Accepted
- **Date**: 2026-03-01
<!-- @symbols: ../../packages/daemon/src/application/plans/dag-orchestrator.ts#DagOrchestrator -->
<!-- @symbols: ../../packages/daemon/src/application/plans/planner-mcp-tools.ts#createPlannerMcpToolHandlers -->

规划者（Planner）不由自研后台直连商业云端 LLM API 驱动，也不在单次长连接工具调用中同步阻塞等待子任务完成；而是直接复用用户本机已登录的强模型 CLI（如 `Claude Code` 或 `Codex`），由 Daemon 向其注入本地鉴权的 **Streamable HTTP MCP 编排工具集**，并采用**「提交即释放轮次 + 确定性 DAG 状态机调度 + 事件驱动自动唤醒（Reactive Turn）」**的异步协作架构。

这样设计是为了同时守住两条底线：一是遵循 Local-First 零额外算力门槛原则，让用户直接用已有的 Claude Max / ChatGPT Pro 订阅额度即可驱动顶配模型当总指挥，无需额外交一份 API 费；二是规避本地 CLI 在长达数十分钟的阻塞式 MCP 工具调用中极易发生的工具超时、连接中断丢状态以及无法响应用户中途插话的问题。将「AI 的灵活规划/代码审查」与「Daemon 确定性代码的并发进程监管」解耦后，即使中间某个 CLI 崩溃或窗口关闭，SQLite 中的 DAG 状态机依然稳固，且用户可随时插话触发下一轮唤醒重排计划。

## Consequences

- Daemon 内部的 `/mcp` 端点必须按会话令牌严格隔离可见工具列表：仅规划者会话可见 `propose_plan`、`review_subtask` 等 6 个编排工具，执行者与群聊会话绝对不可见，从根源上杜绝子智能体递归套娃派活。
- 每次唤醒规划者时，Daemon 只投递精简的结构化状态增量摘要，详细日志与 `git diff` 由规划者按需调用 `inspect_subtask` 拉取，防止多轮唤醒撑爆规划者上下文窗口。
