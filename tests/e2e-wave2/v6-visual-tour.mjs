// Presence v6 visual tour — boots the real daemon + built web SPA against deterministic
// fake CLI scenarios, seeds realistic product states, and captures screenshots for visual acceptance.
//
// Usage: node tests/e2e-wave2/v6-visual-tour.mjs
// Output: docs/design/2026-experience-redesign/evidence/impl-v6/ (override with V6_TOUR_OUT)
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.V6_TOUR_OUT
  ? path.resolve(process.env.V6_TOUR_OUT)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/impl-v6');
fs.mkdirSync(OUT, { recursive: true });

const startedAt = Date.now();
const captured = [];
const failures = [];
const pageErrors = [];
const consoleErrors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  console.log('[v6tour]', ...args);
}

function recordFailure(name, err) {
  const message = err instanceof Error ? err.message : String(err);
  failures.push({ name, message });
  log(`[STEP FAILED] ${name}: ${message}`);
}

const VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 900, height: 800 },
  { width: 390, height: 844 },
];

const RICH_MARKDOWN = [
  '# 渲染管线重构说明',
  '',
  '这是 **Parser 归一化** 与 `render` 输出阶段的一份评审摘要，混合中文排版与 English technical terms，用于检查长文阅读体验与段落节奏。',
  '',
  '## 目标与边界',
  '',
  '- 将 CRLF / CR 行尾统一收敛到 `parse()` 一处处理',
  '- `render()` 只负责补齐末尾换行，不再重复清洗',
  '  1. 保持现有函数签名为 `parse(input: string)`',
  '  2. 不改变 DOM 与文件输出格式',
  '- 参考规范：[CommonMark Spec](https://spec.commonmark.org/0.31.2/) 以及一份很长的内部文档链接 <https://docs.example.internal/platform/architecture/2026/rendering-pipeline-normalization-and-line-ending-handling-guidelines?revision=2026-02-14&highlight=parser%2Crender>',
  '  - 子项 A：UTF-8 与 BOM 保持原样',
  '  - 子项 B：空行数量不折叠',
  '',
  '> 行尾归一化只做一次：在解析入口做，而不是在渲染出口反复修补。',
  '',
  '## 接口对照',
  '',
  '| 阶段 | 输入 | 输出 | 责任 |',
  '| --- | --- | --- | --- |',
  '| 解析 `parse` | 原始文本 | 归一化行数组 | 处理 CRLF / CR / LF |',
  '| 渲染 `render` | 行数组 | 最终文本 | 补齐结尾换行 |',
  '| 校验 `verify` | 结果文本 | 退出码 | 回归用例比对 |',
  '',
  '## 实现片段',
  '',
  '```ts',
  'export function parse(input: string): string[] {',
  '  return input.replace(/\\r\\n?/g, "\\n").split("\\n");',
  '}',
  '```',
  '',
  '```bash',
  'pnpm --filter @agent-delegate/shared test',
  'node --test dist/engine/parser.test.js',
  '```',
  '',
  '详细说明见 [架构文档](./docs/ARCHITECTURE.md)，也可以直接打开 `docs/ARCHITECTURE.md` 查看工作区内的原始说明。',
].join('\n');

const TOOL_REPLY = [
  '已读取 `README.md` 并完成一次工具调用，没有修改任何文件。',
  '',
  '- 工具：`Read` 读取仓库说明',
  '- 结论：这是本地优先的笔记引擎，解析入口位于 `src/engine/parser.ts`',
].join('\n');

const PLAN_PENDING = {
  title: '渲染管线统一化（待批准）',
  summary: '把行尾归一化收敛到 parser，并让 render 补齐末尾换行；三路并行落地实现、测试与文档。',
  subtasks: [
    {
      id: 'st_pending_parser',
      title: 'parser 归一化 CRLF 并移除 trimEnd',
      prompt: '[scenario:worktree-edit] [edit:src/engine/parser.ts] 归一化 CRLF，移除 trimEnd',
      assigneeRosterId: null,
      allowPaths: ['src/engine/parser.ts'],
      verifyCommand: 'node -e "process.exit(0)"',
    },
    {
      id: 'st_pending_test',
      title: '补充 parser / render 回归用例',
      prompt: '[scenario:worktree-edit] [edit:src/engine/parser.test.ts] 新增 2 个回归用例',
      assigneeRosterId: null,
      allowPaths: ['src/engine/parser.test.ts'],
      verifyCommand: 'node -e "process.exit(0)"',
    },
    {
      id: 'st_pending_docs',
      title: '同步 ARCHITECTURE.md 流程说明',
      prompt: '[scenario:worktree-edit] [edit:docs/ARCHITECTURE.md] 更新架构说明',
      assigneeRosterId: null,
      allowPaths: ['docs/ARCHITECTURE.md'],
      verifyCommand: 'node -e "process.exit(0)"',
    },
  ],
};

const PARSER_AFTER = [
  'export function parse(input: string) {',
  '  // 行尾归一化只在 parser 入口做一次',
  '  return input.replace(/\\r\\n?/g, "\\n").split("\\n");',
  '}',
].join('\n');

const RENDER_AFTER = [
  'export function render(lines: Array<string>) {',
  '  const text = lines.join("\\n");',
  '  return text.endsWith("\\n") ? text : text + "\\n";',
  '}',
].join('\n');

