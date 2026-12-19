# Agent-Delegate v4 产品与技术架构总方案（V4-MASTER-PLAN）

> **文档状态**：v4 正式权威设计蓝图（完全替代旧版外部 Google Doc）。  
> **唯一视觉、字体、导航层级与交互标准**：[V6-DESIGN-SYSTEM.md](../2026-experience-redesign/V6-DESIGN-SYSTEM.md) 与主原型 v6 `docs/design/2026-experience-redesign/prototype/`（旧版 `prototype/DESIGN.md` 已删除）。  
> **架构决策记录**：[ADR 0007](../adr/0007-v4-windows-desktop-unified-workbench.md)（严格保持 [ADR 0001](../adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md)–[ADR 0006](../adr/0006-zero-native-workbench-and-runtime-refinements.md) 历史原文不变）。  
> **分阶段实施路线图**：[V4-ROADMAP.md](./V4-ROADMAP.md)。

---

## 1. 产品定位、设计哲学与权威原则

**Agent-Delegate v4** 是一款 **100% Local-First 的 Windows 原生桌面端多智能体协同工作台**，服务 **研发工程师（80%）** 与 **技术产品/运营/合规等知识工作者（20%）**，直接复用本机已有订阅与 CLI 登录态（BYOS/BYOK，零平台算力中转抽成、零云端上传）。

### 1.1 五大核心设计铁律
1. **原生 Windows 桌面端一等交付**：通过 **Tauri 2（`packages/desktop`）** 承载 React 19 UI 并托管本地 Node.js 守护进程（`packages/daemon`），提供原生目录选择框、系统托盘常驻、IPC 静默鉴权（无浏览器 `#token=` / `TokenGate` 登录阻力）及原生 Windows ClearType 排印质感。
2. **Codex-Calm Architectural Studio 极简视觉**：严格遵守 [V6-DESIGN-SYSTEM.md](../2026-experience-redesign/V6-DESIGN-SYSTEM.md) 与 [CODEX-CHAT-UI-REDESIGN-SPEC.md](./CODEX-CHAT-UI-REDESIGN-SPEC.md) —— 亮色 `#FFFFFF / #F9F9F9`、暗色 `#0D0D0D / #141414`（禁用纯黑 `#000000`），品牌强调色 Architectural Cobalt（`#2563EB / #3B82F6`）与 Codex 文件链接蓝（`#0969DA / #58A6FF`），右对齐中性浅灰用户气泡（`#F4F4F5 / #212121`），`880px` 统一对话版心（无 `68ch` 二次限宽），`17px / 15px / 14px / 13px` 舒朗字阶（禁用 `<13px` 界面字与全局 `-webkit-font-smoothing: antialiased`），全站 `lucide-react` 14px 单色线性图标、零 Emoji、零渐变、零嵌套卡片。
3. **两层使用频率导航（Two-Tier IA）**：
   - **主工作区侧栏（`260px`）**：顶部仅保留 `新建对话` + `外部会话库`；中部为可选 `置顶` + 多工作空间扁平对话树（无冗余子标题与右缘模式徽标，仅在活跃委派对话下缩进展示子角色实时状态节点）；底部 `44px` 极简单行底栏（左 `⚙ 设置`，右单个实时运行/就绪状态指示器）。
   - **全屏设置模式（Full-Stage Settings）**：点击 `⚙ 设置` 或从输入框胶囊深链进入，左栏切换为设置目录（`← 返回工作区` / `Esc` 瞬时返回并保留全部草稿与行批注锚点），分两组承载低频治理能力：`工作流与上下文`（`业务场景`、`资产同步中心`）与 `智能体与运行环境`（`角色工坊`、`本地引擎体检`）。
4. **自动办公去 Git 化（Automatic Office De-Git-ification）**：当导入的本地目录无 `.git`（`kind: "folder"`）时，自动启用原地读写、自动隐藏 `WT` 按钮与分支名，并将审阅术语平滑映射为文档协作语言（`代码 Diff 审阅` → `文档修订对比`，`Last Turn` → `本轮修订`，`Role:` → `协作者:`，`All Plan` → `全部修订`，`Working Tree` → `当前草稿`，`Unified / Split` → `行内修订 / 双栏对照`，`Keep / Revert` → `保留 / 还原`，`Apply to main` → `确认全部修订`）。
5. **诚实数据与去“沙箱”化命名**：严禁任何伪造百分比、虚假延迟或估算节省 Token 数；正式 UI 全面将易引起误解的“沙箱 / 沙箱信任档位”术语净化为直白的「工作树隔离 / 运行态配置叠加 / 权限模式」。

