# `daemon/src/adapters/host-probe`

<!-- @symbols: ./codex-quota-client.ts#CodexQuotaClient -->
<!-- @symbols: ./model-probe-service.ts#ModelProbeService -->
<!-- @symbols: ./command-probe-runner.ts#defaultCommandProbeRunner -->

## 职责

- 承载本机宿主探测与外部进程探针适配器：Codex 额度 RPC 客户端、多引擎模型探测、Antigravity 伴生窗口移交，以及 `CommandProbeRunnerPort` / `StopWin32ProcessTreePort` 默认实现。

## 非职责

- 不包含路由决策或 DAG 编排业务逻辑，不反向依赖 `application/` 或 `transport/`，不横向依赖其他 `adapters/*`。

## 核心不变量

- 所有探针子进程受超时与 `AbortSignal` 取消控制，并经过环境变量净化与进程树回收。
- 额度与模型探测失败均 fail-soft 返回 `null` 或降级条目，绝不抛出未捕获异常阻断守护进程启动。
