# 统一对话三级委派分流、盘中实时控制（Steer/Queue/Abort）与结构化 RFC 评审室

- **Status**: Accepted (refines [ADR 0002](./0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md), [ADR 0005](./0005-tiered-group-routing-and-delta-session-envelopes.md) & supersedes [ADR 0007](./0007-v4-windows-desktop-unified-workbench.md) §3)
- **Date**: 2026-06-01
<!-- @symbols: ../../packages/daemon/src/application/routing/task-triage-router.ts#TaskTriageRouter -->

## Context

在实际协作中，用户既需要零摩擦的单兵问答与轻量单子任务委派，也需要带开工前确认卡的多模块并行 DAG 规划，同时希望在智能体运行中途插话纠偏（Steer）或排队追问（Queue），并在多智能体研讨时获得诚实透明的路由与共识提炼边界。

## Decision

1. **统一线程与三级委派分流**：单人线程根据绑定角色 `can_delegate` 与任务复杂度自动分流为 **Tier-0**（内联直答）、**Tier-1**（轻量 `delegate_subtask` 单专长隔离执行）与 **Tier-2**（`propose_plan` 构建 DAG 并保留开工前审批门禁）。
2. **盘中实时控制**：Daemon 按通道维护持久化待发队列（`Queue`）；支持原生流式注入的驱动走原生 `Steer`，其余驱动优雅降级为保留会话上下文的温和中止续跑；主动 `Abort` 在存在排队消息时必须显式确认清空后果。
3. **诚实边界的圆桌与 RFC 评审室**：保留 L0/L1/L2 增量信封路由、角色级默认立场（`defaultStance`）与 `RequirementCard` 结构化提炼转交，界面明确区分“路由预测”与“用户点名”，不伪造后端未持久化的逐条反驳关系或房间级停止状态。

## Consequences

- Planner MCP 工具集稳定为 7 个核心编排工具，兼顾日常问答低延迟与复杂工程可审计交付。
