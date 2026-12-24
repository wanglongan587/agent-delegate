# Agent Delegate 架构入口与 v0.1 / v2 历史规格归档

> **[Historical Archive — v0.1 / v2]** 桌面工作台架构演进见 [ADR 0007](./docs/adr/0007-v4-windows-desktop-unified-workbench.md)，前端视觉与交互标准见 [Presence v6 设计系统](./docs/design/2026-experience-redesign/V6-DESIGN-SYSTEM.md)。
>
> 相关领域术语见 [GLOSSARY.md](./GLOSSARY.md)，关键架构决策记录见 [docs/adr/](./docs/adr/)。

## Authoritative References

- **Architecture Decision Redlines**: [docs/adr/0007-v4-windows-desktop-unified-workbench.md](./docs/adr/0007-v4-windows-desktop-unified-workbench.md) (alongside read-only historical `docs/adr/0001-*.md`–`0006-*.md`)
- **Visual & Interaction Standard (Presence v6)**: [docs/design/2026-experience-redesign/V6-DESIGN-SYSTEM.md](./docs/design/2026-experience-redesign/V6-DESIGN-SYSTEM.md) · [V6-FEATURE-MAPPING.md](./docs/design/2026-experience-redesign/V6-FEATURE-MAPPING.md)（当前主原型 v6：`docs/design/2026-experience-redesign/prototype/`）
- **Mobile Minimal Surface Security Review**: [docs/design/2026-experience-redesign/M5-MOBILE-SECURITY-REVIEW.md](./docs/design/2026-experience-redesign/M5-MOBILE-SECURITY-REVIEW.md)

---

> **[Historical Archive — v0.1 / v2]** 以下章节为 v0.1/v2 早期产品蓝图与系统架构归档，保留以供向后兼容契约溯源（`/api/*`、`/ws`、`11` 条薄 CLI 与 Wave 1/2 兼容基线）；桌面端（Tauri 2）、运行态叠加（`SessionOverlay`）、双模态委派路由、15 槽位 Worktree GC、四作用域 Diff、6 类外部会话只读索引、资产同步中心、Delegate MCP Hub 与 Presence v6 交互体验均以上述权威文档与当前实现为准。

---

## 1. 产品定位与核心原则

### 1.1 产品愿景
将 `agent-delegate` 从单层命令行派发脚本升级为面向开发者与高阶 AI 玩家的 **Local-First 本地多智能体协同工作台**：接管用户本机已安装的异构智能体 CLI（`Claude Code`、`Codex`、`OpenCode`、`Pi` 等），为其自由配置模型、技能包（`SKILL.md`）、MCP 与角色人设，打通**「多角色群聊碰撞 / 角色扮演 → 一键提炼结构化需求卡 → 强模型规划者自动拆解、双层 Worktree 并行执行与总 Diff 验收合入」**的完整生产力闭环。

### 1.2 核心设计原则
1. **100% Local-First 与复用自有订阅（BYOS/BYOK）**：直接复用本机各 CLI 已有的登录态与包月订阅额度（如 Claude Max、ChatGPT Plus/Pro、本地已配 API Key），零平台算力中转抽成，无需强制为编排层额外购买独立云端 API Key。
2. **讨论发散与工程执行严格分流**：多角色群聊专注思维碰撞、方案挑刺与沉浸式角色扮演（仅开放只读探查，严禁改文件）；代码变更统一收口至规划频道的双层隔离沙箱闭环。
3. **两段式受控自治（Gated Autonomy）**：开工前由人确认计划，完工后由人审核总 Diff 合入主分支；中间的并发派工、路径校验、测试验收与打回返工由规划者与守护进程全自动闭环，同时支持盘中随时插话纠偏。
4. **业务仓库零污染**：一切角色提示词、技能挂载与受控 MCP 均通过外部私有沙箱注入，绝不向用户仓库写入临时未跟踪配置文件。
5. **原仓库平滑演进**：保留已有 `v1.0.0` Git 标签归档旧版脚本快照，在当前仓库直接重构为模块化 Monorepo，并保留 CLI 作为连接后台守护进程的薄客户端入口之一（见 [ADR 0001](./docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md)）。

