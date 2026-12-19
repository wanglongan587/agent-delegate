# Agent-Delegate v4 分阶段实施路线图（V4-ROADMAP）

> **权威架构依据**：[V4-MASTER-PLAN.md](./V4-MASTER-PLAN.md) · [ADR 0007](../adr/0007-v4-windows-desktop-unified-workbench.md)  
> **唯一视觉与交互标准**：[V6-DESIGN-SYSTEM.md](../2026-experience-redesign/V6-DESIGN-SYSTEM.md) · 主原型 v6 `docs/design/2026-experience-redesign/prototype/`  
> **实施原则**：六阶段（**M0 → M5**）增量交付，每个里程碑均可独立构建、独立验收、零破坏既有 276 条 Wave 1 E2E 与 11 条薄 CLI 契约。

---

## 0. 里程碑全景依赖图与并行策略

```mermaid
flowchart TD
  M0["M0: 治理基线 + SQLite 0003 + SessionOverlay（去 trust-guard）+ Windows 进程树修复"]
  M1["M1: Tauri 2 Windows 桌面壳（packages/desktop）+ v4 Studio UI 骨架 + 零配置空间 + 7 角色预置"]
  M2["M2: ModelProbeService + 双模态直连/Tier-0-1-2 路由 + Steer/Queue/Abort + RFC 评审室"]
  M3["M3: Detached HEAD 15 槽位 Worktree GC + 四作用域实时 Diff 与非 Git 办公修订面板"]
  M4["M4: 六类外部会话只读索引（FTS5 trigram）+ 安全分叉与结构化简报接力"]
  M5["M5: 资产同步中心（AST 补丁/30 备份）+ Delegate MCP Hub + 业务场景动态装配与诚实回执"]

  M0 --> M1
  M1 --> M2
  M2 --> M3
  M1 --> M4
  M2 --> M5
  M3 --> M5
```

- **推荐串行主线**：`M0 → M1 → M2 → M3 → M4 → M5`。
- **可选并行轨道**：`M1` 交付 Tauri 桌面壳与两层导航后，**`M4`（外部会话库）**与 **`M2 + M3`（主从路由与实时 Diff）** 几乎无文件写冲突，可并行开发；**`M5`（资产中心与场景回执）** 在 `M2` + `M3` 稳定后收官。

### 全局红线（所有里程碑强制门禁）
1. **Node 零原生二进制**：`pnpm-workspace.yaml` 永久保持 `onlyBuiltDependencies: []`、`allowBuilds: {}`、`dangerouslyAllowAllBuilds: false`；全仓库 `node_modules` 中 `*.node` 与 `binding.gyp` 数量恒为 **0**。
2. **`@agent-delegate/shared` 纯净性**：仅依赖 `zod`，`lib: ["ES2023"]`、`types: []`，禁止 `node:*` / DOM 导入、禁止 TypeScript `enum` 关键字、禁止 `GLOSSARY.md` `_Avoid_` 禁用词。
3. **原地向后兼容**：所有新增路由沿用 `/api/*` + `/ws`；不篡改 `docs/adr/0001–0006` 原文；Wave 1 E2E（276 条）、Wave 2 Daemon E2E 与 11 条薄 CLI 命令持续全绿。
4. **视觉与术语一致性**：所有新增 UI 必须 100% 遵循 [V6-DESIGN-SYSTEM.md](../2026-experience-redesign/V6-DESIGN-SYSTEM.md)（`17/15/14/13px`、禁 `<13px` 界面字、禁全局 `-webkit-font-smoothing: antialiased`、禁 Emoji、禁渐变与嵌套卡片、去“沙箱”命名）。

---

## M0 — 治理基线、SQLite `0003`、`SessionOverlay` 与 Windows 一等修复

### 目标与价值
在不破坏现有全部测试与 Wave 1/Wave 2 E2E 的前提下，为 v4 铺好数据契约、数据库迁移、`SessionOverlay`（去 `trust-guard.ts`）以及 Windows 原生进程树回收地基，并建立 `windows-latest` CI 门禁。

### 前置依赖
- 本文件、`V4-MASTER-PLAN.md` 与 `ADR 0007` 已落盘；
- 吸收 `main` 上当前 12 个未提交的 Planner MCP 兼容性修复文件作为干净起点提交。

### 核心任务与文件变更清单

1. **文档治理与合规锁更新**
   - `[MODIFY]` `SPEC.md`、`GLOSSARY.md`：增量补齐 v4 领域术语（`工作空间类型`、`运行态配置叠加`、`业务场景`、`外部会话`、`RFC 方案评审室`、`上下文回执`、`资产同步中心`）。
   - `[MODIFY]` `packages/daemon/src/index.test.ts`：保留 `docs/adr/0001–0006` 只读校验；将 `GLOSSARY.md` 哈希锁刷新为 v4 新基线（遵循 `ADR 0007`）；保留零 `*.node`/`binding.gyp` 与 `@agent-delegate/shared` 纯净性断言。
2. **共享领域契约扩展（`packages/shared`）**
   - `[MODIFY]` `packages/shared/src/domain/enums.ts`：新增 `WorkspaceKind`（`'git' | 'folder' | 'virtual'`）、`IsolationMode`（`'worktree' | 'local'`）、`RfcRule`（`'debate' | 'audit' | 'roundtable'`）、`AgentDomain`（`'engineering' | 'office'`）、`ReasoningEffort`（`'low' | 'medium' | 'high' | 'xhigh'`）、`NativeAgentSource`（6 类工具）、`NativeSessionEndReason`、`DiffScope`、`ReceiptItemStatus`（`'injected' | 'mounted' | 'verified_used'`）。
   - `[MODIFY]` `packages/shared/src/domain/{workspace,agents,channels}.ts`：增量添加可选/带默认值字段（确保向后兼容旧测试）：`Workspace.kind` / `worktreeInclude`、`RosterAgent.monogram` / `domain` / `canDelegate` / `reasoningEffort`、`Channel.pinned` / `activeScenarioId` / `isolationMode` / `rfcRule` / `defaultRoleId` / `sessionModelOverride` / `sessionEffortOverride` / `autoApprovePlans`、`ChannelMember.stanceRole`。
   - `[NEW]` `packages/shared/src/domain/{scenarios,assets,native-sessions,diff,receipts}.ts`：定义 `ScenarioProfile`、`McpAssetServer`、`MemoryAssetBlock`、`AssetSyncRecord`、`NativeSessionSummary` / `NormalizedSessionNode` / `ContextBriefingPayload`、`ScopedDiffResponse`、`ContextDeliveryReceipt`。
   - `[MODIFY]` `packages/shared/src/events/domain-events.ts`：新增 7 类 v4 实时广播事件：`workspace.files_changed`、`channel.queue_updated`、`rfc.consensus_locked`、`context.receipt_updated`、`native_session.indexed`、`asset.sync_status_changed`、`worktree.snapshot_updated`。
   - `[MODIFY]` `packages/shared/src/mcp/planner-tools.ts`：新增第 7 个 Planner 轻量委派工具 `delegate_subtask` 的 Zod 入参/出参 Schema。
