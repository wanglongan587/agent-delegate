// Presence v6 surfaces parity acceptance — boots the real daemon + built web SPA against
// deterministic fake CLI scenarios, exercises inbox, evidence bench, roundtable, memory/rules,
// and settings, and records responsive geometry plus real browser interactions.
//
// Usage: node tests/e2e-wave2/surfaces-parity.mjs
// Output: docs/design/2026-experience-redesign/evidence/surfaces-parity/after/
// Override with V6_TOUR_OUT. Exact DOM contract: docs/design/2026-experience-redesign/V6-SURFACES-SPEC.md.
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.V6_TOUR_OUT
  ? path.resolve(process.env.V6_TOUR_OUT)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/surfaces-parity/after');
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

    page.setDefaultTimeout(6000);
    const rows = {};
    const interactions = {};
    async function inspect(name, widths = [1440, 900, 390]) {
      for (const w of widths) {
        await setViewport(w, w === 390 ? 844 : w === 900 ? 800 : w === 1440 ? 900 : 800);
        if (name === 'bench' && w < 1024) {
          const paneWidth = await page.locator('#diff-pane').evaluate((el) => el.getBoundingClientRect().width).catch(() => 0);
          if (paneWidth === 0) {
            await page.locator('#split-pane-switch .segmented-btn').last().click();
            await page.waitForTimeout(350);
          }
        }
        await page.mouse.move(1, 1);
        await page.waitForTimeout(250);
        const key = name + '-' + w;
        rows[key] = await page.evaluate(() => {
          const read = (selector, pseudo = null) => {
            const el = document.querySelector(selector);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el, pseudo);
            return {
              rect: [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100),
              display: cs.display,
              visibility: cs.visibility,
              fontSize: cs.fontSize,
              fontWeight: cs.fontWeight,
              lineHeight: cs.lineHeight,
              letterSpacing: cs.letterSpacing,
              color: cs.color,
              backgroundColor: cs.backgroundColor,
              borderTopColor: cs.borderTopColor,
              borderTopWidth: cs.borderTopWidth,
              borderRadius: cs.borderRadius,
              padding: cs.padding,
              gap: cs.gap,
              boxShadow: cs.boxShadow,
              transform: cs.transform,
              bottom: cs.bottom,
              height: cs.height,
            };
          };
          const text = (selector) => document.querySelector(selector)?.textContent?.trim() ?? null;
          const details = document.querySelector('.assets-honesty-disclosure');
          const auditNote = document.querySelector('#assets-audit-note');
          const firstDoc = document.querySelector('.assets-doc');
          const headerItems = Array.from(document.querySelectorAll('#stage-header .stage-header__utilities > *, #stage-header .stage-header__crumb, #stage-header .stage-header__right > *'))
            .filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0)
            .map((el) => {
              const r = el.getBoundingClientRect();
              return { id: el.id, className: el.className, rect: [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100) };
            });
          const headerFocusOrder = Array.from(document.querySelectorAll('#stage-header button:not([disabled]), #stage-header [tabindex]:not([tabindex="-1"])'))
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' && r.width > 0 && r.height > 0;
            })
            .map((el) => el.id || el.getAttribute('aria-label') || el.textContent?.replace(/\s+/g, ' ').trim() || el.className);
          const sidebar = document.querySelector('.left-sidebar');
          const sb = sidebar?.getBoundingClientRect();
          return {
            viewport: [innerWidth, innerHeight],
            overflowX: document.documentElement.scrollWidth - innerWidth,
            sidebar: read('.left-sidebar'),
            surfaceButton: read('.v6-surface-btn'),
            sidebarDivider: read('.v6-sidebar-divider'),
            inactiveThreadItem: read('.thread-row:not(.is-active) .thread-item'),
            activeThreadItem: read('.thread-row.is-active .thread-item'),
            activeThreadRow: read('.thread-row.is-active'),
            inboxTicket: read('.desk-ticket'),
            inboxTicketText: read('.desk-ticket-text'),
            inboxTickets: read('.desk-tickets'),
            inboxSort: read('.desk-sort'),
            inboxGroups: read('.desk-groups'),
            inboxGroupButton: read('.desk-group-btn'),
            mobileSelect: read('.desk-mobile-select'),
            decision: read('.desk-decision'),
            decisionTitle: read('.desk-decision h2'),
            decisionFooter: read('.desk-decision-foot'),
            decisionButton: read('.desk-decision-foot button'),
            decisionGuard: read('.inbox-card .desk-guard-art'),
            activeRow: read('.desk-active-row'),
            activeSource: read('.desk-active-source'),
            activeTime: read('.desk-active-time'),
            deskScroll: read('.desk-scroll'),
            diffPane: read('#diff-pane'),
            evidenceTabs: read('.v6-ev-tabs'),
            selectedEvidenceTab: read('[data-ev-tab][aria-selected="true"]'),
            selectedEvidenceAfter: read('[data-ev-tab][aria-selected="true"]', '::after'),
            evidenceTabButtons: Array.from(document.querySelectorAll('[data-ev-tab]')).map((el) => {
              const r = el.getBoundingClientRect();
              return { id: el.dataset.evTab, rect: [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100), fontSize: getComputedStyle(el).fontSize, padding: getComputedStyle(el).padding };
            }),
            evidenceClose: read('#btn-wb-close'),
            evidenceBack: read('#btn-wb-maximize'),
            artifact: read('.v6-artifact'),
            artifactTitle: read('.v6-artifact-title'),
            artifactDesc: read('.v6-artifact-desc'),
            roomUser: read('.turn-entry--user'),
            roomSpeechLayout: read('.turn-entry--user .v6-speech-layout'),
            roomMonoBadge: read('.turn-entry--user .v6-speech-mono'),
            roomMonoChar: read('.turn-entry--user .v6-speech-mono .v6-byline-mono, .turn-entry--user .v6-speech-mono'),
            roomSpeechBody: read('.turn-entry--user .v6-speech-body'),
            roomTurnAuthor: read('.turn-entry--user .turn-author'),
            roomSpeechGap: getComputedStyle(document.querySelector('.turn-entry--user .v6-speech-layout') ?? document.body).gap,
            roomAuthorGap: getComputedStyle(document.querySelector('.turn-entry--user .turn-author') ?? document.body).gap,
            assetsView: read('.assets-view'),
            assetsH1: read('.assets-head h1'),
            assetsSub: read('.assets-sub'),
            assetsList: read('.assets-list'),
            assetsDoc: read('.assets-doc'),
            assetsDocTitle: read('.assets-doc__title'),
            assetsDocBody: read('.assets-doc__body'),
            assetsCopyPath: read('.assets-doc__copy-path'),
            assetsAuditSummary: read('.assets-honesty-summary'),
            auditDisclosure: details ? { open: details.open, noteHeight: auditNote ? Math.round(auditNote.getBoundingClientRect().height * 100) / 100 : null, noteVisible: auditNote?.checkVisibility ? auditNote.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true }) : null } : null,
            firstDocChipTexts: firstDoc ? Array.from(firstDoc.querySelectorAll('.chip')).map((el) => el.textContent?.trim()) : [],
            firstDocTitleText: text('.assets-doc__title'),
            settingsTabs: read('.settings-category-tabs'),
            settingsTabButton: read('.settings-category-tab'),
            settingsBody: read('.settings-content-body'),
            settingsH2: read('.settings-content-body h2'),
            engineCard: read('.engine-card'),
            stageHeader: read('#stage-header'),
            stageSearch: read('.stage-search-btn'),
            stageSearchText: text('.stage-search-btn'),
            stageSearchKbd: text('.stage-search-btn .kbd'),
            stageBack: read('#btn-stage-back'),
            stageHeaderItems: headerItems,
            headerFocusOrder,
            stageUtilities: read('.stage-header__utilities'),
            crumbWorkspace: read('.stage-header__crumb .meta-dot'),
            crumbWorkspaceOverflow: (() => { const el = document.querySelector('.stage-header__crumb .meta-dot'); return el ? { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, textOverflow: getComputedStyle(el).textOverflow } : null; })(),
            streamScroll: (() => { const el = document.querySelector('#center-stream'); return el ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, paddingBottom: getComputedStyle(el).paddingBottom } : null; })(),
            deliveryNote: read('.delivery-note'),
            planDock: read('.v6-plan-dock'),
            sidebarBox: sb ? [sb.x, sb.y, sb.width, sb.height].map((n) => Math.round(n * 100) / 100) : null,
          };
        });
        fs.writeFileSync(path.join(OUT, 'sizes.json'), JSON.stringify(rows, null, 2));
        await shot(key);
      }
      await setViewport(1440, 900);
    }

    await inspect('inbox', [1440, 1100, 900, 390]);

    await setViewport(1440, 900);
    const firstTicket = page.locator('.desk-ticket:not(.inbox-card--attend)').first();
    await firstTicket.hover();
    await page.waitForTimeout(220);
    interactions.inboxHover = await firstTicket.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { borderTopColor: cs.borderTopColor, transform: cs.transform };
    });
    await page.mouse.down();
    await page.waitForTimeout(170);
    interactions.inboxActive = await firstTicket.evaluate((el) => ({ transform: getComputedStyle(el).transform }));
    await page.mouse.up();
    const beforeArrow = await page.evaluate(() => ({
      selected: document.querySelector('.desk-ticket.is-selected')?.dataset.ticketId ?? null,
      scrollTop: document.querySelector('.desk-scroll')?.scrollTop ?? null,
    }));
    await page.locator('.desk-ticket.is-selected').focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(350);
    const afterArrow = await page.evaluate(() => ({
      selected: document.querySelector('.desk-ticket.is-selected')?.dataset.ticketId ?? null,
      focused: document.activeElement?.dataset?.ticketId ?? null,
      scrollTop: document.querySelector('.desk-scroll')?.scrollTop ?? null,
    }));
    interactions.inboxArrow = { beforeArrow, afterArrow };

    // Sidebar action-cluster clearance: read the real cascade for a regular row.
    const regularRow = page.locator('#left-sidebar .thread-row:not(.thread-row--pinned)').first();
    await regularRow.hover();
    await page.waitForTimeout(250);
    interactions.sidebarActionClearance = await regularRow.evaluate((row) => {
      const left = row.querySelector('.thread-item-left');
      const actions = row.querySelector('.thread-row-actions');
      const title = row.querySelector('.thread-title');
      if (!left || !actions || !title) return null;
      return {
        paddingRight: getComputedStyle(left).paddingRight,
        titleRight: Math.round(title.getBoundingClientRect().right * 100) / 100,
        actionsLeft: Math.round(actions.getBoundingClientRect().left * 100) / 100,
        gap: Math.round((actions.getBoundingClientRect().left - title.getBoundingClientRect().right) * 100) / 100,
      };
    });
    await page.mouse.move(1, 1);

    await setViewport(390, 844);
    const select = page.locator('.desk-mobile-select');
    const optionValues = await select.locator('option').evaluateAll((els) => els.map((el) => el.value));
    if (optionValues.length > 1) {
      await select.focus();
      const beforeSelect = await page.evaluate(() => ({ selected: document.querySelector('.desk-mobile-select')?.value, scrollTop: document.querySelector('.desk-scroll')?.scrollTop ?? null }));
      const currentValue = await select.inputValue();
      const nextValue = optionValues.find((value) => value !== currentValue) ?? optionValues[0];
      await select.selectOption(nextValue);
      await page.waitForTimeout(400);
      const afterSelect = await page.evaluate(() => ({ selected: document.querySelector('.desk-mobile-select')?.value, scrollTop: document.querySelector('.desk-scroll')?.scrollTop ?? null, focusedTag: document.activeElement?.tagName }));
      interactions.inboxMobileSelect = { beforeSelect, afterSelect };
    }

    await setViewport(800, 600);
    const narrowSelect = page.locator('.desk-mobile-select');
    const narrowValues = await narrowSelect
      .locator('option')
      .evaluateAll((els) => els.map((el) => el.value));
    if (narrowValues.length > 1) {
      await narrowSelect.focus();
      const beforeSelect = await page.evaluate(() => ({
        selected: document.querySelector('.desk-mobile-select')?.value,
        scrollTop: document.querySelector('.desk-scroll')?.scrollTop ?? null,
      }));
      const currentValue = await narrowSelect.inputValue();
      const nextValue = narrowValues.find((value) => value !== currentValue) ?? narrowValues[0];
      await narrowSelect.selectOption(nextValue);
      await page.waitForTimeout(400);
      const afterSelect = await page.evaluate(() => ({
        selected: document.querySelector('.desk-mobile-select')?.value,
        scrollTop: document.querySelector('.desk-scroll')?.scrollTop ?? null,
        focusedTag: document.activeElement?.tagName,
        decisionBottom: document.querySelector('.desk-decision')?.getBoundingClientRect().bottom ?? null,
      }));
      interactions.inboxMobileSelect800 = { beforeSelect, afterSelect };
    }

    await setViewport(1440, 900);
    await selectThreadByTitle('交付验收：行尾归一化重构');
    if (!(await page.locator('[data-ev-tab="changes"]').isVisible())) await page.locator('#btn-toggle-diff').click();
    await page.locator('[data-ev-tab="changes"]').click();
    await page.waitForTimeout(400);
    await inspect('bench', [1440, 1100, 900, 390]);

    await setViewport(1440, 900);
    await page.locator('[data-ev-tab="changes"]').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(250);
    interactions.evidenceKeyboard = await page.evaluate(() => ({ selected: document.querySelector('[data-ev-tab][aria-selected="true"]')?.dataset.evTab, focused: document.activeElement?.dataset?.evTab ?? null }));
    await page.locator('[data-ev-tab="artifacts"]').click();
    await page.waitForTimeout(400);
    interactions.artifactsCard = await page.locator('.v6-artifact').first().evaluate((el) => {
      const cs = getComputedStyle(el);
      const desc = el.querySelector('.v6-artifact-desc');
      return { padding: cs.padding, borderRadius: cs.borderRadius, boxShadow: cs.boxShadow, descLineHeight: desc ? getComputedStyle(desc).lineHeight : null };
    });
    await shot('bench-artifacts-1440');
    await page.keyboard.press('Escape');

    await setViewport(1440, 900);
    await selectThreadByTitle('架构红蓝评审：归一化归属');
    await page.locator('#center-stream').evaluate((e) => { e.scrollTop = 0; });
    await page.waitForTimeout(350);
    await inspect('room', [1440, 1100, 900, 390]);
    await setViewport(1440, 900);
    const roomUserEntry = page.locator('.turn-entry--user').first();
    await roomUserEntry.hover();
    await page.waitForTimeout(220);
    interactions.roomHoverToolbar = await roomUserEntry.evaluate((el) => {
      const body = el.querySelector('.v6-speech-body')?.getBoundingClientRect();
      const toolbar = el.querySelector('.turn-hover-toolbar')?.getBoundingClientRect();
      return body && toolbar
        ? {
            bodyLeft: Math.round(body.left * 100) / 100,
            toolbarLeft: Math.round(toolbar.left * 100) / 100,
            delta: Math.round((toolbar.left - body.left) * 100) / 100,
          }
        : null;
    });
    await page.mouse.move(1, 1);

    await setViewport(1440, 900);
    await page.locator('#sidebar-assets').click();
    await page.locator('.assets-doc').first().waitFor();
    await page.waitForTimeout(400);
    await inspect('memory', [1440, 1100, 900, 390]);
    await setViewport(1440, 900);
    interactions.memoryAuditBefore = await page.evaluate(() => ({ open: document.querySelector('.assets-honesty-disclosure')?.open ?? null, noteHeight: document.querySelector('#assets-audit-note')?.getBoundingClientRect().height ?? null }));
    await page.locator('.assets-honesty-summary').click();
    await page.waitForTimeout(220);
    interactions.memoryAuditOpen = await page.evaluate(() => ({ open: document.querySelector('.assets-honesty-disclosure')?.open ?? null, noteHeight: document.querySelector('#assets-audit-note')?.getBoundingClientRect().height ?? null }));
    await shot('memory-audit-open-1440');
    await page.locator('.assets-honesty-summary').click();
    await page.locator('[data-edit-key]').first().click();
    await page.waitForTimeout(250);
    interactions.memoryEdit = await page.evaluate(() => ({ textareaVisible: !!document.querySelector('.assets-doc__editor'), ariaLabel: document.querySelector('.assets-doc__editor')?.getAttribute('aria-label') ?? null }));
    await shot('memory-edit-1440');
    await page.getByRole('button', { name: '取消' }).first().click();
    await page.waitForTimeout(200);

    await page.locator('#btn-sidebar-settings').click();
    await page.locator('#view-settings').waitFor();
    await page.waitForTimeout(500);
    await inspect('settings', [1440, 1100, 900, 390]);
    await setViewport(1440, 900);
    await page.locator('#settings-tab-engines').click();
    await page.waitForTimeout(250);
    await page.locator('#settings-tab-engines').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(250);
    const afterTab1 = await page.evaluate(() => ({ selected: document.querySelector('.settings-category-tab[aria-selected="true"]')?.id, focused: document.activeElement?.id }));
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(250);
    const afterTab2 = await page.evaluate(() => ({ selected: document.querySelector('.settings-category-tab[aria-selected="true"]')?.id, focused: document.activeElement?.id }));
    interactions.settingsTabs = { afterTab1, afterTab2 };
    await page.locator('.stage-search-btn').click();
    await page.locator('#cmd-palette').waitFor({ state: 'visible' });
    interactions.settingsSearch = await page.evaluate(() => ({ open: !!document.querySelector('#cmd-palette'), focused: document.activeElement?.id ?? null }));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    interactions.settingsSearch.closed = !(await page.locator('#cmd-palette').isVisible().catch(() => false));
    await shot('settings-engines-1440');
    await page.locator('#settings-tab-general').click();
    await page.waitForTimeout(350);
    await inspect('general', [1440, 1100, 900, 390]);

    // Dark theme: one 1440 capture per work surface, while every light-theme
    // surface above is measured at 1440 / 1100 / 900 / 390.
    await setViewport(1440, 900);
    await page.locator('#btn-stage-back').click();
    await page.waitForTimeout(350);
    await page.locator('#nav-surface-inbox').click();
    await page.locator('#view-inbox').waitFor();
    await page.getByRole('button', { name: '切换到深色主题' }).click();
    await page.waitForTimeout(350);
    interactions.darkTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await inspect('inbox-dark', [1440]);

    await selectThreadByTitle('交付验收：行尾归一化重构');
    if (!(await page.locator('[data-ev-tab="changes"]').isVisible())) await page.locator('#btn-toggle-diff').click();
    await page.locator('[data-ev-tab="changes"]').click();
    await page.waitForTimeout(350);
    await inspect('bench-dark', [1440]);
    await page.keyboard.press('Escape');

    await selectThreadByTitle('架构红蓝评审：归一化归属');
    await page.locator('#center-stream').evaluate((e) => { e.scrollTop = 0; });
    await page.waitForTimeout(300);
    await inspect('room-dark', [1440]);

    await page.locator('#sidebar-assets').click();
    await page.locator('.assets-doc').first().waitFor();
    await page.waitForTimeout(350);
    await inspect('memory-dark', [1440]);

    await page.locator('#btn-sidebar-settings').click();
    await page.locator('#view-settings').waitFor();
    await page.waitForTimeout(350);
    await inspect('settings-dark', [1440]);
    await page.locator('#settings-tab-general').click();
    await page.waitForTimeout(350);
    await inspect('general-dark', [1440]);

    const checks = [
      ['no horizontal overflow at measured widths', Object.values(rows).every((row) => row.overflowX === 0)],
      ['sidebar surface inset', rows['inbox-1440'].surfaceButton?.rect[0] === 15],
      ['sidebar thread inset', rows['inbox-1440'].inactiveThreadItem?.rect[0] === 15],
      ['selected sidebar thread stays regular weight', rows['bench-1440'].activeThreadItem?.fontWeight === '400'],
      ['sidebar action cluster does not cover title', interactions.sidebarActionClearance?.paddingRight === '82px' && interactions.sidebarActionClearance?.gap > 0],
      ['inbox hover uses muted border', interactions.inboxHover?.borderTopColor === 'rgb(104, 113, 127)'],
      ['inbox pressed ticket scales', interactions.inboxActive?.transform?.includes('0.985') === true],
      ['inbox arrow key focuses selected ticket', afterArrow.focused !== null && afterArrow.focused === afterArrow.selected],
      ['mobile select keeps focus', interactions.inboxMobileSelect?.afterSelect?.focusedTag === 'SELECT'],
      ['single-column select reveals decision', (interactions.inboxMobileSelect800?.afterSelect?.scrollTop ?? 0) > (interactions.inboxMobileSelect800?.beforeSelect?.scrollTop ?? 0)],
      ['evidence keyboard tab moves focus', interactions.evidenceKeyboard?.selected === 'files' && interactions.evidenceKeyboard?.focused === 'files'],
      ['evidence desktop tab geometry', rows['bench-1440'].selectedEvidenceTab?.rect[3] === 34 && rows['bench-1440'].selectedEvidenceAfter?.bottom === '-1px'],
      ['evidence narrow tab geometry', rows['bench-900'].selectedEvidenceTab?.rect[3] === 34 && rows['bench-900'].selectedEvidenceTab?.padding === '0px 10px'],
      ['evidence close geometry', rows['bench-1440'].evidenceClose?.rect[2] === 32 && rows['bench-1440'].evidenceClose?.rect[3] === 30],
      ['artifact card geometry', interactions.artifactsCard?.padding === '12px' && interactions.artifactsCard?.descLineHeight === '20.15px'],
      ['roundtable user uses speech track', rows['room-1440'].roomUser?.rect[2] === rows['room-1440'].roomSpeechLayout?.rect[2]],
      ['roundtable badge geometry', rows['room-1440'].roomMonoBadge?.rect[2] === 25 && rows['room-1440'].roomMonoBadge?.rect[3] === 25],
      ['roundtable desktop spacing', rows['room-1440'].roomSpeechGap === '14px' && rows['room-1440'].roomAuthorGap === '12px'],
      ['roundtable narrow spacing', rows['room-390'].roomSpeechGap === '8px' && rows['room-390'].roomAuthorGap === '7px'],
      ['roundtable user hover toolbar aligns with speech body', interactions.roomHoverToolbar?.delta === 0],
      ['memory title token', rows['memory-1440'].assetsH1?.fontSize === '22px'],
      ['memory card geometry', rows['memory-1440'].assetsDoc?.padding === '14px 16px' && rows['memory-1440'].assetsDoc?.borderRadius === '14px'],
      ['memory audit disclosure starts collapsed', interactions.memoryAuditBefore?.open === false && rows['memory-1440'].auditDisclosure?.noteVisible === false],
      ['memory duplicate source chip removed', rows['memory-1440'].firstDocChipTexts?.length === 0],
      ['memory wide header omits empty utility group', rows['memory-1440'].stageUtilities === null],
      ['memory path action stays one line', rows['memory-390'].assetsCopyPath?.rect[3] < 30 && rows['memory-390'].assetsCopyPath?.rect[2] === 82],
      ['settings has labeled search and platform shortcut', rows['settings-1440'].stageSearchText?.includes('搜索') && /(Ctrl\+K|⌘K)/.test(rows['settings-1440'].stageSearchKbd ?? '')],
      ['settings mobile header stays two rows', rows['settings-390'].stageHeader?.rect[3] <= 90 && rows['settings-390'].stageHeader?.display === 'grid'],
      ['settings mobile focus order follows visual rows', rows['settings-390'].headerFocusOrder?.[0] === 'btn-stage-back' && rows['settings-390'].headerFocusOrder?.[1]?.startsWith('打开搜索') === true],
      ['settings arrow keys change tabs and focus', interactions.settingsTabs?.afterTab2?.selected === 'settings-tab-general' && interactions.settingsTabs?.afterTab2?.focused === 'settings-tab-general'],
      ['settings search opens, focuses, and closes', interactions.settingsSearch?.open === true && interactions.settingsSearch?.focused === 'cmd-palette-input' && interactions.settingsSearch?.closed === true],
      ['memory edit opens with title', interactions.memoryEdit?.textareaVisible === true && interactions.memoryEdit?.ariaLabel?.includes('工作区记忆')],
      ['dark theme used for all six dark captures', interactions.darkTheme === 'dark'],
      [
        'responsive and dark sampling matrix complete',
        [
          'inbox-1440', 'inbox-1100', 'inbox-900', 'inbox-390', 'inbox-dark-1440',
          'bench-1440', 'bench-1100', 'bench-900', 'bench-390', 'bench-dark-1440',
          'room-1440', 'room-1100', 'room-900', 'room-390', 'room-dark-1440',
          'memory-1440', 'memory-1100', 'memory-900', 'memory-390', 'memory-dark-1440',
          'settings-1440', 'settings-1100', 'settings-900', 'settings-390', 'settings-dark-1440',
          'general-1440', 'general-1100', 'general-900', 'general-390', 'general-dark-1440',
        ].every((key) => rows[key] !== undefined),
      ],
    ];
    const failedChecks = checks.filter(([, passed]) => !passed).map(([name]) => name);
    for (const name of failedChecks) {
      recordFailure(`assertion:${name}`, new Error(`Browser acceptance assertion failed: ${name}`));
    }
    interactions.acceptanceChecks = {
      total: checks.length,
      passed: checks.length - failedChecks.length,
      failed: failedChecks,
    };

    fs.writeFileSync(path.join(OUT, 'interactions.json'), JSON.stringify(interactions, null, 2));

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
