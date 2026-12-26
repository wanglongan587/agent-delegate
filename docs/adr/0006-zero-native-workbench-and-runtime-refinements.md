# 零原生扩展工作台技术栈与运行时架构细化决策

- **Status**: Accepted (§5 延后桌面端与仅 Ubuntu CI 条款已被 [ADR 0008](./0008-tauri-desktop-host-and-dual-platform-ci-gate.md) 覆盖)
- **Date**: 2026-03-15
<!-- @symbols: ../../packages/daemon/src/adapters/drivers/core/session-process-pool.ts#SessionProcessPool,computeSessionProcessFingerprint -->

本 ADR 在保持 [ADR 0001](./0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md)–[ADR 0005](./0005-tiered-group-routing-and-delta-session-envelopes.md) 核心决策连续性的前提下，正式记录 v0.1 落地过程中相对早期设计草图与顶层架构（现归入 [ARCHITECTURE.md](../../ARCHITECTURE.md)）所作的工程拍板、运行时边界细化，以及当时延后至后续阶段的演进项。

---

## 1. 严守 ADR 0001 零原生扩展约束：Daemon HTTP 与 Web 前端构建选型

原始蓝图曾列出 `Fastify` / `Hono`（Daemon HTTP）及 `Vite` + `Tailwind CSS` + `shadcn/ui`（Web 前端）。在落实 [ADR 0001](./0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md) 确立的「零 `node-gyp` / 零 `.node` 原生二进制 / `onlyBuiltDependencies: []`」硬约束时，经实测评估：

- **Daemon 服务端**：保留 Node 22 内置 `node:http` + 自研轻量 `DaemonRouter` + 纯 JS `ws`（禁用 `bufferutil` / `utf-8-validate`）+ `@modelcontextprotocol/sdk` + 内置 `node:sqlite`（WAL 模式）。既满足单端口 loopback 安全校验（Bearer Token、`Origin` 白名单、`/mcp` 独立会话鉴权）与零外部框架体积，又避免额外引入适配层依赖。
- **Web 前端构建与组件体系**：
  - 放弃依赖平台原生二进制（`rollup` / `esbuild` 原生可执行文件）的 `Vite`，以及依赖 Rust 原生扩展（`@tailwindcss/oxide` / `lightningcss`）的 Tailwind CSS v4；
  - 正式拍板采用纯 WebAssembly 打包方案 **`esbuild-wasm`**，配合模块化原生 CSS **Design Tokens**（`packages/web/src/client/styles/tokens.css`、`components.css`、`workbench.css`）与自研语义化无障碍组件库（`packages/web/src/client/components/ui/{Badge,Button,Drawer,EmptyState,MarkdownView,Modal,dialog-a11y}`），实现三栏式协同工作台、首次开箱引导（`OnboardingGuide`）、键盘焦点陷阱与 ESC 关闭等完整桌面级体验；
  - 保证全仓库 `node_modules` 与 `packages/*/node_modules` 下 `*.node` 与 `binding.gyp` 数量恒为 **0**，并由单测与 Wave 1 E2E 门禁（`process.dlopen` 陷阱验证）持续锁定。

---

## 2. 跨轮常驻进程池与 `<100` 行纯 Node Stdio MCP 桥接边界

为兑现 [ADR 0002](./0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md) 与 [ADR 0003](./0003-bidirectional-cli-drivers-and-external-sandbox-injection.md) 承诺的秒级跨轮响应与双通道 MCP 接入，正式确立以下运行时边界：