3. **SQLite 增量迁移 `0003_v4_unified_workbench` 与状态路径**
   - `[MODIFY]` `packages/daemon/src/config/state-paths.ts`：在单根 `AGENT_DELEGATE_STATE_DIR` 下新增受管子目录路径解析：`sessionsDir`（与旧 `sandboxesDir` 平滑兼容）、`folderSnapshotsDir`（`<stateDir>/folder-snapshots`）、`libraryDir`（`<stateDir>/library/{skills,mcp,memory,backups}`）。
   - `[MODIFY]` `packages/daemon/src/db/migrations.ts`：追加 `version = 3`（`0003_v4_unified_workbench`）迁移脚本（完整 DDL 见下文），含既有数据回填：
     - `UPDATE workspaces SET kind = 'virtual' WHERE repo_path IS NULL;`
     - `UPDATE roster_agents SET can_delegate = 1, monogram = 'MP' WHERE id = 'preset_main_planner';`
   - `[NEW]` `packages/daemon/src/db/repositories/{turn-snapshots,worktree-snapshots,diff-marks,native-sessions,assets,scenarios}.ts`：补齐新增表强类型 Repository。
4. **去“沙箱”化：`SessionOverlay` 重构与移除 `trust-guard.ts`**
   - `[NEW]` `packages/daemon/src/overlay/`（从 `packages/daemon/src/sandbox/` 平滑重命名重构，保留兼容 re-export 供未迁移测试过渡）：
     - `session-overlay.ts`、`prompt-assembler.ts`、`mcp-config.ts`、`skill-mounter.ts`、`auth-symlinks.ts`、`env-sanitizer.ts`、`allow-paths-verifier.ts`；
     - **新增 `claude-config-overlay.ts`**：为 `claude-code` 在 `<stateDir>/sessions/<sessionId>/claude-config/` 构建隔离 `CLAUDE_CONFIG_DIR`（软链/硬链宿主 `.credentials.json` 与 `settings.json` + 挂载当前角色/场景技能），彻底消除任何向业务目录写 `.claude/skills` 的污染风险；
     - **修复 Windows Junction 卸载安全**：在卸载叠加层与 Worktree 前，严格先经 `fs.lstatSync().isSymbolicLink()` 判定并调用 `fs.unlinkSync()` 解除联接，严禁递归删除源技能库文件。
   - `[DELETE / RETIRE]` `packages/daemon/src/drivers/core/trust-guard.ts` 及其 POSIX Shell/路径 AST 拦截逻辑：
     - `[MODIFY]` `packages/daemon/src/drivers/core/{mcp-permission-server,permission-broker}.ts` 及四大驱动：`sandbox_smart` / `full_trust` 在隔离工作树或快照保护下自动执行，不再经手写 POSIX 路径正则拦截；`strict` 模式直接透传 Claude / Codex / OpenCode 原生审批事件至 `PermissionBroker`；仅 Tier-2 多角色并行 Worktree 合流前保留 `allow-paths-verifier.ts` 事后 Git 差异防撞检查。
5. **Windows 原生进程树回收与双平台 CI 骨架**
   - `[MODIFY]` `packages/daemon/src/planner/worktree-manager.ts` & `packages/daemon/src/planner/dag-orchestrator.ts`：`worktreeInitHook` 与 `runVerifyCommand` 在 `win32` 超时或中止时改调 `stopWin32ProcessTree(child.pid)`（`taskkill /PID <pid> /T /F`），消除 `cmd.exe` 孤儿孙进程泄漏。
   - `[MODIFY]` `.github/workflows/ci.yml`：新增 `windows-latest` CI Job（Node `22.x` + pnpm 11，跑零原生检查 + `pnpm -r build` + `pnpm -r typecheck` + `pnpm -r test`）。

### SQLite `0003_v4_unified_workbench` 核心表清单
- 扩展表：`workspaces`（`kind`, `worktree_include_json`）、`roster_agents`（`monogram`, `domain`, `can_delegate`, `reasoning_effort`，复用 `model`/`skill_ids_json`/`mcp_refs_json`）、`channels`（`pinned`, `active_scenario_id`, `isolation_mode`, `rfc_rule`, `default_role_id`, `session_model_override`, `session_effort_override`, `auto_approve_plans`）、`channel_members`（`stance_role`）、`process_runs`（`context_receipt_json`）。
- 新增表：`turn_fs_snapshots`、`worktree_snapshots`、`diff_review_marks`、`native_sessions_index`、`native_sessions_fts USING fts5(..., tokenize='trigram')`、`assets_mcp_servers`、`assets_memory_blocks`、`asset_sync_ledger`、`asset_sync_settings`、`scenario_profiles`。

### M0 验收标准
```powershell
pnpm -r build
pnpm -r typecheck
pnpm -r test
# Linux / WSL 回归（确保既有 Wave 1/2 零回退）
env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs --tier all
node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs
```
- 覆盖新单测：`0003` 幂等迁移与老库回填、中文 `FTS5 trigram` 检索、Windows `D:\...` 路径直连无误拦、`CLAUDE_CONFIG_DIR` 零仓库污染断言、NTFS Junction 安全卸载不删源库、`win32` `verifyCommand` 孙进程回收。

---

## M1 — Tauri 2 Windows 桌面壳（`packages/desktop`）与 v4 Studio UI 骨架

