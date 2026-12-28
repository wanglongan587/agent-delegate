# `@agent-delegate/contracts`

<!-- @symbols: ./src/index.ts#ADAPTER_IDS,AdapterIdSchema,TrustModeSchema -->

## 职责

- 作为全栈唯一契约真源，定义领域实体 Schema、事件信封、REST DTO、WebSocket 游标协议、驱动能力与 Planner MCP 工具 Schema。
- 维护确定性 OpenAPI 快照（`openapi.snapshot.json`），供前后端与 E2E 契约检验共享。

## 非职责

- 不包含任何运行时 I/O、SQLite、子进程调用、HTTP 服务或 DOM 渲染逻辑。
- 不依赖 `daemon`、`web`、`desktop` 或 `test-kit`。

## 核心不变量

- 100% 同构纯净：仅允许 `zod` 作为生产依赖，`tsconfig.build.json` 限定 `lib: ["ES2023"]`、`types: []`。
- 禁止 `node:*`、Bare Node 内置模块、`process.*`、`Buffer.*`、`window.*`、`document.*` 与 TS `enum`。
- 禁止出现 `GLOSSARY.md` 中声明的废弃术语（`_Avoid_`）。