---

## 2. 系统总体架构与 Monorepo 拓扑

```text
agent-delegate/
├── SPEC.md / GLOSSARY.md
├── docs/
│   ├── adr/0001..0007-*.md
│   └── design/{V4-MASTER-PLAN.md, V4-ROADMAP.md, ...}
├── docs/design/2026-experience-redesign/prototype/   # 视觉与交互唯一原型标准（Presence v6，只读参照）
└── packages/
    ├── shared/                    # 纯 ES2023 Zod 领域模型、REST/WS/MCP 契约（仅依赖 zod）
    ├── daemon/                    # 本地 Node >=22.19 守护进程：SQLite WAL+FTS5、SessionOverlay、4 驱动、
    │                              #   双模态调度、Worktree 15 槽位 GC、Diff/Revert、6 工具只读索引、
    │                              #   Asset Hub AST 同步、Delegate MCP Hub、ScenarioAssembler、11 条薄 CLI
    ├── web/                       # React 19 + Zustand 5 + esbuild-wasm + 原生 CSS + lucide-react 纯静态 UI
    └── desktop/                   # Tauri 2 (Rust + WebView2) Windows 原生桌面外壳、托盘、目录弹窗、Daemon 托管
```

### 2.1 Tauri 2 Windows 桌面端与 Daemon 托管协议
- **进程拓扑**：`packages/desktop`（Tauri 2 Rust 主进程）启动时检测并拉起本机 `packages/daemon`（监听 `127.0.0.1:0`），读取 daemon 启动时打印的单行 `DaemonListeningBanner` JSON 与 `<stateDir>/daemon_token`，通过 Tauri IPC `get_daemon_connection` 静默交付给 WebView2 中的 React 应用。
- **双模式 Node 运行时**：
  - **开发期（`pnpm desktop:dev`）**：直接调用本机 `node`（`>=22.19`）运行 `packages/daemon/dist/cli/main.js daemon serve --port 0`；
  - **Windows 正式发行版（`pnpm desktop:build`）**：支持随 NSIS/MSI 安装包内置便携版 `node.exe`、预编译 `daemon/dist` 与 `web/dist/client`，终端用户无需预先配置 Node 环境即可双击启动。
- **系统托盘与生命周期**：关闭桌面窗口默认最小化至 Windows 系统托盘（后台运行中的 Agent 与任务树不中断）；从托盘执行「退出」时先调用 `/api/daemon/shutdown` 触发全量进程树回收（Windows 使用 `taskkill /PID <pid> /T /F`），超时兜底强杀。
- **Tauri 原生 IPC 命令**：
  - `get_daemon_connection() -> { baseUrl, wsUrl, token }`
  - `pick_local_folder() -> string | null`（调用 Windows 原生目录选择器）
  - `open_external_editor(editor: 'agy' | 'cursor' | 'code', targetPath: string) -> void`（严格白名单防命令注入）
  - `tray_quit_app() -> void`
- **安全边界**：虽然桌面端免除人工输入 Token，底层仍完整保留 `127.0.0.1` loopback 绑定、`Host`/`Origin` 校验（放行 Tauri WebView2 源 `http://tauri.localhost` / `https://tauri.localhost`）及 `Authorization: Bearer <daemon_token>` + WS 首帧鉴权，阻断本机第三方恶意网页跨站访问。

### 2.2 零原生依赖红线与第三方包策略
- **Node 侧红线**：`pnpm-workspace.yaml` 永久锁定 `onlyBuiltDependencies: []`、`allowBuilds: {}`、`dangerouslyAllowAllBuilds: false`，全仓库 `node_modules` 下 `*.node` 与 `binding.gyp` 数量恒为 **0**（Rust 编译仅存在于 `packages/desktop/src-tauri/`）。
- **后端依赖增量**：`packages/daemon` 仅新增 2 个纯 JS 包 —— **`jsonc-parser`**（无损保留注释编辑 JSON/JSONC）与 **`@decimalturn/toml-patch`**（无损保留注释编辑 TOML）。Codex `.jsonl.zst` 解压直用 Node 内置 `node:zlib`（`zstdDecompress` / `createZstdDecompress`），中英文全文检索直用 `node:sqlite` 内置 `FTS5` + `trigram` 分词器。
- **前端依赖瘦身**：保留 `React 19` + `Zustand 5` + `esbuild-wasm` + 原生 CSS + `lucide-react`（统一 `size={14}` / `strokeWidth={1.5}`）；**移除 `@xyflow/react` 与 `@git-diff-view/react`**，以自研轻量 Diff 审阅组件 100% 还原原型交互与 CSS Token。

