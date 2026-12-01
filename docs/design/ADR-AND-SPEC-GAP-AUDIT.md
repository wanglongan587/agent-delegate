# ADR 与设计文档核对及当前能力缺口基线（`main@0f0f22e`）

> 本文档于 2026-12-01 整理入库，作为下一阶段「按 ADR 与原始设计补齐可运行能力与修正交互」的统一对照基线。
> 本次仅补齐缺失/被删除的设计与决策文档，未修改任何业务代码。

---

## 1. 虚拟机与代码仓 ADR / 设计文档完整核对结果

| 文档 | 原始来源 | `main@0f0f22e` 状态 | 本次处理 |
|---|---|---|---|
| `docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md` | `2536c07` | ✅ 已在仓，与虚拟机字节完全一致 | 保持原样 |
| `docs/adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md` | `2536c07` | ✅ 已在仓，与虚拟机字节完全一致 | 保持原样 |
| `docs/adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md` | `2536c07` | ✅ 已在仓，与虚拟机字节完全一致 | 保持原样 |
| `docs/adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md` | `2536c07` | ✅ 已在仓，与虚拟机字节完全一致 | 保持原样 |
| `docs/adr/0005-tiered-group-routing-and-delta-session-envelopes.md` | `2536c07` | ✅ 已在仓，与虚拟机字节完全一致 | 保持原样 |
| `GLOSSARY.md` | `2536c07` | ✅ 已在仓，与虚拟机字节完全一致 | 保持原样 |
| `SPEC.md` | `2536c07` | ⚠️ **`cf410f9` 修改了 3 处原文**（见第 2 节） | 原始未改版归档至 `docs/design/SPEC-v2-original.md` |
| `PROJECT.md` | `0fc05b0`（Wave 1 + Wave 2 架构与契约蓝图） | ❌ **`cf410f9` 从 `main` 删除** | 恢复至 `docs/design/PROJECT.md` |
| `TEST_INFRA.md` | `0fc05b0`（黑盒 E2E 测试底座设计） | ❌ **`cf410f9` 从 `main` 删除** | 恢复至 `docs/design/TEST_INFRA.md` |
| `TEST_READY.md` | `0fc05b0`（276 条 E2E 验收规格） | ❌ **`cf410f9` 从 `main` 删除** | 恢复至 `docs/design/TEST_READY.md` |
| `HANDOFF.md` | `0fc05b0`（里程碑收口、已知限制、环境记录） | ❌ **`cf410f9` 从 `main` 删除** | 恢复至 `docs/design/HANDOFF.md` |
| `W2_M0..M6_CLOSEOUT.md` & `KNOWN_LIMITATIONS.md` | `0fc05b0` 快照归档 | ❌ **`cf410f9` 删除快照后不可见** | 解压归档至 `docs/design/closeout/` |

> 说明：`packages/daemon/src/index.test.ts` 在 `cf410f9` 中新增了校验，禁止在仓库**根目录**放回 `PROJECT.md`、`HANDOFF.md`、`TEST_INFRA.md`、`TEST_READY.md`；因此上述丢失设计文档统一归档在 `docs/design/` 下，既完整保留历史设计与决策上下文，又不破坏既有单元测试约束。

---

## 2. `SPEC.md` 被 `cf410f9` 反向改写的 3 处原文

对照 `docs/design/SPEC-v2-original.md`（`2536c07`）与当前根目录 `SPEC.md`：

1. **第 116 行（Daemon HTTP 框架）**：
   - 原文：`Fastify`（或 `Hono` Node 适配）+ `ws` + `@modelcontextprotocol/sdk` + `node:sqlite`
   - 改后：`node:http` + `DaemonRouter` + `ws` + `@modelcontextprotocol/sdk` + `node:sqlite`
2. **第 117 行（Web 前端技术栈）**：
   - 原文：`React 19` + `Vite` + `TypeScript` + `Tailwind CSS` + `shadcn/ui` + `Zustand` + `@xyflow/react` + `@git-diff-view/react`
   - 改后：`React 19` + `TypeScript` + `esbuild-wasm` + 原生 CSS 变量 + 自研 `ui/*` 组件 + `Zustand` + `@xyflow/react` + `@git-diff-view/react`
3. **第 163 行（Stdio MCP 转发桥接）**：
   - 原文：`Daemon 在 http://127.0.0.1:<port>/mcp 暴露受会话专属短期令牌保护的 Streamable HTTP MCP 服务端（对仅支持 stdio MCP 的环境提供百行内纯 Node 转发脚本）。`
   - 改后：**直接删除了括号内的 stdio MCP 转发脚本要求**（但 `packages/shared/src/drivers/capabilities.ts` 中三大驱动仍声明 `mcpStdio: true`）。

