# 修复：频道执行引擎覆盖（`sessionAdapterOverride`）被忽略

- **发现日期**：2026-12-16
- **报告来源**：用户在「新对话」里把执行引擎切成 Claude Code 后，实际跑的仍是 `pi`，失败卡片写着「Pi 执行失败」（`402 Payment Required: Radius gateway account balance is insufficient`）。
- **基线**：`HEAD 5276e50`。
- **范围**：`packages/daemon/src/planner/{dag-orchestrator.ts,plan-service.ts}`、`packages/daemon/src/cli/m5-serve-config.ts` + 回归测试。零 schema 变更、零 API 契约变更。

## 复现轨迹（真实数据，`~/.local/state/agent-delegate-v2/state.sqlite`）

| 时间（UTC） | 证据 |
| --- | --- |
| 2026-12-07T08:51:37Z | `roster_agents.preset_main_planner` 被改绑为 `adapter_id=pi, model=group/dynamic`（`events_log` seq 11049/11050，`roster_agent.updated`）。`pi` 不具备 MCP 传输（`DEFAULT_DRIVER_CAPABILITIES.pi = {mcpStreamableHttp:false, mcpStdio:false}`）。 |
| 2026-12-16T10:15:33Z | 同一频道 `channels.session_adapter_override` 置为 `claude-code`（用户在选择器里点了 Claude Code）。 |
| 2026-12-16T10:15:41Z | `process_runs.command_json` 实际命令为 `pi --mode json … --model glm-5.3 …`，`channels.sessionAdapterOverride=claude-code` **被忽略**。 |
| 2026-12-16T10:15:45Z | `messages` 落库 `[system] Main Planner (pi) failed: …`，metadata `adapterId: "pi"`。 |

## 根因（两处叠加）

1. `PlanService.handlePlannerMessage` 用 **roster agent 自身的 `adapterId`** 判断该走 Planner 路径还是「直连专家」路径（`!isPlannerCompatibleAdapter(agent.adapterId)`）。Planner 绑 `pi` ⇒ 永远判定为不兼容 ⇒ 所有消息降级为 `enqueueDirectSpecialistTurn`，频道级引擎覆盖根本没参与判定。
2. `DagOrchestrator.executeDirectSpecialistTurn` 全程使用 `agent.adapterId` / `agent.model` 建 run，**从不读取 `rawChannel.sessionAdapterOverride`**（对比 `executePlannerTurn` L3037 是有读的），因此即便判定正确也仍会拉起 `pi`。`"使用 Claude Code 重试"` 只会重写同一个 override，于是死循环。

## 修复

- `plan-service.ts`：新增 `effectiveAdapterId(agent) = channel.sessionAdapterOverride ?? agent.adapterId`，Planner/直连路由判定改用有效引擎。
- `dag-orchestrator.ts`（直连专家路径）：按 override 构造有效 agent（`adapterId` 覆盖，`model`/`reasoningEffort` 置空以免跨 CLI 泄漏）；会话 id 增加 adapter 维度（`buildDirectSpecialistSessionId(channelId, agentId, adapterOverride?)`，与 Planner 路径对称），并丢弃属于其它 CLI 的存量原生会话（不得把 pi 的 native session resume 进 claude）。
- `dag-orchestrator.ts`：新增 `buildChannelSessionIds(channelId, agentId)`，`disposePlannerChannelSessions` 与 `m5-serve-config` 的频道归档清理改为按 base + 每引擎变体逐条释放，避免 override 会话成为孤儿。

## 验收证据

- 红：`node --test dist/planner/tier1-direct-routing.test.js` → 新增用例 `Per-channel engine override outranks a planner-incompatible roster binding …` 在修复前 `waitUntil timed out`（claude driver 从未启动）。
- 绿：修复后同一文件 6/6 通过；`pnpm -r typecheck` 全绿；daemon 套件 883/890 通过，4 个 Windows 环境既有 flaky（25,000 目录扫描 180s 超时、临时目录 `EPERM` 清理、`fetch failed`）与本次改动无关，单独运行均通过。
- 真实 CLI 端到端（隔离 `AGENT_DELEGATE_STATE_DIR`，装好的 `runtime/` 代码，零污染）：把 `preset_main_planner` 打回 `pi` 后建规划频道并设 `sessionAdapterOverride=claude-code`，发一条消息 → `process_runs.command_json[0] === "claude"`（修复前该场景为 `pi`）。

## 未做 / 建议跟进

- **入口仍未封堵**：`PATCH /api/roster-agents/:id` 允许把 `canDelegate=true` 的 Planner 名单绑定到无 MCP 的 `pi`，Web 端「执行引擎/名单」也**没有任何提示**；绑定后频道会静默降级为单 agent 直连（没有 DAG、没有 `delegate_subtask`）。建议：名单编辑对 Planner 角色做 `supportsPlannerMcp` 校验或显式警告。
  - **后续进展（`c9c093d`，已封堵）**：`RosterService` 创建/改绑已对 `canDelegate=true` + 无 Planner MCP 适配器返回 `400 UNSUPPORTED_PLANNER_ADAPTER`，`RosterView` 对不兼容绑定内联告警并阻止保存；内置预置角色初始化/重绑定保留诚实降级例外。
- 预设修复只在 `presets_v4` 标记缺失时执行，历史库里「enabled + planner 不兼容」的绑定不会被自动修复（本次由人工 `PATCH` 改回 `claude-code`）。