---

## 3. 兼容边界、存储模型与 SQLite `0003` 演进

### 3.1 原地向后兼容原则
- **协议命名空间**：所有新增 REST 与 WebSocket 接口统一沿用 `/api/*` 与 `/ws`（不设 `/api/v1/*` 双轨），确保 276 条 Wave 1 E2E、Wave 2 E2E 与 11 条薄 CLI 命令持续通过。
- **单根状态目录**：沿用 `AGENT_DELEGATE_STATE_DIR`（默认 `~/.local/state/agent-delegate-v2`）：
  ```text
  <stateDir>/
  ├── state.sqlite               # WAL + foreign_keys=ON + FTS5 trigram
  ├── daemon_token / daemon.json # 0600 私有凭据与运行元数据
  ├── sessions/<session-id>/     # SessionOverlay 每会话隔离配置叠加目录（原 sandboxes/ 平滑演进）
  ├── worktrees/                 # Detached HEAD 双层工作树（integration/ + subtasks/）
  ├── folder-snapshots/          # 非 Git 办公目录的本轮内容快照（零污染业务目录）
  ├── library/                   # Asset Hub 本地单一真源
  │   ├── skills/<name>/SKILL.md # 中心化技能库（平滑兼容原 skills/）
  │   ├── mcp/                   # MCP 注册表与辅助元信息
  │   ├── memory/                # 场景与共享记忆 Markdown 块
  │   └── backups/               # 滚动保留 30 份外部配置文件备份快照
  ├── memories/{workspaces,agents}/ # 工作空间记忆与角色明文备忘卡
  └── logs/<run-id>/             # 不可变 agent.jsonl 与 stderr.log
  ```

### 3.2 SQLite 增量迁移 `0003_v4_unified_workbench`
在 [migrations.ts](../../packages/daemon/src/db/migrations.ts) 现有 `0001_initial_v01_schema`（14 表）与 `0002_execution_plan_pr_fields` 基础上增量追加 `version = 3`：
- **扩展既有表（复用已有列，零重复定义）**：
  - `workspaces`：新增 `kind`（`'git' | 'folder' | 'virtual'`，迁移时 `repo_path IS NULL` 自动回填 `'virtual'`）、`worktree_include_json`；
  - `roster_agents`：复用已有 `model`、`skill_ids_json`、`mcp_refs_json`，新增 `monogram`、`domain`（`'engineering' | 'office'`）、`can_delegate`、`reasoning_effort`（迁移时自动将 `preset_main_planner` 回填 `can_delegate = 1, monogram = 'MP'`）；
  - `channels`：保留 `type IN ('planner', 'group')` 数据库兼容约束（前端/领域视图分别映射为 `thread` / `rfc`），新增 `pinned`、`active_scenario_id`、`isolation_mode`（`'worktree' | 'local'`）、`rfc_rule`（`'debate' | 'audit' | 'roundtable'`）、`default_role_id`、`session_model_override`、`session_effort_override`、`auto_approve_plans`；
  - `channel_members`：新增 `stance_role`（RFC 席位立场）；
  - `process_runs`：新增 `context_receipt_json`。
- **新增 8 张核心表与 1 张 FTS5 虚表**：
  - `turn_fs_snapshots`（每轮运行前 Git `write-tree` OID 或非 Git 目录快照路径）
  - `worktree_snapshots`（15 槽位 LRU 托管工作树与 `refs/delegate/snapshots/<id>` 归档索引）
  - `diff_review_marks`（文件级 / Hunk 级非阻塞 `kept` / `reverted` 审阅记录与撤销快照载荷）
  - `native_sessions_index` + `native_sessions_fts USING fts5(session_pk UNINDEXED, title, cwd, transcript_excerpt, tokenize='trigram')`
  - `assets_mcp_servers`、`assets_memory_blocks`、`asset_sync_ledger`、`asset_sync_settings`
  - `scenario_profiles`

---

## 4. `SessionOverlay`、模型探测、双模态路由与盘中控制