### 2.1 跨轮常驻进程池（`SessionProcessPool`）
- `packages/daemon/src/drivers/core/session-process-pool.ts` 为支持双向长连接协议的三大驱动（`ClaudeCodeDriver`、`CodexDriver`、`OpenCodeDriver`）提供统一的按 `sessionId` 保活池：
  - **配置指纹一致性校验**：通过 `computeSessionProcessFingerprint()` 对启动参数、模型、信任模式与沙箱配置文件内容计算 SHA-256 指纹；参数或沙箱配置发生漂移时自动淘汰旧进程并冷重启，杜绝脏配置串用；
  - **不可变日志轮转**：复用同一 OS PID 处理连续轮次时，每轮依然写入独立的 `agent.jsonl` 文件，保证历史轮次原始日志与字节偏移指针（`RawLogPointer`）严格不可变；
  - **安全回收与自愈**：空闲超时默认 5 分钟（`DEFAULT_SESSION_POOL_IDLE_TTL_MS`，`unref()` 定时器不阻塞进程退出）；遭遇进程崩溃、中止或异常退出时立即驱逐槽位并在下一轮通过原生 `--resume` / `thread/resume` / `session` 无缝拉起；通道删除、会话结束或 Daemon 停服时经 `disposeSession()` / `disposeAll()` 彻底回收进程树；
  - **能力声明对齐**：`PiDriver` 按轮短进程运行，保持 `persistentProcess: false`、`interactiveApproval: false`，不伪造常驻能力。

### 2.2 双通道 MCP 接入与 `<100` 行 `mcp-stdio-bridge.mjs`
- Daemon 默认在 `http://127.0.0.1:<port>/mcp` 暴露受 256-bit 每会话独立令牌保护的 **Streamable HTTP MCP** 服务端（`AGENT_DELEGATE_MCP_TRANSPORT=streamable_http`）；
- 同时提供纯 Node ESM、零外部依赖、严格控制在 100 行以内的转发脚本 `packages/daemon/src/drivers/core/mcp-stdio-bridge.mjs`（98 行），读取 `AGENT_DELEGATE_MCP_URL` 与 `AGENT_DELEGATE_MCP_TOKEN`，在 `stdin/stdout` NDJSON 与 HTTP JSON/SSE 之间完成会话级转发；
- 当下游 CLI 环境不支持原生 Streamable HTTP 或自定义 HTTP 请求头时，可通过 `AGENT_DELEGATE_MCP_TRANSPORT=stdio`（或沙箱挂载参数）无缝切换至 stdio 桥接模式，且同样受 `McpPermissionServer` 的会话令牌角色边界约束（仅 `planner` 角色可见 6 个编排工具，非规划者调用固定返回 JSON-RPC `-32601`）。

---

## 3. `dirty_snapshot` 净增量安全合入与 `merge_conflict` 返工自动基线同步

对 [ADR 0004](./0004-two-tier-git-worktrees-with-planner-integration-branch.md) 双层 Git Worktree 交付闭环作如下关键健壮性细化：

- **`dirty_snapshot` 净增量语义（`dirtySnapshotCommit..integrationBranch`）**：
  - 当主仓库存在未提交改动且用户选择 `baselineMode: "dirty_snapshot"` 时，`WorktreeManager` 将当前脏工作区无损拍成独立快照提交 `dirtySnapshotCommit` 作为 `integration/<plan-id>` 的起点，**主仓库工作目录保持原封不动**，并在 `execution_plans` 表持久化 `dirty_snapshot_commit`；
  - 审阅总 Diff（`GET /api/plans/:id/diff`）与最终合回目标分支（`POST /api/plans/:id/merge`）均以 `dirtySnapshotCommit..integrationBranch` 计算**净增量**，合入阶段仅将执行计划产生的净增量应用至主仓库，避免重复合入或冲毁用户主目录本地未提交草稿。
- **`merge_conflict` 返工自动同步基线**：
  - 当并行子任务经 `review_subtask(verdict="accept_and_merge")` 合入集成分支触发 `merge_conflict`（或 `allow_paths_violation`）时，子任务转入 `merge_conflict` 状态并保留其工作树现场；
  - 当规划者随后下发 `request_changes`（或 `reassign` 且保留改动）调度返工时，Daemon 自动调用 `WorktreeManager.syncSubtaskWorktreeWithIntegration()`：先仅提交子任务工作树内的非基线脏改动，再将最新 `integrationBranch` 同步合入子任务工作树，使返工执行者能直接在自身 `allowPaths` 范围内解决冲突并再次合流；同时对未跟踪的初始化钩子产物维护基线指纹白名单，防止误判为越界文件。

---

