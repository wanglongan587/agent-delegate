# 采用 TypeScript 全栈同构 Monorepo 与 Node 22 内置 SQLite，并禁绝原生 C++ 编译依赖

- **Status**: Accepted
- **Date**: 2026-03-01
<!-- @symbols: ../../packages/daemon/src/adapters/sqlite/sqlite-store.ts#SqliteStore -->

仓库 `v1.0.0` 原为约千行规模的纯 Python 脚本，但升级为具备常驻守护进程（Daemon）、多路复用实时事件流、内置 MCP 服务端与三栏可视化工作台的完整产品后，决定在原仓库切为 `pnpm workspaces` 三包结构（`packages/shared`、`packages/daemon`、`packages/web`），统一采用 **Node.js 22 LTS + TypeScript** 构建后端与 CLI 薄客户端，使用 Node 22 原生内置的 `node:sqlite`（开启 WAL 模式）承担结构化持久化，并确立**零 `node-gyp` C++ 原生扩展依赖**的硬约束。

之所以放弃沿用 Python 或引入 `better-sqlite3` / Prisma 二进制引擎，核心原因有三：第一，本系统最密集的复杂度在于异构智能体实时事件流、DAG 状态机、MCP 协议与前端复杂界面的双向同步，TypeScript 全栈共享 Zod Schema 可彻底消除双语言协议漂移，且 `@modelcontextprotocol/sdk`、`@anthropic-ai/claude-agent-sdk`、`@opencode-ai/sdk` 均以 TypeScript 为最成熟的一等公民；第二，现有安装器本就要求或分发 Node.js 22+，直接选用内置 `node:sqlite` 能彻底规避跨平台（WSL2、Linux、macOS、离线内网）编译 C++ 扩展失败的安装顽疾；第三，纯 JS/TS 守护进程在 v0.2 封装为 Tauri 桌面端 Sidecar 时远比捆绑完整 Python 运行时轻量。

## Considered Options

- **延续 Python 3.12+（FastAPI + asyncio）**：可直接导入 `v1.0.0` 的约 400 行底层代码，但需长期双写维护 Pydantic 与前端 TypeScript 协议模型，且 v0.2 桌面端跨平台打包体积与环境隔离成本高。
- **Rust（Axum + Tokio）**：单文件分发与与未来 Tauri Rust 层融合极佳，但在 v0.1 面对四家频繁演进的本地 CLI 流式协议适配与提示词快速调优时，迭代周期显著长于 TypeScript。
- **`better-sqlite3` 或 Prisma**：生态常见，但引入原生 C++ 编译链或大体积平台专属二进制引擎，破坏便携离线安装体验。

## Consequences

- `v1.0.0` Python 实现通过已有 Git 标签归档保留，`runner.py` 中的 Linux `PR_SET_CHILD_SUBREAPER` 孤儿进程回收逻辑以极薄辅助包装的形式保留给无 `systemd` 的 Linux 环境兜底。
- 新增第三方后端依赖时必须审查是否携带 `node-gyp` 编译步骤，确保纯 JS/TS 可移植性。