### 4.1 去“沙箱”化：`SessionOverlay` 零污染配置叠加层
彻底拆解旧版 `packages/daemon/src/sandbox/`：
- **保留并重命名为 `SessionOverlay`（`packages/daemon/src/overlay/`）**：单次会话在 `<stateDir>/sessions/<session-id>/` 内独立生成叠加配置，**绝不向用户 Git 仓库或非 Git 办公目录写入临时规则或技能软链**：
  - `claude-code`：构建每会话隔离的 `CLAUDE_CONFIG_DIR` 叠加目录（软链/硬链用户 `.credentials.json` 与 `settings.json` + 挂载当前角色/场景 `skills/`），配合 `--append-system-prompt-file` 与 `--mcp-config --strict-mcp-config`；
  - `codex`：构建隔离 `CODEX_HOME`（软链 `auth.json` + `@decimalturn/toml-patch` 生成 `config.toml` + `AGENTS.override.md` + `skills/` Junction/Symlink）；
  - `opencode`：构建隔离 `OPENCODE_CONFIG_DIR`（`jsonc-parser` 生成运行时 `opencode.jsonc` + `instructions[]` + `skills/` 软链）；
  - `pi`：构建隔离 `PI_CODING_AGENT_DIR`（软链 `auth.json`/`models.json` + `mcp.json` + `skills/` 软链 + `--append-system-prompt`）。
- **移除自研 `trust-guard.ts` 权限网关**：取消 Daemon 内手写的 POSIX `/` 路径校验与 Shell 词法/AST 风险拦截器。角色支持三档权限模式：
  - `sandbox_smart`（默认，UI 称「智能工作树模式」）：工作树/快照保护下自动执行文件读写与测试命令，不弹冗余拦截框；
  - `strict`（严格审批）：开启各 CLI 原生审批模式并将 Claude/Codex/OpenCode 原生审批事件直接透传至对话流审批卡（`单次放行 / 本轮信任 / 拒绝`）；
  - `full_trust`（全自动直通）：免审批执行。
- **保留轻量事后 `allow_paths` 防撞校验**：仅在 Tier-2 多角色并行 Worktree 委派子任务合流进集成树前执行一次 `git diff --name-only` 边界检查，单兵直连零拦截。

### 4.2 本地引擎体检与 `ModelProbeService`
在 `DoctorService` 基础上新增 `ModelProbeService`（`GET /api/drivers/models?refresh=0|1`）：
- **4 大双向执行驱动**：
  - `claude-code`：解析 `~/.claude/settings.json`、仓库 `.claude/settings(.local).json`、环境变量及版本支持能力，输出可用模型与 `effort` 档位；
  - `codex`：解析 `~/.codex/config.toml` 与 `~/.codex/*.config.toml`，复用既有 `codex-quota-client.ts` 读取实时配额窗口与 `reasoning_effort`；
  - `opencode`：兼容 `provider` / `providers` 解析 `opencode.json(c)` + `auth.json` + 带超时 `opencode models`，并探测本机 Ollama (`127.0.0.1:11434`) 与 LM Studio (`127.0.0.1:1234`) 模型及 `#variant`；
  - `pi`：解析 `~/.pi/agent/{models,settings,auth}.json` 与 `pi --list-models`，提取思考档位并保留手动输入模型 ID 兜底。
- **2 类只读集成工具（`executable: false`）**：探测 `Cursor`（`~/.cursor/mcp.json`、`state.vscdb` 路径与索引计数）与 `Google Antigravity`（`~/.gemini/config/mcp_config.json`、`~/.gemini/antigravity/` 路径与 `agy` CLI 可用性），在「设置 → 本地引擎体检」右侧窄列诚实展示，永不伪造不可用指标。

### 4.3 输入框微胶囊、双模态角色调度与三级异构委派
- **统一对话输入框（Unified Composer）**：
  - 顶部按需停靠 **`Scenario × ContextDeliveryReceipt` 状态条**；
  - 左侧微胶囊：`Worktree / Local`（非 Git 办公目录显示 `原地读写` 且菜单提供「开启并发隔离保护（静默 `git init`）」）、`挂载/切换场景`、RFC 专属 `导演指令`；
  - 右侧微胶囊：`Role · Model · Effort` 选择器（分组列出主控委派角色 vs 专项直连角色，支持单会话临时覆盖模型与该 CLI 实际支持的 `reasoning_effort`）+ `发送`（运行中自动切换为 `纠偏 / 排队 / 中止`）；
  - 受 `@container composer` 规则响应自适应，窄宽度自动隐藏冗余模型后缀。