async function main() {
  const browser = await launchChromium();
  let d = null;
  let fresh = null;
  let context = null;

  try {
    d = await startWave2Daemon({ label: 'v6tour', seedAuth: true, env: { FAKE_PI_RPC: '1' } });
    log('daemon up', d.baseUrl);

    const repo = d.createGitRepo({
      label: 'aurora-v6',
      files: {
        'README.md': '# Aurora Notes\n\n本地优先的笔记引擎。\n',
        'src/index.ts': "export { parse } from './engine/parser.js';\nexport { render } from './engine/render.js';\n",
        'src/engine/parser.ts':
          'export function parse(input: string): string[] {\n  return input.split("\\n").map((l) => l.trimEnd());\n}\n',
        'src/engine/render.ts':
          'export function render(lines: string[]): string {\n  return lines.join("\\n");\n}\n',
        'docs/ARCHITECTURE.md': '# 架构\n\n- parser 负责清洗\n- render 负责输出\n',
      },
    });

    const apiJson = async (method, p, body) => {
      const res = await d.api(method, p, body);
      if (res.status >= 400) {
        throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json ?? res.text).slice(0, 400)}`);
      }
      return res.json;
    };

    const poll = async (fn, { timeoutMs = 30_000, intervalMs = 400, label = 'condition' } = {}) => {
      const deadline = Date.now() + timeoutMs;
      let lastErr = null;
      while (Date.now() < deadline) {
        try {
          const value = await fn();
          if (value) return value;
          lastErr = null;
        } catch (err) {
          lastErr = err;
        }
        await sleep(intervalMs);
      }
      throw new Error(
        `Timed out waiting for ${label} within ${timeoutMs}ms${lastErr ? ` (last error: ${lastErr.message})` : ''}`,
      );
    };

    // ── Workspace + roster ────────────────────────────────────────────────
    const ws = (await apiJson('POST', '/api/workspaces', { name: 'Aurora Notes', repoPath: repo.repoDir })).workspace;
    const roster = (await apiJson('GET', '/api/roster-agents')).agents;

    // Built-in presets are seeded disabled in this isolated environment (doctor not yet probed at
    // preset-init time); enable the three presets we use so the tour exercises real preset roles.
    const planner = (await apiJson('PATCH', '/api/roster-agents/preset_main_planner', { enabled: true })).agent;
    const architect = (await apiJson('PATCH', '/api/roster-agents/preset_architect', { enabled: true })).agent;
    const reviewer = (await apiJson('PATCH', '/api/roster-agents/preset_code_reviewer', { enabled: true })).agent;

    const mkAgent = async (payload) => (await apiJson('POST', '/api/roster-agents', payload)).agent;
    const codexWorker = await mkAgent({
      displayName: 'Codex 执行者',
      monogram: 'CX',
      adapterId: 'codex',
      canDelegate: false,
      defaultTrustMode: 'strict',
      specialtySummary: '负责实现子任务',
    });
    const opencodeWorker = await mkAgent({
      displayName: 'OpenCode 执行者',
      monogram: 'OC',
      adapterId: 'opencode',
      canDelegate: false,
      defaultTrustMode: 'strict',
      specialtySummary: '负责实现子任务',
    });
    const piWorker = await mkAgent({
      displayName: 'Pi 执行者',
      monogram: 'PI',
      adapterId: 'pi',
      canDelegate: false,
      defaultTrustMode: 'strict',
      specialtySummary: '负责实现子任务',
    });
    log('roster presets available:', roster.length, 'custom agents ready');

    const pendingPropose = {
      ...PLAN_PENDING,
      subtasks: PLAN_PENDING.subtasks.map((st, idx) => ({
        ...st,
        assigneeRosterId: [codexWorker.id, opencodeWorker.id, piWorker.id][idx] ?? codexWorker.id,
      })),
    };

    // ── 1) Plan awaiting approval (inbox plan card) ───────────────────────
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: pendingPropose },
      default: { scenario: 'worktree-edit' },
    });
    const chPlanPending = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '待批准：渲染管线统一化',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chPlanPending.id}/messages`, {
      content: '把这次重构拆成可并行的子任务，出一份执行计划。',
    });
    const planPending = await poll(
      async () => {
        const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chPlanPending.id}`);
        return (res.plans ?? []).find((p) => p.plannerChannelId === chPlanPending.id && p.status === 'awaiting_approval') ?? null;
      },
      { timeoutMs: 45_000, intervalMs: 500, label: 'pending plan awaiting_approval' },
    );
    log('pending plan', planPending.id, planPending.status);

    // ── 2) Delivery plan: approve → run subtasks → ready_to_merge ─────────
    const deliveryPropose = {
      title: '行尾归一化重构交付',
      summary: '将行尾归一化收敛到 parser，补齐 render 末尾换行并补充回归测试。',
      subtasks: [
        {
          id: 'st_deliv_parser',
          title: 'parser 归一化 CRLF',
          prompt: `[scenario:worktree-edit] [edit:src/engine/parser.ts] [content:${PARSER_AFTER}] 归一化实现`,
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/engine/parser.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
        {
          id: 'st_deliv_render',
          title: 'render 补齐末尾换行',
          prompt: `[scenario:worktree-edit] [edit:src/engine/render.ts] [content:${RENDER_AFTER}] 补齐换行`,
          assigneeRosterId: opencodeWorker.id,
          allowPaths: ['src/engine/render.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: deliveryPropose },
      default: { scenario: 'worktree-edit' },
    });
    const chDelivery = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '交付验收：行尾归一化重构',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chDelivery.id}/messages`, {
      content: '请给出一份可执行的重构计划。',
    });
    const planDelivery = await poll(
      async () => {
        const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chDelivery.id}`);
        return (res.plans ?? []).find((p) => p.plannerChannelId === chDelivery.id && p.status === 'awaiting_approval') ?? null;
      },
      { timeoutMs: 45_000, intervalMs: 500, label: 'delivery plan awaiting_approval' },
    );
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: deliveryPropose },
      default: { scenario: 'worktree-edit' },
    });
    const approveRes = await apiJson('POST', `/api/plans/${planDelivery.id}/approve`, { baselineMode: 'clean_head' });
    log('approve delivery plan:', JSON.stringify({ status: approveRes?.plan?.status ?? approveRes?.status ?? null }).slice(0, 200));
    const deliveryReady = await poll(
      async () => {
        const detail = await apiJson('GET', `/api/plans/${planDelivery.id}`);
        return detail.plan.status === 'ready_to_merge' ? detail : null;
      },
      { timeoutMs: 150_000, intervalMs: 1_000, label: 'delivery plan ready_to_merge' },
    );
    log('delivery plan ready', planDelivery.id, deliveryReady.plan.status, 'subtasks:', deliveryReady.subtasks?.map((s) => s.status).join(','));

    // ── 3) Escape ("later") plan with pi out-of-scope write ───────────────
    const escapePropose = {
      title: '越界写入演示',
      summary: 'Pi 执行者尝试写入允许路径之外的文件，用于演示「稍后查看」的事后越界事实卡。',
      subtasks: [
        {
          id: 'st_escape_oob',
          title: '越界写入 src/index.ts',
          prompt: 'PI_SMOKE_WRITE:outside-forbidden.txt 越界写',
          assigneeRosterId: piWorker.id,
          allowPaths: ['src/index.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: escapePropose },
      default: { scenario: 'worktree-edit' },
    });
    const chEscape = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '越界事实：Pi 写入范围外文件',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chEscape.id}/messages`, {
      content: '出一份越界演示计划。',
    });
    const planEscape = await poll(
      async () => {
        const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chEscape.id}`);
        return (res.plans ?? []).find((p) => p.plannerChannelId === chEscape.id && p.status === 'awaiting_approval') ?? null;
      },
      { timeoutMs: 45_000, intervalMs: 500, label: 'escape plan awaiting_approval' },
    );
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: escapePropose },
      default: { scenario: 'worktree-edit' },
    });
    await apiJson('POST', `/api/plans/${planEscape.id}/approve`, { baselineMode: 'clean_head' });
    // Report an unavailable Pi fixture as a failed check, but still exercise the
    // independently seeded conversation, review and settings screens.
    // The RPC simulator uses strict approval. Resolve only this single synthetic
    // write inside the disposable subtask worktree. The post-run allowPaths
    // audit must still reject it before it reaches the sample project's branch.
    const expectedFile = path.resolve(d.stateDir, 'worktrees', 'subtasks', planEscape.id,
      'st_escape_oob', 'outside-forbidden.txt');
    let approved = false;
    const piRun = await poll(
      async () => {
        const detail = await apiJson('GET', `/api/plans/${planEscape.id}`);
        if (!approved) {
          const { requests } = await apiJson('GET', '/api/permissions');
          const request = requests.find((p) =>
            p.status === 'pending' && p.adapterId === 'pi' && p.workspaceId === ws.id &&
            p.subtaskId === 'st_escape_oob' && p.agentId === piWorker.id && p.toolName === 'write' &&
            p.targetPaths?.length === 1 && path.resolve(p.targetPaths[0]) === expectedFile);
          if (request) {
            await apiJson('POST', `/api/permissions/${encodeURIComponent(request.requestId)}/resolve`,
              { decision: 'allow_once', reason: 'Visual tour fixture in disposable worktree' });
            approved = true;
          }
        }
        return (detail.runs ?? []).find((r) => r.adapterId === 'pi' &&
          ((r.outOfScopePaths ?? []).length > 0 || r.status === 'failed'));
      },
      { timeoutMs: 120_000, intervalMs: 1_000, label: 'escape pi outOfScopePaths' },
    );
    if (approved && piRun.outOfScopePaths?.includes('outside-forbidden.txt')) {
      log('escape plan recorded out-of-scope run');
    } else {
      recordFailure('escape pi outOfScopePaths', new Error(piRun.errorMessage || 'Pi failed before recording paths'));
    }

    // ── 4) Rich Markdown reading thread ───────────────────────────────────
    d.setScenario({
      [planner.adapterId]: { scenario: 'happy-chat', replyText: RICH_MARKDOWN },
      default: { scenario: 'happy-chat', replyText: '收到。' },
    });
    const chMarkdown = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: 'Markdown 阅读样例',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chMarkdown.id}/messages`, {
      content: '请用一段完整的 Markdown 回复，覆盖标题、表格、代码块、嵌套列表、引用、链接和混合中英文排版。',
    });
    await poll(
      async () => {
        const msgs = (await apiJson('GET', `/api/channels/${chMarkdown.id}/messages`)).messages ?? [];
        return msgs.some((m) => m.senderType === 'agent' && m.content.includes('渲染管线重构说明'));
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'rich markdown agent reply' },
    );

    // ── 5) Tool-call thread ───────────────────────────────────────────────
    d.setScenario({
      [planner.adapterId]: { scenario: 'happy-tools', replyText: TOOL_REPLY },
      default: { scenario: 'happy-tools', replyText: TOOL_REPLY },
    });
    const chTools = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '工具调用演示',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chTools.id}/messages`, {
      content: '读取 README 并告诉我仓库的用途。',
    });
    await poll(
      async () => {
        const msgs = (await apiJson('GET', `/api/channels/${chTools.id}/messages`)).messages ?? [];
        return msgs.some((m) => m.senderType === 'agent' && m.content.includes('已读取'));
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'tool-call agent reply' },
    );

    // ── 6) Permission requests (one kept pending, one resolved via UI) ────
    const chPermMain = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '权限审批：推送远端',
        plannerAgentId: planner.id,
      })
    ).channel;
    const chPermDone = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '权限审批：清理缓存',
        plannerAgentId: planner.id,
      })
    ).channel;
    d.setScenario({
      'claude-code': {
        scenario: 'permission-hang',
        permissionTool: {
          toolName: 'Bash',
          input: { command: 'git push origin main', description: 'Push integration branch to remote repository' },
        },
      },
      default: { scenario: 'permission-hang' },
    });
    await apiJson('POST', '/api/driver-runs', {
      adapterId: 'claude-code',
      rosterAgentId: planner.id,
      prompt: '[scenario:permission-hang] 把集成工作树推到远端',
      cwd: repo.repoDir,
      trustMode: 'strict',
      allowPaths: ['src/engine/parser.ts'],
      workspaceId: ws.id,
      channelId: chPermMain.id,
    });
    await poll(
      async () => {
        const res = await apiJson('GET', '/api/permissions');
        return (res.requests ?? []).some((p) => p.status === 'pending' && p.channelId === chPermMain.id);
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'pending permission main' },
    );
    d.setScenario({
      'claude-code': {
        scenario: 'permission-hang',
        permissionTool: {
          toolName: 'Bash',
          input: { command: 'rm -rf /tmp/ad-cache /tmp/ad-tmp', description: 'Clean temporary build cache directories' },
        },
      },
      default: { scenario: 'permission-hang' },
    });
    await apiJson('POST', '/api/driver-runs', {
      adapterId: 'claude-code',
      rosterAgentId: planner.id,
      prompt: '[scenario:permission-hang] 清理临时缓存目录',
      cwd: repo.repoDir,
      trustMode: 'strict',
      allowPaths: ['src/engine/parser.ts'],
      workspaceId: ws.id,
      channelId: chPermDone.id,
    });
    await poll(
      async () => {
        const res = await apiJson('GET', '/api/permissions');
        return (res.requests ?? []).some((p) => p.status === 'pending' && p.channelId === chPermDone.id);
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'pending permission done' },
    );
    log('permission requests pending');

    // ── 7) Roundtable debate room ─────────────────────────────────────────
    // NOTE: the default `rfc-debate-synthesize` reply starts with `[rebuttal:...]`, which the SPA
    // internal-text classifier hides as a router marker. Supply explicit visible debate replies so
    // the roundtable transcript renders real multi-participant turns.
    const ROOM_PRO_REPLY = [
      '正方立场：归一化应该留在 `parser`。',
      '',
      '1. **单一入口**：`parse()` 是唯一接触原始文本的函数，清洗一次即可覆盖所有调用方。',
      '2. **render 只负责输出**：补齐末尾换行是可逆的显示约定，不应再理解 CRLF。',
      '3. **回归可控**：现有 parser 用例可以直接断言行尾行为，改动面最小。',
    ].join('\n');
    const ROOM_CON_REPLY = [
      '反方质疑：把归一化全部压在 parser 有两个隐藏假设。',
      '',
      '- 假设所有输入都经过 `parse()`；如果 `render()` 被单独调用，CRLF 会直接泄漏到输出。',
      '- 回滚路径不清晰：parser 改动影响历史快照比对，需要明确的回退预案。',
      '- 测试需要覆盖 CR-only 与混合行尾，否则回归用例会漏掉边界。',
    ].join('\n');
    const room = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '架构红蓝评审：归一化归属',
        defaultResponderMode: 'member',
        defaultResponderMemberId: planner.id,
        roomMode: 'debate',
        members: [
          { rosterAgentId: planner.id, roleInRoom: '主规划者' },
          { rosterAgentId: architect.id, roleInRoom: '架构' },
          { rosterAgentId: reviewer.id, roleInRoom: '安全' },
        ],
      })
    ).channel;
    const sendRoomAndWait = async (content, expectedAgentId) => {
      const before = ((await apiJson('GET', `/api/channels/${room.id}/messages`)).messages ?? []).length;
      await apiJson('POST', `/api/channels/${room.id}/messages`, { content });
      await poll(
        async () => {
          const msgs = (await apiJson('GET', `/api/channels/${room.id}/messages`)).messages ?? [];
          return msgs.slice(before).some((m) => m.senderType === 'agent' && m.senderAgentId === expectedAgentId);
        },
        { timeoutMs: 45_000, intervalMs: 500, label: `room reply from ${expectedAgentId}` },
      );
    };
    d.setScenario({ default: { scenario: 'rfc-debate-synthesize', replyText: ROOM_PRO_REPLY } });
    await sendRoomAndWait('@"Main Planner" 请先给出正方立场：把归一化留在 parser 的三个理由。', planner.id);
    d.setScenario({ default: { scenario: 'rfc-debate-synthesize', replyText: ROOM_CON_REPLY } });
    await sendRoomAndWait('@"Architect" 请从反方质疑这个方案，指出隐藏假设与回滚风险。', architect.id);
    await apiJson('POST', `/api/channels/${room.id}/messages`, {
      content: '@"Security Reviewer" 安全边界上还有哪些未决问题？',
      triggerTurnLoop: false,
    });
    const roomMessages = (await apiJson('GET', `/api/channels/${room.id}/messages`)).messages ?? [];
    log(
      'roundtable seeded',
      room.id,
      'messages:',
      roomMessages.map((m) => `${m.senderType}:${m.senderAgentId ?? ''}`).join(','),
    );

    // ── 8) Running / mid-stream thread (midflight-steer waits mid-turn) ───
    d.setScenario({
      [planner.adapterId]: { scenario: 'midflight-steer' },
      default: { scenario: 'midflight-steer' },
    });
    const chRunning = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '流式长跑线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chRunning.id}/messages`, {
      content: '[scenario:midflight-steer] 先输出阶段进度，然后等待我的插话。',
    });
    await sleep(2500);
    log('running thread started', chRunning.id);
    // Dedicated empty thread used to start a mid-flight turn from the UI while the page is open
    // (live WS events then drive the in-progress transcript rendered on screen).
    const chLiveDemo = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '流式实时演示',
        plannerAgentId: planner.id,
      })
    ).channel;
    log('live demo thread ready', chLiveDemo.id);

    // ── 9) Failed turn (rate-limit) ───────────────────────────────────────
    d.setScenario({
      [planner.adapterId]: {
        scenario: 'rate-limit',
        errorMessage: '429 Too Many Requests: rate_limit_error - usage limit exceeded, retry after 60s',
      },
      default: { scenario: 'rate-limit' },
    });
    const chError = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '限流失败演示',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chError.id}/messages`, {
      content: '生成一份发布说明。',
    });
    await poll(
      async () => {
        const msgs = (await apiJson('GET', `/api/channels/${chError.id}/messages`)).messages ?? [];
        return msgs.length > 1 && msgs.some((m) => m.senderType !== 'user');
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'rate-limit failed turn persisted' },
    ).catch((err) => log('warning: failed turn poll', err.message));
    await sleep(1000);
    log('seeding complete');

    // ══════════════════════════ BROWSER TOUR ══════════════════════════════
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
      log('[pageerror]', String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    const shot = async (name, { saveText = true } = {}) => {
      const file = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: file, fullPage: false });
      captured.push(`${name}.png`);
      if (saveText) {
        try {
          const text = await page.evaluate(() => document.body.innerText);
          fs.writeFileSync(path.join(OUT, `${name}.txt`), text, 'utf8');
          captured.push(`${name}.txt`);
        } catch (err) {
          log(`[warn] could not save innerText for ${name}: ${err.message}`);
        }
      }
      log(`[shot] ${name}`);
    };

    const step = async (name, fn) => {
      try {
        await fn();
      } catch (err) {
        recordFailure(name, err);
        try {
          await page.screenshot({ path: path.join(OUT, `FAILED-${name}.png`), fullPage: false });
        } catch {
          // Ignore screenshot errors while already failing.
        }
      }
    };

    const waitFor = async (fn, { timeoutMs = 20_000, intervalMs = 200, label = 'ui condition' } = {}) => {
      const deadline = Date.now() + timeoutMs;
      let lastErr = null;
      while (Date.now() < deadline) {
        try {
          const val = await fn();
          if (val) return val;
          lastErr = null;
        } catch (err) {
          lastErr = err;
        }
        await page.waitForTimeout(intervalMs);
      }
      throw new Error(`UI wait timed out for ${label} (${timeoutMs}ms)${lastErr ? `: ${lastErr.message}` : ''}`);
    };

    const setViewport = async (width, height) => {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(350);
    };

    const openInbox = async () => {
      const already = await page.locator('#view-inbox').count();
      if (already === 0) {
        await page.locator('#nav-surface-inbox').click();
      }
      await page.locator('#view-inbox').waitFor({ timeout: 15_000 });
      await page.waitForTimeout(600);
    };

    const selectThreadByTitle = async (title) => {
      const row = page.locator('#left-sidebar .thread-row', { hasText: title }).first();
      await row.waitFor({ timeout: 15_000 });
      await row.click();
      await page.waitForTimeout(600);
    };

    const selectInboxGroup = async (group) => {
      await page.locator(`#view-inbox [data-desk-group="${group}"]`).click();
      await page.waitForTimeout(400);
    };

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar').waitFor({ timeout: 25_000 });
    await waitFor(
      () => page.evaluate(() => document.querySelectorAll('#left-sidebar .thread-row').length >= 5),
      { timeoutMs: 25_000, label: 'sidebar channels loaded' },
    );
    await page.waitForTimeout(1200);
    log('SPA loaded; theme =', await page.evaluate(() => document.documentElement.getAttribute('data-theme')));

    // ═════════════════════════ 1. INBOX ═══════════════════════════════════
    await openInbox();
    await waitFor(
      () => page.evaluate(() => document.querySelectorAll('#view-inbox .desk-ticket').length >= 3),
      { timeoutMs: 30_000, label: 'inbox tickets rendered' },
    );
    await page.waitForTimeout(1000);

    await step('01-inbox-now-1440', async () => {
      await setViewport(1440, 900);
      await selectInboxGroup('now');
      const kind = await page.locator('#view-inbox .desk-decision').first().getAttribute('data-kind');
      log('inbox default selected kind:', kind);
      await shot('01-inbox-now-1440');
    });

    await step('02-inbox-permission-detail', async () => {
      await openInbox();
      await selectInboxGroup('now');
      const ticket = await page.evaluate(() => {
        return [...document.querySelectorAll('#view-inbox .desk-ticket')]
          .map((b) => ({ id: b.getAttribute('data-ticket-id') ?? '', text: b.textContent ?? '' }))
          .find((t) => t.id.startsWith('permission:') && t.text.includes('推送远端'));
      });
      if (!ticket) throw new Error('permission ticket for 推送远端 not found');
      await page.locator(`#view-inbox .desk-ticket[data-ticket-id="${ticket.id}"]`).click();
      await page.waitForTimeout(500);
      await shot('02-inbox-permission-detail');
    });

    await step('03-inbox-plan-detail', async () => {
      const ticket = await page.evaluate(() => {
        return [...document.querySelectorAll('#view-inbox .desk-ticket')]
          .map((b) => ({ id: b.getAttribute('data-ticket-id') ?? '', text: b.textContent ?? '' }))
          .find((t) => t.id.startsWith('plan:'));
      });
      if (!ticket) throw new Error('plan ticket not found');
      await page.locator(`#view-inbox .desk-ticket[data-ticket-id="${ticket.id}"]`).click();
      await page.waitForTimeout(500);
      await shot('03-inbox-plan-detail');
    });

    await step('04-inbox-later-1440', async () => {
      await selectInboxGroup('later');
      await page.waitForTimeout(500);
      await shot('04-inbox-later-1440');
    });

    await step('05-inbox-history-done', async () => {
      await selectInboxGroup('now');
      const ticket = await page.evaluate(() => {
        return [...document.querySelectorAll('#view-inbox .desk-ticket')]
          .map((b) => ({ id: b.getAttribute('data-ticket-id') ?? '', text: b.textContent ?? '' }))
          .find((t) => t.id.startsWith('permission:') && t.text.includes('清理缓存'));
      });
      if (!ticket) throw new Error('permission ticket for 清理缓存 not found');
      await page.locator(`#view-inbox .desk-ticket[data-ticket-id="${ticket.id}"]`).click();
      await page.waitForTimeout(400);
      await page.locator('#view-inbox [data-act="desk-perm-deny"]').click();
      await waitFor(
        async () => {
          const ids = await page.evaluate(() =>
            [...document.querySelectorAll('#view-inbox .desk-ticket')].map((b) => b.getAttribute('data-ticket-id') ?? ''),
          );
          return !ids.includes(ticket.id);
        },
        { timeoutMs: 15_000, label: 'permission resolved removed from queue' },
      );
      await selectInboxGroup('history');
      await page.waitForTimeout(600);
      await shot('05-inbox-history-done');
    });

    await step('inbox-viewports', async () => {
      await setViewport(1440, 900);
      await openInbox();
      for (let i = 0; i < VIEWPORTS.length; i += 1) {
        const vp = VIEWPORTS[i];
        await setViewport(vp.width, vp.height);
        await selectInboxGroup('now');
        await page.waitForTimeout(400);
        await shot(`${String(7 + i).padStart(2, '0')}-inbox-${vp.width}x${vp.height}`);
      }
      await setViewport(1440, 900);
    });

    // ═════════════════════════ 6. THEMES ══════════════════════════════════
    await step('06-inbox-dark-1440', async () => {
      await openInbox();
      await selectInboxGroup('now');
      const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      if (theme !== 'dark') {
        await page.locator('#view-inbox .desk-head-actions button[aria-label="切换到深色主题"]').click();
        await page.waitForTimeout(600);
      }
      const now = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      if (now !== 'dark') throw new Error(`expected dark theme, got ${now}`);
      await shot('06-inbox-dark-1440');
    });

    await step('19-thread-dark-1440', async () => {
      await selectThreadByTitle('Markdown 阅读样例');
      await waitFor(
        () => page.evaluate(() => (document.querySelector('#center-stream')?.textContent ?? '').includes('渲染管线重构说明')),
        { timeoutMs: 20_000, label: 'markdown thread dark loaded' },
      );
      await page.evaluate(() => {
        const s = document.querySelector('#center-stream');
        if (s) s.scrollTop = 0;
      });
      await page.waitForTimeout(500);
      await shot('19-thread-dark-1440');
    });

    await step('theme-back-to-light', async () => {
      await openInbox();
      const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      if (theme === 'dark') {
        await page.locator('#view-inbox .desk-head-actions button[aria-label="切换到浅色主题"]').click();
        await page.waitForTimeout(500);
      }
      const now = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      if (now !== 'light') throw new Error(`expected light theme, got ${now}`);
    });

    // ═════════════════════════ 2. THREAD READING ══════════════════════════
    await step('13-thread-markdown-1440', async () => {
      await setViewport(1440, 900);
      await selectThreadByTitle('Markdown 阅读样例');
      await waitFor(
        () => page.evaluate(() => (document.querySelector('#center-stream')?.textContent ?? '').includes('渲染管线重构说明')),
        { timeoutMs: 20_000, label: 'markdown thread loaded' },
      );
      await page.evaluate(() => {
        const s = document.querySelector('#center-stream');
        if (s) s.scrollTop = 0;
      });
      await page.waitForTimeout(500);
      await shot('13-thread-markdown-1440');
    });

    await step('14-thread-markdown-table', async () => {
      const hasTable = await page.evaluate(() => {
        const table = document.querySelector('#center-stream table');
        if (!table) return false;
        table.scrollIntoView({ block: 'center' });
        return true;
      });
      if (!hasTable) throw new Error('markdown table not found in thread');
      await page.waitForTimeout(500);
      await shot('14-thread-markdown-table');
    });

    await step('15-thread-markdown-code', async () => {
      const hasCode = await page.evaluate(() => {
        const pres = [...document.querySelectorAll('#center-stream pre')];
        const target = pres[0] ?? null;
        if (!target) return false;
        target.scrollIntoView({ block: 'center' });
        return true;
      });
      if (!hasCode) throw new Error('markdown code block not found in thread');
      await page.waitForTimeout(500);
      await shot('15-thread-markdown-code');
    });

    await step('16-thread-tool-group', async () => {
      await selectThreadByTitle('工具调用演示');
      await waitFor(
        () => page.evaluate(() => document.querySelectorAll('#center-stream .turn-tool-group').length > 0),
        { timeoutMs: 20_000, label: 'tool group visible' },
      );
      await page.waitForTimeout(400);
      const groupInfo = await page.evaluate(() => {
        const g = document.querySelector('#center-stream .turn-tool-group');
        const toggle = g?.querySelector('.turn-tool-group-toggle');
        return {
          expanded: toggle?.getAttribute('aria-expanded') ?? null,
          text: (g?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
        };
      });
      log('tool group:', JSON.stringify(groupInfo));
      await page.evaluate(() => {
        document.querySelector('#center-stream .turn-tool-group')?.scrollIntoView({ block: 'center' });
      });
      await page.waitForTimeout(400);
      await shot('16-thread-tool-group');
    });

    await step('17-thread-midstream', async () => {
      // Start the mid-flight turn from the UI so live WS events (not replay) drive the stream.
      d.setScenario({ default: { scenario: 'midflight-steer' } });
      await selectThreadByTitle('流式实时演示');
      await page.locator('#composer-input').waitFor({ timeout: 15_000 });
      await page.locator('#composer-input').click();
      await page.locator('#composer-input').fill('请分阶段输出进度，并在关键节点等待我的插话。');
      await page.locator('#composer-input').press('Enter');
      await waitFor(
        () =>
          page.evaluate(() => {
            const stream = document.querySelector('#center-stream');
            const text = stream?.textContent ?? '';
            return (
              (document.querySelector('#center-stream [data-stream-phase="running"]') !== null &&
                text.includes('Initial claude progress')) ||
              text.includes('Initial claude progress')
            );
          }),
        { timeoutMs: 25_000, label: 'live running stream visible' },
      );
      await page.waitForTimeout(700);
      await shot('17-thread-midstream');
    });

    await step('18-thread-delivery-card', async () => {
      await selectThreadByTitle('交付验收：行尾归一化重构');
      await page.locator('#plan-delivery-card').waitFor({ timeout: 25_000 });
      await page.waitForTimeout(2500);
      await page.evaluate(() => {
        document.querySelector('#plan-delivery-card')?.scrollIntoView({ block: 'center' });
      });
      await page.waitForTimeout(500);
      await shot('18-thread-delivery-card');
    });

    await step('delivery-round-trip', async () => {
      const stream = page.locator('#center-stream');
      const jump = page.locator('.v6-plan-dock-jump');
      for (const [width, height] of [[390, 844], [1440, 700]]) {
        await setViewport(width, height);
        await stream.evaluate(el => { el.scrollTop = 0; });
        await jump.filter({ hasText: '查看交付' }).click();
        await jump.filter({ hasText: '回到分析' }).waitFor();
        await waitFor(() => stream.evaluate(el =>
          el.scrollTop > 0 && el.querySelector('.delivery-card').getBoundingClientRect().top < el.getBoundingClientRect().bottom
        ), { label: 'delivery visible after jump' });
        await shot('18-jump-' + width);
        await jump.click();
        await waitFor(() => stream.evaluate(el => el.scrollTop === 0), { label: 'back to analysis' });
        await jump.filter({ hasText: '查看交付' }).waitFor();
      }
    });

    await step('thread-viewports', async () => {
      await setViewport(1440, 900);
      await selectThreadByTitle('Markdown 阅读样例');
      await waitFor(
        () => page.evaluate(() => (document.querySelector('#center-stream')?.textContent ?? '').includes('渲染管线重构说明')),
        { timeoutMs: 20_000, label: 'markdown thread loaded for viewports' },
      );
      for (let i = 0; i < VIEWPORTS.length; i += 1) {
        const vp = VIEWPORTS[i];
        await setViewport(vp.width, vp.height);
        await page.evaluate(() => {
          const s = document.querySelector('#center-stream');
          if (s) s.scrollTop = 0;
        });
        await page.waitForTimeout(400);
        await shot(`${String(20 + i).padStart(2, '0')}-thread-${vp.width}x${vp.height}`);
      }
      await setViewport(1440, 900);
    });

    // ═════════════════════════ 3. EVIDENCE BENCH / REVIEW ═════════════════
    await step('26-evidence-bench-changes', async () => {
      await setViewport(1440, 900);
      await selectThreadByTitle('交付验收：行尾归一化重构');
      await page.locator('#plan-delivery-card').waitFor({ timeout: 20_000 });
      const collapsed = await page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-collapsed') ?? true);
      if (collapsed) {
        await page.locator('#btn-toggle-diff').click();
      }
      await page.waitForTimeout(1800);
      await page.locator('[data-ev-tab="changes"]').click();
      await page.waitForTimeout(1200);
      await shot('26-evidence-bench-changes');
    });

    await step('27-evidence-bench-plan', async () => {
      await page.locator('[data-ev-tab="plan"]').click();
      await page.waitForTimeout(800);
      await shot('27-evidence-bench-plan');
    });

    await step('28-review-full-width', async () => {
      await page.locator('#btn-wb-maximize').click();
      await waitFor(
        () =>
          page.evaluate(() => {
            const pane = document.querySelector('#diff-pane');
            return pane?.classList.contains('is-maximized') === true;
          }),
        { timeoutMs: 20_000, label: 'full-width review maximized' },
      );
      await page.waitForTimeout(1800);
      await shot('28-review-full-width');
      // 双栏对比：验证代码行不折行、在代码区域内横向滚动（任务书 §7 / 07 S3）。
      const splitBtn = page.locator('#diff-pane button', { hasText: '双栏对比' }).first();
      if ((await splitBtn.count()) > 0) {
        await splitBtn.click();
        await page.waitForTimeout(1200);
        await shot('28b-review-split-diff');
        const wrapState = await page.evaluate(() => {
          const cells = [...document.querySelectorAll('#diff-pane .diff-split-cell .diff-code')];
          const scroller = document.querySelector('#diff-pane .diff-code-scroll');
          return {
            cells: cells.length,
            whiteSpace: cells[0] ? getComputedStyle(cells[0]).whiteSpace : '',
            wordBreak: cells[0] ? getComputedStyle(cells[0]).wordBreak : '',
            scrollOverflowX: scroller ? getComputedStyle(scroller).overflowX : '',
          };
        });
        log('split-diff wrap state:', JSON.stringify(wrapState));
        const unifiedBtn = page.locator('#diff-pane button', { hasText: '统一视图' }).first();
        if ((await unifiedBtn.count()) > 0) {
          await unifiedBtn.click();
          await page.waitForTimeout(600);
        }
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(800);
    });

    // ═════════════════════════ 4. ROUNDTABLE ══════════════════════════════
    await step('29-roundtable-debate', async () => {
      await setViewport(1440, 900);
      await selectThreadByTitle('架构红蓝评审：归一化归属');
      await page.locator('#room-queue').waitFor({ timeout: 20_000 });
      await page.locator('#room-next-who').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(800);
      const roomState = await page.evaluate(() => ({
        nextWho: document.querySelector('#room-next-who')?.textContent?.trim() ?? '',
        reason: document.querySelector('#room-next-reason')?.textContent?.trim() ?? '',
        unresolved: (document.querySelector('#room-unresolved')?.textContent ?? '').trim(),
        stances: [...document.querySelectorAll('#center-stream .v6-speech-stance')].map((el) => (el.textContent ?? '').trim()),
      }));
      log('roundtable state:', JSON.stringify(roomState));
      await page.evaluate(() => {
        const s = document.querySelector('#center-stream');
        if (s) s.scrollTop = 0;
      });
      await page.waitForTimeout(400);
      await shot('29-roundtable-debate');
    });

    await step('30-roundtable-requirement-card', async () => {
      await page.locator('#room-req-create').click();
      await page.locator('#room-req-card').waitFor({ timeout: 60_000 });
      await page.waitForTimeout(600);
      await page.evaluate(() => {
        document.querySelector('#room-req-card')?.scrollIntoView({ block: 'center' });
      });
      await page.waitForTimeout(400);
      await shot('30-roundtable-requirement-card');
    });

    await step('31-roundtable-handoff', async () => {
      await page.locator('#room-req-handoff').click();
      await page.locator('#handoff-req-card').waitFor({ timeout: 20_000 });
      await page.locator('#handoff-back-to-room').click();
      await page.locator('#room-req-open-target').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(600);
      await page.evaluate(() => {
        document.querySelector('#room-req-card')?.scrollIntoView({ block: 'center' });
      });
      await page.waitForTimeout(400);
      await shot('31-roundtable-handoff');
    });

    await step('32-handoff-planning-channel', async () => {
      await page.locator('#room-req-open-target').click();
      await page.locator('#handoff-req-card').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(800);
      await shot('32-handoff-planning-channel');
    });

    // ═════════════════════════ 5. SETTINGS / ASSETS ═══════════════════════
    await step('33-settings-engines', async () => {
      await setViewport(1440, 900);
      const sidebarVisible = await page.evaluate(() => {
        const sb = document.querySelector('#left-sidebar');
        return sb !== null && !sb.classList.contains('is-drawer') && getComputedStyle(sb).visibility !== 'hidden';
      });
      if (!sidebarVisible) {
        // On narrow widths the drawer is closed; return to 1440 first (already done).
      }
      await page.locator('#btn-sidebar-settings').click();
      await page.locator('#view-settings').waitFor({ timeout: 15_000 });
      await page.waitForTimeout(1600);
      await shot('33-settings-engines');
    });

    await step('34-settings-roster', async () => {
      await page.locator('[data-settings-section="roster"]').click();
      await page.waitForTimeout(1200);
      const firstRow = page.locator('.list-column .session-row[data-agent-id]').first();
      if ((await firstRow.count()) > 0) {
        await firstRow.click();
        await page.waitForTimeout(1000);
      }
      await shot('34-settings-roster');
    });

    await step('35-settings-general', async () => {
      await page.locator('[data-settings-section="general"]').click();
      await page.locator('#settings-general').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(800);
      await shot('35-settings-general');
    });

    await step('36-memory-rules', async () => {
      await page.keyboard.press('Escape');
      await page.locator('#sidebar-assets').click();
      await page.locator('#assets-view').waitFor({ timeout: 20_000 });
      await page.locator('[data-doc-key^="ws:"]').first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(900);
      await shot('36-memory-rules');
    });

    await step('37-error-state', async () => {
      await page.locator('#nav-surface-threads').click();
      await page.waitForTimeout(600);
      // Use a DOM click on the last channel row so Playwright's scrollIntoViewIfNeeded does not
      // scroll the sidebar shell out of its top-aligned position for the screenshot.
      const clicked = await page.evaluate(() => {
        const row = [...document.querySelectorAll('#left-sidebar .thread-row')].find((r) =>
          (r.textContent ?? '').includes('限流失败演示'),
        );
        const button = row?.querySelector('.thread-item');
        if (button instanceof HTMLElement) {
          button.click();
          return true;
        }
        return false;
      });
      if (!clicked) throw new Error('thread row 限流失败演示 not found');
      await waitFor(
        () =>
          page.evaluate(() => {
            const stream = document.querySelector('#center-stream');
            const text = stream?.textContent ?? '';
            return (
              document.querySelector('#center-stream .execution-failure-card') !== null ||
              /429|rate_limit|失败/.test(text)
            );
          }),
        { timeoutMs: 20_000, label: 'failed turn rendered' },
      );
      const layoutInfo = await page.evaluate(() => {
        const aside = document.querySelector('#left-sidebar');
        const content = document.querySelector('#sidebar-content');
        const brand = document.querySelector('#left-sidebar .v6-brand');
        return {
          asideScrollTop: aside instanceof HTMLElement ? aside.scrollTop : null,
          asideOverflowY: aside ? getComputedStyle(aside).overflowY : null,
          contentScrollTop: content instanceof HTMLElement ? content.scrollTop : null,
          brandTop: brand ? Math.round(brand.getBoundingClientRect().top) : null,
        };
      });
      log('error-state sidebar layout:', JSON.stringify(layoutInfo));
      await page.evaluate(() => {
        const aside = document.querySelector('#left-sidebar');
        if (aside instanceof HTMLElement) aside.scrollTop = 0;
      });
      await page.waitForTimeout(500);
      await shot('37-error-state');
    });

    // ═════════════════════════ 6b. FIRST RUN (fresh daemon) ═══════════════
    await step('38-first-run-empty', async () => {
      await context.close();
      context = null;
      fresh = await startWave2Daemon({ label: 'v6tour-fresh', seedAuth: true });
      log('fresh daemon up', fresh.baseUrl);
      const freshContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        deviceScaleFactor: 1,
      });
      const freshPage = await freshContext.newPage();
      freshPage.on('pageerror', (err) => {
        pageErrors.push(`[fresh] ${String(err)}`);
        log('[pageerror:firstrun]', String(err));
      });
      await freshPage.goto(`http://127.0.0.1:${fresh.port}/#token=${fresh.token}`, { waitUntil: 'domcontentloaded' });
      await freshPage.locator('#first-run').waitFor({ timeout: 25_000 });
      await freshPage.waitForTimeout(1200);
      await freshPage.screenshot({ path: path.join(OUT, '38-first-run-empty.png'), fullPage: false });
      captured.push('38-first-run-empty.png');
      fs.writeFileSync(path.join(OUT, '38-first-run-empty.txt'), await freshPage.evaluate(() => document.body.innerText), 'utf8');
      captured.push('38-first-run-empty.txt');
      log('[shot] 38-first-run-empty');
      await freshContext.close();
    });

    if (pageErrors.length > 0) {
      log('PAGE ERRORS:', pageErrors.join(' || '));
    }
    if (consoleErrors.length > 0) {
      log('CONSOLE ERRORS (sample):', consoleErrors.slice(0, 10).join(' || '));
    }
  } finally {
    if (context !== null) {
      try {
        await context.close();
      } catch {
        // ignore
      }
    }
    if (fresh !== null) {
      try {
        await fresh.dispose();
      } catch (err) {
        log('warning: fresh dispose failed', err instanceof Error ? err.message : String(err));
      }
    }
    if (d !== null) {
      try {
        await d.dispose();
      } catch (err) {
        log('warning: dispose failed', err instanceof Error ? err.message : String(err));
      }
    }
    await browser.close();
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const pngs = captured.filter((f) => f.endsWith('.png'));
  log(`DONE in ${elapsedSec}s · ${pngs.length} screenshots · ${failures.length} failed steps · ${pageErrors.length} page errors`);
  log('captured files:\n' + captured.map((f) => `  - ${f}`).join('\n'));
  if (failures.length > 0) {
    log('failed steps:\n' + failures.map((f) => `  - ${f.name}: ${f.message}`).join('\n'));
  }
  fs.writeFileSync(
    path.join(OUT, 'tour-run.json'),
    JSON.stringify(
      {
        elapsedMs: Date.now() - startedAt,
        elapsedSec: Number(elapsedSec),
        captured,
        failures,
        pageErrors,
        consoleErrors: consoleErrors.slice(0, 50),
      },
      null,
      2,
    ),
    'utf8',
  );
  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[v6tour] fatal:', err);
  process.exitCode = 1;
});