---

## 2. 运行形态与主界面信息架构

### 2.1 双栖运行拓扑
- **常驻后台守护进程（Daemon）**：直接运行在智能体 CLI 与 Git 所在的原生环境（Linux / macOS / WSL2 内），窗口关闭后后台执行与群聊轮次不中断。
- **前端交互载体**：
  - **v0.1**：由 Daemon 单端口直接托管的本地现代 Web UI（SPA），支持宿主机浏览器直接访问；
  - **v0.2**：零重写封装进 **Tauri 独立桌面窗口**，并在 Windows 端提供双击自动唤醒桥接 WSL2 Daemon 及 Windows ↔ WSL2 路径自动互转的无感体验。

### 2.2 三栏式协同工作台布局

```text
+-----------------------+----------------------------------------+------------------------------+
| 左栏：空间与资产导航   | 中栏：统一结构化对话流                  | 右栏：可折叠动态工作台        |
|-----------------------|----------------------------------------|------------------------------|
| [切换工作空间]        | [频道标题 / 房间调性切换 / 转交执行按钮] | [Tab 1: 执行计划 DAG 看板]    |
|  ├─ Git 项目空间      |                                        |  - 节点依赖图与实时状态       |
|  └─ 自由讨论空间      |  👤 用户发言 / @点名 / 🎬 导演指令      |  - 单节点暂停/纠偏/重派入口   |
|                       |                                        |                              |
| [规划频道]            |  🤖 角色气泡（带 CLI/模型徽章）         | [Tab 2: 实时执行流 / 轨迹]    |
|  └─ # 主规划室        |     ├─ 💭 思考折叠块                   |  - 标准工具调用时间线         |
|                       |     ├─ 📂 已查阅文件胶囊               |  - 原始 agent.jsonl 日志流    |
| [多角色群聊房间]      |     ├─ 📋 执行计划确认卡（可批准/调整） |                              |
|  ├─ # 架构红蓝评审    |     └─ 🛡️ 越界/高危权限审批卡          | [Tab 3: 总 Diff 验收面板]     |
|  └─ # 用户访谈扮演    |                                        |  - 集成分支汇总 Diff 视图     |
|                       |  [轮数安全阀暂停条：继续N轮｜总结转交]  |  - 切换按子任务筛选改动       |
|-----------------------|----------------------------------------|  - [一键合入主分支 / 创建 PR] |
| [全局角色花名册]      | [输入框：支持 @角色、/技能、🎬 导演模式]|                              |
| [技能库 & 环境体检]   |                                        | (纯群聊/扮演时右栏可一键收起) |
| [状态栏：并发 & 额度] |                                        |                              |
+-----------------------+----------------------------------------+------------------------------+
```

---

## 3. 核心业务功能规格

### 3.1 可视化环境体检（Doctor）与预置开箱生态
- **自动探测**：启动时扫描本机环境中的 `git`、`claude`、`codex`、`opencode`、`pi` 可执行文件路径、版本、登录凭据状态及可用模型列表。
- **开箱预置阵容**：首次启动根据已点亮的本地 CLI 自动绑定生成一套**默认工程核心班底**（主规划师、后端执行者、前端执行者、代码审查官、测试专家，内置 `grilling`、`tdd`、`code-review` 等核心技能）及**三套经典群组模板**（技术方案评审群、红蓝对抗挑刺群、自由圆桌/角色扮演室），实现 1 分钟内开箱即聊。