### 目标与价值
交付可双击运行的 **Windows 原生桌面端（Tauri 2）**，自动托管本地 Node Daemon 并静默完成鉴权（彻底告别浏览器标签页与 `TokenGate`），将前端全面焕新为 [V6-DESIGN-SYSTEM.md](../2026-experience-redesign/V6-DESIGN-SYSTEM.md) 定义的 Codex-Calm Architectural Studio 两层导航界面，并落地零配置本地目录导入与 7 角色预置阵容。

### 前置依赖
- **M0** 全部通过。

### 核心任务与文件变更清单

1. **Tauri 2 Windows 桌面壳（`packages/desktop`）**
   - `[NEW]` `packages/desktop/package.json`（含 `desktop:dev`、`desktop:build`、`desktop:check` 脚本，根 `package.json` 挂载快捷命令）。
   - `[NEW]` `packages/desktop/src-tauri/Cargo.toml`、`tauri.conf.json`（`frontendDist: "../../web/dist/client"`、窗口默认 `1440×900` 最小 `768×640`、WebView2 主题自适应、系统托盘配置）。
   - `[NEW]` `packages/desktop/src-tauri/src/daemon_manager.rs`：
     - 启动时探测并拉起本地 Node Daemon（开发模式调本机 `node` + `packages/daemon/dist/cli/main.js daemon serve --port 0`；打包模式优先使用内置便携版 `node.exe` sidecar）；
     - 解析 stdout `DaemonListeningBanner` JSON 获取动态端口，读取 `<stateDir>/daemon_token`，保存于受控 Rust 状态供 IPC 查询；
     - 退出时先请求 `POST /api/daemon/shutdown`，宽限超时后以 Windows Job Object / `taskkill /T /F` 彻底收割。
   - `[NEW]` `packages/desktop/src-tauri/src/tray.rs`：关闭主窗口默认最小化到托盘（后台运行中 Agent 不中断），托盘菜单提供「打开工作台」「重启后台引擎」「彻底退出」。
   - `[NEW]` `packages/desktop/src-tauri/src/commands.rs`：暴露 4 个最小权限 IPC 命令：`get_daemon_connection`、`pick_local_folder`（`tauri-plugin-dialog` 原生目录选择）、`open_external_editor`（仅白名单 `agy` / `cursor` / `code`）、`tray_quit_app`。
   - `[NEW]` `packages/desktop/scripts/bundle-portable-node.mjs`：正式打包时组装便携版 `node.exe` + `packages/daemon/dist` + `packages/web/dist/client` 生成 NSIS/MSI 安装包。
   - `[MODIFY]` `packages/daemon/src/security/headers.ts`：放行 Tauri WebView2 本地受信任 Origin（`http://tauri.localhost` / `https://tauri.localhost`），其余跨站来源仍强制 `403`。
   - `[MODIFY]` `packages/daemon/src/cli/commands/ui.ts`：`agent-delegate ui` 优先唤起已安装的 Tauri 桌面端可执行文件。
2. **前端依赖瘦身与 v4 Studio 视觉系统（`packages/web`）**
   - `[MODIFY]` `packages/web/package.json`：**移除 `@xyflow/react` 与 `@git-diff-view/react`**；保留 `react 19`、`react-dom`、`zustand 5`、`lucide-react`、`esbuild-wasm`、`happy-dom`。
   - `[MODIFY]` `packages/web/scripts/build-client.mjs`：输出 `<meta name="color-scheme" content="light dark">` 与防主题闪烁的 pre-paint 内联 `<script>`。
   - `[MODIFY/REPLACE]` `packages/web/src/client/styles/{tokens,components,workbench}.css`（删除冗余 `left-center.css`）：
     - 100% 移植 `docs/design/2026-experience-redesign/prototype/styles.css` 与 [V6-DESIGN-SYSTEM.md](../2026-experience-redesign/V6-DESIGN-SYSTEM.md) 的双模语义色阶（`light-dark()` + `[data-theme]`）、Windows ClearType 字体栈（禁 `-webkit-font-smoothing: antialiased`）、`17/15/14/13px` 舒朗字阶、`@container composer`、原生 `[popover]` / `<dialog closedby="any">` / `<details>` 动画及 3 档桌面响应式断点（`>=1320px`、`1024–1319px`、`<=1023px`）。