## 4. 群聊 L1 路由按房间隔离常驻、轻量快模型映射与滑窗轮数回收

对 [ADR 0005](./0005-tiered-group-routing-and-delta-session-envelopes.md) 的三级主持路由中 L1（Warm CLI Router）补齐生产级工程约束：

- **按房间隔离常驻 + 懒预热**：`GroupRouter` 为每个 `(roomId, adapterId)` 分配独立的无工具常驻会话（`l1_warm_router_<roomPart>_<adapterId>`），通过 `serializeRoomL1()` 保证同房间路由调用严格串行、不同房间互不阻塞；在进入/创建群聊房间时触发按需异步预热（`warmupRoom()`，不阻塞 Daemon 启动），关闭或删除房间时经 `disposeRoom()` 立即中止在途路由并回收对应常驻进程；
- **适配器轻量快模型默认映射**：`resolveL1RouterModel()` 按优先级选取路由模型：`AGENT_DELEGATE_L1_MODEL` 显式覆盖 > 从 Doctor 已探测模型列表中匹配快模型 > 适配器内置默认快模型（`claude-code` 默认 `haiku`，`codex` 默认 `gpt-5.1-codex-mini`，其余按 `/haiku|mini|flash|small|fast/i` 匹配或回退成员模型），在不影响主对话重模型的前提下压低主持路由延迟与额度消耗；
- **滑窗轮数回收**：单个常驻 L1 会话累计达到 `DEFAULT_MAX_WARM_L1_TURNS`（默认 20 轮）或发生策略/会话错误时，自动执行 `resetRoomL1SessionState()` 清理底层常驻进程与会话状态并重新建链，防止长群聊会话上下文无限膨胀；同时保留 `AGENT_DELEGATE_L1_TIMEOUT_MS` 与 `AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS` 超时护栏。

---

## 5. 延后至 v0.2 的非阻断项正式记账

以下能力经评估不影响 v0.1 本地多智能体双闭环（群聊碰撞 → 需求卡 → 规划拆解 → Worktree 并行改码 → 总 Diff 验收合入）的完整可用性，明确归档为 **v0.2 计划项**：

1. **Tauri 独立桌面窗口封装与 Windows ↔ WSL2 无感桥接**：包括双击安装包自动拉起 WSL2 Daemon 及 Windows/WSL2 跨系统路径双向自动映射。
2. **CI `windows-latest` 原生自动化回归矩阵**：当前代码层已实现原生 `win32` 进程树清理（`taskkill /T /F`）、`.cmd` shim 无 shell 拆包与 NTFS junction/hardlink 沙箱挂载，但 GitHub Actions 自动化矩阵暂仅覆盖 Ubuntu Linux，待 v0.2 补齐 Windows / macOS CI 矩阵。
3. **跨异构 CLI 限流一键热切换替补角色接力**：v0.1 已完整实现限流检测、工作树与会话现场无损保留及额度恢复后原路一键续跑；跨不同 CLI 适配器之间的上下文热迁移接力延后至 v0.2。
4. **无 Git 普通文件夹空间的快照备份与目录写入互斥锁**：v0.1 对无 Git 空间支持自由群聊/规划讨论，代码自动化 Worktree 交付聚焦 Git 仓库。
5. **精细化可视化记忆对比编辑器与扩展 MCP 插件市场**：v0.1 已提供 `WorkspaceMemory` / `AgentMemo` 明文 Markdown 读写及仓库文档同步能力。

---

## Consequences

- `docs/adr/0001`–`0005` 历史决策正文保持不变，所有 v0.1 工程细化决策集中归档于本 ADR 与 [ARCHITECTURE.md](../../ARCHITECTURE.md)。
- 后续新增前端或后端依赖仍必须通过 ADR 0001 零原生扩展门禁（`*.node` / `binding.gyp` 为空、`pnpm-workspace.yaml` 保持 `onlyBuiltDependencies: []`）。
- 本机真机四家 CLI 闭环验收统一收口至 `scripts/real-cli-smoke.mjs`（支持 `--self-test` 供 CI 自动化回归校验脚本自身）。