### 3.2 常驻角色花名册与跨 CLI 技能资产中心
- **常驻角色（Roster Agent）配置项**：唯一标识、显示名称与头像、绑定适配器（`claude-code` / `codex` / `opencode` / `pi`）、指定模型标识、是否可担任规划者/可委派（`canDelegate`，默认 `true`）、角色人设与职责边界提示词、勾选挂载的 `SKILL.md` 技能列表、MCP 服务引用、默认信任档位。
  - **规划者绑定守卫**：`canDelegate=true` 的角色只能绑定经实时 `DoctorReport` 探测支持 Planner MCP（`mcpStreamableHttp || mcpStdio`）的适配器（`claude-code`、`codex`、`opencode`，以及支持内置 `builtin:mcp` 且通过 RPC 自检的 `@earendil-works/pi-coding-agent`）；无 MCP 传输的旧版 `pi` 仅可绑定为 `canDelegate=false` 的专项角色。用户创建或改绑违反此约束时返回 `400 UNSUPPORTED_PLANNER_ADAPTER`（`details` 含 `rosterAgentId`、`adapterId`、`canDelegate`）；内置预置角色初始化/重绑定时可在无兼容引擎的机器上诚实降级绑定。
- **按需临时角色（Ephemeral Agent）**：支持规划者在编排计划时针对特殊一次性任务临时定义角色设定与模型，生命周期随所属执行计划结束而销毁。
- **统一技能库（`SKILL.md`）**：中心化存储标准 `SKILL.md`（含附属模板文件），并提供一键扫描导入本机 `~/.claude/skills`、`~/.agents/skills` 等已有技能资产的能力。更换角色底层 CLI 时无需重复配置技能。

### 3.3 多角色群聊与角色扮演室（Group Room）
1. **智能发言调度与轮数安全阀**：
   - 用户明确 `@某角色` 时优先由目标角色响应；
   - 未点名或角色间产生观点交锋时，由后台**三级智能主持路由**根据各成员专长与当前上下文自动挑选下 1~2 位最该接话的角色，支持角色之间连续多轮互动；
   - 触达房间设定的**连续自动发言上限**（默认 5 条，可配置）或主持人判定已达成阶段性共识时自动暂停，界面展示快捷控场栏：「继续讨论 N 轮」「插话引导」「提炼共识并转交规划」。
2. **房间调性（Room Mode）与导演控场**：
   - 每个群聊房间可配置独立的**场景背景 / 剧本设定**，并切换三种预设调性：
     - `consensus`（共识收敛）：推动消除分歧、形成清晰结论；
     - `debate`（红蓝对抗）：强制反方深挖假设漏洞、边界条件与风险，禁止盲目附和；
     - `roleplay`（沉浸扮演）：严格锁定人设口吻与立场，适合模拟用户访谈、圆桌思辨或剧情演绎。
   - 支持发送 **`🎬 导演指令（Director Instruction）`**：作为场外背景事态变更或控场要求注入各角色上下文，各角色据此调整后续表现但绝不将其当成场内对话台词直接回复。
3. **只读探查边界**：在绑定了本地仓库的工作空间内，群聊角色默认拥有只读搜索与文件查阅权限（界面将工具轨迹聚合折叠为“查阅了 X 个文件”），严禁在群聊中执行任何文件写入或修改命令；无仓库自由空间默认关闭本地文件系统工具。
4. **一键净化转交规划频道**：点击「转交执行」后，系统将多轮讨论提炼为结构化**需求卡（Requirement Card）**（背景目标、已敲定决策、排除范围、相关代码路径），经用户确认后投递至干净的规划频道立项，并在需求卡与原群聊消息间保留双向溯源跳转链接。