3. **两层导航壳层、桌面自动鉴权与旧重型组件清理**
   - `[NEW]` `packages/web/src/client/lib/desktop-bridge.ts`：检测 Tauri 运行时，自动通过 `invoke('get_daemon_connection')` 获取端口与 Token 直通工作台；非 Tauri 自动化测试环境平滑回退 `#token=` / `TokenGate`。
   - `[NEW]` `packages/web/src/client/lib/vocab.ts`：实现办公去 Git 化双词表映射 `getVocab(workspace)`。
   - `[MODIFY]` `packages/web/src/client/App.tsx` & `stores/app-store.ts`：重构为 44px Topbar + `260px` 两层 LeftSidebar（主工作区模式 ↔ 全屏设置模式）+ 3 缓存主视图（`workspaces` / `sessions` / `settings`），接入全局快捷键（`Ctrl+K`、`Ctrl+B`、`Ctrl+\`、`Ctrl+1..4`、`Esc`）与 3 态 OS 主题同步。
   - `[NEW]` `packages/web/src/client/components/layout/{Topbar,CommandPalette,WorkspaceImportDialog}.tsx`。
   - `[MODIFY]` `packages/web/src/client/components/layout/LeftSidebar.tsx`：实现 `新建对话` + `外部会话库` + `置顶` + 多工作空间扁平树（悬浮 `+` / `...` 菜单、活跃委派缩进子角色节点）+ 44px 极简单行底栏（`⚙ 设置` + `N 运行中 / N 引擎就绪`）；设置模式下左栏切换为 `← 返回工作区` + 分组目录。
   - `[DELETE]` `packages/web/src/client/components/layout/OnboardingGuide.tsx`、`modals/{ChannelModal,SkillsDoctorModal,RosterModal}.tsx`、`right/{PlanDagTab,ExecutionStreamTab,TotalDiffTab}.tsx`（旧弹窗与三栏重标签全部下线）。
4. **零配置目录导入与 7 角色预置后端**
   - `[MODIFY]` `packages/daemon/src/services/workspace-service.ts`：`POST /api/workspaces` 改为接受单一本地目录 `path`（名称默认取目录基名），自动探测 `.git`（存在则 `kind: 'git'` + 默认分支 + 解析 `.worktreeinclude`；不存在则 `kind: 'folder'`）并扫描根目录 `AGENTS.md` / `CLAUDE.md`。
   - `[MODIFY]` `packages/daemon/src/services/{builtin-presets,preset-initializer}.ts`：幂等写入 7 个预置角色（`MP/AR/BE/FE/SR` 研发 + `PM/DA` 办公，带 `monogram`、`domain`、`canDelegate`）及 2–3 套开箱业务场景，绝不覆盖老库中用户已修改的角色。
5. **CI 与冒烟同步**
   - `[MODIFY]` `.github/workflows/ci.yml`：在 `windows-latest` Job 中增加 `cargo check --manifest-path packages/desktop/src-tauri/Cargo.toml`。
   - `[MODIFY]` `tests/e2e-wave2/browser-smoke.mjs` & `packages/web/src/*.test.tsx`：全面迁至 v4 Studio DOM 契约，校验 `1440×900` 宽屏与 `900×800` 半屏分栏 `scrollWidth <= innerWidth` 零水平溢出、明暗切换、两层设置切换与保留输入框草稿。

### M1 验收标准
```powershell
pnpm -r build
pnpm -r typecheck
pnpm -r test
cargo check --manifest-path packages/desktop/src-tauri/Cargo.toml
node tests/e2e-wave2/browser-smoke.mjs
```
- 手工验收：运行 `pnpm desktop:dev`，Windows 原生桌面窗无 `TokenGate` 直进 Studio 主画布；点击「导入」呼出 Windows 原生目录选择器分别导入 Git 仓库与非 Git 办公文件夹，验证办公目录自动隐藏 `WT` 按钮与分支名；关窗后托盘常驻、托盘退出无残留 Node 进程。

---

## M2 — 模型自动探测、双模态路由、盘中控制与 RFC 方案评审室

### 目标与价值
打通 v4 核心对话执行闭环：自动探测四大 CLI 可用模型/配额与 2 类只读集成状态；在统一微胶囊输入框内无缝切换「专项直连」与「主控三级异构委派（Tier-0/1/2）」；支持全引擎可用的盘中 `Steer / Queue / Abort`；并上线结构化红蓝 RFC 方案评审室与一键决议转交。

### 前置依赖
- **M1** 完成。

### 核心任务与文件变更清单

1. **`ModelProbeService` 与引擎体检界面**
   - `[NEW]` `packages/daemon/src/doctor/model-probe-service.ts`：实现 `claude-code`、`codex`（集成 `codex-quota-client.ts`）、`opencode`（含 Ollama `11434` / LM Studio `1234` 探测与 `#variant`）、`pi` 的本地配置解析与模型/推理强度枚举（带超时与缓存），并探测 `Cursor`、`Antigravity` 只读元数据路径与本地版本。
   - `[NEW]` `packages/daemon/src/server/v4-runtime-routes.ts`：暴露 `GET /api/drivers/models?refresh=0|1`、`POST /api/channels/:id/steer`、`POST /api/channels/:id/queue`、`POST /api/channels/:id/abort`、`POST /api/channels/:id/rfc-synthesize`、`POST /api/plans/from-rfc`。
2. **盘中控制（`Steer / Queue / Abort`）与推理强度透传**
   - `[MODIFY]` `packages/daemon/src/drivers/core/types.ts`：`DriverTurnRequest` 增加 `reasoningEffort?: ReasoningEffort`；`DriverTurnHandle` 增加可选 `steer?(prompt: string): Promise<void>`。
   - `[MODIFY]` `packages/daemon/src/drivers/{claude-code,codex,opencode,pi}/*`：
     - 透传各引擎真实支持的 `reasoningEffort` 参数；
     - `claude-code` / `codex` / `opencode` 实现原生盘中中断/注入 `steer()`，`pi` 及兜底模式由协调层自动执行「温和 `abort` 保留现场与 `cli_session_id` → 携带纠偏提示立即 `resume`」；
   - `[NEW]` `packages/daemon/src/services/channel-queue-service.ts`：维护按 `channelId` 隔离的待发队列，当前回合结束自动出队触发并广播 `channel.queue_updated`。
3. **双模态路由与主控三级委派（Tier-0 / Tier-1 / Tier-2）**
   - `[MODIFY]` `packages/daemon/src/planner/planner-mcp-tools.ts` & `packages/daemon/src/planner/dag-orchestrator.ts`：
     - 实现轻量工具 **`delegate_subtask`**（Tier-1 单专长委派：免大计划审批卡直接拉起 1 个隔离任务并在侧栏挂载子节点，完成后通知主控汇总）；
     - 保留 **`propose_plan`**（Tier-2 多节点 DAG：继续触发 Gated Autonomy 开工前审批卡，支持 `409 DIRTY_WORKING_TREE` 选基线及 `channels.auto_approve_plans` 开关）；
     - 新增专项角色直连入口：当通道当前选中角色 `canDelegate === false` 时，跳过全部规划编排工具，经 `SessionOverlay` 直接由 `DriverRunService` 在通道所选 `Worktree` 或 `Local` 目录下执行；
     - 同步在 `packages/daemon/test-harness/` 新增 Fake CLI 剧本：`tier1-delegate`、`midflight-steer`、`rfc-debate-synthesize`。
4. **RFC 方案评审室后端增强**
   - `[MODIFY]` `packages/daemon/src/group/{group-service,group-router,delta-envelope,requirement-extractor}.ts`：
     - 支持 `rfc_rule`（`debate` / `audit` / `roundtable`）、席位 `stance_role` 注入与结构化 `rebuttalTarget` 解析；
     - `POST /api/channels/:id/rfc-synthesize` 提炼并锁定 `RequirementCard`（广播 `rfc.consensus_locked`）；
     - `POST /api/plans/from-rfc` 创建新普通对话（`thread`）、自动继承原评审室 `active_scenario_id` 与双向溯源链接并唤醒主控启动执行。
5. **前端中栏对话流、微胶囊输入框与设置（角色工坊 + 引擎体检）**
   - `[NEW]` `packages/web/src/client/components/stream/`:
     - `CenterEditorialStream.tsx`（右对齐中性浅灰用户气泡 `#F4F4F5 / #212121` + `880px` 统一版心无边框智能体交错时间线流 + 1v1 无头栏极简降噪 + 场外导演消息条，见 [CODEX-CHAT-UI-REDESIGN-SPEC.md](./CODEX-CHAT-UI-REDESIGN-SPEC.md)）
     - `TurnThinkingHeader.tsx` & `TurnToolGroup.tsx`（替代旧 `WorkTrace.tsx`：顶部默认单行动态计时折叠思考头 + 按序穿插的语义聚合工具行与二级 Codex Shell 输出卡片，遵循「手动覆盖 > 报错/审批强制展开 > 运行中实时展开 > 完成自动收起」）
     - `DelegationList.tsx` & `SubtaskDetailDrawer.tsx`（单行紧凑子任务列表 + 行内暂停/续跑/审阅；点击子任务行唤出轻量抽屉查看原始 `agent.jsonl`/`stderr`/`verify` 日志、补充提示词续跑或改派角色）
     - `PlanApprovalCard.tsx`（Tier-2 开工前 Gated Autonomy 确认卡，含 `clean_head`/`dirty_snapshot` 选择与本会话自动批准开关）
     - `ChangedFilesStrip.tsx`（折叠块外常驻文件变更摘要，点击直跳右侧 Diff 对应文件）
     - `RfcReviewControls.tsx` & `RfcConsensusCard.tsx`（席位条、规则切换、`下一轮质询` / `收敛并锁定决议`、`CONSENSUS LOCKED` 决议卡 + `转交主控启动执行`）
     - `EmptyThreadStarter.tsx`（行内 `普通任务 | 红蓝评审室` 切换 + 研发/办公双套一键起手提示词）
     - `UnifiedComposer.tsx`（微胶囊底栏：`Worktree/Local` 弹窗、`场景` 弹窗、RFC `导演指令`、`Role · Model · Effort` 弹窗、盘中 `纠偏 / 排队 / 中止` 三按钮）
   - `[NEW]` `packages/web/src/client/components/settings/{RosterView,EnginesView}.tsx`：
     - `RosterView`：角色工坊分栏编辑器（`canDelegate` 开关、4 驱动联动自动探测模型/推理强度、权限模式、永久技能列表、明文备忘卡 `memories/agents/<id>.md`）；
     - `EnginesView`：非对称双栏体检页（左 2×2 四大执行驱动 + 右窄列 2 类只读集成 + 真实配额与「重新扫描」）。

### M2 验收标准
```powershell
pnpm -r build
pnpm -r typecheck
pnpm -r test
node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs
```
- 覆盖 Fake-CLI 端到端断言：专项角色直连零规划器开销、主控 Tier-0/1/2 三级分流、4 驱动 `Steer` / `Queue` / `Abort`、`RFC` 质询 → 锁定决议 → 转交主控继承场景、模型探测按真实能力隐藏不支持的推理强度。

---

## M3 — Detached HEAD 15 槽位 Worktree GC 与四作用域实时 Diff / 办公修订工作台

### 目标与价值
实现 v4 最核心的高频审阅生产力闭环：Detached HEAD 无锁工作树、`.worktreeinclude` 自动同步、15 槽位滚动快照回收与一键还原；后端运行前快照与四作用域实时 Diff 推送；以及前端自研轻量 Diff / 文档修订对比面板（含行悬浮 `+` 返工批注、非阻塞 `Keep`、真回退 `Revert` + 撤销、`Apply to main ▾` 合入与 `Create PR`）。

### 前置依赖
- **M2** 完成。

### 核心任务与文件变更清单

1. **`WorktreeManager` Detached HEAD 与 15 槽位 LRU 滚动快照**
   - `[MODIFY]` `packages/daemon/src/planner/worktree-manager.ts`：
     - 集成树与子任务树改用 `git worktree add --detach`；
     - 新增 `syncWorktreeIncludes(repoRoot, targetDir)`：解析 `.worktreeinclude` 规则（类 `.gitignore` 匹配，限制路径穿越与单文件体积上限），自动拷贝 `.env` 等未追踪配置；
     - 新增 `enforceRollingRetentionLimit(workspaceId, maxSlots = 15)`：按 `worktree_snapshots.last_used_at` LRU 淘汰已完成且未受保护（非运行中、非 `pinned` 对话）的旧工作树，淘汰目录前先用 `git write-tree` + `git commit-tree` 写入 `refs/delegate/snapshots/<snapshot_id>`；
     - 新增 `restoreWorktreeSnapshot(snapshotId)`：从快照 ref 重新检出 Detached HEAD 工作树；
     - 改造 `createPullRequest`：仅在触发 `Create PR` 时从集成树当前 HEAD 按需创建远端分支 `delegate/<plan-id>` 推送并调用 `gh pr create`；
     - 新增 `silentGitInit(workspaceId)`：在用户显式确认时为 `kind: 'folder'` 目录初始化 `.git` 并升级为 `kind: 'git'`。
2. **运行前快照、四作用域 Diff 计算与真回退/撤销引擎**
   - `[NEW]` `packages/daemon/src/planner/turn-snapshot-service.ts`：
     - Git 仓库每轮运行前通过复制 `.git/index` 至临时文件 + `GIT_INDEX_FILE=<tmp> git add -A && git write-tree` 捕获含未追踪文件的完整树 OID 写入 `turn_fs_snapshots`（绝不修改仓库真实 `.git/index`）；
     - 驱动器流解析捕获到 `edit`/`write` 工具完成时，防抖推送 `workspace.files_changed` WS 事件触发右侧面板热刷新。
   - `[NEW]` `packages/daemon/src/planner/folder-snapshot-service.ts`：
     - 面向 `kind: 'folder'` 非 Git 办公目录，在 `<stateDir>/folder-snapshots/<snapshot_id>/` 保存运行前文件基线（跳过大二进制与忽略目录），使用纯 JS 行级 LCS Diff 算法生成与 Git Unified Diff 同构的 Hunk 数据结构。
   - `[NEW]` `packages/daemon/src/planner/diff-revert-service.ts`：
     - 支持 4 档作用域计算（`last_turn`、`role:<CODE>`、`all_plan`、`working_tree`）；
     - **`Keep`**：仅写入 `diff_review_marks(decision='kept')`，非阻塞；
     - **`Revert`**：先序列化原文件内容/补丁存入 `diff_review_marks.undo_payload_json`，再执行真实回退（Git 文件级恢复基线或删新增文件；Git Hunk 级执行反向补丁应用；非 Git 办公文件按基线恢复或按行区间回滚）；
     - **`Undo`**：读取 `undo_payload_json` 无损恢复被误还原的改动并清除决策标记。
   - `[NEW]` `packages/daemon/src/server/v4-diff-routes.ts`：暴露 `GET /api/workspaces/:id/diff`、`POST /api/workspaces/:id/diff/decision`、`POST /api/workspaces/:id/diff/revert`、`POST /api/workspaces/:id/diff/undo`、`POST /api/workspaces/:id/apply`、`POST /api/workspaces/:id/git-init`、`GET /api/workspaces/:id/worktrees`、`POST /api/workspaces/:id/worktrees/:snapId/restore`。
3. **前端自研轻量 Diff 审阅面板与 Worktree GC 弹窗**
   - `[NEW]` `packages/web/src/client/components/diff/`:
     - `DiffReviewPane.tsx`（可拖拽分隔条 `340–680px`、智能自动折展、2 行极简顶栏：Row 1 标题 `+N -M` + `打开` 外部编辑器下拉 + `Apply to main ▾` 分体菜单[含 `merge_commit`/`squash`/`ff_only` 与 `Create PR` 表单弹窗]；Row 2 作用域 `<select>` + `Unified | Split` 分段切换；自动响应 `getVocab(ws)` 办公去 Git 化）；
     - `DiffFileBlock.tsx`、`UnifiedDiffTable.tsx`、`SplitDiffGrid.tsx`（严格对齐原型 CSS Grid/Table、`tabular-nums` 行号、悬停行号 `+` 呼出 `InlineCommentForm.tsx` 将 `[basename:L#]` 锚点回填至 `UnifiedComposer`、文件级/Hunk 级 `Keep`/`Revert`/`Undo`）；
     - `WorktreeGcDialog.tsx`（顶栏 `N/15 WT` 进度条、`.worktreeinclude` 列表、受保护 vs 可还原快照表格）。

### M3 验收标准
```powershell
pnpm -r build
pnpm -r typecheck
pnpm -r test
```
- 覆盖自动化单测与集成测试：
  1. 空仓库首提交、未追踪新文件、连续多轮局部修改下 `Last Turn` 仅显示净增量（绝不整篇全绿）且 `.git/index` 零变更；
  2. 文件级与单 Hunk 级 `Revert` 真实回退磁盘 + `Undo` 无损恢复；
  3. 15 槽位超限 LRU 淘汰归档至 `refs/delegate/snapshots/*`（运行中与 `pinned` 线程受保护）+ 一键还原；
  4. 非 Git 办公目录原地修订对比、单块还原、`folder-snapshots` 零污染及显式 `silent-git-init` 升级；
  5. `Apply to main`（Worktree 真合入 / `Create PR` / Local 归档）全链路。

---

## M4 — 六类外部会话只读索引（`NativeSessionIndexer`）与双模态续接

> **可与 M2/M3 并行实施**（仅依赖 M0 Schema 与 M1 导航壳层）。

### 目标与价值
实现严格只读的跨 6 类本地编程工具历史会话全景检索（毫秒级中文 FTS5 全文搜索），支持原生安全分叉恢复（含跨 Worktree 自动迁移会话文件）以及跨模型/封闭 IDE 的 2–4 KiB 确定性结构化简报接力。

### 前置依赖
- **M0** + **M1** 完成。

### 核心任务与文件变更清单

1. **六类只读解析器与两阶段增量索引器**
   - `[NEW]` `packages/daemon/src/sessions/parsers/`:
     - `claude-parser.ts`：扫描 `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/*/*.jsonl`，从首行读取真实 `cwd`（严禁从 `-` 编码目录名反推），按 `uuid`/`parentUuid`/`logicalParentUuid` 合并分片与过滤元数据行，支持对话分支还原；
     - `codex-parser.ts`：扫描 `${CODEX_HOME:-~/.codex}/sessions/**` 与 `archived_sessions/`，使用 Node 内置 **`node:zlib` `createZstdDecompress`** 透明流式解压 `.jsonl.zst`，与 `state_5.sqlite`（`readOnly: true`）做并集对账，跳过 ZDR `encrypted_content` 推理块并标记占位；
     - `opencode-parser.ts`：`new DatabaseSync(dbPath, { readOnly: true })` 查询 `opencode.db`，查询前执行 `PRAGMA table_info(session)` 动态适配列，显式排除 `json_extract(..., '$.type') = 'compaction'` 合成压缩行；
     - `pi-parser.ts`：解析 `${PI_CODING_AGENT_DIR:-~/.pi/agent}/sessions/**/*.jsonl` v3 对话树，从首行 `SessionHeader.cwd` 取真实路径并沿 `parentId` 还原探索分支；
     - `cursor-parser.ts`（防御性 Schema 探测）：只读扫描 `state.vscdb`（`cursorDiskKV`）、`~/.cursor/projects/*/agent-transcripts/*.jsonl` 与 CLI `store.db`；任何表结构异常单源降级；IDE 来源强制写入 `supports_native_resume = 0` 与禁用说明；
     - `antigravity-parser.ts`（防御性 Schema 探测）：只读扫描 `~/.gemini/antigravity/`（`conversation_summaries.db`、`conversations/*.db`、`brain/` 产物），仅当探测到本机 `agy` 可执行文件时开放原生恢复。
   - `[NEW]` `packages/daemon/src/sessions/native-session-indexer.ts`：
     - 两阶段管线：冷启动 16 KiB 首尾快扫（判定 `completed` / `interrupted` / `error_cascade` / `abandoned`）+ 复用 `byte-offset-streamer.ts` 后台增量写入 `native_sessions_fts`（`trigram`）；
     - Windows 默认仅扫原生宿主路径（`%USERPROFILE%`、`%LOCALAPPDATA%`、`%APPDATA%`），支持读取用户配置的额外扫描根目录（如手动添加的 WSL2 UNC 路径），绝不主动唤醒休眠 WSL2。
2. **双模态续接引擎**
   - `[NEW]` `packages/daemon/src/sessions/safe-fork-service.ts`（模态 A）：执行跨 Worktree 会话迁移拷贝（为 `claude-code`/`pi` 自动写入新 Worktree 对应目录与头部 `cwd`），通过 `claude --resume <id> --fork-session`、`codex fork <id> -C <dir>`、`opencode run --session <id> --fork`、`pi --session <cloned>` 开启独立新对话，原历史零污染。
   - `[NEW]` `packages/daemon/src/sessions/briefing-extractor.ts`（模态 B）：确定性抽取 **2–4 KiB** 结构化简报（任务目标、已读/已改文件、最近关键结论、中断原因、目标目录实时 `git status --short` 提示），支持任意角色与附加场景接力升维。
   - `[NEW]` `packages/daemon/src/server/v4-sessions-routes.ts`：暴露 `GET /api/native-sessions`、`POST /api/native-sessions/reindex`、`GET /api/native-sessions/:id/transcript`、`POST /api/native-sessions/:id/fork`、`POST /api/native-sessions/:id/handoff`、`GET/PUT /api/native-sessions/scan-roots`。
3. **前端外部会话库视图（`#view-sessions`）**
   - `[NEW]` `packages/web/src/client/stores/native-session-store.ts`。
   - `[NEW]` `packages/web/src/client/components/sessions/{SessionsView,SessionDetailPane,BriefingHandoffDialog}.tsx`：实时 FTS5 搜索（保留输入光标）、来源与状态 `<select>` 筛选、对话树分支切换、ZDR/压缩过滤/工具中断徽标、置灰保护的「安全分叉恢复」按钮及「生成简报转交」弹窗。

### M4 验收标准
```powershell
pnpm -r build
pnpm -r typecheck
pnpm -r test
```
- 覆盖夹具驱动的完整单测：6 类解析器全部样本（含 `.jsonl.zst` 真压缩样本、OpenCode compaction 过滤、Pi v3/Claude 分支树、损坏/变更表结构的 Cursor/Antigravity 防御降级）、中文 FTS5 `trigram` 精准命中、索引前后所有外部样本文件 `mtime`/`sha256` 严格零变化断言、Cursor IDE 强拒 `fork` 返回 `400`、跨 Worktree `Safe Fork` 与 `BriefingExtractor` 2–4 KiB 体积边界测试。

---

## M5 — 资产同步中心（AST 无损写回）、Delegate MCP Hub 与业务场景动态装配

### 目标与价值
交付全套异构资产治理与运行时场景装配闭环：对标 Magpie 的保留注释 AST 双向无损写回 + 30 份备份回滚 + `@AGENTS.md` 防屏蔽桥接 + Delegate MCP Hub 单例进程池；对标并超越 Multica 的 `ScenarioProfile` 运行态零污染叠加 + 实时事件驱动的诚实 `ContextDeliveryReceipt` 验证。

### 前置依赖
- **M2** + **M3** 完成（`SessionOverlay`、`UnifiedComposer` 与 `DiffReviewPane` 已就绪）。

### 核心任务与文件变更清单

1. **后端纯 JS 依赖引入（严守零原生红线）**
   - `[MODIFY]` `packages/daemon/package.json`：仅新增 2 个纯 JS 依赖 —— `jsonc-parser` 与 `@decimalturn/toml-patch`；运行 `pnpm install` 后立即验证零 `*.node` / `binding.gyp`。
2. **资产同步中心（`packages/daemon/src/assets/`）**
   - `[NEW]` `ast-patchers.ts`：封装 `jsonc-parser`（`modify` + `applyEdits` 保留注释/缩进/尾逗号）与 `@decimalturn/toml-patch`（保留 TOML 注释与顺序局部修补 `[mcp_servers.<id>]`），实现 Codex / OpenCode v2 / Claude / Cursor / Pi 多方言安全转译（严禁明文密钥，仅写环境变量引用占位符）。
   - `[NEW]` `backup-manager.ts`：任何外部文件写回前强制原子拷贝至 `<stateDir>/library/backups/`（滚动保留 30 份）并支持按备份 ID 一键还原。
   - `[NEW]` `agents-bridge.ts`：维护受管边界标记（`<!-- agent-delegate:begin id="..." --> ... <!-- agent-delegate:end -->`），检测到仓库共存 `CLAUDE.md` 与 `AGENTS.md` 时自动注入 `@AGENTS.md` 防屏蔽桥接；计算 Codex 32 KiB / Claude 200 行 / Cursor `.mdc ↔ .md` 真实护栏指标。
   - `[NEW]` `asset-hub-service.ts`：
     - 统一管理 `<stateDir>/library/{skills,mcp,memory}/` 与 `asset_sync_ledger`；
     - 10×6 Skills 分发（NTFS Junction / POSIX Symlink / Copy，遵循各工具「默认接收新资产开关」，向非 Claude 工具自动清洗 `allowed-tools`/`hooks` 字段，撤回时仅擦除受管映射）；
     - 外部变更 SHA-256 巡检：单侧外部修改一键 `absorb` 回中央库，双侧冲突返回并排差异供可视化合并。
   - `[NEW]` `packages/daemon/src/server/v4-assets-routes.ts`：暴露 `GET /api/assets/overview`、`POST /api/assets/sync`、`POST /api/assets/absorb`、`POST /api/assets/resolve-conflict`、`GET /api/assets/backups`、`POST /api/assets/backups/:id/restore`、CRUD `/api/assets/mcp`、CRUD `/api/assets/memory`、`PUT /api/assets/auto-receive`。
3. **Delegate MCP Hub 单例进程池（`packages/daemon/src/mcp-hub/`）**
   - `[NEW]` `mcp-hub-router.ts`：基于已有 `@modelcontextprotocol/sdk` 挂载于 `/api/mcp/hub`：
     - `stateless` stdio MCP 维护全局单例池（空闲 10 分钟 SIGTERM 回收）；
     - `session_scoped` stdio MCP 按 `worktreeId`/`sessionId` 隔离并在任务退出时由进程树监管器收割；
     - 强制校验 `X-Delegate-Run-Token` 与当前 `ScenarioProfile.mcpMounts[].enabledTools` 服务端白名单；
     - 支持可开关的按需元工具模式（`search_mcp_tools` + `invoke_mcp_tool`），子进程环境变量统一经 `env-sanitizer.ts` 白名单净化。
4. **业务场景动态装配与诚实 `ContextDeliveryReceipt`（`packages/daemon/src/scenarios/`）**
   - `[NEW]` `scenario-service.ts`：CRUD `scenario_profiles` 及 `POST /api/scenarios/:id/promote-skill`（将临时验证有效的角色技能一键固化写回 `roster_agents.skill_ids_json`）。
   - `[NEW]` `scenario-assembler.ts`：前置接入 `SessionOverlay`，将场景追加记忆、按需 MCP（含 Hub 路由与白名单）及角色临时技能零仓库污染地注入四大引擎运行态配置目录。
   - `[NEW]` `receipt-tracker.ts`：
     - 回合启动生成初始 `ContextDeliveryReceipt`（Memory 标 **`Injected`** + 实测字节数；Skill 与 MCP 标 **`Mounted`**）并落盘 `process_runs.context_receipt_json`；
     - 监听驱动 `tool_call_started` / `tool_call_finished` 与 MCP Hub 审计流：仅当观测到模型真实读取了该 `SKILL.md` 或调用了该 MCP 工具时，将对应条目翻转为 **`Verified`** 并广播 `context.receipt_updated`。
   - `[NEW]` `packages/daemon/src/server/v4-scenarios-routes.ts`：暴露 CRUD `/api/scenarios`、`POST /api/scenarios/:id/promote-skill`、`GET /api/driver-runs/:runId/receipt`。
5. **前端设置（业务场景 + 资产同步中心）与输入框回执条**
   - `[NEW]` `packages/web/src/client/stores/asset-scenario-store.ts`。
   - `[NEW]` `packages/web/src/client/components/settings/`:
     - `ScenariosView.tsx`（场景列表与编辑器、记忆勾选、MCP 白名单勾选、角色动态技能与一键固化、四大引擎注入预览）
     - `AssetsView.tsx`、`SkillsMatrixTab.tsx`（10×6 矩阵 + 默认接收开关 + 本机扫描）、`McpHubTab.tsx`（Hub 开关 + 服务列表 + 3 方言 AST 补丁预览）、`MemoryRulesTab.tsx`（3 栏真实护栏条 + 外部吸纳 + `ConflictMergeDialog.tsx`）、`BackupsPopover.tsx`（30 份滚动快照一键回滚）
   - `[NEW]` `packages/web/src/client/components/stream/{ScenarioReceiptRail,ReceiptPopover}.tsx`（停靠输入框顶部，流式运行期间实时将 Skill/MCP 芯片从 `○ Mounted` 点亮为 Cobalt `✓ Verified`，Memory 诚实显示 `Injected · X.X KiB`，并支持在回执弹窗内一键固化临时技能）。

### M5 终版验收与发布门禁
```powershell
# 1. 全量跨平台编译、类型检查、单测与零原生二进制门禁
pnpm -r build
pnpm -r typecheck
pnpm -r test

# 2. Tauri 2 Rust 检查与 Windows 安装包构建验证
cargo check --manifest-path packages/desktop/src-tauri/Cargo.toml
pnpm desktop:build

# 3. 自动化 E2E 与界面冒烟（Linux CI + Windows 宿主机）
node --disable-warning=ExperimentalWarning scripts/real-cli-smoke.mjs --self-test
node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs
node tests/e2e-wave2/browser-smoke.mjs
```
- **Windows 宿主机真机全链路手工验收**：
  1. 双击启动 Tauri 2 安装包（或 `pnpm desktop:dev`），验证免登录直进 Studio 主界面、托盘常驻、原生选文件夹导入 Git 仓库与非 Git 办公文件夹；
  2. 在真实 4 大本地 CLI（`claude`、`codex`、`opencode`、`pi`）上各验证直连修改、主控 Tier-1/Tier-2 委派、盘中 `Steer`/`Queue`/`Abort`、右侧 `Last Turn` 增量 Diff、行批注返工与单块 `Revert`/`Undo`；
  3. 打开「外部会话库」验证真实扫描本机历史会话、中文 FTS5 搜索、安全分叉与结构化简报接力；
  4. 打开「设置 → 资产同步中心 & 业务场景」验证对临时测试配置文件的 AST 无损写回（保留注释）、30 份备份回滚、Delegate MCP Hub 单例复用及对话中实时点亮 `Verified` 回执。

---

## 风险清单与工程缓解措施

| 风险项 | 潜在影响 | 缓解与兜底方案 |
| :--- | :--- | :--- |
| **`claude-code` 隔离 `CLAUDE_CONFIG_DIR` 凭据兼容性** | Windows 上 Claude Code 若部分凭据存放在非目录位置或拒绝跨目录软链，可能导致认证失败 | M0 即用本机 `claude 2.1.332` 实测 `CLAUDE_CONFIG_DIR` + `.credentials.json` 软链/硬链与环境变量回退，并在 `real-cli-smoke.mjs` 固化回归 |
| **Windows NTFS Junction 卸载误删源目录** | Node `fs.rm(..., { recursive: true })` 在部分边缘场景会遍历联接点误删中央库技能 | 在 `SessionOverlay` 与 `WorktreeManager` 统一封装 `safeRemoveOverlayDir()`，卸载前强制先 `lstat` 识别联接点并 `fs.unlink` 解除 |
| **Cursor / Antigravity 上游内部数据库改版** | 外部 IDE 更新后更改表名或 protobuf 结构导致索引崩溃 | 两个 IDE 解析器均采用独立隔离的防御性 Schema 探测 + try/catch 降级，单源失败仅在体检页提示降级状态，绝不影响 4 大 CLI 索引 |
| **大仓库 `git write-tree` 与非 Git 办公目录快照性能** | 含 `node_modules` 或数 GB 媒体文件的目录快照耗时/占磁盘 | Git 快照尊重 `.gitignore` 且设置超时/文件数上限保护；非 Git 办公目录快照默认跳过常见大目录与单文件 `>10 MiB` 二进制文件并按线程滚动清理 |
| **便携版 `node.exe` 打入 Windows 安装包体积** | 安装包体积增大 ~30–40 MB | 开发期使用系统 Node 零打包等待；仅正式 release 构建可选嵌入便携 `node.exe`（并可同步提供轻量「复用系统 Node」安装包变体） |
| **Wave 1/2 既有 E2E 与新前端契约冲突** | M1 下线旧 UI 会导致旧 `browser-smoke.mjs` 失败 | M0 完整保护 Daemon 层 Wave 1（276 条）与 Wave 2 后端 E2E 不动；M1 同步将 `browser-smoke.mjs` 与 `packages/web` 单测切换至 v4 Studio 契约 |
