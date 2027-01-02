# Agent Delegate 顶层架构与边界地图

**Agent Delegate** 是一款本地优先（Local-First）的多智能体协同工作台，通过受管本机守护进程（Node.js `>= 22.19.0` + `node:sqlite` WAL）编排 `claude-code`、`codex`、`opencode`、`pi` 与 `antigravity` 五类异构本地 CLI，在零污染配置叠加层（`SessionOverlay`）、双层 Git Worktree 交付闭环与 Presence v6 桌面界面（Tauri 2 WebView2 / React 19）中完成需求碰撞、受控规划与全宽代码审阅合入。

历史 v1 Python 原型已永久归档于 Git Tag `v1.0.0`；详细领域术语见 [`GLOSSARY.md`](./GLOSSARY.md)，关键设计演进见 [`docs/adr/`](./docs/adr/) 与 [`docs/README.md`](./docs/README.md)。

---

## 1. Monorepo 包拓扑与物理隔离边界

| 工作区包 / 目录                                     | 运行时角色与职责边界                                                                                                                                                                    | 依赖约束与产物隔离                                                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts`（`@agent-delegate/contracts`） | 全栈共享单一契约真源：纯 TypeScript + Zod 领域实体、事件信封（`CanonicalAgentEvent` / `EventEnvelope`）、REST DTO、WebSocket 游标协议、驱动能力、OpenAPI 快照与 Planner MCP 工具 Schema | **100% 同构纯净**：零 `node:*`、零 DOM API、零业务包反向依赖；生产输出至 `dist/`，测试输出至 `dist-test/`                             |
| `packages/daemon`（`@agent-delegate/daemon`）       | 单端口 Loopback 守护进程（HTTP + WS + `/mcp` + 可选独立 HTTPS 移动端最小面）、SQLite WAL 仓储、进程树监管器、五类 CLI 驱动、双层 Git Worktree 与薄 CLI 客户端                           | 仅依赖契约包与纯 JS 基础设施库；严格遵守内部 **7 层六边形单向依赖**；生产 `dist/` 零测试与夹具                                        |
| `packages/web`（`@agent-delegate/web`）             | React 19 + Zustand + `esbuild-wasm` + 原生 CSS `@layer` 工作台前端（收件箱、对话流、证据台/全宽审阅、圆桌、委派、记忆、设置）                                                           | 仅依赖契约包与前端基础库（严禁 import `daemon` 或 `node:*`）；严格遵守 **Feature-Sliced 单向分层** 与 `interface.json` 符号可见性门禁 |
| `packages/desktop`（`@agent-delegate/desktop`）     | Tauri 2 Windows 原生外壳（Rust 单实例锁、窗口唤醒、便携 Node 运行时托管与系统托盘生命周期）                                                                                             | 打包脚本 `bundle-portable-node.mjs` 对 `staging/runtime` 执行零 `*.test.*`、`*fixture*`、`*.map` 硬断言                               |
| `packages/test-kit`（`@agent-delegate/test-kit`）   | 私有测试工具与夹具包：五类 fake CLI 桩（`fake-bins/`）、隔离环境构建器、HTTP/WS 测试客户端与脱敏驱动 Transcript                                                                         | **严格仅限 `devDependencies`**：严禁任何生产包 `dependencies` 引用，绝不进入生产 `dist/` 或桌面 `runtime/`                            |
| `tooling/checks`                                    | 十道 100% 纯 JS 机械架构与质量门禁脚本及棘轮基线（自带 `.test.mjs` 单元测试与修复指引）                                                                                                 | 仅限开发与 CI 门禁调用，绝不进入桌面端发布产物                                                                                        |

---

## 2. `packages/daemon` 六边形（Ports & Adapters）7 层单向架构

为根除跨模块循环依赖（强连通分量 SCC 恒为 1），守护进程内部按职责划分为严格自上而下单向依赖的 7 层：

1. **`domain/`（第 1 层：纯领域核心，零 I/O）**：
   - 严禁 import `node:fs`、`node:child_process`、`node:http`、`node:sqlite` 或 `ws`。
   - 承载 `ExecutionPlan` / `Subtask` 纯状态机与 DAG 拓扑就绪判定（`isSubtaskReadyByDeps` 与统一终态投递判定）、`allow-paths` 路径规范化纯策略、群聊/RFC 路由决策规则及纯字符串/URL 日志脱敏。
2. **`ports/`（第 2 层：领域端口接口）**：
   - 仅依赖 `domain/` 与契约包（由 `.depcruise.cjs` 强制禁止 `node:fs` / `node:child_process` / `node:http(s)` / `node:net` / `node:sqlite` 等 I/O 与传输模块）。
   - 定义仓储接口（`Repositories`）、统一驱动端口与注册表（`AgentDriver`）、工作树与快照端口（`WorktreePort`）、本机文件系统端口（`LocalFsPort` / `MemoryFilesPort`）、宿主探测端口（`CommandProbeRunnerPort` / `CodexQuotaClientPort`）及运行时时钟/事件发布端口。
3. **`application/`（第 3 层：应用编排用例层）**：
   - 仅依赖 `domain/`、`ports/` 与契约包（由 `.depcruise.cjs` 机械锁死：**严禁直接 import `adapters/`、`transport/`、`node:fs`、`node:fs/promises`、`node:child_process`、`node:http(s)`、`node:net`、`node:sqlite`、`node:tls`、`node:dgram` 或 `config/{probe-runner,process-tree-stopper,win32-spawn}`**，违规数恒为 0）。
   - 承载 `runs/`（运行生命周期与重启终态懒重建）、`plans/`（并发准入与 DAG 副作用调度）、`rooms/`、`workspaces/` 与 `doctor/`。
4. **`adapters/`（第 4 层：基础设施适配器层，横向彼此隔离）**：
   - 实现 `ports/`，子目录 `sqlite/`、`git-overlay/`（Worktree + `<stateDir>/sessions/` 配置叠加，相关平台雷区见 [`packages/daemon/src/adapters/git-overlay/AGENTS.md`](./packages/daemon/src/adapters/git-overlay/AGENTS.md)）、`drivers/`（五类 CLI 标准内部四件套：`protocol-client` / 纯函数 `event-mapper` / `config-injector` / 薄驱动门面，见 [`packages/daemon/src/adapters/drivers/AGENTS.md`](./packages/daemon/src/adapters/drivers/AGENTS.md)）、`host-probe/`（额度/模型探测、伴生窗口移交与探针进程树回收）、`local-fs/`（受控本机 FS、记忆文件、技能库、工作区文件读取与回合后路径探针）、`browser-receipt/`（默认关闭的可选无头 Chromium/Edge 纯 JS CDP 截图对比与控制台零错回执，产物受限于 `<stateDir>/browser-receipts/`）、`supervisor/` 与 `bus/` 之间**严禁横向互相依赖**。
5. **`transport/`（第 5 层：传输协议层）**：
   - 包含按业务资源组织的 `http/` 路由（`plans` / `runs` / `rooms` / `workspaces` / `files` / `diff` / `roster` / `doctor`）、`ws/` 游标重放流、`mcp/` 角色隔离工具网关与 `mobile/` 独立 HTTPS 配对审批网关（安全边界见 [`docs/design/mobile-security.md`](./docs/design/mobile-security.md)）。
6. **`composition/`（第 6 层：唯一依赖注入装配根）**：
   - 全包唯一允许同时连接 `application/`、`adapters/` 与 `transport/` 的组装入口。
7. **`cli/`（第 7 层：薄 CLI 入口）**：
   - 除 `daemon serve` 启动装配根外，其余命令一律作为纯 HTTP/WS 契约客户端运行。

横切基础支撑目录（不属于业务分层，严禁反向依赖上层）：

- **`config/`**：环境净化（`buildScrubbedEnv`）、状态目录路径、进程身份与 daemon HTTP 客户端工具。
- **`security/`**：鉴权中间件、Loopback Origin 校验、安全响应头与 WebSocket 握手鉴权。

---

## 3. `packages/web` Feature-Sliced 单向架构与 CSS `@layer`

前端工作台（开发红线见 [`packages/web/AGENTS.md`](./packages/web/AGENTS.md)）严格按三层有向无环图组织：

1. **`shared/`（底层无业务耦合底座）**：
   - `shared/api`（从契约包派生的类型化 HTTP/WS 客户端与测试专用 `createTestDaemonClient`）、`shared/ui`（基础交互原语）、`shared/lib`、`shared/styles`。**严禁反向引用 `features/*` 或 `app/*`**。
2. **`features/`（9 个垂直业务切片）**：
   - `thread-stream`、`composer`、`plan-dag`、`rfc-room`、`diff-review`、`file-workbench`、`roster-library`、`settings-doctor`、`delegation-flow`。
   - 每个切片内部实现默认完全私有，仅通过 `interface.json` + `index.ts` 暴露最小公共符号，由 `tooling/checks/check-feature-interfaces.mjs` 基于 TypeScript AST 静态拦截任何未声明符号导入或深层路径穿透。
3. **`app/`（顶层应用装配壳）**：
   - 承载全局四表面导航骨架、7 层 LIFO `Esc` 浮层栈、快捷键与 Tauri/Browser 宿主桥接。
4. **CSS 级联层（Cascade Layers）**：
   - 入口顶层固定声明 `@layer reset, tokens, base, ui, features, utilities;`，用确定性层序取代高特异性选择器堆叠与 `!important`，禁止任何 `fix-*.css` 补丁样式表。

---

## 4. 十道纯 JS 机械适应度门禁

所有架构不变量均由 `pnpm check`（日常提交前快速门禁）与 `pnpm check:full`（CI 全量门禁，汇聚为唯一必过状态检查 `ci-ok`）自动执法：

1. **全语言体量棘轮**（[`checkSizeRatchet`](./tooling/checks/check-size-ratchet.mjs)）：`.ts/.tsx/.mjs/.css/.rs` 生产文件目标 ≤500 行、硬上限 **800 行**。
2. **有向无环与分层依赖**（[`checkDepcruise`](./tooling/checks/check-depcruise.mjs) + `.depcruise.cjs`）：`no-circular`（SCC=1）、单向分层矩阵、禁跨包深层导入与孤儿模块。
3. **前端切片公共接口**（[`checkFeatureInterfaces`](./tooling/checks/check-feature-interfaces.mjs)）：`features/*/interface.json` 公共符号 AST 白名单。
4. **跨文件未用导出**（[`checkUnusedExports`](./tooling/checks/check-unused-exports.mjs)）：基于 `ts.createProgram` 的纯 JS 死导出扫描。
5. **静态代码与样式质量**（[`checkCodeQuality`](./tooling/checks/check-code-quality.mjs)）：ESLint 10 + Stylelint `declaration-no-important` + AST 拦截测试读取源码/CSS 文本。
6. **仓库卫生与零原生二进制**（[`checkRepoHygiene`](./tooling/checks/check-repo-hygiene.mjs)）：根目录白名单、零 `*.node`/`binding.gyp`、禁里程碑/批次文件名、禁过程报告/截图入库、`dist/` 零测试产物。
7. **文档鲜活度与符号存活**（[`checkDocs`](./tooling/checks/check-docs.mjs)）：站内相对链接与锚点、`docs/README.md` 100% 索引覆盖、MADR 状态演进规则、显式代码符号 AST 存活与 `GLOSSARY.md` 禁用词扫描。
8. **契约快照与路由覆盖**（[`checkContracts`](./tooling/checks/check-contracts.mjs)）：Zod 派生确定性 `openapi.snapshot.json` 零漂移与 HTTP `(method, path)` 路由 `2xx`/`4xx` 契约 100% 覆盖。
9. **洁净标准错误运行器**（[`compileCleanDistTest`](./scripts/run-tests.mjs) + [`runWithCleanStderr`](./tooling/checks/run-with-clean-stderr.mjs)）：运行前强制清空 `dist-test/`，任何子 worker 或主进程异常 `stderr` 告警直接阻断。
10. **增量覆盖率与变异猎杀**（[`checkCoverage`](./tooling/checks/check-coverage.mjs) `c8` >= 85% + StrykerJS `tap-runner` `--test-isolation=none` + [`evaluatePrNumstat`](./tooling/checks/check-pr-size.mjs)）：保障纯领域与编排逻辑的测试真实有效性及 Small CL 合入粒度。
