# ADR 与设计文档核对及整改验收台账（基线 `0f0f22e` → Phase 1–4 收官）

> 本文档最初于 2026-12-01 基于 `main@0f0f22e` 整理入库，记录 ADR/SPEC 与当时实现之间的核心缺口；
> 现对照已合入的 **Phase 0（`3061fe5`）**、**Phase 1（`95c2b19`）**、**Phase 2（`9ac3639`）**、**Phase 3（`15e9ed9`）** 及收官 **Phase 4（`fix/phase-4-real-cli-smoke-and-docs`）** 如实更新各项偏移的整改状态与源码证据。

---

## 1. 仓库 ADR / 设计文档完整核对结果

| 文档 | 原始来源 | 初始 `0f0f22e` 状态 | 当前状态与处理 |
|---|---|---|---|
| `docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md` | `2536c07` | ✅ 已在仓，字节完全一致 | 保持只读原样（SHA-1 门禁锁定） |
| `docs/adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md` | `2536c07` | ✅ 已在仓，字节完全一致 | 保持只读原样（SHA-1 门禁锁定） |
| `docs/adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md` | `2536c07` | ✅ 已在仓，字节完全一致 | 保持只读原样（SHA-1 门禁锁定） |
| `docs/adr/0004-two-tier-git-worktrees-with-planner-integration-branch.md` | `2536c07` | ✅ 已在仓，字节完全一致 | 保持只读原样（SHA-1 门禁锁定） |
| `docs/adr/0005-tiered-group-routing-and-delta-session-envelopes.md` | `2536c07` | ✅ 已在仓，字节完全一致 | 保持只读原样（SHA-1 门禁锁定） |
| `docs/adr/0006-zero-native-workbench-and-runtime-refinements.md` | Phase 4 新增 | — | ✅ **已新增**：正式记账零原生前端/Daemon 选型、常驻进程池、`mcp-stdio-bridge.mjs`、`dirty_snapshot` 净增量与返工基线同步、L1 滑窗路由与 v0.2 延后项 |
| `GLOSSARY.md` | `2536c07` | ✅ 已在仓，字节完全一致 | 保持只读原样（SHA-1 门禁锁定） |
| `SPEC.md` | `2536c07` | ⚠️ `cf410f9` 修改了 3 处原文 | ✅ **已对齐**：原始未改版归档于 `docs/design/SPEC-v2-original.md`；`95c2b19` 补回第 163 行 `<100` 行 `mcp-stdio-bridge.mjs` 要求，其余两处零原生技术栈拍板经 **ADR 0006** 正式记账 |
| `PROJECT.md` / `TEST_INFRA.md` / `TEST_READY.md` / `HANDOFF.md` / `closeout/` | `0fc05b0` | ❌ `cf410f9` 从根目录删除 | ✅ 已完整归档至 `docs/design/`（`594e635`），不违反 `packages/daemon/src/index.test.ts` 根目录清理门禁 |

---

## 2. `SPEC.md` 相对 `docs/design/SPEC-v2-original.md` 的 3 处差异最终处理结论

| 位置 | 原始蓝图（`SPEC-v2-original.md`） | 当前 `SPEC.md` | 最终状态与依据 |
|---|---|---|---|
| 第 116 行（Daemon HTTP） | `Fastify`（或 `Hono` Node 适配） | `node:http` + `DaemonRouter` | ✅ **正式采纳并记账于 ADR 0006 §1**：减少外部框架依赖与安全面，完全满足单端口 loopback + Bearer/Origin + `/mcp` 鉴权要求。 |
| 第 117 行（Web 前端栈） | `Vite` + `Tailwind CSS` + `shadcn/ui` | `esbuild-wasm` + 原生 CSS 变量 + 自研 `ui/*` 组件 | ✅ **正式采纳并记账于 ADR 0006 §1**：严守 ADR 0001 零 `.node` / 零原生二进制约束（避免 Vite 原生二进制及 Tailwind v4 Rust 扩展），并在 Phase 3（`15e9ed9`）升级为完整 Design Tokens + 无障碍 `ui/*` 组件库。 |
| 第 163 行（Stdio MCP 桥接） | 要求提供百行内纯 Node stdio MCP 转发脚本 | `95c2b19` 已恢复该条文，并落地 98 行 `mcp-stdio-bridge.mjs` | ✅ **已闭环修复**（`packages/daemon/src/drivers/core/mcp-stdio-bridge.mjs` + `packages/daemon/src/sandbox/mcp-config.ts` + 单测锁定 `<100` 行）。 |

