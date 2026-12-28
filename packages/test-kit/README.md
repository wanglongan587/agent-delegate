# `@agent-delegate/test-kit`

## 职责

- 集中托管私有测试基础设施：五类 fake CLI 桩（[`./src/fake-bins.ts`](./src/fake-bins.ts)）、隔离守护进程/HTTP/WS 辅助器（[`./src/http-ws-helpers.ts`](./src/http-ws-helpers.ts)）、驱动测试夹具（[`./src/driver-harness.ts`](./src/driver-harness.ts)）与脱敏 Transcript（[`./src/driver-transcripts.ts`](./src/driver-transcripts.ts)）。

## 非职责

- 不承载任何生产业务逻辑或运行时契约定义。
- 不得出现在任何生产包的 `dependencies` 中。

## 核心不变量

- 严格仅限 `devDependencies`，由 `check-repo-hygiene` 与 `depcruise` 双重阻断生产代码反向引用。
- 不进入各包生产 `dist/` 或桌面发布包 `staging/runtime`。
