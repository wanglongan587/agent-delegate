# v4 原生 Windows 桌面工作台、去沙箱化叠加层与统一协同架构决策

- **Status**: Superseded by [ADR 0008](./0008-tauri-desktop-host-and-dual-platform-ci-gate.md), [ADR 0009](./0009-session-overlay-replacing-legacy-sandbox-gateway.md), [ADR 0010](./0010-unified-thread-triage-and-rfc-review-rooms.md), [ADR 0011](./0011-detached-worktree-slots-and-non-git-folder-snapshots.md), [ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md)
- **Date**: 2026-06-01

> **演进说明**：本综合记录原先合并了 5 项独立架构决策，现已按单一决策 MADR 规范拆分为 [ADR 0008](./0008-tauri-desktop-host-and-dual-platform-ci-gate.md)–[ADR 0012](./0012-readonly-native-session-fts-and-honest-context-receipts.md)，本文件保留作为历史索引快照。

本 ADR 在保持 [ADR 0001](./0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md)–[ADR 0006](./0006-zero-native-workbench-and-runtime-refinements.md) 历史正文不变的前提下，记录 **Agent-Delegate** 原生 Windows 桌面工作台与运行态叠加架构演进的关键拍板。视觉与交互唯一权威标准见 [design-system.md](../design/design-system.md) 与 [feature-mapping.md](../design/feature-mapping.md)。

---

## 1. 交付载体升级：放弃浏览器标签页，确立 Tauri 2 Windows 原生桌面端