---

## 3. 逐项缺口整改状态与源码证据对照表

### 3.1 CI 门禁、测试底座与真机闭环验证

| 初始缺口（`main@0f0f22e`） | 当前状态 | 合入提交 | 源码与测试证据 |
|---|---|---|---|
| Wave 2 CI 红灯（`w2-02` 消息条数断言回归） | ✅ **已修复** | `3061fe5` | `tests/e2e-wave2/suites/w2-02-m4-group-router-director-cards.test.mjs` 对齐持久化 `senderType === 'system'` 提示并校验零 `agent` 写入。 |
| 276 条 Wave 1 E2E 失效且脱离 CI | ✅ **已恢复并接入 CI** | `3061fe5` | `tests/e2e/harness/paths.mjs`、`tests/e2e/run-e2e.mjs`、`.github/workflows/ci.yml` 全量恢复 276 条门禁。 |
| 仅依赖 Fake CLI 桩，缺少一键真机端到端验证手段 | ✅ **已补齐真机验证套件** | Phase 4 | 新增零依赖脚本 `scripts/real-cli-smoke.mjs`（支持 `--adapter` / `--json` / `--keep-state` / `--self-test`），覆盖 5 项真机闭环（Doctor、流式+thinking、同 `sessionId` 常驻 PID 复用与 `disposeSession`、`sandbox_smart` 权限挂起放行、Planner MCP + Worktree 落盘与 GC），并以 `--self-test` 纳入自动化回归验证。 |

### 3.2 对照 ADR 0001–0005 的核心实现缺口整改台账

| ADR | 初始识别的差距 | 当前状态 | 合入提交 | 源码与测试证据 |
|---|---|---|---|---|
| **ADR 0001** | 纯 TS Monorepo + 内置 `node:sqlite` + 零 `node-gyp` 已达标；原生 `win32` 无 `windows-latest` CI 矩阵 | ✅ 零原生红线持续守住；`windows-latest` CI 矩阵正式记账延后至 v0.2 | Phase 4 | `docs/adr/0006-zero-native-workbench-and-runtime-refinements.md` §1、§5；`packages/daemon/src/index.test.ts` 与 Wave 1 `F2-T1-02`/`F2-T1-06` 持续校验零 `*.node` / `binding.gyp`。 |
| **ADR 0002** | 1. Daemon 启动缺少应用层 `execution_plans` / `subtasks` / `subtask_runs` / `permission_requests` 对账；<br>2. 缺少 `<100` 行 stdio MCP 转发脚本 | ✅ **全部闭环修复** | `3061fe5`、`95c2b19` | 1. `packages/daemon/src/planner/startup-reconciler.ts`（`reconcilePlansOnStartup` + `reconcilePendingPermissionsOnStartup`），接入 `daemon-serve-runtime.ts` 启动序列，配套 `startup-reconciler.test.ts` 与 `phase1-planner-reconcile.test.ts`；<br>2. `packages/daemon/src/drivers/core/mcp-stdio-bridge.mjs`（98 行零依赖）、`packages/daemon/src/sandbox/mcp-config.ts`（`AGENT_DELEGATE_MCP_TRANSPORT=stdio\|streamable_http`），配套 `phase1-persistent-and-bridge.test.ts`。 |
| **ADR 0003** | 1. 三大常驻驱动未实现跨轮进程池（按轮拉起即退却标 `persistentProcess: true`）；<br>2. 四家真实 CLI 协议帧与参数需对齐 | ✅ **全部闭环修复** | `95c2b19` | 1. `packages/daemon/src/drivers/core/session-process-pool.ts`（`SessionProcessPool` + `computeSessionProcessFingerprint`），完整接入 `ClaudeCodeDriver`、`CodexDriver`、`OpenCodeDriver`（`m5-serve-config.ts` 默认开启 `persistentSessionPool: true`），每轮独立日志轮转且 `disposeSession` 干净回收；<br>2. 对齐 Claude `assistant.thinking` 兜底、Codex `developer_instructions` / `textDelta` / `item.completed` / `probe()` 模型探测、OpenCode `run` 参数与 `session.status`、Pi `--help` 能力探测，配套 `phase1-persistent-and-bridge.test.ts`；真机验收脚本见 `scripts/real-cli-smoke.mjs`。 |
| **ADR 0004** | `dirty_snapshot` 合入净增量安全语义、`merge_conflict` 返工基线同步、初始化钩子未跟踪文件误判越界等真实改码边界需打实 | ✅ **全部闭环修复** | `9ac3639` | 1. `packages/daemon/src/db/migrations.ts` 与 `execution_plans` 持久化 `dirty_snapshot_commit`；`WorktreeManager` 按 `dirtySnapshotCommit..integrationBranch` 计算总 Diff 与净增量安全合入；<br>2. `WorktreeManager.syncSubtaskWorktreeWithIntegration()` 在 `merge_conflict` 打回返工前自动同步最新集成分支基线；<br>3. `allow-paths-verifier.ts` 与 `.baselines` 指纹追踪避免初始化钩子产物误触发越界拦截；配套 `packages/daemon/src/planner/phase2-worktree-delivery.test.ts`。 |
| **ADR 0005** | 群聊 L1 路由为按需冷启动而非房间级常驻预热轻量会话，多轮延迟偏高且无上下文滑窗回收 | ✅ **全部闭环修复** | `9ac3639` | `packages/daemon/src/group/group-router.ts` 实现按房间隔离的常驻无工具 L1 会话（`buildL1RouterSessionId`、`warmupRoom`、`disposeRoom`、`serializeRoomL1`）、适配器快模型默认映射（`resolveL1RouterModel` / `DEFAULT_L1_FAST_MODELS` / `AGENT_DELEGATE_L1_MODEL`）与 20 轮滑窗自动回收（`DEFAULT_MAX_WARM_L1_TURNS` / `resetRoomL1SessionState`）；`DoctorService` 与 `PresetInitializer` 同步暴露 `readyAdapterCount / totalAdapterCount`；配套 `packages/daemon/src/group/phase2-group-l1-and-ux.test.ts`。 |