- **按 `can_delegate` 无缝分流**：
  - **专项直连（`can_delegate = 0`）**：跳过规划器与编排 MCP，单进程直接执行修改，零编排延迟；
  - **主控三级委派（`can_delegate = 1`）**：挂载 7 个规划编排 MCP 工具（既有 6 工具 + 新增轻量 **`delegate_subtask`**）：
    - **Tier-0（内联直答）**：纯问答或单文件微调，主控直接完成，**零审批卡**、侧栏不派生子节点；
    - **Tier-1（单专长轻量委派）**：调用 `delegate_subtask` 单点委派 1 名专项角色在隔离 Worktree 内完成，**免大计划审批卡直接执行**，侧栏挂载 1 个缩进子节点；
    - **Tier-2（多角色异构 DAG 委派）**：复杂跨模块任务调用 `propose_plan` 构建 DAG，**保留 Gated Autonomy 开工前计划确认卡**（含 `409 DIRTY_WORKING_TREE` 脏工作区 `clean_head` / `dirty_snapshot` 选择与可选「本会话自动批准」开关）；流内以**单行紧凑委派列表**展示进度，点击子任务行可展开轻量详情抽屉（查看原始 `agent.jsonl`/`stderr`/`verify` 日志、补充提示词续跑或 `reassign` 改派角色）。
- **盘中三控（`Steer / Queue / Abort`）**：
  - `Queue`（`POST /api/channels/:id/queue`）：Daemon 维护每通道排队队列，当前回合结束自动无缝续发，4 引擎 100% 支持；
  - `Steer`（`POST /api/channels/:id/steer`）：扩展 `AgentDriver.steer?()`，`claude-code`/`codex`/`opencode` 走原生控制帧中断/注入，`pi` 及兜底模式自动执行「温和 `abort` 保留现场与会话 ID → 立即携带纠偏提示 `resume`」；
  - `Abort`（`POST /api/channels/:id/abort`）：优雅中止并彻底回收子进程树（Windows 下走 `taskkill /PID <pid> /T /F`）。

### 4.4 开箱预置阵容与极简首次启动
- 移除旧版三步阻塞式 `OnboardingGuide`。首次打开桌面端且无工作空间时，直接进入平静 Studio 空态，中央提供一键 **「导入本地项目或文档目录」**（触发 Tauri 原生选目录窗），左下角安静显示本机引擎状态（如 `4 引擎就绪`）。
- 幂等预置 **7 个常驻角色**（研发：`MP` Main Planner [主控]、`AR` Architect、`BE` Backend Executor、`FE` Frontend Executor、`SR` Security Reviewer；办公：`PM` Product Strategist [主控]、`DA` Data & Compliance）及 2–3 套开箱业务场景模板，老库升级时绝不覆盖用户已自定义修改过的角色。

---

## 5. 工作空间、Detached HEAD 15 槽位工作树与四作用域实时审阅

### 5.1 零配置目录导入与双模式工作空间
- 取消旧版多字段建仓弹窗，导入收敛为选定单一本地目录：后台自动探测 `.git`、当前分支、`AGENTS.md` / `CLAUDE.md` 与 `.worktreeinclude`；
  - 含 `.git` → `kind: 'git'`，默认 `Worktree` 隔离；
  - 无 `.git` → `kind: 'folder'`，自动启用原地读写与办公去 Git 化双词表（仅当用户显式点击「开启并发隔离保护」调用 `POST /api/workspaces/:id/git-init` 时才初始化 `.git`）。

### 5.2 Detached HEAD 双层 Worktree 与 15 槽位 LRU 快照回收
- **Detached HEAD 创建**：集成工作树与子任务工作树统一采用 `git worktree add --detach` 创建，彻底杜绝同一分支在多处检出的 Git 锁冲突，也不在用户主仓库制造临时分支噪音。
- **`.worktreeinclude` 安全同步**：建树后解析仓库 `.worktreeinclude` 规则，安全拷贝匹配的非追踪本地配置（如 `.env`、`.env.local`，拒绝路径穿越并设置单文件/总量上限）。
- **15 槽位滚动保留与快照还原**：已完成的工作树按 `last_used_at` LRU 保留最近 **15 个槽位**（运行中或所属对话已 `pinned` 的工作树受保护不淘汰）；超限淘汰工作树目录前，先用 `git write-tree` + `git commit-tree` 写入轻量快照引用 `refs/delegate/snapshots/<snapshot_id>`，用户可从顶栏 `N/15 WT` 弹窗随时一键「还原现场」。
- **按需 PR 分支**：仅当用户通过 `Apply to main ▾` → **`Create PR`** 推送远端时，才从集成树临时创建命名分支（如 `delegate/<plan-id>`）并调用 `gh pr create`。