### 3.4 主规划室与受控自治执行（Planner Channel）
1. **开工前对齐与拍板**：用户在规划频道直接对话（或从群聊导入需求卡），规划者可主动追问澄清歧义，随后调用编排工具提交结构化**执行计划（Execution Plan）**，前端渲染可视化 DAG 计划卡（展示各子任务目标、依赖关系、指派角色、`allow_paths` 与验收命令），用户点击批准后正式启动调度。
2. **盘中全自动闭环**：Daemon 按 DAG 拓扑在独立子任务工作树中并发拉起各执行者；子任务退出后自动唤醒规划者审阅摘要、测试结果与代码改动——合格则合入集成工作树，不合格则附修改意见唤醒原执行者续跑修正或换人重做。
3. **中途实时干预（Mid-Flight Steering）**：
   - 用户可随时在规划频道插话追加或变更需求，触发规划者唤醒并动态调整尚未完成的下游 DAG 节点；
   - 用户可在右侧工作台对单个子任务独立执行「暂停」「补充提示词续跑」「更换角色重跑」，不影响其他正常并行的兄弟节点。
4. **最终总 Diff 验收合入**：全部子任务汇流至集成工作树并通过整体校验后，右侧工作台解锁「总 Diff 验收面板」（支持按全局或按子任务筛选查看改动），用户可一键合回主仓库目标分支或调用 GitHub 流程创建 PR。

### 3.5 双层 Git Worktree 生命周期与路径守卫
- **基线切出与未提交改动处理**：立项时自动检测主仓库工作区状态；若存在未提交改动，提示用户选择「基于干净 `HEAD` 创建集成工作树」或「无损提取当前未提交改动快照（`git stash create` / 补丁应用）注入集成工作树基线」（主仓库工作区原封不动）。
- **双层隔离汇流**：`主仓库基线 ──切出──> 集成工作树 (integration/<plan-id>) ──切出──> 子任务工作树 (subtask/<plan-id>/<task-id>)`。
- **双重 `allow-path` 越界守卫**：
  1. **事前权限拦截**：运行期文件写入/编辑请求若越出该子任务声明的 `allow_paths`，由权限层直接拦截；
  2. **事后合流硬校验**：合入集成工作树前，强制比对相对子任务基线的全量变更集（含已提交、暂存、未暂存与未忽略的新增文件），存在任何越界路径则拒绝自动合流并打回处理。
- **初始化钩子与自动 GC**：支持工作空间配置 Worktree 初始化钩子（如软链大型只读依赖缓存）；子任务成功合入集成工作树后自动清理其子任务工作树，执行计划最终合入或关闭归档后自动清理集成工作树。

### 3.6 分级沙箱审批、额度感知与限流接力
- **三档信任模式**（支持按工作空间或角色配置，默认采用中间档）：
  - `strict`（严格审批）：所有文件修改与外部命令均需人工确认；
  - `sandbox_smart`（沙箱智能放行，默认）：工作树 `allow_paths` 范围内的读写、只读检索及安全的本地构建测试命令自动放行；**越界路径读写、高危命令（如删外部文件、`git push`、全局包安装、敏感网络写入）实时挂起该智能体**，并在前端弹出**权限审批单（Permission Request）**由用户放行（单次/本轮信任）或拒绝；
  - `full_trust`（完全信任）：沙箱内免审批直通。
- **额度与并发感知**：左下角状态栏实时展示当前活跃智能体并发数、可探测的订阅剩余额度窗口（如 Codex `app-server` 速率限制窗口）及本机任务轮次/Token 统计。
- **限流现场保护与热接力**：任一 CLI 返回限流/额度耗尽错误时，保留当前工作树现场与会话上下文不销毁；v0.1 支持额度恢复后一键原路续跑，v0.2 补齐跨 CLI 替补角色一键热接力。

### 3.7 双层透明 Markdown 记忆
- **空间记忆（Workspace Memory）**：明文 Markdown 存储该空间的架构约定与术语共识（可双向同步或关联仓库内的 `AGENTS.md` / `CLAUDE.md` / `GLOSSARY.md`），群聊或执行计划结束后可由用户勾选沉淀关键结论。
- **角色备忘卡（Agent Memo）**：每个常驻角色对应一份简短明文 Markdown 文件，记录用户代码偏好或扮演人物关系，UI 内直接可见可改，拒绝不可控的黑盒向量检索污染。