---

## 3. 逐条对照 ADR / SPEC 与当前 `main@0f0f22e` 实现的核心差距

### 3.1 为什么当前像“Fake CLI Demo”而不是“真正可运行产品”
1. **验收完全依赖 Fake CLI 仿真桩，与真实 CLI 协议存在显著脱节**：
   - 整个 M1–M6 的 674 条单测、276 条 Wave 1 E2E、Wave 2 E2E 全部基于 `packages/daemon/test-harness/fake-{claude,codex,opencode,pi}` 编写与验收，从未在四家真实 CLI 上跑通完整端到端闭环。
   - `0f0f22e` 首次对接真实 Windows/Codex CLI 就立刻暴露 Codex `0.164+/0.172+` 拒绝 `approval_policy = "untrusted"`、npm `.cmd` shim 无法启动、群聊失败静默吞错等真问题；`claude-code`、`opencode`、`pi` 同样缺少真机端到端实测与协议对齐。
2. **当前 `main` CI 处于红灯（`0f0f22e` 引入回归）**：
   - `0f0f22e` 为群聊失败新增 `[system]` 提示消息，导致 `tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs:255` 失败（断言总消息数为 `1`，实际为 `2`）。
3. **276 条 Wave 1 E2E（`tests/e2e`）已失效且脱离 CI**：
   - `tests/e2e/harness/paths.mjs:32` 仍校验旧版 `SPEC.md` sha1（`52b41b6...`）；
   - `.github/workflows/ci.yml` 不再执行 `tests/e2e/run-e2e.mjs`，基础契约回归已失去持续门禁。

### 3.2 对照 5 份 ADR 的实质性实现缺口
| ADR | 核心承诺 | 当前 `main@0f0f22e` 现状与差距 |
|---|---|---|
| **ADR 0001** | 纯 TS Monorepo + 内置 `node:sqlite` + 零 `node-gyp` | ✅ 已严格遵守；⚠️ 原生 `win32` 支持被提前引入 v0.1，但 CI 无 `windows-latest` 验证矩阵。 |
| **ADR 0002** | 本地 CLI 挂载 `/mcp` 6 工具做规划者 + 确定性 DAG 状态机 + 崩溃重启依然稳固 | ⚠️ **Daemon 启动对账缺位**：`daemon-serve-runtime.ts` 仅调用 `supervisor.reconcileStartup()` 收敛 `process_runs`，未对遗留在 `running` 态的 `execution_plans` / `subtasks` / `subtask_runs` 做应用层收敛与可恢复处理。<br>⚠️ **缺少 stdio MCP 转发脚本**（已从 `SPEC.md` 删除，但能力表仍标 `mcpStdio: true`）。 |
| **ADR 0003** | 原生双向控制协议 + 跨轮常驻进程 + 零污染外部沙箱 | ⚠️ **未实现跨轮常驻进程池**：`ClaudeCodeDriver`、`CodexDriver`、`OpenCodeDriver` 实际为按轮拉起进程、结束即退，仅靠 sessionId/resume 续跑，但 `DEFAULT_DRIVER_CAPABILITIES` 仍全部声明 `persistentProcess: true`。<br>⚠️ 真实 CLI 参数/事件格式需逐家真机核验（已证实 Codex 0.164+ 有差异）。 |
| **ADR 0004** | 双层 Git Worktree（集成 + 子任务）+ 脏改动快照 + 双重 `allow-path` 守卫 + GC | ✅ 后端核心逻辑已实现并有 Fake CLI 测试；⚠️ 需在真实仓库 + 真实 CLI 写代码场景下验证合并冲突、权限拦截弹窗与总 Diff 体验。 |
| **ADR 0005** | 三级群聊主持路由（L0 → 常驻预热 ~1s L1 → 可选 L2）+ 增量信封 + 只读锁死 | ⚠️ **L1 并非“常驻预热会话”**：`group-router.ts` 为按需懒启动 CLI 会话，真实 CLI 下每次主持路由仍有冷启动开销，群聊多轮响应体感偏慢。 |

### 3.3 交互与产品体验层面的已知痛点（待下一阶段逐项对照用户预期修正）
- 前端采用手写原生 CSS + 自研 `ui/*` 组件（未用 Tailwind / shadcn/ui），布局、视觉质感与真实工作流交互（如开箱引导、真实 CLI 检测与报错反馈、群聊与规划室操作流、审批卡片与 Diff 审阅体验）需要以「真实可运行场景」为核心重新走查与重构。
- 缺少面向普通用户的「一键启动并直接进入可用状态」的真机联调闭环（启动 → 自动识别本机真实 CLI → 选定真实仓库 → 真实对话/群聊 → 真实拆解并改代码验收）。