### 3.3 交互与产品体验层面的整改状态

| 初始痛点（`main@0f0f22e`） | 当前状态 | 合入提交 | 源码与测试证据 |
|---|---|---|---|
| 原生 CSS + 自研 `ui/*` 视觉质感、无障碍交互、开箱引导与工作流操作完整度不足 | ✅ **已完成三栏工作台重构** | `15e9ed9` | 重构 `tokens.css` / `components.css` / `workbench.css` 与 `ui/{Badge,Drawer,EmptyState,MarkdownView,Modal,dialog-a11y}`；新增 `OnboardingGuide.tsx`（首次开箱体检与建空间引导）与 `RoomMembersModal.tsx`（房间成员与频道完整生命周期管理）；升级 `CenterStream.tsx`、`LeftSidebar.tsx`、`PlanDagTab.tsx`、`TotalDiffTab.tsx`、`ExecutionStreamTab.tsx`、`SkillsDoctorModal.tsx`、`RosterModal.tsx`、`HandoffModal.tsx`、`TokenGate.tsx`；`agent-delegate ui` 支持跨平台自动拉起浏览器（`packages/daemon/src/cli/commands/ui.ts`）；配套 `packages/web/src/phase3-ux.test.tsx` 与 Chromium `tests/e2e-wave2/browser-smoke.mjs`。 |
| 缺少一键启动并进入真机验证闭环的指引与脚本 | ✅ **已补齐** | `15e9ed9` + Phase 4 | `README.md` 补全开箱指南与环境变量文档；`scripts/real-cli-smoke.mjs` 提供单命令隔离真机 5 项闭环验收与清晰排障汇总表。 |

---

## 4. 明确延后至 v0.2 的非阻断范围（汇总索引）

详见 [ADR 0006 §5](../adr/0006-zero-native-workbench-and-runtime-refinements.md)：
- Tauri 独立桌面窗口封装与 Windows ↔ WSL2 自动桥接及路径互转；
- GitHub Actions `windows-latest` / `macos-latest` 跨平台 CI 矩阵；
- 跨异构 CLI 限流一键热切换替补角色接力（v0.1 支持保留现场同适配器续跑）；
- 无 Git 普通文件夹空间快照备份与写入互斥锁；
- 可视化记忆 Diff 对比编辑器与扩展 MCP 插件市场。