---

## 4. v0.1 系统架构与技术规范

### 4.1 技术栈与 Monorepo 目录结构
- **硬约束**：Node.js `>= 22.19` + `pnpm workspaces` + `TypeScript 5.x`，**严禁引入任何依赖 `node-gyp` C++ 原生编译或重型平台专属二进制引擎的第三方包**（见 [ADR 0001](./docs/adr/0001-typescript-isomorphic-monorepo-with-builtin-sqlite.md) 与 [ADR 0006](./docs/adr/0006-zero-native-workbench-and-runtime-refinements.md)）。
- **核心选型**：
  - `packages/shared`：`TypeScript` + `Zod`（统一领域模型、REST/WebSocket 契约、`CanonicalAgentEvent`、MCP 工具入参/出参 Schema）；
  - `packages/daemon`：`node:http` + `DaemonRouter` + `ws` + `@modelcontextprotocol/sdk`（Streamable HTTP）+ Node 22 原生内置 `node:sqlite`（WAL 模式），同时提供 `agent-delegate` CLI 薄客户端入口；
  - `packages/web`：`React 19` + `TypeScript` + `esbuild-wasm` + 原生 CSS 变量 + 自研 `ui/*` 组件 + `Zustand` + `@xyflow/react` + `@git-diff-view/react`。

```text
/
├── GLOSSARY.md
├── SPEC.md
├── docs/adr/
├── pnpm-workspace.yaml
└── packages/
    ├── shared/          # 前后端与 MCP 共享的 Zod Schema 与 TS 类型契约
    ├── daemon/          # 守护进程核心：SQLite、AgentDrivers、GroupEngine、DagOrchestrator、WorktreeManager、MCP、CLI
    │   └── scripts/     # 轻量 Linux PR_SET_CHILD_SUBREAPER 辅助守护包装器与测试仿真 CLI 桩
    └── web/             # 三栏式协同工作台纯静态 SPA（生产模式由 daemon 统一托管，v0.2 直通 Tauri）
```

### 4.2 单端口通信拓扑与本地安全边界
- Daemon 默认仅绑定 `127.0.0.1:<port>`，启动时在私有状态目录（权限 `0600`）生成或读取高熵本地鉴权令牌 `daemon_token`。
- **防跨站劫持**：所有 `/api/*`、`/ws` 请求强制校验 `Authorization: Bearer <token>`（WebSocket 支持首帧鉴权或同源受控握手）并严格校验 `Origin` 白名单，阻断浏览器恶意第三方页面发起的本地跨站调用或 DNS Rebinding 攻击。
- **游标重放 WebSocket 总线**：每条服务端推送事件写入 SQLite 事件环形/增量表并分配单调递增 `seq_id`；客户端连接或断线重连时携带 `after_seq`，Daemon 自动按序补发漏收事件后再切入实时推流，保证刷新页面或关窗重开绝不丢流、不乱序。

### 4.3 `AgentDriver` 接口与四大 CLI 协议映射

```ts
export interface DriverCapabilities {
  interactiveApproval: boolean;   // 是否支持运行期挂起等待前端审批回调
  mcpStreamableHttp: boolean;     // 是否原生支持 Streamable HTTP MCP
  mcpStdio: boolean;              // 是否支持 stdio MCP 桥接
  persistentProcess: boolean;     // 是否支持跨轮次保活常驻双向通信
}
```