### 5.3 四作用域实时文件 Diff / 文档修订对比面板
右侧面板支持拖拽调宽（`340px–680px`）、`Ctrl+\` 折展及智能自动折展（空白新对话与纯讨论 RFC 室默认收起，产生任何文件改动自动展开；`<=1023px` 半屏分栏自动切入顶栏 `对话 | 审阅` 切换器）。

| 审阅作用域 | 研发词表 / 办公词表 | 基线与计算方式 |
| :--- | :--- | :--- |
| `last_turn` | `Last Turn` / `本轮修订` | 对比本轮运行前捕获的 `turn_fs_snapshots`（Git 经临时 `GIT_INDEX_FILE` 执行 `git add -A && git write-tree`，不触碰真实暂存区；非 Git 目录对比 `<stateDir>/folder-snapshots/`），确保后续轮次局部微调仅展示净增量 |
| `role:<CODE>` | `Role: BE` / `协作者: PM` | 对比指定子角色工作树或该角色本轮修订基线，精准归因单角色产出 |
| `all_plan` | `All Plan` / `全部修订` | 集成工作树对比起始基准（含 `dirty_snapshot_commit` 净增量保护）或全部协同文档修订汇总 |
| `working_tree` | `Working Tree` / `当前草稿` | 当前工作区/本地目录实时未提交、暂存与未追踪全部改动 |

- **精确操作语义**：
  - **行悬浮 `+` 批注**：悬停任意行号呼出行内批注框，确认后自动向底部输入框插入 `[basename:L#]` 结构化锚点胶囊用于定点返工；
  - **`Keep`（保留）**：纯非阻塞审阅通过标记（持久化于 `diff_review_marks`），绝不触发提交弹窗；
  - **`Revert`（还原）**：真实回退磁盘内容（文件级恢复基线/删除新增文件；Hunk 级经反向补丁精准回退），回退前自动将原内容写入 `undo_payload_json` 支持一键撤销恢复；
  - **`Apply to main ▾` / `确认全部修订`**：Worktree 模式执行真合入主分支（下拉菜单内置 `merge_commit` / `squash` / `ff_only` 策略与 **`Create PR`**）；`Local` 与非 Git 办公模式下确认并推进本轮归档基线（Git Local 下拉菜单支持可选一键 commit）；
  - **`打开` 按钮**：经 Tauri IPC 白名单唤起本地 `Antigravity IDE (agy)`、`Cursor (cursor)` 或 `VS Code (code)`。

---

## 6. RFC 方案评审室（`rfc`）闭环

- 由既有 `group` 通道演进，支持 **红蓝对抗（`debate`）**、**边界挑刺（`audit`）**、**自由研讨（`roundtable`，兼容原扮演/圆桌）** 三种议事规则；保持**严格只读探查、严禁写入文件**红线。
- 复用既有 L0/L1/L2 三级路由、`DeltaEnvelope` 增量信封、`director` 场外导演指令与 `max_auto_turns` 轮数安全阀；新增席位立场（`stance_role`，如 `蓝军立项主笔` / `红军反方质询` / `风险边界审计`）与质询引用锚点（`rebuttalTarget`）。
- 点击「收敛并锁定决议」（`POST /api/channels/:id/rfc-synthesize`）产出结构化 **`CONSENSUS LOCKED`** 决议卡（底层持久化于既有 `requirement_cards` 表），点击「转交主控启动执行」（`POST /api/plans/from-rfc`）自动创建新普通对话、继承当前 `active_scenario_id` 并保留双向溯源链接。

---

## 7. 六类本地 Agent 外部会话只读索引与双模态续接

### 7.1 严格只读与两阶段 FTS5 管线
- **绝对只读保护**：对所有外部 SQLite 库强制使用 `new DatabaseSync(filePath, { readOnly: true })`，绝不修改、移动、清理任何外部工具数据，彻底规避 WAL 锁冲突。
- **两阶段索引**：冷启动仅快速读取文件首尾 16 KiB 元数据（`native_session_id`、真实首行 `cwd` 经 `fs.realpath` 归一化、分支、`turn_count` 与结束状态 `completed | interrupted | error_cascade | abandoned`）；随后由后台低优先级队列复用 `byte-offset-streamer.ts` 按字节水位线增量写入 `native_sessions_fts`（`tokenize='trigram'` 支持毫秒级中英文子串搜索）。
- **Windows 路径默认策略**：默认仅扫描 Windows 原生宿主路径（`%USERPROFILE%`、`%LOCALAPPDATA%`、`%APPDATA%`），并在设置中提供「额外扫描根目录」供用户手动添加 WSL2 UNC 路径（如 `\\wsl$\Ubuntu\home\...`），**绝不在启动时自动唤醒休眠的 WSL2 发行版**。

### 7.2 分层解析与双模态续接
| 工具类型 | 解析精度与边界陷阱处理 | 续接模态 |
| :--- | :--- | :--- |
| **`claude-code`** | 高保真 JSONL 对话树（`uuid`/`parentUuid`/`logicalParentUuid` 分片合并，过滤元数据行，支持多分支切换） | **模态 A 安全分叉**（`claude --resume <id> --fork-session` + 跨 Worktree 自动迁移会话文件） + **模态 B 简报接力** |
| **`codex`** | 高保真 JSONL + Node 内置 `node:zlib` 流式透明解压 `.jsonl.zst` + 与 `state_5.sqlite` 并集对账 + 跳过 ZDR 加密推理块 | **模态 A 安全分叉**（`codex fork <id> -C <dir>`） + **模态 B 简报接力** |
| **`opencode`** | 高保真 `opencode.db` 只读查询，`PRAGMA table_info` 动态适配列变化，显式过滤 `type='compaction'` 合成压缩行 | **模态 A 安全分叉**（`opencode run --session <id> --fork`） + **模态 B 简报接力** |
| **`pi`** | 高保真 JSONL 会话树 v3，沿 `parentId` 逆向还原多分支探索路径 | **模态 A 安全分叉**（克隆新树写入 `parentSession` 与新 `cwd`） + **模态 B 简报接力** |
| **`cursor`** | 防御性 Schema 探测解析 `state.vscdb`（`cursorDiskKV`）、`agent-transcripts/*.jsonl` 与 CLI `store.db`（单源降级不拖垮其他源） | **Cursor IDE 会话严格禁止 CLI `--resume`**，界面置灰并给出明确说明，**仅走模态 B 结构化简报接力** |
| **`antigravity`** | 防御性 Schema 探测解析 `conversation_summaries.db`、`conversations/*.db` 与 `brain/` 产物 | **模态 B 简报接力**（仅当本机探测到 `agy` 二进制时启用模态 A `agy --conversation <id>`） |

- **模态 B（`BriefingExtractor`）**：确定性抽取 **2–4 KiB** 结构化交接简报（原任务目标、已读/已改文件清单、关键结论、精确中断原因、`git status --short` 实况核验提示），避免把几十 MB 噪音日志灌入新模型上下文，并允许用户指定目标角色与附加业务场景一键启动新对话。

---

## 8. 资产同步中心（Asset Hub）、Delegate MCP Hub 与业务场景动态装配

### 8.1 本地单一真源与无损双向同步（`<stateDir>/library/`）
1. **10×6 技能分发矩阵（Skills）**：
   - 中央库保存标准 `SKILL.md` 与附属文件；按用户为各工具设定的「默认接收新资产开关」或显式勾选，通过 NTFS Junction / POSIX Symlink 或双向 Copy 投射至 Claude / Codex / OpenCode / Pi / Cursor / Antigravity；
   - 向非 Claude 工具投射时自动清洗 Claude 专有 frontmatter 字段（如 `allowed-tools`、`hooks`）。
2. **MCP 多方言无损 AST 写回**：
   - 仅存储环境变量名（`env_keys` / `bearer_token_env_var`），**零明文密钥落盘**；
   - Codex `~/.codex/config.toml` 使用 **`@decimalturn/toml-patch`** 写入 `[mcp_servers.<id>]`（完整保留注释与段落顺序）；OpenCode `opencode.jsonc` 使用 **`jsonc-parser`** `modify/applyEdits` 写入 `mcp.servers.<id>`（原样保留 JSONC 注释）；Claude / Cursor / Pi 写入标准 `mcpServers`；
   - **显式同步与 30 份备份铁律**：绝不静默覆盖用户外部配置；每次写回前必落盘备份至 `<stateDir>/library/backups/`（滚动保留 30 份支持一键回滚）；撤回同步时严格按 `asset_sync_ledger` 仅擦除受管键或受管注释块（`<!-- agent-delegate:begin id="..." --> ... <!-- agent-delegate:end -->`）。
3. **记忆与规则护栏（Memory & Rules）**：
   - 实时按真实落盘字节/行数展示护栏：Codex 32 KiB 上限、Claude 单文件 200 行建议、Cursor `.mdc ↔ .md` 镜像状态；
   - 检测到仓库同时存在 `CLAUDE.md` 与 `AGENTS.md` 时，自动在受管区块首行注入 `@AGENTS.md` 防止 Claude Code 静默屏蔽共享规范；
   - 通过对比 `asset_sync_ledger.last_synced_sha256` 识别外部编辑：单侧外部修改支持一键「反向吸纳回中央库」，双侧修改冲突弹窗提供并排对比可视化合并。

### 8.2 Delegate MCP Hub 单例进程池（`/api/mcp/hub`）
- 复用 Daemon 已有 `@modelcontextprotocol/sdk` 与单端口服务器挂载 `/api/mcp/hub`：
  - **`stateless` MCP 服务**：全局维护唯一常驻子进程单例，多智能体并发复用，空闲满 **10 分钟**自动 SIGTERM 回收；
  - **`session_scoped` MCP 服务**（如 `chrome-devtools`）：按 `worktreeId` / `sessionId` 隔离独立子进程防页面状态串扰，任务退出立即由进程树监管器回收；
  - **场景白名单与按需工具发现**：请求头强制校验会话短期令牌 `X-Delegate-Run-Token`，严格按当前激活 `ScenarioProfile.mcpMounts[].enabledTools` 执行服务端拦截；提供可开关的按需元工具模式（仅暴露 `search_mcp_tools` + `invoke_mcp_tool`，降低初始上下文工具 Schema 税）。

### 8.3 业务场景（Scenario Profiles）与诚实 `ContextDeliveryReceipt`
- 每个 `ScenarioProfile` 仅作为运行时叠加层注入 `SessionOverlay`，不污染全局配置，包含三组配置：
  1. `memoryBlockIds`（场景追加记忆）；
  2. `mcpMounts`（按需挂载 MCP 及 `enabledTools` 白名单）；
  3. `roleSkillGrants`（按指定角色或 `ALL` 动态热挂载技能，支持验证有效后一键 **`promote-skill`** 固化进 `roster_agents.skill_ids_json`）。
- **诚实回执验证机制（`ContextDeliveryReceipt`）**：
  - **场景记忆（Memory）**：随提示词直接注入，诚实标注为 **`Injected`** 并展示真实字节数（如 `2.4 KiB`）；
  - **技能（Skill）**：初始标注 **`Mounted`**，仅当驱动实时事件流实际观测到模型读取该 `SKILL.md` 或触发对应 Skill 调用时，经 WebSocket `context.receipt_updated` 实时翻转为 **`Verified`**；
  - **MCP 服务**：初始标注 **`Mounted`**，仅当事件流或 Delegate MCP Hub 观测到该服务下的工具调用时，翻转为 **`Verified`**。

---

## 9. 质量红线与双平台验收体系

1. **零原生二进制门禁**：Node `node_modules` 内 `*.node` 与 `binding.gyp` 恒为 0；`packages/shared` 保持纯 ES2023、零 `node:*`/DOM、零 TS `enum`。
2. **双平台 CI 矩阵（`.github/workflows/ci.yml`）**：
   - `ubuntu-24.04`：`pnpm -r build/typecheck/test` + Wave 1 E2E（276 条）+ Wave 2 E2E + v4 Playwright 冒烟（验证 `1440×900` 宽屏与 `900×800` 半屏分栏零水平溢出、明暗模式与办公词表切换）+ `real-cli-smoke.mjs --self-test`；
   - `windows-latest`：`pnpm -r build/typecheck/test`（验证 NTFS Junction、Windows 路径、`taskkill /T /F` 进程树回收）+ `cargo check --manifest-path packages/desktop/src-tauri/Cargo.toml`。
3. **本机 Windows 真实闭环验证**：在本机 Windows 11 宿主机验证 Tauri 2 桌面端启动、四大已装 CLI（`claude`、`codex`、`opencode`、`pi`）直连与委派、四作用域 Diff/Revert、外部会话索引与资产 AST 同步。
