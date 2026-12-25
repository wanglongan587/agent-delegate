# Agent Delegate 文档中心索引与维护宪章

本目录收录 **Agent Delegate** 当前生效的系统设计规格、架构决策记录（MADR）与开发者工程指南。顶层包边界与单向分层总览请先阅读 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)，统一领域词汇表见 [`../GLOSSARY.md`](../GLOSSARY.md)，全局编码 Agent 约定见 [`../AGENTS.md`](../AGENTS.md)。

---

## 1. 文档全量索引（`check-docs.mjs` 100% 覆盖校验）

### 1.1 工程开发与交付指南（`docs/development/`）

| 文档 | 核心用途 |
|---|---|
| [`development/changing-the-code.md`](./development/changing-the-code.md) | 增删契约、HTTP/WS/MCP 端点、CLI 驱动、Web Feature、SQLite 迁移与模块重构的标准实施清单 |
| [`development/testing.md`](./development/testing.md) | `dist-test/` 隔离单测、`run-with-clean-stderr` 零告警纪律、StrykerJS 变异测试与双平台 E2E / Playwright 回归指南 |
| [`development/releasing.md`](./development/releasing.md) | Tauri 2 便携运行时纯净打包、桌面端校验、`real-cli-smoke.mjs` 真机冒烟与 `ci-ok` 分支保护发布流程 |

### 1.2 视觉、交互与安全设计规格（`docs/design/`）

| 文档 | 核心用途 |
|---|---|
| [`design/design-system.md`](./design/design-system.md) | Presence v6 设计系统：语义色阶、跨平台字体栈、圆角/阴影/动效纪律、CSS `@layer` 样式分层及原型 vs 生产 7 项正式裁决（`ADJ-01..07`） |
| [`design/thread-spec.md`](./design/thread-spec.md) | 对话流（T1–T6）：`810px` 阅读画布、Markdown 微距、思考与工具组折叠状态机、中文 IME 护栏与统一输入框四态交互契约 |
| [`design/surfaces-spec.md`](./design/surfaces-spec.md) | 二级工作表面（N1–N8）：左侧导航、收件箱、证据台（停靠 `.v6-ev-compact` vs 全宽审阅边界）、圆桌、记忆与规则、设置及 7 层 LIFO `Esc` 浮层栈 |
| [`design/feature-mapping.md`](./design/feature-mapping.md) | 正式产品全量业务能力在 Presence v6 界面的入口、组件落点与诚实能力边界清单 |
| [`design/mobile-security.md`](./design/mobile-security.md) | 移动端最小面（独立本地 HTTPS 监听器 + 一次性 Crockford Base32 配对码 + 短时效内存令牌）威胁模型与越权边界规格 |

### 1.3 架构决策记录（`docs/adr/`）

- [`adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md`](./adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md)：TypeScript 同构 Monorepo、`node:sqlite` WAL 与零 `node-gyp` C++ 原生扩展硬红线
- [`adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md`](./adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md)：本地 CLI 挂载内置编排 MCP 充当规划者与事件驱动非阻塞唤醒循环
- [`adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md`](./adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md)：原生双向控制协议适配与外部私有状态目录零仓库污染注入
- [`adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md`](./adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md)：「集成分支 + 子任务」双层 Git Worktree 自动汇流与双重 `allow-paths` 校验
- [`adr/0005-tiered-group-routing-and-delta-session-envelopes.md`](./adr/0005-tiered-group-routing-and-delta-session-envelopes.md)：多角色群聊三级低延迟主持路由与「房间 × 角色」持久化会话增量信封
- [`adr/0006-zero-native-workbench-and-runtime-refinements.md`](./adr/0006-zero-native-workbench-and-runtime-refinements.md)：`esbuild-wasm` 零原生前端构建、常驻进程池、`dirty_snapshot` 净增量与群聊 L1 快模型细化
- [`adr/0007-v4-windows-desktop-unified-workbench.md`](./adr/0007-v4-windows-desktop-unified-workbench.md)：v4 Windows 桌面工作台与运行态叠加综合决策（已拆分细化至后续单一主题 MADR）

---

## 2. 文档维护五条铁律（机械门禁自动核验）

1. **单一语言原则**：全仓架构、设计规格、MADR 与开发指南统一使用中文撰写；代码标识符、配置键名、CLI 参数与标准协议术语保留英文精确原名。
2. **100% 索引覆盖原则**：`docs/` 目录下任何新增、移动或删除的 `.md` 文件必须在同一提交同步更新本文件第 1 节索引表，未登记孤儿文档将直接触发 `check-docs.mjs` 失败。
3. **链接可达与显式代码符号存活原则**：站内文档间一律使用相对路径链接（禁止失效锚点）；对关键代码入口采用 `` [`Symbol`](../packages/...) `` 显式引用，由 TypeScript / Rust AST 自动校验目标文件与导出符号真实存活。
4. **零过程垃圾入库原则**：严禁向 `docs/` 或仓库根目录提交阶段实施计划、修复报告（`*-REPORT.md`）、验收记录（`*-ACCEPTANCE.md`）、核对表（`*-CHECKLIST.md`）、测量 JSON 或截图目录（`evidence/`）；此类过程产物一律记录在 GitHub Issue / PR 描述或 CI Artifacts。
5. **MADR 只读演进原则**：每份 ADR 聚焦单一架构决策并包含标准 `Status` 与 `Date` 元数据头；一旦状态进入 `Accepted`，严禁静默改写历史背景与决策正文——如需推翻或拆分演进，必须新增编号 ADR 并将旧 ADR 的 `Status` 更新为 `Superseded by ADR-XXXX`。