| 适配器标识 | 首选底层协议 | 实时权限挂起与工具管控方案 | 零污染沙箱挂载策略 |
| --- | --- | --- | --- |
| `claude-code` | `claude -p --input-format stream-json --output-format stream-json --verbose`（支持 `--resume`） | 通过 `--permission-prompt-tool` 对接 Daemon 内置审批 MCP 工具（结合 `--allowedTools` 放行沙箱内常规操作） | 通过 `--append-system-prompt` 注入人设与记忆，`--mcp-config` 指向私有沙箱生成的 MCP JSON，技能挂载至私有目录并通过配置加载 |
| `codex` | 优先 `codex app-server` 双向 JSON-RPC（`codex exec --json` 作兼容兜底） | 利用 `app-server` 原生命令/文件变更审批请求回调挂起等待用户裁决；复用 `account/rateLimits/read` 读取实时额度 | 为会话构建独立私有 `CODEX_HOME`（软链复用用户原 `~/.codex/auth.json` 凭据，写入专属 `config.toml`、MCP 与链接后的 `.agents/skills`） |
| `opencode` | 优先受控 `opencode serve` HTTP/SSE 会话与权限接口（`opencode run --format json --session` 兜底） | 对接 `serve` 模式的工具权限审批事件与会话续跑接口 | 通过独立配置环境变量/启动配置注入角色提示词、模型 `provider/model` 与技能目录 |
| `pi` | `pi --mode json --session <sandbox-session.jsonl> --model <provider/model>` | `interactiveApproval: false`，通过启动期 `--tools`（如群聊只读限定 `read,grep,find,ls`）硬收口 + 合入前 Diff 校验 | 会话文件与提示词前置封装全部保存在私有沙箱目录，工作目录指向目标 Worktree |

所有适配器在出口统一转换为标准领域事件 `CanonicalAgentEvent`（见 [ADR 0003](./docs/adr/0003-bidirectional-cli-drivers-and-external-sandbox-injection.md)）：
- `turn_started` / `turn_completed` / `turn_failed`（区分 `rate_limited`、`aborted`、`error`）
- `text_delta` / `thinking_delta`
- `tool_call_started` / `tool_call_updated` / `tool_call_finished`（标准化语义分类：`read` | `edit` | `bash` | `search` | `mcp` | `other`，附带原始 `.jsonl` 文件路径与字节偏移指针）
- `permission_requested` / `permission_resolved`
- `usage_updated`

### 4.4 规划者内置编排 MCP 与反应式 DAG 状态机
Daemon 在 `http://127.0.0.1:<port>/mcp` 暴露受会话专属短期令牌保护的 Streamable HTTP MCP 服务端，同时附带百行内纯 Node 转发脚本（`mcp-stdio-bridge.mjs`）以兼容仅支持 stdio MCP 或不支持自定义 HTTP 请求头的 CLI 客户端。**仅主规划者会话的令牌拥有以下 6 个编排工具权限**（见 [ADR 0002](./docs/adr/0002-local-cli-planner-via-reactive-mcp-and-deterministic-dag.md)）：

1. `list_roster_agents()`：返回当前可用常驻角色列表、专长描述、底层 CLI/模型及并发/额度可用状态。
2. `propose_plan({ title, summary, subtasks })`：提交有向无环任务图（含 `id`、`title`、`dependsOn`、`assigneeRosterId` 或 `ephemeralSpec`、`allowPaths`、`verifyCommand`、`prompt`），状态机置为 `awaiting_approval` 并在前端弹出计划确认卡。
3. `update_plan_dag({ add, update, cancel, reason })`：在执行期响应用户插话或新发现，安全修改尚未完成或待重跑的节点。
4. `inspect_subtask({ subtaskId, includeDiff, logTailLines })`：按需读取指定子任务状态、结构化总结、测试退出码、日志尾部与相对子任务基线的 `git diff`。
5. `review_subtask({ subtaskId, verdict, feedback, reassignTo })`：
   - `accept_and_merge`：触发 Daemon 执行二次 `allow_paths` 硬校验并将子任务改动合入集成工作树（若发生 Git 冲突则返回冲突详情交由规划者决策）；
   - `request_changes`：携带审查反馈在同一子任务工作树唤醒原执行者 `resume` 修复；
   - `reassign`：重置或保留改动并改派其他角色接手。
6. `submit_final_delivery({ summary, verificationNotes })`：全部必选子任务已合入集成工作树后调用，状态机流转为 `ready_to_merge` 并解锁前端总 Diff 一键合入面板。

