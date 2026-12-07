/* Agent-Delegate v4 — Honest Domain Dataset (Zero Fabricated Metrics · Engineering + Office Dual Vocabulary) */
(function (global) {
  'use strict';

  const INITIAL_STATE = {
    activeView: 'workspaces', // 'workspaces' | 'sessions' | 'settings'
    settingsSection: 'scenarios', // 'scenarios' | 'assets' | 'roster' | 'engines'
    activeAssetTab: 'skills', // 'skills' | 'mcp' | 'memory' (inside settings -> assets)
    sidebarCollapsed: false,
    mobileDrawerOpen: false,
    splitActivePane: 'stream', // 'stream' | 'diff' (used in 768px-1023px half-screen split)
    diffPaneCollapsed: false,
    diffPaneWidth: 460,
    activeWorkspaceId: 'ws-agent-delegate',
    activeChannelId: 'ch-worktree-diff',
    activeDiffScope: 'last_turn', // 'last_turn' | 'role:AR' | 'role:BE' | 'role:SR' | 'all_plan' | 'working_tree'
    diffViewMode: 'unified', // Default Unified for quiet high-density readability
    focusedDiffFile: 'packages/daemon/src/planner/worktree-manager.ts',
    selectedNativeSessionId: 'ns-codex-01',
    selectedNativeBranch: 'main',
    nativeSessionSearch: '',
    nativeSessionFilterSource: 'all',
    nativeSessionFilterEndReason: 'all',
    selectedScenarioId: 'sc-ui-sandbox',
    selectedRosterId: 'ag-mp',
    selectedMcpId: 'mcp-chrome-devtools',
    mcpDialectTab: 'codex',
    mcpHubEnabled: true,
    isolationMode: 'worktree',
    activeScenarioId: 'sc-ui-sandbox',
    selectedRoleId: 'ag-mp',
    sessionModelOverride: null,
    sessionEffortOverride: 'high',
    directorMode: false,
    isRunning: false,
    queuedMessages: [],
    inlineCommentDraft: null,
    composerAnchors: [],
    composerText: '',
    permissionDecisions: {},
    diffFileDecisions: {},
    diffHunkDecisions: {},
    planMerged: false,
    projectMenuWsId: null,

    /* 1. Local CLI Doctor & Probed Models (Honest status — zero invented percentages or fake token totals) */
    cliRuntimes: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        binary: 'claude',
        version: 'v2.1.281',
        executable: true,
        authenticated: true,
        authLabel: 'Claude Max 本地凭据已验证',
        configPath: '~/.claude/settings.json',
        quotaStatus: '实时配额：连接 Daemon 后读取本地 usage 汇总',
        transportLabel: 'stream-json 双向常驻',
        models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'opus[1m]', 'sonnet[1m]', 'haiku', 'opusplan'],
        efforts: ['low', 'medium', 'high', 'xhigh'],
        capabilities: { interactiveApproval: true, mcpHttp: true, persistent: true }
      },
      {
        id: 'codex',
        name: 'OpenAI Codex',
        binary: 'codex',
        version: 'v0.174.2',
        executable: true,
        authenticated: true,
        authLabel: 'ChatGPT Pro (app-server)',
        configPath: '~/.codex/config.toml',
        quotaStatus: '速率窗口：[待连接 /api/v1/doctor/codex-quota]',
        transportLabel: 'app-server JSON-RPC 双向审批',
        models: ['gpt-5.3-codex', 'gpt-6.1-sol', 'gpt-5.2-codex', 'gpt-5.1-codex-mini'],
        efforts: ['low', 'medium', 'high', 'xhigh'],
        capabilities: { interactiveApproval: true, mcpHttp: true, persistent: true }
      },
      {
        id: 'opencode',
        name: 'OpenCode',
        binary: 'opencode',
        version: 'v2.4.0',
        executable: true,
        authenticated: true,
        authLabel: 'OpenRouter + 本地 Ollama / LM Studio',
        configPath: '~/.config/opencode/opencode.jsonc',
        quotaStatus: '多 Provider 共存模式已就绪',
        transportLabel: 'serve HTTP/SSE 实时权限挂起',
        models: ['qwen/qwen3-coder-plus', 'deepseek/deepseek-r2#high', 'ollama/qwen3-32b-local', 'lmstudio/devstral-24b'],
        efforts: ['low', 'medium', 'high'],
        capabilities: { interactiveApproval: true, mcpHttp: true, persistent: true }
      },
      {
        id: 'pi',
        name: 'Pi Coding Agent',
        binary: 'pi',
        version: 'v1.6.4',
        executable: true,
        authenticated: true,
        authLabel: '本地 auth.json 凭据就绪',
        configPath: '~/.pi/agent/models.json',
        quotaStatus: '会话树 v3 · 启动期 --tools 硬收口',
        transportLabel: 'JSON 流式直通（无运行期审批挂起）',
        models: ['anthropic/claude-sonnet-5-5', 'openai/gpt-5.2-codex', 'google/gemini-3.5-pro'],
        efforts: ['low', 'medium', 'high'],
        capabilities: { interactiveApproval: false, mcpHttp: false, persistent: false }
      },
      {
        id: 'cursor',
        name: 'Cursor (IDE & CLI)',
        binary: 'cursor-agent',
        version: 'v3.9.1',
        executable: false,
        authenticated: true,
        authLabel: '只读会话索引 + 资产双向同步',
        configPath: '~/.cursor/mcp.json · state.vscdb',
        quotaStatus: 'IDE 库支持简报接力 · CLI 支持恢复',
        transportLabel: '非执行驱动（索引与配置治理）',
        models: ['cursor-auto'],
        efforts: ['medium'],
        capabilities: { interactiveApproval: false, mcpHttp: false, persistent: false }
      },
      {
        id: 'antigravity',
        name: 'Google Antigravity 2.0',
        binary: 'agy',
        version: 'v2.0.8',
        executable: false,
        authenticated: true,
        authLabel: '只读会话索引 + 资产双向同步',
        configPath: '~/.gemini/config/mcp_config.json',
        quotaStatus: '双根 SQLite 只读索引 · 支持 agy 续接',
        transportLabel: '非执行驱动（索引与配置治理）',
        models: ['gemini-3.5-pro'],
        efforts: ['high'],
        capabilities: { interactiveApproval: false, mcpHttp: false, persistent: false }
      }
    ],

    /* 2. Roster Agents (Engineering + Office Knowledge Roles) */
    roster: [
      {
        id: 'ag-mp',
        monogram: 'MP',
        name: 'Main Planner',
        title: '主控规划师 · 按复杂度三级异构调度',
        domain: 'engineering',
        canDelegate: true,
        adapter: 'claude-code',
        model: 'claude-opus-5-5',
        effort: 'high',
        trustMode: 'sandbox_smart',
        status: 'online',
        boundSkills: ['sk-modern-web', 'sk-code-review', 'sk-grilling'],
        boundMcps: ['mcp-git-inspect'],
        memo: '偏好先对齐最小可行接口契约再拆解 DAG；高风险并发与安全改动强制指派 SR 终审；简单检索与微调走 Tier-0 内联直答，避免过度编排。'
      },
      {
        id: 'ag-ar',
        monogram: 'AR',
        name: 'Architect',
        title: '系统架构师 · 接口契约与数据建模',
        domain: 'engineering',
        canDelegate: false,
        adapter: 'claude-code',
        model: 'claude-opus-5-5',
        effort: 'xhigh',
        trustMode: 'sandbox_smart',
        status: 'online',
        boundSkills: ['sk-code-review', 'sk-grilling'],
        boundMcps: ['mcp-git-inspect'],
        memo: '严格遵守 ADR-0001 零 node-gyp 原生编译约束；所有 SQLite 变更必须提供向前兼容的增量迁移脚本与索引设计。'
      },
      {
        id: 'ag-be',
        monogram: 'BE',
        name: 'Backend Executor',
        title: '后端执行者 · 守护进程与 Worktree',
        domain: 'engineering',
        canDelegate: false,
        adapter: 'codex',
        model: 'gpt-5.3-codex',
        effort: 'high',
        trustMode: 'sandbox_smart',
        status: 'running',
        boundSkills: ['sk-tdd', 'sk-sql-audit'],
        boundMcps: ['mcp-git-inspect'],
        memo: '修改 daemon 代码后必须同步补齐 node:test 单元测试；读取外部 SQLite 一律采用 readOnly: true，严禁干扰外部 WAL 日志。'
      },
      {
        id: 'ag-fe',
        monogram: 'FE',
        name: 'Frontend Executor',
        title: '前端工程师 · 桌面端界面与无障碍',
        domain: 'engineering',
        canDelegate: false,
        adapter: 'opencode',
        model: 'qwen/qwen3-coder-plus',
        effort: 'medium',
        trustMode: 'sandbox_smart',
        status: 'online',
        boundSkills: ['sk-modern-web', 'sk-a11y-audit'],
        boundMcps: ['mcp-chrome-devtools'],
        memo: '遵循 DESIGN.md 双模中性色阶与单强调色铁律，禁止嵌套卡片与非交互标签堆砌；所有行号和数值使用等宽 tabular-nums。'
      },
      {
        id: 'ag-sr',
        monogram: 'SR',
        name: 'Security Reviewer',
        title: '安全与红队审查官 · 越界与并发审计',
        domain: 'engineering',
        canDelegate: false,
        adapter: 'claude-code',
        model: 'claude-sonnet-5-5',
        effort: 'high',
        trustMode: 'strict',
        status: 'online',
        boundSkills: ['sk-code-review', 'sk-owasp-fintech'],
        boundMcps: [],
        memo: '重点审计 allow_paths 路径穿越、命令注入、密钥明文落盘与进程树孤儿泄漏，发现高危隐患直接打回返工。'
      },
      {
        id: 'ag-pm',
        monogram: 'PM',
        name: 'Product Strategist',
        title: '产品策略主控 · 办公文档与方案协同',
        domain: 'office',
        canDelegate: true,
        adapter: 'claude-code',
        model: 'claude-opus-5-5',
        effort: 'high',
        trustMode: 'sandbox_smart',
        status: 'online',
        boundSkills: ['sk-prd-structured', 'sk-grilling'],
        boundMcps: ['mcp-gdrive-docs'],
        memo: '面向产品与业务团队输出结构化 PRD、竞品对标与高管摘要；数字口径必须可追溯至原始表格，未实测数据使用清晰占位标记。'
      },
      {
        id: 'ag-da',
        monogram: 'DA',
        name: 'Data & Compliance',
        title: '数据分析与法务合规专员',
        domain: 'office',
        canDelegate: false,
        adapter: 'pi',
        model: 'openai/gpt-5.2-codex',
        effort: 'medium',
        trustMode: 'sandbox_smart',
        status: 'online',
        boundSkills: ['sk-compliance-check'],
        boundMcps: ['mcp-sheets-calc'],
        memo: '负责核验商业化测算表格公式、SLA 承诺边界与隐私合规条款，输出逐条批注与修订对比。'
      }
    ],

    /* 3. Workspaces (Git Engineering + Non-Git Office Folder) */
    workspaces: [
      {
        id: 'ws-agent-delegate',
        name: 'agent-delegate',
        path: 'D:/project/agent-delegate',
        kind: 'git',
        branch: 'main',
        worktreeActive: 'wt-planner-04',
        worktreeCount: 6,
        worktreeMax: 15,
        detectedFiles: ['AGENTS.md', 'CLAUDE.md', '.worktreeinclude'],
        worktreeInclude: ['.env', '.env.local', '.delegate/cache.json'],
        snapshots: [
          { id: 'wt-snap-12', name: 'wt-planner-04', roleTag: '集成树 · 运行中', branch: 'detached@9f31c0a', age: '活跃', protected: true, files: 4 },
          { id: 'wt-snap-11', name: 'wt-task-be-02', roleTag: '子任务 · 运行中', branch: 'detached@9f31c0a', age: '活跃', protected: true, files: 2 },
          { id: 'wt-snap-10', name: 'wt-planner-03', roleTag: '已归档快照', branch: 'snap/plan-03', age: '2 小时前', protected: false, files: 7 },
          { id: 'wt-snap-09', name: 'wt-planner-02', roleTag: '已置顶保护', branch: 'snap/plan-02', age: '昨天', protected: true, files: 11 }
        ]
      },
      {
        id: 'ws-q4-strategy',
        name: 'Q4-产品战略与合规报告',
        path: 'D:/Documents/Q4-产品战略与合规报告',
        kind: 'folder',
        branch: null,
        worktreeActive: null,
        worktreeCount: 0,
        worktreeMax: 15,
        detectedFiles: ['README-规范.md', '品牌口径.md'],
        worktreeInclude: [],
        snapshots: []
      }
    ],

    /* 4. Channels (Threads + Review Rooms) */
    channels: [
      {
        id: 'ch-worktree-diff',
        workspaceId: 'ws-agent-delegate',
        type: 'thread',
        pinned: true,
        title: '双层 Worktree 快照与实时 Diff 推送',
        modeLabel: '多角色委派',
        roleId: 'ag-mp',
        isolationMode: 'worktree',
        scenarioId: 'sc-ui-sandbox',
        updatedAt: '刚刚',
        delegation: {
          planId: 'plan-04',
          title: 'v4 实时 Diff 快照与四作用域审阅接口',
          tier: 'Tier-2',
          status: 'running',
          subtasks: [
            {
              id: 'T-01',
              title: '定义 SQLite turn_fs_snapshots 迁移与共享契约',
              roleId: 'ag-ar',
              adapter: 'claude-code',
              model: 'claude-opus-5-5',
              worktree: 'wt-task-ar-01',
              status: 'done',
              stageText: '已完成',
              allowPaths: ['packages/shared/src/domain/', 'packages/daemon/src/db/'],
              verifyCmd: 'pnpm --filter @agent-delegate/shared typecheck'
            },
            {
              id: 'T-02',
              title: '实现 git write-tree 运行前快照与 ws 热推送',
              roleId: 'ag-be',
              adapter: 'codex',
              model: 'gpt-5.3-codex',
              worktree: 'wt-task-be-02',
              status: 'running',
              stageText: '单测校验中 (14/16)',
              allowPaths: ['packages/daemon/src/planner/', 'packages/daemon/src/server/'],
              verifyCmd: 'pnpm --filter @agent-delegate/daemon test'
            },
            {
              id: 'T-03',
              title: '红队审计路径越界守卫与大仓库快照内存上界',
              roleId: 'ag-sr',
              adapter: 'claude-code',
              model: 'claude-sonnet-5-5',
              worktree: 'wt-task-sr-03',
              status: 'queued',
              stageText: '等待 T-02',
              allowPaths: ['packages/daemon/src/sandbox/'],
              verifyCmd: 'pnpm -r test'
            }
          ]
        },
        contextReceipt: {
          runId: 'run-88412',
          scenarioName: '桌面视觉升级与沙箱审计',
          driver: 'claude-code + codex',
          items: [
            { type: 'memory', id: 'mem-wcag', name: '双模色彩与 WCAG 对比度铁律', sizeLabel: '2.4 KiB', target: '<sandbox>/scenario-prompt.md', status: 'verified_used', evidence: '已在 tokens.css 修正暗色 --text-muted 至 #8E8E95' },
            { type: 'memory', id: 'mem-sandbox', name: '双层 Worktree 零污染守卫规范', sizeLabel: '1.8 KiB', target: '$CODEX_HOME/AGENTS.override.md', status: 'verified_used', evidence: '已调用 GIT_INDEX_FILE 临时索引避免污染主工作区' },
            { type: 'mcp', id: 'mcp-chrome-devtools', name: 'chrome-devtools', sizeLabel: '3 tools 白名单', target: '/api/v1/mcp/hub?tools=on-demand', status: 'mounted', evidence: '已按需挂载至沙箱，等待前端回归阶段触发调用' },
            { type: 'skill', id: 'sk-tdd', name: 'tdd (BE 临时挂载)', sizeLabel: 'SKILL.md', target: '$CODEX_HOME/skills/tdd/SKILL.md', status: 'verified_used', roleId: 'ag-be', grantMode: 'ephemeral_session', evidence: 'BE 通过 Read 工具读取第 1–48 行并先行补充边界回归测试' },
            { type: 'skill', id: 'sk-modern-web', name: 'modern-web-guidance (FE 挂载)', sizeLabel: 'SKILL.md', target: '.opencode/skills/modern-web-guidance', status: 'mounted', roleId: 'ag-fe', grantMode: 'ephemeral_session', evidence: '已通过符号链接挂载至隔离沙箱，尚未触发读取' }
          ]
        },
        messages: [
          {
            id: 'm-1',
            sender: 'user',
            timestamp: '21:54',
            text: '实现 v4 右侧实时文件 Diff 审阅的后端增量快照与推送：每轮运行前通过临时 Git 索引执行 `git write-tree` 存入 `turn_fs_snapshots`，确保后续轮次局部微调时 Last Turn 仅展示净增量（不整篇全绿），同时兼容未追踪新文件并实时广播 `workspace_files_changed`。'
          },
          {
            id: 'm-2',
            sender: 'agent',
            roleId: 'ag-mp',
            model: 'claude-opus-5-5',
            adapter: 'claude-code',
            timestamp: '21:54',
            workTrace: {
              collapsed: true,
              status: 'done',
              summary: '已完成 · 查阅 3 个文件 · 生成三角色并行委派计划',
              steps: [
                { kind: 'read', text: 'Read packages/daemon/src/planner/worktree-manager.ts (L1-210)' },
                { kind: 'read', text: 'Read packages/daemon/src/db/migrations.ts (L88-164)' },
                { kind: 'read', text: 'Read packages/shared/src/events/domain-events.ts (L1-95)' },
                { kind: 'mcp', text: 'MCP: list_roster_agents() -> 5 个研发角色已就绪' },
                { kind: 'mcp', text: 'MCP: propose_plan(plan-04, 3 subtasks, allow_paths 已核验)' }
              ]
            },
            text: '该需求涉及 SQLite 增量迁移、临时 Git 索引快照算法与 WebSocket 实时推流，已按 **Tier-2 多角色异构委派** 在独立集成工作树 `wt-planner-04` (Detached HEAD) 内拆分为 3 个阶段推进：\n\n- **AR (`claude-opus-5-5`)** 已完成 `005_v4_unified_workbench.sql` 迁移与 `workspace_files_changed` 共享契约并合入集成树；\n- **BE (`gpt-5.3-codex`)** 正在 `wt-task-be-02` 内实现零污染临时 `GIT_INDEX_FILE` 快照与四作用域 Diff 接口；\n- **SR (`claude-sonnet-5-5`)** 将在 BE 测试通过后自动唤醒，执行越界路径与大仓库快照内存审计。',
            showDelegationTable: true
          },
          {
            id: 'm-3',
            sender: 'agent',
            roleId: 'ag-be',
            model: 'gpt-5.3-codex',
            adapter: 'codex',
            timestamp: '21:56',
            workTrace: {
              collapsed: false,
              status: 'running',
              liveLine: 'node --test packages/daemon/dist/planner/worktree-manager.test.js (14/16 passed)',
              summary: '运行中 · 已编辑 2 个文件 · 正在执行回归测试',
              steps: [
                { kind: 'read', text: 'Read $CODEX_HOME/skills/tdd/SKILL.md [已点亮回执 Verified]' },
                { kind: 'edit', text: 'Edit packages/daemon/src/planner/worktree-manager.ts (+48 -6)' },
                { kind: 'edit', text: 'Edit packages/daemon/src/server/diff-routes.ts (+62 -4)' },
                { kind: 'bash', text: 'node --test packages/daemon/dist/planner/worktree-manager.test.js' }
              ]
            },
            text: '已完成 `captureTurnSnapshot()`：通过复制 `.git/index` 到沙箱临时文件并执行 `git add -A` + `git write-tree`，在不改动工作区暂存状态的前提下将**未追踪新文件**一并纳入本轮基线快照。右侧审阅面板已实时刷新 `Last Turn` 作用域。',
            changedFiles: [
              { path: 'packages/daemon/src/planner/worktree-manager.ts', added: 48, removed: 6, role: 'BE', status: 'modified' },
              { path: 'packages/daemon/src/server/diff-routes.ts', added: 62, removed: 4, role: 'BE', status: 'modified' },
              { path: 'packages/daemon/src/db/005_v4_unified_workbench.sql', added: 39, removed: 0, role: 'AR', status: 'added' },
              { path: 'packages/web/src/client/styles/tokens.css', added: 14, removed: 11, role: 'AR', status: 'modified' }
            ],
            permissionRequest: {
              id: 'perm-901',
              roleId: 'ag-be',
              trustMode: 'sandbox_smart',
              action: '写入允许路径白名单外的文件',
              targetPath: 'packages/daemon/package.json',
              reason: 'BE 尝试添加纯 JS 无损补丁依赖 `jsonc-parser` 与 `@decimalturn/toml-patch`，该路径不在子任务 T-02 的 allow_paths 内，进程已挂起等待裁决。',
              commandPreview: 'Edit packages/daemon/package.json (+2 pure-JS dependencies)'
            }
          }
        ]
      },
      {
        id: 'ch-direct-fix',
        workspaceId: 'ws-agent-delegate',
        type: 'thread',
        title: '修复 ws-auth.ts 断线重连游标越界',
        modeLabel: '直连',
        roleId: 'ag-be',
        isolationMode: 'local',
        scenarioId: null,
        updatedAt: '28 分钟前',
        delegation: null,
        contextReceipt: {
          runId: 'run-88390',
          scenarioName: '未启用业务场景',
          driver: 'codex (app-server)',
          items: [
            { type: 'memory', id: 'mem-repo', name: '仓库基线 AGENTS.md', sizeLabel: '3.1 KiB', target: '$CODEX_HOME/AGENTS.md', status: 'verified_used', evidence: '直连单进程基线加载' }
          ]
        },
        messages: [
          {
            id: 'm-df-1',
            sender: 'user',
            timestamp: '21:20',
            text: '直连修改 `packages/daemon/src/server/ws-auth.ts`：当客户端重连携带的 `after_seq` 大于服务端当前最大 `seq_id` 时，改为安全钳位到最新水位线并发送 `replay_complete`。'
          },
          {
            id: 'm-df-2',
            sender: 'agent',
            roleId: 'ag-be',
            model: 'gpt-5.3-codex',
            adapter: 'codex',
            timestamp: '21:21',
            workTrace: {
              collapsed: true,
              status: 'done',
              summary: '已完成 · 直连单进程（跳过规划器） · 查阅 1 文件，修改 1 文件',
              steps: [
                { kind: 'read', text: 'Read packages/daemon/src/server/ws-auth.ts (L20-78)' },
                { kind: 'edit', text: 'Edit packages/daemon/src/server/ws-auth.ts (+11 -3)' },
                { kind: 'bash', text: 'node --test packages/daemon/dist/server/ws-auth.test.js (8/8 passed)' }
              ]
            },
            text: '已在本地工作区直接完成边界保护与回归单测。在 `ws-auth.ts:L46` 增加 `Math.min(afterSeq, latestSeq)` 钳位并附带 `cursor_clamped: true` 字段，右侧 `Working Tree` 作用域已同步最新改动。',
            changedFiles: [
              { path: 'packages/daemon/src/server/ws-auth.ts', added: 11, removed: 3, role: 'BE', status: 'modified' }
            ]
          }
        ]
      },
      {
        id: 'ch-rfc-mcphub',
        workspaceId: 'ws-agent-delegate',
        type: 'rfc',
        title: '本地 MCP Hub 单例进程池方案评审',
        rfcRule: 'debate',
        modeLabel: '红蓝对抗',
        scenarioId: 'sc-ui-sandbox',
        updatedAt: '12 分钟前',
        consensusLocked: false,
        consensusCard: null,
        seats: [
          { roleId: 'ag-ar', stance: '蓝军立项主笔' },
          { roleId: 'ag-be', stance: '红军反方质询' },
          { roleId: 'ag-sr', stance: '风险边界审计' }
        ],
        messages: [
          {
            id: 'rfc-1',
            sender: 'user',
            timestamp: '21:35',
            text: '针对多智能体并发调用 stdio MCP 导致的重复子进程拉起和工具定义膨胀问题，请蓝军提出本地 Delegate MCP Hub 方案，红军与风险官进行对抗质询。'
          },
          {
            id: 'rfc-2',
            sender: 'agent',
            roleId: 'ag-ar',
            stance: '蓝军立项主笔',
            model: 'claude-opus-5-5',
            adapter: 'claude-code',
            timestamp: '21:36',
            workTrace: {
              collapsed: true,
              status: 'done',
              summary: '只读探查 · 查阅 2 个源码文件（评审室严禁写入）',
              steps: [
                { kind: 'read', text: 'Read packages/daemon/src/server/mcp-http.ts' },
                { kind: 'read', text: 'Read packages/daemon/src/sandbox/mcp-config.ts' }
              ]
            },
            text: '**提案核心：单端口按需代理 (`/api/v1/mcp/hub?tools=on-demand`)**\n\n- 守护进程为每个已启用的 stdio MCP 维护唯一子进程单例，通过 JSON-RPC 请求 ID 映射支持多智能体复用；\n- 默认仅向模型暴露 `search_mcp_tools` 与 `invoke_mcp_tool` 两个元工具，按需展开真实 Schema；\n- 子进程空闲满 **10 分钟**自动 SIGTERM 回收。'
          },
          {
            id: 'rfc-3',
            sender: 'agent',
            roleId: 'ag-be',
            stance: '红军反方质询',
            model: 'gpt-5.3-codex',
            adapter: 'codex',
            timestamp: '21:37',
            rebuttalTarget: {
              author: 'AR #2',
              quote: '为每个已启用的 stdio MCP 维护唯一子进程单例，支持多智能体复用'
            },
            text: '**反例质询：有状态 MCP 存在工作目录与页面状态串扰风险**\n\n- 像 `chrome-devtools` 这类带页面会话状态的 MCP 属于强状态服务。若两个并发 Worktree 共享同一实例，一侧页面跳转会直接破坏另一侧的校验断言；\n- 建议区分 `stateless`（允许全局单例池化）与 `session_scoped`（按 `worktreeId` 隔离独立子进程，任务结束即回收）。'
          },
          {
            id: 'rfc-4',
            sender: 'agent',
            roleId: 'ag-sr',
            stance: '风险边界审计',
            model: 'claude-sonnet-5-5',
            adapter: 'claude-code',
            timestamp: '21:38',
            rebuttalTarget: {
              author: 'AR #2 & BE #3',
              quote: '通过 JSON-RPC 映射复用 + 区分 stateless / session_scoped'
            },
            text: '**安全边界审计：跨场景越权调用与凭据隔离**\n\n- 多业务场景并存时，Hub 必须在请求头校验 `X-Delegate-Run-Token`，严格按当前 `ScenarioProfile.mcpMounts[].enabledTools` 执行服务端白名单拦截；\n- 所有 MCP 子进程继续经由 `env-sanitizer.ts` 仅注入白名单环境变量，并由进程树监管器统一收割。'
          }
        ]
      },
      /* Office Workspace Threads & Review Room (De-Git-ified!) */
      {
        id: 'ch-office-prd',
        workspaceId: 'ws-q4-strategy',
        type: 'thread',
        title: '2027 商业化方案 PRD 与定价模型校准',
        modeLabel: '协同修订',
        roleId: 'ag-pm',
        isolationMode: 'local',
        scenarioId: 'sc-office-q4',
        updatedAt: '15 分钟前',
        delegation: {
          planId: 'plan-office-01',
          title: '商业化定价矩阵与合规条款联合修订',
          tier: '协同分工',
          status: 'done',
          subtasks: [
            {
              id: 'O-01',
              title: '修订个人开源版与企业私有化授权分层说明',
              roleId: 'ag-pm',
              adapter: 'claude-code',
              model: 'claude-opus-5-5',
              worktree: '本地文档目录',
              status: 'done',
              stageText: '已完成',
              allowPaths: ['q4-prd-v2.md'],
              verifyCmd: '章节结构与口径校验'
            },
            {
              id: 'O-02',
              title: '核验数据本地化零上传 SLA 与离线回退许可条款',
              roleId: 'ag-da',
              adapter: 'pi',
              model: 'openai/gpt-5.2-codex',
              worktree: '本地文档目录',
              status: 'done',
              stageText: '已完成',
              allowPaths: ['pricing-matrix.md'],
              verifyCmd: '合规条目交叉核验'
            }
          ]
        },
        contextReceipt: {
          runId: 'run-88355',
          scenarioName: 'Q4 商业化方案与文档协同',
          driver: 'claude-code + pi',
          items: [
            { type: 'memory', id: 'mem-office-tone', name: '高管汇报口径与数据追溯规范', sizeLabel: '1.6 KiB', target: '<sandbox>/scenario-prompt.md', status: 'verified_used', evidence: '已统一货币口径 USD 并标明未实测数据占位' },
            { type: 'mcp', id: 'mcp-gdrive-docs', name: 'gdrive-docs', sizeLabel: '2 tools 只读', target: '/api/v1/mcp/hub?tools=on-demand', status: 'verified_used', evidence: '已读取源文档 Q3-客户访谈与定价反馈' },
            { type: 'skill', id: 'sk-compliance-check', name: 'compliance-check (DA 临时挂载)', sizeLabel: 'SKILL.md', target: '$PI_CODING_AGENT_DIR/skills/compliance-check', status: 'verified_used', roleId: 'ag-da', grantMode: 'ephemeral_session', evidence: 'DA 已读取合规清单并补全零云端上传声明' }
          ]
        },
        messages: [
          {
            id: 'mo-1',
            sender: 'user',
            timestamp: '20:40',
            text: '结合我们 100% 本地优先、复用自有订阅的定位，修订 `q4-prd-v2.md` 与 `pricing-matrix.md`：个人版永久免费开源，企业版提供团队合规资产库与离线回退许可，请 DA 核对隐私与 SLA 表述。'
          },
          {
            id: 'mo-2',
            sender: 'agent',
            roleId: 'ag-pm',
            model: 'claude-opus-5-5',
            adapter: 'claude-code',
            timestamp: '20:42',
            workTrace: {
              collapsed: true,
              status: 'done',
              summary: '已完成 · 原地修订 2 份文档 · 已通过 DA 合规交叉核验',
              steps: [
                { kind: 'mcp', text: 'MCP: gdrive_read("Q3-客户访谈与定价反馈")' },
                { kind: 'edit', text: 'Edit q4-prd-v2.md (+24 -7)' },
                { kind: 'edit', text: 'Edit pricing-matrix.md (+18 -5) via DA' }
              ]
            },
            text: '已完成商业化 PRD 与定价对比表修订（原地直接写入本地文档目录）。右侧**文档修订对比**面板已同步逐段变更，悬停任意行号即可点击 `+` 添加修改批注：\n\n- **个人版（Community）**：\$0 永久开源免费，完整开放 6 类本地 Agent 会话检索、场景动态装配与审阅能力；\n- **企业协作版（Enterprise）**：\$29/席位/月，提供统一合规场景下发与满 1 年永久回退离线许可，所有代码与业务文档 **0 字节上传云端**（续费率与转化测算待填入财务基线 `[见 Q3 财务表]`）。',
            showDelegationTable: true,
            changedFiles: [
              { path: 'q4-prd-v2.md', added: 24, removed: 7, role: 'PM', status: 'modified' },
              { path: 'pricing-matrix.md', added: 18, removed: 5, role: 'DA', status: 'modified' }
            ]
          }
        ]
      },
      {
        id: 'ch-office-rfc',
        workspaceId: 'ws-q4-strategy',
        type: 'rfc',
        title: '商业化定价红蓝评审：年费订阅 vs 买断许可',
        rfcRule: 'debate',
        modeLabel: '红蓝对抗',
        scenarioId: 'sc-office-q4',
        updatedAt: '1 小时前',
        consensusLocked: false,
        consensusCard: null,
        seats: [
          { roleId: 'ag-pm', stance: '蓝军立项主笔' },
          { roleId: 'ag-da', stance: '红军反方质询' },
          { roleId: 'ag-sr', stance: '风险边界审计' }
        ],
        messages: [
          {
            id: 'orfc-1',
            sender: 'user',
            timestamp: '19:30',
            text: '针对看重数据主权的研发团队与金融/法务办公客户，企业版采用年度订阅制还是离线买断制更容易过采购评审？请红蓝对抗讨论。'
          },
          {
            id: 'orfc-2',
            sender: 'agent',
            roleId: 'ag-pm',
            stance: '蓝军立项主笔',
            model: 'claude-opus-5-5',
            adapter: 'claude-code',
            timestamp: '19:31',
            text: '**蓝军提案：年度订阅 + 离线签发 License 文件**\n\n本地编程与办公 Agent 协议更新频繁，年度订阅保障企业持续获得适配器兼容与安全更新，同时签发离线加密 License 以适配断网内网环境。'
          },
          {
            id: 'orfc-3',
            sender: 'agent',
            roleId: 'ag-da',
            stance: '红军反方质询',
            model: 'openai/gpt-5.2-codex',
            adapter: 'pi',
            timestamp: '19:32',
            rebuttalTarget: {
              author: 'PM #2',
              quote: '年度订阅保障企业持续获得适配器兼容与安全更新'
            },
            text: '**红军反驳：过期停服会被采购归类为供应商锁定风险**\n\n建议引入 **永久回退许可（Perpetual Fallback）**：企业连续订阅满 12 个月后，永久保留当期版本离线使用权，续费仅覆盖后续版本更新与新增 Agent 适配支持。'
          }
        ]
      }
    ],

    /* 5. Four-Scope Diff Data (Code + Office Markdown) */
    diffs: {
      'ws-agent-delegate': {
        'packages/daemon/src/planner/worktree-manager.ts': {
          role: 'BE',
          scopes: ['last_turn', 'role:BE', 'all_plan', 'working_tree'],
          status: 'modified',
          added: 48,
          removed: 6,
          hunks: [
            {
              id: 'h-wt-1',
              header: '@@ -142,10 +142,26 @@ export class WorktreeManager',
              lines: [
                { type: 'ctx', oldNo: 142, newNo: 142, text: '  async createSubtaskWorktree(planId: string, taskId: string): Promise<WorktreeRef> {' },
                { type: 'del', oldNo: 143, newNo: null, text: '    const branchName = `subtask/${planId}/${taskId}`;' },
                { type: 'del', oldNo: 144, newNo: null, text: '    await this.git(["worktree", "add", "-b", branchName, targetDir, baseBranch]);' },
                { type: 'add', oldNo: null, newNo: 143, text: '    // Detached HEAD prevents Git branch-already-checked-out lock conflicts' },
                { type: 'add', oldNo: null, newNo: 144, text: '    await this.git(["worktree", "add", "--detach", targetDir, baseCommitOid]);' },
                { type: 'add', oldNo: null, newNo: 145, text: '    await this.syncWorktreeIncludes(this.repoRoot, targetDir);' },
                { type: 'ctx', oldNo: 145, newNo: 146, text: '    await this.enforceRollingRetentionLimit(15);' },
                { type: 'ctx', oldNo: 146, newNo: 147, text: '    return { path: targetDir, detached: true, baseCommitOid };' },
                { type: 'ctx', oldNo: 147, newNo: 148, text: '  }' }
              ]
            },
            {
              id: 'h-wt-2',
              header: '@@ -218,6 +220,21 @@ export class WorktreeManager',
              lines: [
                { type: 'ctx', oldNo: 218, newNo: 220, text: '  /** Capture pre-turn filesystem tree without mutating repo index */' },
                { type: 'add', oldNo: null, newNo: 221, text: '  async captureTurnSnapshot(channelId: string, runId: string, workDir: string): Promise<string> {' },
                { type: 'add', oldNo: null, newNo: 222, text: '    const tempIndex = path.join(this.sandboxDir, `idx-${runId}`);' },
                { type: 'add', oldNo: null, newNo: 223, text: '    await fs.copyFile(path.join(workDir, ".git", "index"), tempIndex).catch(() => {});' },
                { type: 'add', oldNo: null, newNo: 224, text: '    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };' },
                { type: 'add', oldNo: null, newNo: 225, text: '    await this.git(["add", "-A"], { cwd: workDir, env });' },
                { type: 'add', oldNo: null, newNo: 226, text: '    const treeOid = (await this.git(["write-tree"], { cwd: workDir, env })).trim();' },
                { type: 'add', oldNo: null, newNo: 227, text: '    await fs.rm(tempIndex, { force: true });' },
                { type: 'add', oldNo: null, newNo: 228, text: '    this.db.insertTurnSnapshot({ channelId, runId, workDir, treeOid });' },
                { type: 'add', oldNo: null, newNo: 229, text: '    return treeOid;' },
                { type: 'add', oldNo: null, newNo: 230, text: '  }' }
              ]
            }
          ]
        },
        'packages/daemon/src/server/diff-routes.ts': {
          role: 'BE',
          scopes: ['last_turn', 'role:BE', 'all_plan', 'working_tree'],
          status: 'modified',
          added: 62,
          removed: 4,
          hunks: [
            {
              id: 'h-dr-1',
              header: '@@ -31,8 +31,19 @@ export function registerDiffRoutes',
              lines: [
                { type: 'ctx', oldNo: 31, newNo: 31, text: '  router.get("/api/v1/workspaces/:id/diff", async (req, res) => {' },
                { type: 'del', oldNo: 32, newNo: null, text: '    const diff = await worktreeManager.computePlanDiff(req.params.id);' },
                { type: 'add', oldNo: null, newNo: 32, text: '    const scope = parseDiffScope(req.query.scope ?? "last_turn");' },
                { type: 'add', oldNo: null, newNo: 33, text: '    const diff = await worktreeManager.computeScopedDiff({' },
                { type: 'add', oldNo: null, newNo: 34, text: '      workspaceId: req.params.id,' },
                { type: 'add', oldNo: null, newNo: 35, text: '      scope, // last_turn | role:<id> | all_plan | working_tree' },
                { type: 'add', oldNo: null, newNo: 36, text: '      includeUntracked: true,' },
                { type: 'add', oldNo: null, newNo: 37, text: '    });' },
                { type: 'ctx', oldNo: 33, newNo: 38, text: '    res.json({ scope, files: diff.files, stats: diff.stats });' },
                { type: 'ctx', oldNo: 34, newNo: 39, text: '  });' }
              ]
            }
          ]
        },
        'packages/daemon/src/db/005_v4_unified_workbench.sql': {
          role: 'AR',
          scopes: ['role:AR', 'all_plan'],
          status: 'added',
          added: 39,
          removed: 0,
          hunks: [
            {
              id: 'h-sql-1',
              header: '@@ -0,0 +1,12 @@ 005_v4_unified_workbench.sql',
              lines: [
                { type: 'add', oldNo: null, newNo: 1, text: 'ALTER TABLE roster_agents ADD COLUMN monogram TEXT NOT NULL DEFAULT \'AG\';' },
                { type: 'add', oldNo: null, newNo: 2, text: 'ALTER TABLE roster_agents ADD COLUMN can_delegate INTEGER NOT NULL DEFAULT 0;' },
                { type: 'add', oldNo: null, newNo: 3, text: 'CREATE VIRTUAL TABLE IF NOT EXISTS native_sessions_fts USING fts5(' },
                { type: 'add', oldNo: null, newNo: 4, text: '  session_pk UNINDEXED, title, cwd, transcript_excerpt' },
                { type: 'add', oldNo: null, newNo: 5, text: ');' },
                { type: 'add', oldNo: null, newNo: 6, text: 'CREATE TABLE IF NOT EXISTS turn_fs_snapshots (' },
                { type: 'add', oldNo: null, newNo: 7, text: '  snapshot_id TEXT PRIMARY KEY,' },
                { type: 'add', oldNo: null, newNo: 8, text: '  channel_id TEXT NOT NULL,' },
                { type: 'add', oldNo: null, newNo: 9, text: '  process_run_id TEXT NOT NULL,' },
                { type: 'add', oldNo: null, newNo: 10, text: '  git_tree_oid TEXT NOT NULL,' },
                { type: 'add', oldNo: null, newNo: 11, text: '  created_at TEXT NOT NULL' },
                { type: 'add', oldNo: null, newNo: 12, text: ');' }
              ]
            }
          ]
        },
        'packages/web/src/client/styles/tokens.css': {
          role: 'AR',
          scopes: ['role:AR', 'all_plan'],
          status: 'modified',
          added: 14,
          removed: 11,
          hunks: [
            {
              id: 'h-tok-1',
              header: '@@ -12,10 +12,11 @@ :root',
              lines: [
                { type: 'ctx', oldNo: 12, newNo: 12, text: '  --bg-canvas-dark: #09090B;' },
                { type: 'ctx', oldNo: 13, newNo: 13, text: '  --bg-sidebar-dark: #0E0E11;' },
                { type: 'del', oldNo: 14, newNo: null, text: '  --text-muted-dark: #71717A; /* below WCAG AA */' },
                { type: 'add', oldNo: null, newNo: 14, text: '  --text-muted-dark: #8E8E95; /* WCAG AA verified */' },
                { type: 'del', oldNo: 15, newNo: null, text: '  --font-sans: "Inter", sans-serif;' },
                { type: 'add', oldNo: null, newNo: 15, text: '  --font-sans: "Geist", -apple-system, sans-serif;' }
              ]
            }
          ]
        },
        'packages/daemon/src/server/ws-auth.ts': {
          role: 'BE',
          scopes: ['working_tree'],
          status: 'modified',
          added: 11,
          removed: 3,
          hunks: [
            {
              id: 'h-ws-1',
              header: '@@ -41,9 +41,15 @@ export function resolveReplayCursor',
              lines: [
                { type: 'ctx', oldNo: 41, newNo: 41, text: 'export function resolveReplayCursor(afterSeq: number, latestSeq: number) {' },
                { type: 'del', oldNo: 42, newNo: null, text: '  if (afterSeq > latestSeq) throw new RangeError("cursor out of bounds");' },
                { type: 'add', oldNo: null, newNo: 42, text: '  if (afterSeq > latestSeq) {' },
                { type: 'add', oldNo: null, newNo: 43, text: '    return { startSeq: latestSeq, cursorClamped: true };' },
                { type: 'add', oldNo: null, newNo: 44, text: '  }' },
                { type: 'ctx', oldNo: 45, newNo: 45, text: '  return { startSeq: Math.max(0, afterSeq), cursorClamped: false };' },
                { type: 'ctx', oldNo: 46, newNo: 46, text: '}' }
              ]
            }
          ]
        }
      },
      'ws-q4-strategy': {
        'q4-prd-v2.md': {
          role: 'PM',
          scopes: ['last_turn', 'role:PM', 'all_plan', 'working_tree'],
          status: 'modified',
          added: 24,
          removed: 7,
          hunks: [
            {
              id: 'h-prd-1',
              header: '第 2 章 · 商业化分层与本地数据主权承诺',
              lines: [
                { type: 'ctx', oldNo: 22, newNo: 22, text: '### 个人与独立开发者版（Community Core）' },
                { type: 'del', oldNo: 23, newNo: null, text: '- 免费版限制同时最多接入 2 个本地工具，超出需升级。' },
                { type: 'add', oldNo: null, newNo: 23, text: '- 永久开源免费（$0）：完整开放 6 类本地 Agent 会话检索、场景装配与审阅能力。' },
                { type: 'add', oldNo: null, newNo: 24, text: '- 100% 复用自有订阅额度（BYOS/BYOK），零算力抽成，零云端中转。' },
                { type: 'ctx', oldNo: 25, newNo: 25, text: '' },
                { type: 'ctx', oldNo: 26, newNo: 26, text: '### 企业协作与合规治理版（Enterprise Suite）' },
                { type: 'add', oldNo: null, newNo: 27, text: '- $29 / 席位 / 月（附带满 12 个月永久回退离线许可 Perpetual Fallback）。' },
                { type: 'add', oldNo: null, newNo: 28, text: '- 支持内网私有化业务场景包统一下发、审计留痕与 0 字节云端上传承诺。' }
              ]
            }
          ]
        },
        'pricing-matrix.md': {
          role: 'DA',
          scopes: ['last_turn', 'role:DA', 'all_plan', 'working_tree'],
          status: 'modified',
          added: 18,
          removed: 5,
          hunks: [
            {
              id: 'h-pr-1',
              header: '定价能力对照表 · 数据主权与续费条款',
              lines: [
                { type: 'ctx', oldNo: 8, newNo: 8, text: '| 本地 6 类 Agent 历史会话检索 | 完整支持 | 完整支持 |' },
                { type: 'del', oldNo: 9, newNo: null, text: '| 数据留存策略 | 云端加密同步 | 私有云同步 |' },
                { type: 'add', oldNo: null, newNo: 9, text: '| 数据留存策略 | 100% 本机磁盘 (0 字节上传) | 100% 内网/本机 (满足金融法务合规) |' },
                { type: 'add', oldNo: null, newNo: 10, text: '| 到期离线回退权 | 永久免费 | 满 1 年保留当期版本离线使用权 |' }
              ]
            }
          ]
        }
      }
    },

    /* 6. Native Sessions Index (Honest turn counts & file sizes — zero fabricated token metrics) */
    nativeSessions: [
      {
        id: 'ns-codex-01',
        source: 'codex',
        sourceLabel: 'OpenAI Codex',
        storageBadge: 'JSONL.ZST 透明解压 · state_5.sqlite 对账',
        nativeSessionId: 'rollout-2026-11-28-8f92c1',
        sourcePath: '~/.codex/sessions/2026/11/28/rollout-2026-11-28-8f92c1.jsonl.zst',
        cwd: 'D:/project/agent-delegate',
        gitBranch: 'feat/worktree-gc',
        title: '排查 Windows 下 NTFS Junction 软链清理残留与 ZDR 推理块跳过',
        turnCount: 14,
        endReason: 'interrupted',
        endReasonLabel: '中断（工具未配对）',
        supportsNativeResume: true,
        resumeCmd: 'codex fork rollout-2026-11-28-8f92c1 -C <worktree>',
        updatedAt: '今天 18:42',
        branches: ['main'],
        transcript: [
          { role: 'user', time: '18:10', text: '在 Windows 11 宿主机上清理子任务工作树后，`.claude/skills/` 下的 NTFS Junction 有时触发 EPERM，帮我定位 `win32-spawn.ts` 和 `skill-mounter.ts`。' },
          { role: 'assistant', time: '18:12', encryptedReasoning: true, text: '已定位根因：在 Windows 下对目录联接点直接调用 `fs.rm(dir, { recursive: true })` 会递归遍历并尝试删除源技能库文件；必须先通过 `fs.lstat` 判定 `isSymbolicLink()` 后调用 `fs.unlink` 仅解除联接点。', tools: ['Read packages/daemon/src/sandbox/skill-mounter.ts', 'Edit packages/daemon/src/sandbox/skill-mounter.ts (+19 -4)'] },
          { role: 'user', time: '18:38', text: '补一个覆盖 Windows Junction 与 POSIX Symlink 的跨平台单测，确保解除联接后中央库 `~/.agent-delegate/library/skills/` 完好无损。' },
          { role: 'assistant', time: '18:42', interrupted: true, text: '正在编写 `tests/skill-mounter-junction.test.ts` 并执行验证（会话在工具调用 `pnpm test` 返回前被终端关闭中断）。', tools: ['Write packages/daemon/src/sandbox/skill-mounter-junction.test.ts (未完成验证)'] }
        ],
        briefing: {
          sizeLabel: '2.6 KiB',
          objective: '修复 Windows 宿主卸载 Worktree 时 NTFS Junction 导致 EPERM 残留问题，并补齐跨平台不误删源库单测。',
          changedFiles: ['packages/daemon/src/sandbox/skill-mounter.ts (已修改)', 'packages/daemon/src/sandbox/skill-mounter-junction.test.ts (待运行)'],
          conclusions: [
            '必须用 fs.lstat().isSymbolicLink() 区分目录联接与实体目录，优先 fs.unlink 卸载',
            '中央库 ~/.agent-delegate/library/skills/ 零修改校验尚未完成测试断言',
            '中断原因：interrupted（测试命令未返回即退出）'
          ],
          gitStatusHint: 'M packages/daemon/src/sandbox/skill-mounter.ts\n?? packages/daemon/src/sandbox/skill-mounter-junction.test.ts'
        }
      },
      {
        id: 'ns-claude-02',
        source: 'claude-code',
        sourceLabel: 'Claude Code',
        storageBadge: 'JSONL 对话树 · 分片合并还原',
        nativeSessionId: 'c94a1f02-7e31-4b88-90aa',
        sourcePath: '~/.claude/projects/-D-project-agent-delegate/c94a1f02.jsonl',
        cwd: 'D:/project/agent-delegate',
        gitBranch: 'main',
        title: '设计 SQLite FTS5 全文索引虚表与游标增量扫描水位线',
        turnCount: 22,
        endReason: 'completed',
        endReasonLabel: '已完成',
        supportsNativeResume: true,
        resumeCmd: 'claude --resume c94a1f02-7e31-4b88-90aa --fork-session',
        updatedAt: '今天 16:15',
        branches: ['main', 'branch-sqlite-triggers'],
        transcript: [
          { role: 'user', time: '15:40', text: '我们需要在不锁死外部 OpenCode / Antigravity WAL 数据库的前提下，对 6 类工具历史对话建立全文索引。' },
          { role: 'assistant', time: '15:44', text: '采用两阶段增量管线：冷启动仅读取 JSONL 首尾 16 KiB 提取 `cwd`、`gitBranch` 与结束原因，后台由 `byte-offset-streamer.ts` 按字节偏移水位线异步灌入 `native_sessions_fts`。外部 SQLite 一律使用 `readOnly: true` 连接。', tools: ['Read packages/daemon/src/drivers/byte-offset-streamer.ts', 'Read packages/daemon/src/db/migrations.ts'] }
        ],
        briefing: {
          sizeLabel: '2.9 KiB',
          objective: '完成 NativeSessionIndexer 两阶段扫描与 SQLite FTS5 增量索引方案设计。',
          changedFiles: ['docs/design/v4-fts5-notes.md (已归档)'],
          conclusions: [
            '严禁从编码目录名反向解码 cwd，统一读取 JSONL 首行 cwd + fs.realpath 归一化',
            '外部 SQLite 仅以 readOnly: true 打开，保护 WAL 并发写入',
            '两阶段索引：16 KiB 首尾快扫 + 后台异步 FTS5 增量灌库'
          ],
          gitStatusHint: 'working tree clean (HEAD at 9f31c0a)'
        }
      },
      {
        id: 'ns-cursor-03',
        source: 'cursor',
        sourceLabel: 'Cursor IDE',
        storageBadge: 'IDE state.vscdb（封闭存储 · 仅简报接力）',
        nativeSessionId: 'composerData:8b12f9d4',
        sourcePath: '~/AppData/Roaming/Cursor/User/globalStorage/state.vscdb',
        cwd: 'D:/project/agent-delegate',
        gitBranch: 'feat/ui-tokens',
        title: '重构右侧审阅面板 Split 并排视图与行内批注焦点管理',
        turnCount: 19,
        endReason: 'error_cascade',
        endReasonLabel: '连续报错（3+ 次）',
        supportsNativeResume: false,
        resumeBlockedReason: 'Cursor IDE state.vscdb 与 cursor-agent CLI 会话不互通，强传 IDE ID 无法加载且可能损坏转录；请使用「生成简报转交」无损升维至 Agent-Delegate。',
        resumeCmd: null,
        updatedAt: '昨天 23:18',
        branches: ['main'],
        transcript: [
          { role: 'user', time: '22:50', text: '在并排 Diff 视图中，左侧悬停经常被右侧定位层遮挡，帮我改用独立 Flex 列布局。' },
          { role: 'assistant', time: '22:56', text: '已改为独立 Flex 列，但在 ResizeObserver 回调中连续触发布局循环报错。', tools: ['Edit DiffReviewPane.tsx (error_cascade: ResizeObserver loop limit exceeded)'] }
        ],
        briefing: {
          sizeLabel: '3.2 KiB',
          objective: '从 Cursor IDE 接力救援：解决 Split Diff 面板 ResizeObserver 循环抖动并改为纯 CSS Grid 行对齐。',
          changedFiles: ['packages/web/src/client/components/right/DiffReviewPane.tsx (已修改)'],
          conclusions: [
            '独立 Flex 列布局已彻底消除左侧悬停遮挡',
            '中断原因：error_cascade（连续 3 次 ResizeObserver loop 报错）',
            '建议转交 Main Planner 或 FE 改用纯 CSS Grid 同步双栏行高'
          ],
          gitStatusHint: 'M packages/web/src/client/components/right/DiffReviewPane.tsx'
        }
      },
      {
        id: 'ns-opencode-04',
        source: 'opencode',
        sourceLabel: 'OpenCode',
        storageBadge: 'SQLite WAL · 已过滤 2 条 Compaction 行',
        nativeSessionId: 'ses_01JD98KM4X',
        sourcePath: '%LOCALAPPDATA%/opencode/opencode.db',
        cwd: 'D:/project/agent-delegate',
        gitBranch: 'feat/opencode-v2',
        title: '适配 OpenCode v2 mcp.servers 对象格式与本地 Ollama 探测',
        turnCount: 11,
        endReason: 'completed',
        endReasonLabel: '已完成',
        supportsNativeResume: true,
        resumeCmd: 'opencode run --session ses_01JD98KM4X --fork',
        updatedAt: '昨天 15:04',
        branches: ['main'],
        transcript: [
          { role: 'user', time: '14:40', text: '检查 OpenCode v2 `opencode.jsonc` 中 `mcp.servers.<id>` 的环境变量占位写法，并探测本机 11434 端口的 Ollama 模型。' },
          { role: 'assistant', time: '14:45', compactionFiltered: 2, text: '确认 OpenCode v2 采用单花括号 `"{env:KEY}"` 与 `"type": "local"` 命令数组，且剔除 `"disabled": true` 条目。检索时已自动过滤 2 条内部合成的 `type="compaction"` 伪用户行。', tools: ['Read ~/.config/opencode/opencode.jsonc', 'HTTP GET http://127.0.0.1:11434/api/tags'] }
        ],
        briefing: {
          sizeLabel: '2.1 KiB',
          objective: '完成 OpenCode v2 配置转译规则与本地 Ollama/LM Studio 探测对接。',
          changedFiles: ['packages/daemon/src/doctor/model-probe-service.ts'],
          conclusions: ['OpenCode v2 使用 "{env:KEY}" 单花括号语法', '查询 opencode.db 时显式过滤 compaction 合成行'],
          gitStatusHint: 'working tree clean'
        }
      },
      {
        id: 'ns-pi-05',
        source: 'pi',
        sourceLabel: 'Pi Coding Agent',
        storageBadge: 'JSONL 会话树 v3 · 2 个探索分支',
        nativeSessionId: '2026-12-01_pi_77a1e',
        sourcePath: '~/.pi/agent/sessions/--D-Documents-Q4-产品战略与合规报告--/2026-12-01_pi_77a1e.jsonl',
        cwd: 'D:/Documents/Q4-产品战略与合规报告',
        gitBranch: null,
        title: '对比企业私有化年费与永久回退许可的采购合规阻力',
        turnCount: 9,
        endReason: 'completed',
        endReasonLabel: '已完成',
        supportsNativeResume: true,
        resumeCmd: 'pi --session ~/.pi/agent/sessions/.../2026-12-01_pi_77a1e.jsonl',
        updatedAt: '2 天前',
        branches: ['main', 'branch-perpetual-fallback'],
        transcript: [
          { role: 'user', time: '10:15', text: '结合金融与法务客户访谈，对比纯年费订阅与永久回退许可在采购法务审批上的差异。' },
          { role: 'assistant', time: '10:18', text: '主干分析建议采用满 1 年永久回退条款以消除供应商锁定顾虑，具体 ARR 敏感性测算待填入 Q3 财务基线表。可切换上方分支对比纯买断推演路径。', tools: ['Read pricing-matrix.md'] }
        ],
        briefing: {
          sizeLabel: '2.2 KiB',
          objective: '将商业化许可模式分析结论同步回 Q4 PRD 文档工作空间。',
          changedFiles: ['pricing-matrix.md'],
          conclusions: ['永久回退许可显著降低企业法务审批对供应商锁定的顾虑', '财务测算留空等待 Q3 基线表导入'],
          gitStatusHint: '非 Git 办公文件夹（原地管理）'
        }
      },
      {
        id: 'ns-agy-06',
        source: 'antigravity',
        sourceLabel: 'Google Antigravity 2.0',
        storageBadge: '双根 SQLite + brain/ 产物 · source=17',
        nativeSessionId: 'agy-conv-3f810c',
        sourcePath: '~/.gemini/antigravity/conversations/agy-conv-3f810c.db',
        cwd: 'D:/project/agent-delegate',
        gitBranch: 'main',
        title: '核验双模色彩令牌 WCAG 2.1 对比度与 @AGENTS.md 桥接策略',
        turnCount: 16,
        endReason: 'abandoned',
        endReasonLabel: '搁置（待续）',
        supportsNativeResume: true,
        resumeCmd: 'agy --conversation agy-conv-3f810c',
        updatedAt: '3 天前',
        branches: ['main'],
        transcript: [
          { role: 'user', time: '11:02', text: '核验暗色侧栏 `#0E0E11` 上使用 `#71717A` 是否达标 WCAG AA 4.5:1。' },
          { role: 'assistant', time: '11:04', text: '按 WCAG 2.1 相对亮度公式计算，`#71717A` 在 `#0E0E11` 上对比度仅 3.99:1（未达标）。提亮至 `#8E8E95` 后对比度提升至 **5.92:1**，已全部通过 AA 核验。', tools: ['Subagent: contrast-auditor (nested in conversation_summaries.db)'] }
        ],
        briefing: {
          sizeLabel: '2.4 KiB',
          objective: '将 WCAG 2.1 对比度修正结果落地到前端设计令牌。',
          changedFiles: ['packages/web/src/client/styles/tokens.css'],
          conclusions: ['暗色 --text-muted 必须提亮至 #8E8E95 (5.92:1 实算通过 WCAG AA)'],
          gitStatusHint: 'M packages/web/src/client/styles/tokens.css'
        }
      }
    ],

    /* 7. Asset Hub — Scenario Profiles, Skills, MCP Servers, Memory & Rules */
    scenarios: [
      {
        id: 'sc-ui-sandbox',
        name: '桌面视觉升级与沙箱审计',
        badge: '工程场景',
        description: '仅在激活时向沙箱叠加 WCAG 色彩规范、双层 Worktree 守卫、按需 Chrome DevTools 工具白名单，以及 BE/FE/SR 角色专项技能。',
        workspaceId: 'ws-agent-delegate',
        memoryBlockIds: ['mem-wcag', 'mem-sandbox'],
        mcpMounts: [
          { mcpId: 'mcp-chrome-devtools', enabledTools: ['take_screenshot', 'evaluate_script', 'list_console_messages'] }
        ],
        roleSkillGrants: [
          { roleId: 'ag-be', skillId: 'sk-tdd', mode: 'ephemeral_session' },
          { roleId: 'ag-fe', skillId: 'sk-modern-web', mode: 'ephemeral_session' },
          { roleId: 'ag-sr', skillId: 'sk-a11y-audit', mode: 'ephemeral_session' }
        ]
      },
      {
        id: 'sc-fintech-audit',
        name: '支付清结算合规审计',
        badge: '金融工程',
        description: '处理账务与幂等对账代码时启用：追加精算定点数与审计留痕规则，按需挂载只读数据库 MCP，为 BE/SR 动态挂载金融安全清单。',
        workspaceId: 'ws-agent-delegate',
        memoryBlockIds: ['mem-fintech'],
        mcpMounts: [
          { mcpId: 'mcp-postgres-ro', enabledTools: ['query_readonly', 'describe_table'] },
          { mcpId: 'mcp-git-inspect', enabledTools: ['git_blame', 'git_log'] }
        ],
        roleSkillGrants: [
          { roleId: 'ag-be', skillId: 'sk-sql-audit', mode: 'ephemeral_session' },
          { roleId: 'ag-sr', skillId: 'sk-owasp-fintech', mode: 'ephemeral_session' }
        ]
      },
      {
        id: 'sc-incident-p0',
        name: '线上故障紧急排障',
        badge: '应急只读',
        description: '排查线上告警时启用：注入先止血、严禁写生产红线，按需唤醒 Sentry 告警追踪工具，并为全体参战角色热挂载根因排查清单。',
        workspaceId: 'ws-agent-delegate',
        memoryBlockIds: ['mem-p0-runbook'],
        mcpMounts: [
          { mcpId: 'mcp-sentry', enabledTools: ['get_issue_trace', 'list_recent_events'] }
        ],
        roleSkillGrants: [
          { roleId: 'ALL', skillId: 'sk-root-cause', mode: 'ephemeral_session' }
        ]
      },
      {
        id: 'sc-office-q4',
        name: 'Q4 商业化方案与文档协同',
        badge: '办公场景',
        description: '面向产品、运营与法务文档协作：注入高管汇报口径与数据可追溯规范，按需连接 Drive 文档与表格核验工具，热挂载 PRD 与合规技能。',
        workspaceId: 'ws-q4-strategy',
        memoryBlockIds: ['mem-office-tone'],
        mcpMounts: [
          { mcpId: 'mcp-gdrive-docs', enabledTools: ['read_doc', 'list_folder'] },
          { mcpId: 'mcp-sheets-calc', enabledTools: ['read_range', 'verify_formulas'] }
        ],
        roleSkillGrants: [
          { roleId: 'ag-pm', skillId: 'sk-prd-structured', mode: 'ephemeral_session' },
          { roleId: 'ag-da', skillId: 'sk-compliance-check', mode: 'ephemeral_session' }
        ]
      }
    ],

    skills: [
      { id: 'sk-modern-web', name: 'modern-web-guidance', description: '现代 HTML/CSS/JS 基线规范（Popover、Dialog、light-dark、Details 动画）', syncMode: 'symlink', hasClaudeSpecific: true, targets: { claude: true, codex: true, opencode: true, pi: true, cursor: true, antigravity: true } },
      { id: 'sk-tdd', name: 'tdd', description: '红-绿-重构测试驱动开发闭环与边界回归断言', syncMode: 'symlink', hasClaudeSpecific: false, targets: { claude: true, codex: true, opencode: true, pi: false, cursor: true, antigravity: true } },
      { id: 'sk-code-review', name: 'code-review', description: '双轴代码审查：工程规范一致 + 需求规格完备', syncMode: 'symlink', hasClaudeSpecific: true, targets: { claude: true, codex: true, opencode: false, pi: false, cursor: true, antigravity: true } },
      { id: 'sk-grilling', name: 'grilling', description: '方案边界追问与关键假设压力测试', syncMode: 'symlink', hasClaudeSpecific: false, targets: { claude: true, codex: true, opencode: true, pi: true, cursor: false, antigravity: true } },
      { id: 'sk-sql-audit', name: 'sql-audit', description: 'SQLite WAL 与关系库索引锁竞争静态审计', syncMode: 'copy', hasClaudeSpecific: false, targets: { claude: true, codex: true, opencode: false, pi: false, cursor: false, antigravity: false } },
      { id: 'sk-owasp-fintech', name: 'owasp-fintech', description: '金融账务幂等性、越界路径与零明文密钥安全清单', syncMode: 'symlink', hasClaudeSpecific: true, targets: { claude: true, codex: false, opencode: false, pi: false, cursor: false, antigravity: true } },
      { id: 'sk-a11y-audit', name: 'a11y-audit', description: 'WCAG 2.1 AA/AAA 对比度与全键盘焦点可达性核验', syncMode: 'symlink', hasClaudeSpecific: false, targets: { claude: true, codex: true, opencode: true, pi: false, cursor: true, antigravity: true } },
      { id: 'sk-prd-structured', name: 'prd-structured', description: '结构化 PRD 撰写、痛点拆解与指标口径定义', syncMode: 'symlink', hasClaudeSpecific: false, targets: { claude: true, codex: false, opencode: false, pi: true, cursor: false, antigravity: true } },
      { id: 'sk-compliance-check', name: 'compliance-check', description: '商业合同、SLA 承诺与数据本地化隐私条款交叉审查', syncMode: 'symlink', hasClaudeSpecific: false, targets: { claude: true, codex: false, opencode: false, pi: true, cursor: false, antigravity: false } },
      { id: 'sk-root-cause', name: 'root-cause-triage', description: 'P0 线上故障时间线重构、止血决策与根因归档', syncMode: 'symlink', hasClaudeSpecific: false, targets: { claude: true, codex: true, opencode: true, pi: false, cursor: false, antigravity: true } }
    ],

    agentDefaultAutoReceive: {
      claude: true,
      codex: true,
      opencode: false,
      pi: false,
      cursor: true,
      antigravity: true
    },

    mcpServers: [
      {
        id: 'mcp-chrome-devtools',
        name: 'chrome-devtools',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'chrome-devtools-mcp@latest'],
        envKeys: [],
        toolsCount: 24,
        statefulness: 'session_scoped',
        routeViaHub: true,
        hubRunning: true,
        idleStatus: '按工作树隔离 · 运行中',
        targets: { claude: true, codex: true, opencode: true, pi: false, cursor: true, antigravity: true }
      },
      {
        id: 'mcp-postgres-ro',
        name: 'postgres-ro',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-postgres-readonly'],
        envKeys: ['PG_READONLY_DSN'],
        toolsCount: 6,
        statefulness: 'stateless',
        routeViaHub: true,
        hubRunning: false,
        idleStatus: '待机（场景触发后冷启）',
        targets: { claude: true, codex: true, opencode: false, pi: false, cursor: false, antigravity: false }
      },
      {
        id: 'mcp-sentry',
        name: 'sentry-mcp',
        transport: 'http',
        url: 'https://mcp.sentry.io/mcp',
        bearerEnvVar: 'SENTRY_AUTH_TOKEN',
        envKeys: ['SENTRY_AUTH_TOKEN'],
        toolsCount: 14,
        statefulness: 'stateless',
        routeViaHub: true,
        hubRunning: true,
        idleStatus: '共享单例 · 10m 空闲回收',
        targets: { claude: true, codex: true, opencode: true, pi: true, cursor: true, antigravity: true }
      },
      {
        id: 'mcp-git-inspect',
        name: 'git-inspect',
        transport: 'stdio',
        command: 'node',
        args: ['~/.agent-delegate/mcp/git-inspect.mjs'],
        envKeys: [],
        toolsCount: 8,
        statefulness: 'stateless',
        routeViaHub: true,
        hubRunning: true,
        idleStatus: '共享单例 · 运行中',
        targets: { claude: true, codex: true, opencode: true, pi: true, cursor: false, antigravity: true }
      },
      {
        id: 'mcp-gdrive-docs',
        name: 'gdrive-docs',
        transport: 'stdio',
        command: 'gdrive-mcp',
        args: ['--readonly'],
        envKeys: ['GDRIVE_OAUTH_PROFILE'],
        toolsCount: 11,
        statefulness: 'stateless',
        routeViaHub: true,
        hubRunning: false,
        idleStatus: '办公场景按需拉起',
        targets: { claude: true, codex: false, opencode: false, pi: true, cursor: false, antigravity: true }
      },
      {
        id: 'mcp-sheets-calc',
        name: 'sheets-calc',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@local/sheets-formula-mcp'],
        envKeys: [],
        toolsCount: 5,
        statefulness: 'stateless',
        routeViaHub: true,
        hubRunning: false,
        idleStatus: '办公场景按需拉起',
        targets: { claude: true, codex: false, opencode: false, pi: true, cursor: false, antigravity: false }
      }
    ],

    memoryBlocks: [
      {
        id: 'mem-agents-root',
        title: '项目共享工程基线 (AGENTS.md)',
        scope: 'project',
        path: 'D:/project/agent-delegate/AGENTS.md',
        bytes: 6840,
        lines: 118,
        claudeBridgeInjected: true,
        cursorMdMirrored: true,
        syncStatus: 'clean',
        content: '<!-- agent-delegate:begin id="agents-bridge" -->\n@AGENTS.md\n<!-- agent-delegate:end -->\n\n# 核心工程守卫\n- Node.js >= 22.19, 零 node-gyp 原生编译依赖\n- 外部 SQLite 一律只读模式打开 (readOnly: true)\n- 业务仓库零污染：沙箱资产统一挂载于 ~/.agent-delegate/sandboxes/'
      },
      {
        id: 'mem-wcag',
        title: '双模色彩与 WCAG 对比度铁律',
        scope: 'scenario',
        path: '~/.agent-delegate/library/memory/wcag-studio.md',
        bytes: 2450,
        lines: 46,
        claudeBridgeInjected: false,
        cursorMdMirrored: true,
        syncStatus: 'clean',
        content: '# 桌面视觉与可读性守卫\n- 亮色主画布 #FFFFFF / 侧栏 #F8F9FA；暗色主画布 #09090B / 侧栏 #0E0E11（禁用纯黑 #000000）\n- 暗色 --text-muted 使用 #8E8E95（实算对比度 5.92:1），禁用 #71717A\n- 字体采用原生清晰无衬线栈（Segoe UI Variable / Noto Sans SC / Cascadia Mono），正文 15px，严禁嵌套卡片与微缩 12px 界面文字'
      },
      {
        id: 'mem-sandbox',
        title: '双层 Worktree 零污染守卫规范',
        scope: 'scenario',
        path: '~/.agent-delegate/library/memory/worktree-guard.md',
        bytes: 1840,
        lines: 34,
        claudeBridgeInjected: false,
        cursorMdMirrored: false,
        syncStatus: 'external_modified',
        externalSource: '~/.claude/CLAUDE.md',
        externalDiffPreview: '+ 补充：Windows 宿主解除 NTFS Junction 优先使用 fs.unlink 而非递归 rm',
        content: '# 双层 Worktree 守卫\n- 所有子工作树均以 Detached HEAD 创建，避免同分支检出锁冲突\n- Last Turn 快照必须通过临时 GIT_INDEX_FILE 执行 git write-tree'
      },
      {
        id: 'mem-fintech',
        title: '支付清结算幂等与精算规范',
        scope: 'scenario',
        path: '~/.agent-delegate/library/memory/fintech-ledger.md',
        bytes: 3120,
        lines: 58,
        claudeBridgeInjected: false,
        cursorMdMirrored: false,
        syncStatus: 'clean',
        content: '# 支付清结算红线\n- 所有金额计算严禁 IEEE-754 浮点运算，必须采用整型分或 Decimal 定点数\n- 任何账务写入接口强制携带 Idempotency-Key 并落盘审计流水'
      },
      {
        id: 'mem-p0-runbook',
        title: 'P0 线上故障止血与只读铁律',
        scope: 'scenario',
        path: '~/.agent-delegate/library/memory/p0-runbook.md',
        bytes: 1520,
        lines: 29,
        claudeBridgeInjected: false,
        cursorMdMirrored: false,
        syncStatus: 'clean',
        content: '# P0 故障排查协议\n- 严禁对生产数据库或集群发起任何写操作，所有查询限制 LIMIT 200\n- 先输出止血建议，再做深度根因链路分析'
      },
      {
        id: 'mem-office-tone',
        title: '高管汇报口径与数据追溯规范',
        scope: 'scenario',
        path: '~/.agent-delegate/library/memory/office-prd-tone.md',
        bytes: 1640,
        lines: 31,
        claudeBridgeInjected: false,
        cursorMdMirrored: false,
        syncStatus: 'conflict',
        externalSource: 'D:/Documents/Q4-产品战略与合规报告/品牌口径.md',
        externalDiffPreview: '中央库：强调 100% 本地零上传\n外部磁盘修改：补充「支持企业自建内网镜像仓库分发技能包」',
        content: '# 办公文档写作规范\n- 结论先行，核心指标附带来源表格或占位标记，严禁编造数字\n- 定价口径统一标注 USD 与是否含永久回退离线许可'
      }
    ],

    backups: [
      { id: 'bk-30', time: '今天 21:50', target: '~/.codex/config.toml', note: 'TOML AST 补丁写入 [mcp_servers.chrome-devtools]（保留原有注释）' },
      { id: 'bk-29', time: '今天 21:12', target: 'D:/project/agent-delegate/CLAUDE.md', note: '自动注入 @AGENTS.md 桥接防屏蔽区块' },
      { id: 'bk-28', time: '今天 19:05', target: '~/.config/opencode/opencode.jsonc', note: 'jsonc-parser 增量更新 mcp.servers.sentry-mcp' },
      { id: 'bk-27', time: '昨天 22:30', target: '~/.claude.json', note: '撤回临时技能同步（精准擦除受管键）' }
    ]
  };

  global.INITIAL_STATE = INITIAL_STATE;
})(window);
