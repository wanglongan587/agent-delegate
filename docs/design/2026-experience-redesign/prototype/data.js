(function () {
/* 原型数据 v3：全部为演示用假数据。
   v3 依据 06-REVIEW-ROUND-2 修正：
   - 所有"改动规模"数字同源（由 FILES 的 hunk 推导，不再有第二套 totals）
   - 权限请求只挂在"已批准"的计划上；待批准计划不再有执行动作（R2 致命 D）
   - 验收命令是真实命令；失败计数口径统一
   - 圆桌"下一位"由 transcript 推导（不再静态数组）
   - 引擎能力只留"后果"两条，实现细节进详情 */

const ICONS = {
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5l2-8Z"/></svg>',
  thread: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H7l-4 3V12a8 8 0 1 1 18 0Z"/></svg>',
  room: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.5"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M15.5 20a4.5 4.5 0 0 1 6.5-4"/></svg>',
  assets: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 13 9 5 9-5"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></svg>',
  chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L20 7"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z"/><path d="M14 3v5h5"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
  branch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8.5v7M18 10.5c0 4-6 3-6 7.5"/></svg>',
  panel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>',
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z"/><path d="M12 8v5"/><circle cx="12" cy="16" r=".6" fill="currentColor"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
  plan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="4.5" cy="18" r="1.5"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/><path d="m6 6 2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  ext: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/></svg>',
  card: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>',
  comment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a7.5 7.5 0 0 1-11.6 6.3L4 19l1.3-4.2A7.5 7.5 0 1 1 21 11.5Z"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 3 19h18L12 4Z"/><path d="M12 10v4"/><circle cx="12" cy="16.8" r=".7" fill="currentColor"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>',
};

/* 状态词典：全产品只允许用这一张表 */
const STATUS = {
  running: { word: '进行中', todo: '不用管，做完会告诉你' },
  done: { word: '已完成', todo: '等你回来看' },
  needs_you: { word: '需要你', todo: '不处理它就停在那儿' },
  await_approval: { word: '待你批准', todo: '批准后才会动文件' },
  ready_to_merge: { word: '待你验收', todo: '看过改动才能合入' },
  merged: { word: '已合入', todo: '已在 main 上' },
  failed: { word: '验证失败', todo: '合入前必须处理' },
  conflict: { word: '有冲突', todo: '合入前必须处理' },
  stalled: { word: '无进展', todo: '可以先不管' },
  revising: { word: '计划需修订', todo: '合入前必须处理' },
};

const AGENTS = {
  mp: { id: 'mp', mono: 'MP', name: 'Main Planner', engine: 'Claude Code', model: 'sonnet-4.5', effort: 'medium', skills: ['grilling', 'code-review'], trust: 'ask', stance: 'pro', persona: '你是 Main Planner：先澄清再拆解，每个子任务都要声明允许路径与验收命令。', memo: '偏好最小可验证改动；不接受"顺手重构"。' },
  ar: { id: 'ar', mono: 'AR', name: 'Architect', engine: 'Claude Code', model: 'sonnet-4.5', effort: 'high', skills: ['code-review'], trust: 'readonly', stance: 'con', persona: '你是 Architect：专挑模块边界、契约与并发不变量。', memo: '对"以后可能要改"这类理由保持怀疑。' },
  sr: { id: 'sr', mono: 'SR', name: 'Security Reviewer', engine: 'Claude Code', model: 'sonnet-4.5', effort: 'medium', skills: ['code-review'], trust: 'readonly', stance: 'con', persona: '你是 Security Reviewer：关注路径穿越、命令注入、越权写入。', memo: '任何网络写操作都必须显式授权。' },
  cx: { id: 'cx', mono: 'CX', name: 'Codex 执行者', engine: 'Codex', model: 'gpt-5-codex', effort: 'medium', skills: ['tdd'], trust: 'ask', stance: 'neutral', persona: '你是执行者：只在允许路径内改文件，改完跑验收命令。', memo: '' },
  oc: { id: 'oc', mono: 'OC', name: 'OpenCode 执行者', engine: 'OpenCode', model: 'anthropic/claude-sonnet-4-5', effort: 'medium', skills: [], trust: 'sandbox', stance: 'neutral', persona: '你是执行者：只在允许路径内改文件，改完跑验收命令。', memo: '' },
  pi: { id: 'pi', mono: 'PI', name: 'Pi 执行者', engine: 'Pi', model: 'anthropic/claude-sonnet-4-5', effort: 'low', skills: [], trust: 'sandbox', stance: 'neutral', persona: '你是执行者：只在允许路径内改文件，改完跑验收命令。', memo: '' },
};

const TRUST = {
  readonly: { label: '只读', effect: '不写文件，不执行命令', when: '评审、调研' },
  ask: { label: '询问', effect: '工作区内自动；越界或高危操作停下来问你', when: '默认档' },
  sandbox: { label: '沙箱内放行', effect: '允许路径内全自动；越界仍然问你', when: '明确划好边界的子任务' },
  full: { label: '完全信任', effect: '含网络写与删除，不再询问', when: '不推荐' },
};

/* 四引擎能力差异：只留"后果"两条，实现细节进详情 */
const ENGINES = [
  { id: 'claude-code', mono: 'CC', name: 'Claude Code', ready: true, cap: '可接受新任务 · 已登录', quota: { used: 0.24, label: '5 小时窗口' }, version: '2.1.0', models: '3 个模型', effort: 'low / medium / high', path: '~/.local/bin/claude',
    canSuspend: '能挂起等你裁决', onEscape: '越界时停下来问你', detail: '权限提示由我们接管；diff 为结构化 tool_use' },
  { id: 'codex', mono: 'CX', name: 'OpenAI Codex', ready: true, cap: '可接受新任务 · 已登录', quota: { used: 0.12, label: '周窗口' }, version: '0.42.0', models: '4 个模型', effort: 'low / medium / high / xhigh', path: '~/.local/bin/codex',
    canSuspend: '能挂起等你裁决', onEscape: '越界时停下来问你', detail: '额度窗口可读；无独立计划模式' },
  { id: 'opencode', mono: 'OC', name: 'OpenCode', ready: true, cap: '可接受新任务 · 已登录', quota: null, version: '1.2.0', models: '2 个模型', effort: 'low / medium / high', path: '~/.local/bin/opencode',
    canSuspend: '能挂起等你裁决', onEscape: '越界时停下来问你', detail: '权限事件需二次归一' },
  { id: 'pi', mono: 'PI', name: 'Pi Coding Agent', ready: true, cap: '可接受新任务 · 已登录', quota: null, version: '0.35.0', models: '3 个模型', effort: 'low / medium / high / xhigh', path: '~/.local/bin/pi',
    canSuspend: '不能挂起（启动期收口）', onEscape: '越界已放行，验收时由你发现', detail: '越界只能靠事后 Diff 校验' },
];

const PLAN = {
  id: 'plan_7f3a',
  title: '渲染管线归一化重构',
  summary: '把行尾归一化收敛到 parser，让 render 补齐末尾换行；三条子任务并行。',
  status: 'ready_to_merge',
  integration: 'integration/plan_7f3a',
  verify: 'pnpm --filter @aurora/notes test · 11 passed · 1 failed',
  verifyFailed: true,
  called: { approvals: 1, permissions: 1, reviews: 0 },
  mainAhead: 3,
  conflictFiles: ['src/engine/parser.ts'],
  steps: [
    { id: 'st_parser', name: 'parser 归一化 CRLF 并移除 trimEnd', owner: 'cx', state: 'done', allow: 'src/engine/parser.ts', verify: 'pnpm --filter @aurora/notes test -- parser', dur: '1m12s', file: 'src/engine/parser.ts' },
    { id: 'st_test', name: '补充 parser/render 回归用例', owner: 'oc', state: 'failed', allow: 'src/engine/parser.test.ts', verify: 'pnpm --filter @aurora/notes test -- parser', dur: '2m05s', file: 'src/engine/parser.test.ts', fail: '1 failed' },
    { id: 'st_docs', name: '同步 ARCHITECTURE.md 流程说明', owner: 'pi', state: 'done', allow: 'docs/ARCHITECTURE.md', verify: 'pnpm --filter @aurora/notes test -- parser', dur: '0m38s', file: 'docs/ARCHITECTURE.md' },
  ],
};

/* 每个 hunk 独立状态；文件状态由 hunk 推导。改动规模只有这一个来源。 */
const FILES = {
  'src/engine/parser.ts': {
    hunks: [
      { id: 'h1', head: '@@ -1,3 +1,9 @@', state: 'pending', lines: [
        ['ctx', 1, 1, 'export function parse(input: string): string[] {'],
        ['del', 2, '', '  return input.split("\\n").map((l) => l.trimEnd());'],
        ['add', '', 2, '  // 行尾归一化只在 parser 做一次，render 保持纯函数'],
        ['add', '', 3, '  return input.replace(/\\r\\n/g, "\\n").split("\\n");'],
        ['add', '', 4, '  // 120 列压力行：验证全宽审阅下代码行不折行（判据 A 的证据）—————————————————————————————'],
        ['ctx', 3, 5, '}'],
      ] },
    ],
    comments: [],
  },
  'src/engine/parser.test.ts': {
    hunks: [
      { id: 'h1', head: '@@ -1,6 +1,22 @@', state: 'pending', lines: [
        ['ctx', 1, 1, "import test from 'node:test';"],
        ['add', '', 2, "import assert from 'node:assert/strict';"],
        ['add', '', 3, "import { parse } from './parser.js';"],
        ['ctx', 3, 4, ''],
        ['add', '', 5, "test('保留行尾空白', () => {"],
        ['add', '', 6, "  assert.deepEqual(parse('a  \\nb'), ['a  ', 'b']);"],
        ['add', '', 7, '});'],
        ['del', 6, '', "test('parse splits lines', () => { console.log(parse('a\\nb')); });"],
      ] },
      { id: 'h2', head: '@@ -22,3 +38,9 @@', state: 'pending', lines: [
        ['add', '', 38, "test('CRLF 归一化', () => {"],
        ['add', '', 39, "  assert.deepEqual(parse('a\\r\\nb'), ['a', 'b']);"],
        ['add', '', 40, '});'],
      ] },
    ],
    comments: [],
  },
  'docs/ARCHITECTURE.md': {
    hunks: [
      { id: 'h1', head: '@@ -1,5 +1,3 @@', state: 'pending', lines: [
        ['del', 1, '', '- parser 负责清洗'],
        ['del', 2, '', '- render 负责输出'],
        ['add', '', 1, '- parser：行尾归一化（唯一入口）'],
        ['add', '', 2, '- render：纯拼接，末尾补 `\\n`'],
        ['ctx', 5, 3, ''],
      ] },
    ],
    comments: [],
  },
};

const THREADS = {
  t1: {
    id: 't1', kind: 'planner', title: '渲染管线重构', workspace: 'repo', branch: 'main',
    planId: 'plan_7f3a', planApproved: true,
    turns: [
      { role: 'user', text: '把这次重构拆成可并行的子任务，出一份执行计划。', chips: ['worktree · main', 'Main Planner', '边界：询问'] },
      {
        role: 'agent', agent: 'mp', dur: '38s',
        progress: {
          done: '已读取 4 个文件 · 2 次搜索 · 用时 38s',
          running: '正在读取 4 个文件 · 2 次搜索',
          tools: [
            ['Read', 'src/engine/parser.ts', 'ok', 'exit 0'],
            ['Read', 'src/engine/render.ts', 'ok', 'exit 0'],
            ['Grep', '"trimEnd" src/**', 'ok', '2 hits'],
            ['Read', 'docs/ARCHITECTURE.md', 'ok', 'exit 0'],
          ],
        },
        prose: [
          '我读完了 <code>src/engine/parser.ts</code> 与 <code>src/engine/render.ts</code>，结论是：<b>重复拼接确实存在，但根因不在 render，而在 parser 提前做了行尾归一化。</b>',
          'h3:关键发现',
          'table',
          'h3:建议改法',
          'p:这样 <span class="cite">‹/› render.ts (line 2)</span> 保持纯函数，空白策略收敛到 parser 一处，测试也好写。',
        ],
        files: ['src/engine/parser.ts'],
      },
      { role: 'agent', agent: 'mp', dur: '—', system: 'plan-proposed' },
      { role: 'agent', agent: 'mp', dur: '3m40s', system: 'delivery' },
    ],
  },
  t2: {
    id: 't2', kind: 'planner', title: '登录跳转修复', workspace: 'repo', branch: 'main',
    planId: null, planApproved: true,
    turns: [
      { role: 'user', text: '修一下登录后跳转到错误页面的问题。', chips: ['worktree · main', 'Main Planner', '边界：询问'] },
      { role: 'agent', agent: 'mp', dur: '14s', progress: { done: '已读取 2 个文件 · 用时 14s', running: '正在读取 2 个文件', tools: [['Read', 'src/auth/redirect.ts', 'ok', 'exit 0']] }, prose: ['定位到 <span class="cite">‹/› redirect.ts (line 41)</span> 的 `next` 参数未做同源校验。'], files: [] },
      { role: 'agent', agent: 'mp', dur: '—', system: 'plan-approved' },
    ],
  },
  t4: {
    id: 't4', kind: 'planner', title: '依赖升级', workspace: 'repo', branch: 'main',
    planId: null, planApproved: false,
    turns: [
      { role: 'user', text: '把 vitest 升到 3.x，并把受影响的两处配置改掉。', chips: ['worktree · main', 'Main Planner', '边界：询问'] },
      { role: 'agent', agent: 'mp', dur: '22s', progress: { done: '已读取 3 个文件 · 用时 22s', running: '正在读取 3 个文件', tools: [['Read', 'package.json', 'ok', 'exit 0'], ['Grep', '"vitest"', 'ok', '5 hits']] }, prose: ['升级本身是机械改动，风险在两处配置：`vitest.config.ts` 与 CI 缓存键。'], files: [] },
      { role: 'agent', agent: 'mp', dur: '—', system: 'plan-approval' },
    ],
  },
  r1: {
    id: 'r1', kind: 'room', title: '架构红蓝评审', workspace: 'repo', branch: 'main',
    members: ['mp', 'ar', 'sr'],
    speeches: [
      { agent: 'mp', stance: 'pro', text: '归一化应该留在 parser：它是唯一入口，render 保持纯函数，测试面最小。' },
      { agent: 'sr', stance: 'con', rebut: 'mp', text: '如果 parser 未来要吃二进制流，文本归一化就是污染。建议抽成 `normalize(input, format)`。' },
      { agent: 'mp', stance: 'pro', rebut: 'sr', text: '同意抽函数，但默认 format=text，调用方无感。' },
      { agent: 'ar', stance: 'con', rebut: 'sr', text: '路径穿越那条还没人接：`normalize` 如果接受外部传入的 format，攻击者就能指定解析器。' },
      { agent: 'mp', stance: 'pro', text: '（未回应）我们先把 text 路径做完，二进制以后再说。' },
    ],
    unresolved: '路径穿越风险：normalize 的 format 参数由谁校验，至今没有结论。',
  },
};

const RUNNING = [
  { id: 's1', agent: 'ar', verb: '正在反驳 Security Reviewer', thread: '架构红蓝评审', elapsed: 18 },
  { id: 's2', agent: 'cx', verb: '正在改 src/auth/redirect.ts', thread: '登录跳转修复', elapsed: 42 },
  { id: 's3', agent: 'oc', verb: '已 20 分钟无进展', thread: '登录跳转修复', elapsed: 1200, stalled: true },
];

const INBOX = [
  { id: 'i1', kind: 'perm', blocking: true, title: '权限请求 · git push origin main', agent: 'cx', thread: 't2', ago: '12 秒前',
    what: '执行 Bash', why: '超出本任务允许路径 src/auth/redirect.ts，且属于网络写操作', impact: '远程仓库 main 分支（不可撤销）', cmd: 'git push origin main' },
  { id: 'i2', kind: 'plan', blocking: true, title: '计划待你批准 · 依赖升级', agent: 'mp', thread: 't4', ago: '2 分钟前',
    summary: '把 vitest 升到 3.x，改两处配置，并跑一遍全量测试。',
    steps: [
      { owner: 'cx', name: '升级 vitest 到 3.x', allow: 'package.json · pnpm-lock.yaml', verify: 'pnpm --filter @aurora/notes test' },
      { owner: 'oc', name: '改 vitest.config.ts 与 CI 缓存键', allow: 'vitest.config.ts · .github/workflows/ci.yml', verify: 'pnpm --filter @aurora/notes test' },
    ] },
  { id: 'i3', kind: 'delivery', blocking: true, title: '交付待你验收 · 渲染管线归一化重构', agent: 'mp', thread: 't1', ago: '刚刚',
    subtasks: '3 个子任务（1 个验证失败）', verify: '11 passed · 1 failed', called: 2 },
  { id: 'i4', kind: 'conflict', blocking: true, title: '有冲突 · main 已前进 3 个 commit', agent: 'mp', thread: 't1', ago: '1 分钟前',
    detail: 'integration/plan_7f3a 与 main 在 src/engine/parser.ts 上冲突（main 上有人改了同一段）。' },
  { id: 'i5', kind: 'stalled', blocking: false, title: '无进展 · OpenCode 执行者已 20 分钟没有输出', agent: 'oc', thread: 't2', ago: '20 分钟前' },
  { id: 'i6', kind: 'revising', blocking: true, title: '计划需修订 · 登录跳转修复', agent: 'mp', thread: 't2', ago: '1 分钟前',
    detail: '规划者在执行中发现 redirect 的同源校验需要覆盖 SSO 回跳路径，原计划的允许路径不够，需要修订。' },
  { id: 'i7', kind: 'perm-auto', blocking: false, title: '越界已放行 · Pi 执行者写了允许路径之外的文件', agent: 'pi', thread: 't2', ago: '3 分钟前',
    what: '写入 src/auth/session.ts（本任务允许路径之外）', impact: '改动已落在工作树；该引擎不支持挂起裁决，只能在验收时由你发现',
    file: 'src/auth/session.ts' },
];

const RULES = [
  { id: 'r1', text: '改动最小可验证；不接受"顺手重构"。', source: '角色备忘 · Main Planner', usedBy: ['mp'], injected: true, enabled: true, updatedAt: '3 天前', updatedBy: '你', affected: 12 },
  { id: 'r2', text: '任何网络写操作（push / 发布 / 删除远端）必须显式授权。', source: '角色备忘 · Security Reviewer', usedBy: ['sr'], injected: true, enabled: true, updatedAt: '1 周前', updatedBy: '你', affected: 4 },
  { id: 'r3', text: '子任务必须声明 allowPaths 与验收命令；越界由权限层拦截。', source: '工作区记忆 · repo', usedBy: ['mp', 'cx', 'oc', 'pi'], injected: true, enabled: true, updatedAt: '2 周前', updatedBy: 'Main Planner（建议）', affected: 31 },
  { id: 'r4', text: 'parser 是行尾归一化的唯一入口（架构约定）。', source: 'AGENTS.md', usedBy: ['mp', 'ar'], injected: false, enabled: true, updatedAt: '昨天', updatedBy: '你', affected: 0 },
  { id: 'r5', text: '测试文件与实现文件必须由不同子任务负责。', source: '工作区记忆 · repo', usedBy: ['mp'], injected: false, enabled: false, updatedAt: '1 个月前', updatedBy: '你', affected: 0 },
];

const SKILLS = [
  { t: 'grilling', d: '开工前反过来追问，把需求问穿。' },
  { t: 'tdd', d: '红 → 绿 → 重构。' },
  { t: 'code-review', d: '双轴审查：规范轴 + 需求轴。' },
];

window.AD = { ICONS, STATUS, AGENTS, TRUST, ENGINES, PLAN, FILES, THREADS, RUNNING, INBOX, RULES, SKILLS };
})();
