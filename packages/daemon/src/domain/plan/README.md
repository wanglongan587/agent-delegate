# `daemon/src/domain/plan`

<!-- @symbols: ./plan-readiness.ts#isSubtaskReadyByDeps,isPlanResolvedForDelivery,isPlanTerminalStatus -->
<!-- @symbols: ./dag-reducer.ts#computeReadySubtaskIds,selectSchedulableSubtasks -->

## 职责

- 提供 `ExecutionPlan` 与 `Subtask` 的纯状态机、DAG 依赖拓扑就绪判定及终态交付一致性归约。
- 统一规划取消/可选任务完成语义与连续验证失败计数规则。

## 非职责

- 不执行任何 Git worktree 命令、SQLite 读写、子进程派生或网络 I/O。
- 不反向依赖 `ports/`、`application/`、`adapters/` 或 `transport/`。

## 核心不变量

- 100% 纯函数与零 I/O，受 `daemon-domain-no-node-io` 与 `daemon-domain-pure-zero-io` 门禁约束。
- 覆盖率门禁（`c8`）与 StrykerJS 变异猎杀门槛 ≥85%。
- `isPlanResolvedForDelivery` 与最终交付校验对取消/可选终态语义保持一致。