覆盖 [ADR 0006 §5(1–2)](./0006-zero-native-workbench-and-runtime-refinements.md#5-延后至-v02-的非阻断项正式记账)：

- **桌面端一等公民**：新增 `packages/desktop`（基于 **Tauri 2**，复用 Windows 原生 Edge WebView2 与 Rust 轻量外壳）承载 `packages/web` 编译产出的 React 19 UI，彻底放弃“用浏览器打开本地 Web 页面”的主交付路径。
- **Node.js 守护进程本地托管（不重写为 Rust）**：`packages/daemon` 保持 Node.js (`>=22.19`) / TypeScript 架构，完整继承已验证的 4 大 CLI 驱动、`node:sqlite` WAL 存储、进程树监管器与自动化测试基线：
  - **开发模式（`pnpm desktop:dev`）**：Tauri 启动时直接拉起本机 `node` 运行 `packages/daemon/dist/cli/main.js daemon serve --port 0`，解析 stdout JSON 监听横幅并通过 Tauri IPC 静默向 WebView2 注入端口与 `daemon_token`（桌面端免除浏览器 `#token=` 与 `TokenGate` 登录阻力）；
  - **发布打包（`pnpm desktop:build`）**：支持将便携版 `node.exe`、编译后 `daemon` 与静态前端打入独立 Windows NSIS/MSI 安装包；
  - **原生桌面能力**：接入 Windows 原生目录选择框（`tauri-plugin-dialog`）、系统托盘常驻（关窗不中断后台 Agent，托盘退出时优雅关闭 Daemon 并回收子进程树）与白名单本地外部编辑器唤起（`code` / `cursor` / `agy`）。
- **CLI 与静态托管边界**：保留全部 11 条薄 CLI 命令供脚本与测试复用；`agent-delegate ui` 优先拉起已安装的桌面端可执行文件；`static-spa.ts` 保留用于自动化前端冒烟与回归测试。
- **双平台 CI 门禁**：在既有 `ubuntu-24.04` CI（单测 + Wave 1/Wave 2 E2E + Playwright v4 冒烟）基础上，新增 `windows-latest` CI Job 验证 `pnpm -r build/typecheck/test`、Windows 进程树回收及 `cargo check`（`packages/desktop/src-tauri`）。

---

## 2. 去“沙箱”化重构：保留薄配置叠加层 `SessionOverlay`，移除自研 `trust-guard.ts`

对 [ADR 0003](./0003-bidirectional-cli-drivers-and-external-sandbox-injection.md) 既有 `packages/daemon/src/sandbox/` 进行职责拆解与瘦身：

1. **保留并更名第 1 层 — `SessionOverlay`（运行态配置叠加层）**：
   - 将原 `sandbox-mounter.ts` 等模块更名重构至 `packages/daemon/src/overlay/`，专职在 `<stateDir>/sessions/<session-id>/` 下组装角色人设、记忆、MCP 配置与技能软链（Windows 使用 NTFS Junction / Hardlink），同时通过隔离配置目录（`claude-code` 采用每会话隔离 `CLAUDE_CONFIG_DIR` 叠加目录、`codex` 采用 `CODEX_HOME`、`opencode` 采用 `OPENCODE_CONFIG_DIR`、`pi` 采用 `PI_CODING_AGENT_DIR`）实现**四大引擎对 Git 仓库与非 Git 办公目录 100% 零文件污染**。
2. **移除第 2 层 — 自研重型权限拦截网关 `trust-guard.ts`**：
   - 废除 Daemon 内手写的 POSIX 绝对路径 `/` 校验与 POSIX Shell 词法/AST 风险解析器（该层在 Windows 原生路径 `D:\...` 与 PowerShell/cmd 下持续误拦且与各 CLI 原生权限体系重复）；
   - 安全边界正式建立在**「Git Worktree / 非 Git 目录本轮快照隔离 + CLI 原生权限模式 + 右侧实时 Diff `Keep / Revert` 兜底」**三层闭环上；仅当角色配置为 `strict` 严格审批模式时，直接透传 Claude Code / Codex / OpenCode 原生审批事件到前端审批卡。
3. **保留第 3 层 — 轻量事后 `allow_paths` 防撞校验**：
   - 仅在 Tier-2 多角色并行 Worktree 委派合流前执行一次基于 `git diff --name-only` 的路径防撞校验，单兵直连模式零额外拦截。
4. **UI 术语净化**：正式桌面端 UI 不再向用户暴露易引起误解的“沙箱 / 沙箱信任档位”字样，统一使用「工作树隔离 / 运行态配置叠加 / 权限模式」。

---

## 3. 通道统一、主控三级路由与 RFC 方案评审室

演进 [ADR 0002](./0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md) 与 [ADR 0005](./0005-tiered-group-routing-and-delta-session-envelopes.md)：

- **统一对话与角色双模态分流**：
  - 既有 `planner` 通道在交互与语义上统一演进为普通对话（`thread`），底层通过 `roster_agents.can_delegate` 实现单输入框内无缝分流：
    - `can_delegate = 0`（专项角色）：跳过规划器与编排工具，直接单进程执行；
    - `can_delegate = 1`（主控角色）：按任务复杂度实施**三级异构委派** —— **Tier-0** 内联直答零审批；**Tier-1** 通过新增轻量编排工具 `delegate_subtask`（使 Planner MCP 工具集扩充至 7 个）单专长免大计划确认卡直接执行；**Tier-2** 复杂多模块任务经 `propose_plan` 构建 DAG，继续**保留 Gated Autonomy 开工前确认卡**（含脏工作区 `clean_head` / `dirty_snapshot` 选择与可选本会话自动批准开关）。
- **盘中实时控制（`Steer / Queue / Abort`）**：
  - `Queue` 由 Daemon 按通道维护队列，全引擎 100% 统一支持；
  - `Steer` 扩展 `AgentDriver.steer?()`，对支持原生中断/注入的驱动（`claude-code` / `codex` / `opencode`）走原生控制路径，对不支持的驱动（`pi` 或非常驻兜底）自动降级为「温和 `abort` 保留现场与会话 ID → 立即携带纠偏指令 `resume`」。
- **RFC 方案评审室（`rfc`）**：
  - 既有 `group` 房间演进为结构化 `rfc` 评审室（规则：`debate` 红蓝对抗 / `audit` 边界挑刺 / `roundtable` 自由研讨与扮演），引入席位立场（`stance_role`）与反驳引用锚点（`rebuttalTarget`），底层完整保留 L0/L1/L2 路由、导演指令、`max_auto_turns` 安全阀及 `RequirementCard`（作为 `CONSENSUS LOCKED` 决议卡底层实体并支持携带当前 `ScenarioProfile` 一键转交主控执行）。

---

## 4. Detached HEAD 15 槽位工作树、四作用域 Diff 与非 Git 办公去 Git 化

演进 [ADR 0004](./0004-two-tier-git-worktrees-with-planner-integration-branch.md)：

- **Detached HEAD + `.worktreeinclude` + 15 槽位滚动快照**：
  - `WorktreeManager` 改为默认以 **Detached HEAD** 创建集成树与子任务树，根除同分支检出锁冲突与临时本地分支堆积；创建后按 `.worktreeinclude` 安全拷贝未入库配置；
  - 已完成工作树按 LRU 滚动保留最近 **15 个槽位**（运行中或所属对话已置顶受保护），超限淘汰前写入轻量快照 ref（`refs/delegate/snapshots/<id>`）支持一键还原；仅在触发 **`Create PR`** 时按需切出远端推送分支。
- **四作用域实时 Diff 与精确 `Keep / Revert` 语义**：
  - 支持 `Last Turn`（每轮前通过临时 `GIT_INDEX_FILE` + `git write-tree` 写入 `turn_fs_snapshots`）、`Role: XX`、`All Plan`、`Working Tree` 四档审阅；
  - `Keep` 为非阻塞审阅标记（绝不触发提交弹窗）；`Revert` 真实回退磁盘（文件级或 Hunk 级反向补丁）并在回退前保存可反悔撤销快照；`Apply to main ▾` 在 Worktree 模式下执行真合入（含 `merge_commit`/`squash`/`ff_only` 与 `Create PR`），在 `Local` / 办公目录下确认归档（Git Local 可选 commit）。
- **非 Git 办公目录（`kind: 'folder'`）一等支持**：
  - 导入本地目录时自动探测 `.git`；非 Git 目录自动启用原地读写、去 Git 化双词表（`文档修订对比` / `本轮修订` / `保留 / 还原` / `确认全部修订`）及 `<stateDir>/folder-snapshots/` 轻量内容快照（零污染业务目录），仅在用户显式点击「开启并发隔离保护」时执行静默 `git init`。

---

## 5. 原地兼容演进、纯 JS 依赖扩展与诚实可观测性

- **原地向后兼容**：
  - 沿用 `/api/*` 与 `/ws` 协议命名空间（不另设 `/api/v1/*` 双轨）；
  - SQLite 基于现有 v2 编写增量迁移 **`0003_v4_unified_workbench`**（复用 `roster_agents` 既有 `model`/`skill_ids_json`/`mcp_refs_json` 列，新增 `native_sessions_fts` 使用 `trigram` 分词器支持中英文全文检索）；
  - 统一单根 `AGENT_DELEGATE_STATE_DIR`（中央资产库位于 `<stateDir>/library/`，办公快照位于 `<stateDir>/folder-snapshots/`）；
  - 保持现有 Wave 1（276 条）与 Wave 2 E2E 及 11 条 CLI 契约向后兼容。
- **依赖红线与瘦身（严守 ADR 0001 Node 零原生编译）**：
  - Node `node_modules` 继续保持 `onlyBuiltDependencies: []`、零 `*.node` / `binding.gyp`；
  - `packages/daemon` 仅新增 2 个纯 JS 依赖：`jsonc-parser` 与 `@decimalturn/toml-patch`；Codex `.jsonl.zst` 解压直用 Node 内置 `node:zlib`，全文检索直用 `node:sqlite` FTS5；
  - `packages/web` **移除 `@xyflow/react` 与 `@git-diff-view/react`**，改用对齐原型的自研轻量 Diff 组件；图标统一使用 `lucide-react`（`14px` / `strokeWidth={1.5}`）；保持 `React 19` + `Zustand 5` + `esbuild-wasm` + 原生 CSS。
- **只读索引、显式写回与诚实回执**：
  - 6 类外部会话索引（`claude-code`、`codex`、`opencode`、`pi`、`cursor`、`antigravity`）严格以 `readOnly: true` 访问外部存储，Cursor IDE 会话禁止 CLI `--resume` 仅走结构化简报接力；默认扫描 Windows 原生路径，支持用户手动配置 WSL2 UNC 扩展根；
  - 资产同步中心所有对外部工具配置文件的 AST 写回必须由用户显式触发并前置写入 30 份滚动备份；Delegate MCP Hub 挂载于 `/api/mcp/hub` 支持 `stateless`（10 分钟空闲回收）与 `session_scoped`（按工作树隔离）；
  - `ContextDeliveryReceipt` 严格遵循诚实口径：系统提示词注入的记忆标注为 `Injected`（实测字节数），技能与 MCP 仅在事件流实际观测到文件读取或工具调用时才从 `Mounted` 翻转为 `Verified`。

---

## Consequences

- `docs/adr/0001`–`0006` 原文保持只读不修改；顶层边界与领域词表统一维护于 [ARCHITECTURE.md](../../ARCHITECTURE.md) 与 [GLOSSARY.md](../../GLOSSARY.md)，并由 `tooling/checks/` 纯 JS 机械门禁守护契约与零原生二进制红线。
- 旧版 Google Doc《多智能体工作台终版重构方案》正式退役，不再作为实现或验收依据。
- Tauri 2 Rust 工具链仅存在于 `packages/desktop/src-tauri/` 桌面外壳构建层，与 `packages/{shared,daemon,web}` 的纯 JS/TS 零原生依赖门禁清晰解耦。