**非阻塞唤醒循环**：规划者调用 `propose_plan`、`update_plan_dag` 或 `review_subtask` 后本轮推理即正常结束退出占用；Daemon 的确定性调度器监控子进程与审批事件，在「用户批准计划」「任意子任务运行结束」「合并冲突/异常」「用户中途发送新消息」四类事件发生时，合并去抖后携带精简状态变更摘要自动 `resume` 唤醒规划者进入下一轮决策。

### 4.5 群聊三级主持路由与增量消息信封
- **三级路由流水线**（见 [ADR 0005](./docs/adr/0005-tiered-group-routing-and-delta-session-envelopes.md)）：
  1. **L0 确定性快筛（0ms）**：解析显式 `@角色`、处理单角色房间、拦截已达连续轮数上限的自动接力；
  2. **L1 常驻预热轻量会话（~1s，默认）**：后台保活一个禁用全部工具、不挂载业务仓库的本地小模型会话，仅输入「房间调性 + 成员名片 + 最近对话窗口摘要」，输出严格 JSON `{ nextSpeakerIds: string[], shouldPauseForUser: boolean, reason: string }`；
  3. **L2 可选直连轻量 API**：用户若配置直连 API 凭据则直接发起毫秒级 HTTP 结构化请求。
- **增量消息信封（Delta Transcript Envelope）**：数据库记录每个 `(room_id, roster_agent_id)` 上次发言时的消息游标 `last_seen_msg_id`。轮到该角色发言时，仅拉取 `id > last_seen_msg_id` 的新增消息组装为清晰的角色标签信封（区分 `[用户]`、`[角色名]` 与 `[🎬 导演场外指令]`）续跑其专属底层 `session_id`，并在系统指令中强约束“只输出你本人的当轮回应，严禁伪造或代写群内其他成员发言”。

### 4.6 进程树监管与崩溃自愈对账
- **三级进程树回收**（继承并跨平台扩展 `v1.0.0` `runner.py` 能力）：
  1. **Linux / WSL2（有用户态 `systemd`）**：支持通过 `systemd-run --user --collect --property=KillMode=control-group` 运行子任务，停止时整组 cgroup 彻底回收；
  2. **Linux / WSL2（无 `systemd`）**：通过内置极简 `PR_SET_CHILD_SUBREAPER` 守护包装器启动独立进程组，确保脱离父会话的孙进程（如后台测试守护进程）在任务结束或中止时被 100% 收割；
  3. **macOS**：采用独立进程组（`detached: true`）配合 `-pgid` 进程组信号梯度终止（`SIGTERM` → 宽限期 → `SIGKILL`）。
- **重启对账**：SQLite `process_runs` 表持久化 `(pid, boot_id, process_start_ticks, systemd_unit)`；Daemon 异常重启后扫描所有非终态运行记录，核验真实存活状态并安全收敛失联任务。

### 4.7 存储模型与状态目录规范
- **应用状态根目录**（默认 `~/.local/state/agent-delegate-v2`，权限 `0700`）：
  - `state.sqlite`（开启 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`）：
    - `workspaces`、`channels`、`channel_members`、`messages`、`requirement_cards`
    - `roster_agents`、`skills_index`、`room_agent_sessions`
    - `execution_plans`、`subtasks`、`subtask_runs`、`permission_requests`
    - `events_log`（单调递增 `seq_id`，供 WebSocket 游标补发）
  - `skills/<skill-name>/SKILL.md`：中心化技能资产与附属模板文件
  - `memories/workspaces/<workspace-id>.md` & `memories/agents/<agent-id>.md`：双层明文记忆
  - `sandboxes/<session-id>/`：按会话动态组装的零污染外部配置目录
  - `worktrees/integration/<plan-id>/` & `worktrees/subtasks/<subtask-id>/`：双层隔离代码工作树
  - `logs/<run-id>/agent.jsonl` & `stderr.log`：原始 CLI 标准流落盘日志

### 4.8 确定性协议仿真测试底座（Fake CLI Harness）
在 `packages/daemon/test-harness/` 内置可脚本化控制的四大仿真可执行桩（模拟 `claude` `stream-json`、`codex app-server`、`opencode serve/run`、`pi --mode json`），支持通过环境变量或测试剧本触发：流式思考与文本分块、读写文件、越界操作触发实时挂起审批、测试失败打回续跑、触发速率限制错误及生成脱离会话的孤儿孙进程。所有 CI 自动化验收均基于仿真桩零额度秒级完成。

---

## 5. 版本边界与 v0.1 实施里程碑

### 5.1 v0.1 与 v0.2 范围切分
- **v0.1（核心双闭环最小完整可用版）**：
  - `pnpm` 三包 Monorepo + 单端口 Daemon（REST + 游标重放 WS + Streamable HTTP `/mcp` + `node:sqlite` WAL）+ 本地现代三栏 Web UI；
  - 可视化 `Doctor` 环境探测 + 四大 CLI `AgentDriver` + 预置工程班底与群聊模板 + 统一 `SKILL.md` 注入与本机技能扫描导入；
  - 多角色群聊（三级主持路由、轮数安全阀、只读查代码、三种房间调性、`🎬 导演指令`、一键提炼需求卡转交规划）；
  - 主规划室（6 个编排 MCP 工具、反应式非阻塞唤醒、中途插话与单节点干预、双层 Git Worktree 含未提交快照继承、双重 `allow-path` 守卫、分级挂起弹窗审批、总 Diff 审查与一键合入主分支、自动 GC）；
  - 双层透明 Markdown 记忆基础读写 + 状态栏活跃并发与 Codex 额度显示 + 全链路 Fake CLI 端到端测试套件。
- **v0.2（桌面封装与容灾增强版）**：
  - Tauri 独立桌面安装包封装 + Windows 双击自动唤醒桥接 WSL2 Daemon 与跨系统路径自动映射；
  - 跨异构 CLI 限流一键热切换替补角色接力续跑；
  - 无 Git 普通文件夹空间的快照备份与目录写入互斥锁；
  - 精细化可视化记忆对比编辑器与扩展 MCP 插件市场。

### 5.2 v0.1 推荐开发里程碑（Milestones）
1. **M1 — 地基与通信底座**：初始化 `pnpm` 三包工程、共享 Zod 契约、`node:sqlite` WAL 存储层、本地 Token 鉴权、带 `seq_id` 游标重放的 WebSocket 总线与进程树监管器。
2. **M2 — 统一驱动层与仿真桩**：实现 `AgentDriver` 抽象、零污染沙箱挂载器、四大本地 CLI 适配器（`claude-code`、`codex`、`opencode`、`pi`）、`Doctor` 环境扫描及 Fake CLI 仿真测试桩。
3. **M3 — 角色花名册、技能中心与记忆层**：完成常驻角色 CRUD、本机技能扫描导入与 `SKILL.md` 管理、预置阵容初始化及双层 Markdown 记忆读写接口。
4. **M4 — 多角色群聊与主持引擎**：实现三级智能主持路由、增量消息信封与每群每角色会话复用、三种房间调性与导演指令、需求卡提炼接口。
5. **M5 — 反应式规划引擎与双层 Worktree 交付**：实现内置 `/mcp` 6 大编排工具、确定性 DAG 调度状态机、双层 Git Worktree（含脏改动快照、双重 `allow-path` 校验、合并与 GC）及运行期挂起权限审批闭环。
6. **M6 — 三栏式协同工作台前端与端到端联调**：交付左中右三栏 React SPA（群聊/规划对话流、审批卡、React Flow 任务 DAG 面板、实时轨迹抽屉、总 Diff 审查合入面板）并跑通全链路自动化验收测试。
