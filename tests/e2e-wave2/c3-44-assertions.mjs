// Wave C3 — Real-Daemon Playwright 44-Assertion Regression & Multi-Viewport / Dual-Theme Sweep
// Runs against real built daemon + web SPA with deterministic fake CLI drivers and isolated temp Git repo.
// Evidence output: C3_OUT env var (or fresh directory under os.tmpdir()).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const OUT = process.env.C3_OUT
  ? path.resolve(process.env.C3_OUT)
  : path.join(os.tmpdir(), `agent-delegate-c3-out-${Date.now()}`);
fs.mkdirSync(OUT, { recursive: true });

const assertions = [];
const sweepResults = [];
const pageErrors = [];
const consoleErrors = [];
const capturedShots = [];

function recordAssertion(index, name, ok, detail = '') {
  const entry = { index, name, ok: Boolean(ok), detail: String(detail).slice(0, 600) };
  assertions.push(entry);
  console.log(`[C3 #${String(index).padStart(2, '0')}] ${ok ? 'PASS' : 'FAIL'} · ${name}${ok ? '' : ` :: ${entry.detail}`}`);
}

function recordSweep(name, ok, detail = '') {
  sweepResults.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 600) });
  console.log(`[C3 SWEEP] ${ok ? 'PASS' : 'FAIL'} · ${name}${ok ? '' : ` :: ${String(detail).slice(0, 200)}`}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, { timeoutMs = 45_000, intervalMs = 200, label = 'condition' } = {}) {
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
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)${lastErr ? `: ${lastErr.message}` : ''}`);
}

function parseUnified(unifiedDiff) {
  const files = [];
  let cur = null;
  let hunk = null;
  for (const line of String(unifiedDiff ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      cur = { path: m?.[2] ?? '', hunks: [] };
      files.push(cur);
      hunk = null;
    } else if (line.startsWith('+++ b/') && cur) {
      cur.path = line.slice(6);
    } else if (line.startsWith('@@ ') && cur) {
      hunk = { header: line, lines: [] };
      cur.hunks.push(hunk);
    } else if (
      hunk &&
      (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) &&
      !line.startsWith('+++') &&
      !line.startsWith('---')
    ) {
      hunk.lines.push(line);
    }
  }
  return files;
}

// Benchmark 3 files crafted to produce exact 6, 11, 5 diff lines + 120-col lines
const LONG_TAIL_A = `// long_120_col_parser_${'x'.repeat(95)}_TAIL_A`;
const LONG_TAIL_B = `// long_120_col_test_${'y'.repeat(97)}_TAIL_B`;
const LONG_TAIL_C = `// long_120_col_docs_${'z'.repeat(97)}_TAIL_C`;

const BASE_PARSER = [
  'export function parse(input: string): Array<string> {',
  '  return input.split("\\n");',
  '}',
  'export const PARSER_VERSION = 1;',
].join('\n');

const EDIT_PARSER = [
  'export function parse(input: string): Array<string> {',
  `  ${LONG_TAIL_A}`,
  '  return input.replace(/\\r\\n?/g, "\\n").split("\\n");',
  '}',
  'export const PARSER_VERSION = 1;',
].join('\n'); // 1 ctx + 1 del + 2 add + 2 ctx = 6 lines

const BASE_PARSER_TEST = [
  'import assert from "node:assert/strict";',
  'import { parse } from "./parser.js";',
  '// sep 1',
  '// sep 2',
  '// sep 3',
  '// sep 4',
  '// sep 5',
  '// sep 6',
  '// case 2',
  'assert.equal(parse("b\\n").length, 2);',
].join('\n');

const EDIT_PARSER_TEST = [
  'import assert from "node:assert";',
  'import { parse } from "./parser.js";',
  '// sep 1',
  '// sep 2',
  '// sep 3',
  '// sep 4',
  '// sep 5',
  '// sep 6',
  `// case 2 updated ${LONG_TAIL_B}`,
  'assert.equal(parse("b\\n").length, 2);',
].join('\n'); // 2 distinct hunks: (1 del+1 add+3 ctx = 5) + (3 ctx+1 del+1 add+1 ctx = 6) = 11 lines

const BASE_ARCH = [
  '# 架构说明',
  '- parser 负责清洗',
  '- render 负责输出',
].join('\n');

const EDIT_ARCH = [
  '# 架构说明',
  `- parser 归一化 CRLF ${LONG_TAIL_C}`,
  '- render 只补齐末尾换行',
].join('\n'); // 1 ctx + 2 del + 2 add = 5 lines

async function checkBenchFileAtViewport(page, filePath, expectedLines, expectedHunks, label) {
  const result = await page.evaluate(
    ({ fp, expLines, expHunks }) => {
      const block = document.querySelector(`#diff-pane .diff-file-block[data-diff-path="${fp}"]`);
      if (!block) return { found: false };
      block.scrollIntoView({ block: 'center' });
      const domLines = block.querySelectorAll('.diff-code-table .diff-line').length;
      const headers = [...block.querySelectorAll('.diff-hunk-bar')].map((el) =>
        (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
      );
      const missingHeaders = expHunks.filter((h) => !headers.some((hd) => hd.includes(h.slice(0, 12))));
      const comment = block.querySelector('.review-comment-input');
      let commentFocusable = false;
      let commentVerticalOk = false;
      if (comment && typeof comment.scrollIntoView === 'function') {
        comment.scrollIntoView({ block: 'nearest' });
        if (typeof comment.focus === 'function') {
          comment.focus();
          commentFocusable = document.activeElement === comment;
        }
      }
      const commentRect = comment ? comment.getBoundingClientRect() : null;
      const blockRect = block.getBoundingClientRect();
      const scrollAncestor = block.closest('.diff-body, .wb-viewer-col, #diff-pane');
      const ancRect = scrollAncestor ? scrollAncestor.getBoundingClientRect() : null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      commentVerticalOk =
        ancRect !== null &&
        commentRect !== null &&
        commentRect.top >= Math.max(0, ancRect.top) - 2 &&
        commentRect.bottom <= Math.min(vh, ancRect.bottom) + 2;
      const commentVisible =
        commentRect !== null &&
        commentRect.width > 60 &&
        commentRect.height > 18 &&
        commentRect.left >= 0 &&
        commentRect.right <= vw + 1 &&
        commentVerticalOk;
      const commentInsideBlock =
        commentRect !== null && commentRect.bottom <= blockRect.bottom + 2;
      const clippedByAncestor =
        ancRect !== null &&
        commentRect !== null &&
        (commentRect.right > ancRect.right + 2 || commentRect.left < ancRect.left - 2);
      // 120-col no-wrap & horizontal scroll check
      const codes = [...block.querySelectorAll('.diff-code')];
      const longEl = codes.find((el) => (el.textContent ?? '').includes('long_120_col_'));
      let noWrapOk = true;
      let scrollReachedEnd = true;
      let longDetail = null;
      if (longEl) {
        const cs = getComputedStyle(longEl);
        const lh = Number.parseFloat(cs.lineHeight) || 20;
        const singleLine = longEl.getBoundingClientRect().height <= lh * 1.75;
        const scroller = longEl.closest('.diff-code-scroll');
        if (scroller) {
          scroller.scrollLeft = scroller.scrollWidth;
          const scRect = scroller.getBoundingClientRect();
          const codeRect = longEl.getBoundingClientRect();
          scrollReachedEnd = codeRect.right <= scRect.right + 4 || scroller.scrollWidth <= scroller.clientWidth + 1;
          scroller.scrollLeft = 0;
        }
        noWrapOk = cs.whiteSpace === 'pre' && singleLine;
        longDetail = {
          whiteSpace: cs.whiteSpace,
          height: Math.round(longEl.getBoundingClientRect().height),
          lh,
          singleLine,
          scrollReachedEnd,
          scrollerScrollW: scroller?.scrollWidth ?? 0,
          scrollerClientW: scroller?.clientWidth ?? 0,
        };
      }
      return {
        found: true,
        domLines,
        expectedLines: expLines,
        missingHeaders,
        commentVisible,
        commentFocusable,
        commentVerticalOk,
        commentInsideBlock,
        clippedByAncestor,
        noWrapOk,
        scrollReachedEnd,
        longDetail,
        vw,
        vh,
      };
    },
    { fp: filePath, expLines: expectedLines, expHunks: expectedHunks },
  );
  return result;
}

async function checkAttendWhitelistAndMinFont(page) {
  return page.evaluate(() => {
    const attendViolations = [];
    const visitRules = (rules) => {
      for (const rule of rules) {
        if (rule.cssRules) {
          visitRules(rule.cssRules);
          continue;
        }
        if (!rule.selectorText || !rule.cssText) continue;
        if (/^:root/.test(rule.selectorText.trim())) continue;
        if (/var\(--(sig-attend(-ink|-soft)?|semantic-warn-(fg|bg|border)|dot-warn|status-warning(-bg|-border)?)[),]/.test(rule.cssText)) {
          const sel = rule.selectorText;
          if (!/(attend|delivery|fail|gate|unresolved|perm-|\.why\[data-outside=['"]true['"]\]|dag-node--failed|chip--attend|needs-you|away-landing|toast\[data-level=['"]attend['"]\])/.test(sel)) {
            attendViolations.push(sel);
          }
        }
      }
    };
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      visitRules(rules);
    }
    let minFont = 999;
    let worstFont = '';
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el || !(node.textContent ?? '').trim()) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const fs = Number.parseFloat(cs.fontSize);
      if (Number.isFinite(fs) && fs < minFont) {
        minFont = fs;
        worstFont = `${el.className || el.tagName}:${(node.textContent ?? '').trim().slice(0, 20)}`;
      }
    }
    return { attendViolations, minFont, worstFont };
  });
}

async function main() {
  const browser = await launchChromium();
  let d = null;
  let fresh = null;
  let context = null;

  try {
    d = await startWave2Daemon({ label: 'c3-44', seedAuth: true });
    const repo = d.createGitRepo({
      label: 'c3-bench',
      files: {
        'README.md': '# C3 Benchmark Repo\n',
        'src/engine/parser.ts': BASE_PARSER,
        'src/engine/parser.test.ts': BASE_PARSER_TEST,
        'docs/ARCHITECTURE.md': BASE_ARCH,
        'src/opt.ts': 'export const opt = 1;',
        'src/drop.ts': 'export const dropTarget = 1;',
      },
    });

    const apiJson = async (method, p, body) => {
      const res = await d.api(method, p, body);
      if (res.status >= 400) {
        throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json ?? res.text).slice(0, 400)}`);
      }
      return res.json;
    };

    const ws = (await apiJson('POST', '/api/workspaces', { name: 'C3 Bench Repo', repoPath: repo.repoDir })).workspace;
    await apiJson('PATCH', '/api/roster-agents/preset_main_planner', { enabled: true });
    await apiJson('PATCH', '/api/roster-agents/preset_architect', { enabled: true });
    await apiJson('PATCH', '/api/roster-agents/preset_code_reviewer', { enabled: true });

    const roster = (await apiJson('GET', '/api/roster-agents')).agents;
    const planner = roster.find((a) => a.id === 'preset_main_planner');
    const architect = roster.find((a) => a.id === 'preset_architect');
    const reviewer = roster.find((a) => a.id === 'preset_code_reviewer');
    const codexWorker = (
      await apiJson('POST', '/api/roster-agents', {
        displayName: 'Codex Worker',
        monogram: 'CW',
        adapterId: 'codex',
        canDelegate: false,
        defaultTrustMode: 'strict',
      })
    ).agent;

    // 1) Awaiting approval plan thread (for #19, #21)
    const awaitingPropose = {
      title: '待批准计划',
      summary: '等待批准，不能有运行动作或权限请求。',
      subtasks: [
        {
          id: 'st_wait_1',
          title: '等待批准子任务',
          prompt: '[scenario:worktree-edit] [edit:src/drop.ts] [content:export const dropTarget = 2;] edit',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/drop.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: awaitingPropose },
      default: { scenario: 'worktree-edit' },
    });
    const chAwaiting = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '待批准线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chAwaiting.id}/messages`, { content: '生成待批准计划' });
    await waitUntil(async () => {
      const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chAwaiting.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chAwaiting.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'awaiting plan' });

    // 2) Plan-less thread (for #2, #22, and #17 HTML-escape toast test)
    const chPlanless = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '无计划线程<img src=x onerror="window.__c3_xss=1">',
        plannerAgentId: planner.id,
      })
    ).channel;

    // 3) Benchmark 3-file ready_to_merge plan (for #1, #3..#18, #26, #27, #33..#42)
    // Includes 1 optional failing verify subtask so #14 override-verify gate can also be exercised!
    const benchPropose = {
      title: '基准三文件重构',
      summary: 'parser / parser.test / ARCHITECTURE 三文件基准验收。',
      subtasks: [
        {
          id: 'st_bench_parser',
          title: '更新 parser.ts',
          prompt: `[scenario:worktree-edit] [edit:src/engine/parser.ts] [content:${EDIT_PARSER}] update parser`,
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/engine/parser.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
        {
          id: 'st_bench_test',
          title: '更新 parser.test.ts',
          prompt: `[scenario:worktree-edit] [edit:src/engine/parser.test.ts] [content:${EDIT_PARSER_TEST}] update parser test`,
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/engine/parser.test.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
        {
          id: 'st_bench_docs',
          title: '更新 ARCHITECTURE.md',
          prompt: `[scenario:worktree-edit] [edit:docs/ARCHITECTURE.md] [content:${EDIT_ARCH}] update docs`,
          assigneeRosterId: codexWorker.id,
          allowPaths: ['docs/ARCHITECTURE.md'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
        {
          id: 'st_bench_opt_fail',
          title: '可选校验项（验证失败演示）',
          prompt: '[scenario:worktree-edit] [edit:src/opt.ts] [content:export const opt = 2;] update opt',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/opt.ts'],
          verifyCommand: 'node -e "process.exit(1)"',
          optional: true,
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: benchPropose, updatePlanDag: { reason: '忽略可选子任务验证失败以进入交付', cancel: ['st_bench_opt_fail'] } },
      default: { scenario: 'worktree-edit' },
    });
    const chBench = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '基准交付线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chBench.id}/messages`, { content: '生成三文件基准计划' });
    const planBenchProposal = await waitUntil(async () => {
      const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chBench.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chBench.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'bench plan awaiting_approval' });
    await apiJson('POST', `/api/plans/${planBenchProposal.id}/approve`, { baselineMode: 'clean_head' });
    let lastNudge = 0;
    const planBenchDetail = await waitUntil(async () => {
      const detail = await apiJson('GET', `/api/plans/${planBenchProposal.id}`);
      if (detail.plan.status === 'ready_to_merge') return detail;
      if (detail.plan.status === 'running' && Date.now() - lastNudge > 6_000) {
        lastNudge = Date.now();
        await apiJson('POST', `/api/channels/${chBench.id}/messages`, { content: '请推进并提交交付' }).catch(() => {});
      }
      return null;
    }, { timeoutMs: 120_000, intervalMs: 700, label: 'bench plan ready_to_merge' });
    const planBench = planBenchDetail.plan;

    // 4) Permission request thread (with approved plan so #20 passes!)
    const permPlanPropose = {
      title: '已批准权限演练计划',
      summary: '已批准执行，其中触发权限审批。',
      subtasks: [
        {
          id: 'st_perm_1',
          title: '触发权限请求',
          prompt: '[scenario:permission-hang] push origin',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/drop.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: permPlanPropose },
      default: { scenario: 'permission-hang', permissionTool: { toolName: 'Bash', input: { command: 'git status', description: 'Check repo status' } } },
    });
    const chPerm = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '权限线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chPerm.id}/messages`, { content: '出计划' });
    const permPlan = await waitUntil(async () => {
      const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chPerm.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chPerm.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'perm plan awaiting_approval' });
    await apiJson('POST', `/api/plans/${permPlan.id}/approve`, { baselineMode: 'clean_head' });
    await waitUntil(async () => {
      const res = await apiJson('GET', '/api/permissions');
      return (res.requests ?? []).some((r) => r.status === 'pending' && r.channelId === chPerm.id);
    }, { timeoutMs: 45_000, label: 'pending permission on approved plan' });

    // 5) Drop-delivery plan (for #28)
    const dropPropose = {
      title: '放弃交付演练',
      summary: '用于验证放弃交付展示已放弃。',
      subtasks: [
        {
          id: 'st_drop_1',
          title: '修改 drop.ts',
          prompt: '[scenario:worktree-edit] [edit:src/drop.ts] [content:export const dropTarget = 99;] edit drop',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/drop.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: dropPropose },
      default: { scenario: 'worktree-edit' },
    });
    const chDrop = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '放弃交付线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chDrop.id}/messages`, { content: '出放弃演练计划' });
    const planDropProposal = await waitUntil(async () => {
      const res = await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chDrop.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chDrop.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'drop plan awaiting_approval' });
    await apiJson('POST', `/api/plans/${planDropProposal.id}/approve`, { baselineMode: 'clean_head' });
    await waitUntil(async () => {
      const detail = await apiJson('GET', `/api/plans/${planDropProposal.id}`);
      return detail.plan.status === 'ready_to_merge';
    }, { timeoutMs: 90_000, label: 'drop plan ready_to_merge' });

    // 6) Roundtable room (for #23, #24, #25)
    d.setScenario({
      [planner.adapterId]: { scenario: 'happy-chat', replyText: '正方：归一化留在 parser。' },
      [architect.adapterId]: { scenario: 'happy-chat', replyText: '架构视角：需要考虑测试边界。' },
      [reviewer.adapterId]: { scenario: 'happy-chat', replyText: '安全视角：校验路径。' },
      default: { scenario: 'happy-chat', replyText: '收到。' },
    });
    const chRoom = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '圆桌评审基准',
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
    await apiJson('POST', `/api/channels/${chRoom.id}/messages`, {
      content: '@Architect 请评价为什么不能在 render 阶段做归一化，而要由 Security Reviewer 复核边界？',
    });
    await waitUntil(async () => {
      const msgs = (await apiJson('GET', `/api/channels/${chRoom.id}/messages`)).messages ?? [];
      return msgs.some((m) => m.senderType === 'agent');
    }, { label: 'roundtable reply' });

    // Read authoritative benchmark diff from daemon
    const benchDiffApi = await apiJson('GET', `/api/plans/${planBench.id}/diff`);
    const benchParsed = parseUnified(benchDiffApi.unifiedDiff);
    const fParser = benchParsed.find((f) => f.path === 'src/engine/parser.ts');
    const fParserTest = benchParsed.find((f) => f.path === 'src/engine/parser.test.ts');
    const fArch = benchParsed.find((f) => f.path === 'docs/ARCHITECTURE.md');
    const parserLineCount = fParser?.hunks.reduce((s, h) => s + h.lines.length, 0) ?? 0;
    const parserTestLineCount = fParserTest?.hunks.reduce((s, h) => s + h.lines.length, 0) ?? 0;
    const archLineCount = fArch?.hunks.reduce((s, h) => s + h.lines.length, 0) ?? 0;
    console.log(`[C3] Bench diff line counts: parser=${parserLineCount}, test=${parserTestLineCount}, arch=${archLineCount}`);

    // Open browser
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${d.port}` });
    const page = await context.newPage();
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
      console.error('[C3 pageerror]', String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    const shot = async (name) => {
      const p = path.join(OUT, `${name}.png`);
      await page.screenshot({ path: p, fullPage: false });
      capturedShots.push(`${name}.png`);
    };

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar').waitFor({ timeout: 25_000 });
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('#left-sidebar .thread-row').length >= 5), {
      label: 'sidebar threads loaded',
    });

    // ── #19, #20, #21: Fixture invariants ─────────────────────────────────
    const awaitingPlanDetail = await apiJson('GET', `/api/plans/${(await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chAwaiting.id}`)).plans[0].id}`);
    const permsAll = (await apiJson('GET', '/api/permissions')).requests ?? [];
    const awaitingHasNoExec = awaitingPlanDetail.runs.length === 0 && !permsAll.some((p) => p.channelId === chAwaiting.id);
    recordAssertion(19, '待批准计划线程无执行动作与权限请求', awaitingHasNoExec, JSON.stringify({ runs: awaitingPlanDetail.runs.length }));

    const permApproved = permsAll.some((p) => p.channelId === chPerm.id && p.status === 'pending') && permPlan.id !== null;
    recordAssertion(20, '权限请求所属线程的计划已批准', permApproved);

    await page.locator('#left-sidebar .thread-row', { hasText: '待批准线程' }).first().click();
    await page.locator('#center-stream').waitFor({ timeout: 10_000 });
    await waitUntil(() => page.evaluate(() => (document.querySelector('#center-stream')?.textContent ?? '').includes('待批准')), {
      label: 'awaiting plan card rendered',
    });
    const awaitingStreamText = await page.locator('#center-stream').innerText();
    recordAssertion(21, '同一线程不同时存在待你批准与计划需修订', awaitingStreamText.includes('待你批准') && !awaitingStreamText.includes('计划需修订'));

    // ── #2 & #22: Plan-less thread files tab & full-review guard ───────────
    // First visit 基准交付线程 (which has 3 touched files) so #2 proves zero bleed after switching
    await page.locator('#left-sidebar .thread-row', { hasText: '基准交付线程' }).first().click();
    await page.locator('#plan-delivery-card').waitFor({ timeout: 15_000 });
    await sleep(300);

    await page.locator('#left-sidebar .thread-row', { hasText: '无计划线程' }).first().click();
    await waitUntil(() => page.evaluate(() => (document.querySelector('#center-header')?.textContent ?? '').includes('无计划线程')), {
      label: 'planless thread active',
    });
    const noPlanCardOnPlanless = (await page.locator('#plan-delivery-card').count()) === 0;
    // Ensure right workbench is open
    const diffCollapsed = await page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-collapsed') ?? true);
    if (diffCollapsed) {
      await page.locator('#btn-toggle-diff, #btn-toggle-workbench').first().click();
    }
    await page.locator('[data-ev-tab="files"]').click();
    await waitUntil(() => page.evaluate(() => {
      const txt = document.querySelector('#diff-pane')?.textContent ?? '';
      return txt.includes('README.md') || document.querySelector('#diff-pane .file-tree, #diff-pane .wb-explorer') !== null;
    }), { timeoutMs: 8_000, label: 'workspace file tree loaded on planless thread' }).catch(() => {});
    const filesText = await page.locator('#diff-pane').innerText();
    const noForeignPlanFile =
      !filesText.includes('src/engine/parser.ts') &&
      !filesText.includes('src/engine/parser.test.ts') &&
      !filesText.includes('docs/ARCHITECTURE.md');
    const hasFileTree = filesText.includes('README.md') || (await page.locator('#diff-pane .wb-explorer-row, #diff-pane [data-file-path]').count()) > 0;
    recordAssertion(2, '无计划线程文件标签不列出别的线程文件且保留文件树', noForeignPlanFile && hasFileTree, JSON.stringify({ noForeignPlanFile, hasFileTree, preview: filesText.slice(0, 160) }));

    // Try opening full-width review via Command Palette AND Mod+Shift+\ on plan-less thread -> must be disabled/guarded
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modKey}+k`);
    await page.locator('[role="dialog"]').waitFor({ timeout: 5_000 });
    const paletteHtmlCheck = await page.evaluate(() => document.querySelectorAll('[role="dialog"] img').length === 0);
    const reviewCmd = page.locator('[role="dialog"] [role="option"], [role="dialog"] button', { hasText: '全宽审阅' }).first();
    const reviewCmdCount = await reviewCmd.count();
    let cmdRejected = false;
    if (reviewCmdCount > 0) {
      cmdRejected = (await reviewCmd.isDisabled()) || (await reviewCmd.getAttribute('aria-disabled')) === 'true';
    }
    await page.keyboard.press('Escape');
    await sleep(150);
    await page.keyboard.press(`${modKey}+Shift+Backslash`);
    await sleep(200);
    const isMaxAfterGuard = await page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true);
    recordAssertion(
      22,
      '全宽审阅守卫 · 无计划线程无交付卡、命令禁用且热键拒绝',
      noPlanCardOnPlanless && reviewCmdCount > 0 && cmdRejected && !isMaxAfterGuard && hasFileTree,
      JSON.stringify({ noPlanCardOnPlanless, reviewCmdCount, cmdRejected, isMaxAfterGuard, hasFileTree }),
    );

    // ── #17: Toast HTML escaping (real created role toast with raw HTML payload) ──
    await page.locator('.sidebar-settings-trigger').click();
    await page.locator('#settings-tab-roster').waitFor({ timeout: 10_000 });
    await page.locator('#settings-tab-roster').click();
    await page.locator('#btn-roster-create').waitFor({ timeout: 10_000 });
    await page.locator('#btn-roster-create').click();
    const xssPayload = 'XSSRole<img src=x onerror="window.__c3_xss=1">';
    await page.locator('#roster-name-input').fill(xssPayload);
    await page.locator('#btn-roster-save').click();
    await waitUntil(
      () => page.evaluate(() => {
        const toastText = [...document.querySelectorAll('.v6-toasts, .toast-stack')].map((el) => el.textContent ?? '').join(' ');
        return toastText.includes('<img');
      }),
      { timeoutMs: 10_000, label: 'HTML payload toast rendered' },
    );
    const xssCheck = await page.evaluate(() => {
      const toastText = [...document.querySelectorAll('.v6-toasts, .toast-stack')].map((el) => el.textContent ?? '').join(' ');
      const imgCount = document.querySelectorAll('.v6-toasts img, .toast-stack img, [role="dialog"] img').length;
      const w = window;
      return { toastHasLiteral: toastText.includes('<img'), imgCount, xssTriggered: Boolean(w.__c3_xss) };
    });
    recordAssertion(
      17,
      'Toast 与命令面板不渲染原生 HTML',
      paletteHtmlCheck && xssCheck.toastHasLiteral && xssCheck.imgCount === 0 && !xssCheck.xssTriggered,
      JSON.stringify({ paletteHtmlCheck, ...xssCheck }),
    );
    // Clean up temporary XSS role via API so subsequent views stay tidy
    const rosterAfterXss = (await apiJson('GET', '/api/roster-agents')).agents ?? [];
    const xssRole = rosterAfterXss.find((a) => a.displayName === xssPayload);
    if (xssRole) {
      await apiJson('DELETE', `/api/roster-agents/${xssRole.id}`).catch(() => {});
    }

    // Return from Settings view to main sidebar before clicking Inbox
    await page.locator('#btn-stage-back').click();
    await page.locator('#nav-surface-inbox').waitFor({ timeout: 10_000 });

    // ── #1: Inbox delivery card -> 全宽审阅 -> Esc return focus restored ──
    await page.locator('#nav-surface-inbox').click();
    await page.locator('#view-inbox').waitFor({ timeout: 15_000 });
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('#view-inbox .desk-ticket').length >= 1), {
      label: 'inbox tickets loaded',
    });
    const benchTicket = await page.evaluate(() => {
      return [...document.querySelectorAll('#view-inbox .desk-ticket')]
        .map((el) => ({ id: el.getAttribute('data-ticket-id') ?? '', text: el.textContent ?? '' }))
        .find((t) => t.id.startsWith('delivery:') && t.text.includes('基准三文件重构'));
    });
    if (!benchTicket) throw new Error('Bench delivery ticket not found in InboxView');
    await page.locator(`#view-inbox .desk-ticket[data-ticket-id="${benchTicket.id}"]`).click();
    const reviewBtnInbox = page.locator('#view-inbox [data-act="desk-delivery-review"]');
    await reviewBtnInbox.waitFor({ timeout: 10_000 });
    await reviewBtnInbox.click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true), {
      label: 'entered full-width review from inbox',
    });
    const navHidden = await page.evaluate(() => {
      const sb = document.querySelector('#left-sidebar');
      return sb === null || getComputedStyle(sb).display === 'none' || getComputedStyle(sb).visibility === 'hidden';
    });
    // Exit full-width review via Esc and verify focus is restored to a live control (not document.body)
    await page.keyboard.press('Escape');
    await waitUntil(() => page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') !== true), {
      label: 'exited full-width review via Esc',
    });
    await sleep(150);
    const focusRestoredOnExit = await page.evaluate(() => {
      const el = document.activeElement;
      return el !== null && el !== document.body && el !== document.documentElement;
    });
    recordAssertion(1, '收件箱交付卡「全宽审阅」进入全宽审阅、侧栏让位且退出有返回焦点', navHidden && focusRestoredOnExit, JSON.stringify({ navHidden, focusRestoredOnExit }));

    // Re-enter full-width review for #3..#11 and #33..#42
    await page.locator('#btn-delivery-review').waitFor({ timeout: 10_000 });
    await page.locator('#btn-delivery-review').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true), {
      label: 're-entered full-width review for bench checks',
    });

    // ── #3..#11: Benchmark 3 files completeness at 1440x900 ───────────────
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('#diff-pane .diff-file-block').length === 3), {
      label: '3 benchmark files rendered',
    });
    const p1440 = await checkBenchFileAtViewport(page, 'src/engine/parser.ts', 6, fParser?.hunks.map((h) => h.header) ?? [], '1440');
    const t1440 = await checkBenchFileAtViewport(page, 'src/engine/parser.test.ts', 11, fParserTest?.hunks.map((h) => h.header) ?? [], '1440');
    const a1440 = await checkBenchFileAtViewport(page, 'docs/ARCHITECTURE.md', 5, fArch?.hunks.map((h) => h.header) ?? [], '1440');
    recordAssertion(3, '渲染完整性 · src/engine/parser.ts 行数=6', p1440.found && p1440.domLines === 6, JSON.stringify(p1440));
    recordAssertion(4, '渲染完整性 · src/engine/parser.ts hunk头齐全', p1440.found && p1440.missingHeaders.length === 0, JSON.stringify(p1440.missingHeaders));
    recordAssertion(5, '渲染完整性 · src/engine/parser.ts 评论框可见可聚焦不裁切且长行不折行', p1440.found && p1440.commentVisible && p1440.commentFocusable && p1440.commentInsideBlock && !p1440.clippedByAncestor && p1440.noWrapOk && p1440.scrollReachedEnd, JSON.stringify(p1440));
    recordAssertion(6, '渲染完整性 · src/engine/parser.test.ts 行数=11', t1440.found && t1440.domLines === 11, JSON.stringify(t1440));
    recordAssertion(7, '渲染完整性 · src/engine/parser.test.ts hunk头齐全', t1440.found && t1440.missingHeaders.length === 0, JSON.stringify(t1440.missingHeaders));
    recordAssertion(8, '渲染完整性 · src/engine/parser.test.ts 评论框可见可聚焦不裁切且长行不折行', t1440.found && t1440.commentVisible && t1440.commentFocusable && t1440.commentInsideBlock && !t1440.clippedByAncestor && t1440.noWrapOk && t1440.scrollReachedEnd, JSON.stringify(t1440));
    recordAssertion(9, '渲染完整性 · docs/ARCHITECTURE.md 行数=5', a1440.found && a1440.domLines === 5, JSON.stringify(a1440));
    recordAssertion(10, '渲染完整性 · docs/ARCHITECTURE.md hunk头齐全', a1440.found && a1440.missingHeaders.length === 0, JSON.stringify(a1440.missingHeaders));
    recordAssertion(11, '渲染完整性 · docs/ARCHITECTURE.md 评论框可见可聚焦不裁切且长行不折行', a1440.found && a1440.commentVisible && a1440.commentFocusable && a1440.commentInsideBlock && !a1440.clippedByAncestor && a1440.noWrapOk && a1440.scrollReachedEnd, JSON.stringify(a1440));
    await shot('c3-review-1440-light');

    // Split Diff dual-column horizontal scroll & no-wrap verification sweep
    const splitToggleBtn = page.locator('#diff-pane button', { hasText: '双栏对比' }).first();
    await splitToggleBtn.click();
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('#diff-pane .diff-split-grid').length >= 1), {
      timeoutMs: 8_000,
      label: 'split diff grid rendered',
    });
    const splitCheck = await page.evaluate(() => {
      const grids = [...document.querySelectorAll('#diff-pane .diff-split-grid')];
      const codes = [...document.querySelectorAll('#diff-pane .diff-split-cell .diff-code')];
      const longEl = codes.find((el) => (el.textContent ?? '').includes('long_120_col_'));
      if (!longEl) return { ok: false, reason: 'no long line in split view' };
      const cs = getComputedStyle(longEl);
      const lh = Number.parseFloat(cs.lineHeight) || 20;
      const singleLine = longEl.getBoundingClientRect().height <= lh * 1.75;
      const scroller = longEl.closest('.diff-split-col, .diff-code-scroll');
      let scrollReachedEnd = true;
      if (scroller) {
        scroller.scrollLeft = scroller.scrollWidth;
        const scRect = scroller.getBoundingClientRect();
        const codeRect = longEl.getBoundingClientRect();
        scrollReachedEnd = codeRect.right <= scRect.right + 4 || scroller.scrollWidth <= scroller.clientWidth + 1;
        scroller.scrollLeft = 0;
      }
      return {
        ok: grids.length === 4 && cs.whiteSpace === 'pre' && singleLine && scrollReachedEnd,
        grids: grids.length,
        whiteSpace: cs.whiteSpace,
        singleLine,
        scrollReachedEnd,
      };
    });
    recordSweep('split-diff-dual-column-nowrap-scroll', splitCheck.ok, JSON.stringify(splitCheck));
    await shot('c3-review-split-1440');
    await page.locator('#diff-pane button', { hasText: '统一视图' }).first().click();
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('#diff-pane .diff-code-table').length === 4), {
      label: 'restored unified diff view',
    });

    // ── #37..#42: Benchmark at 1280x800 & 1920x1080 (dark) BEFORE narrow 900px ──
    await page.setViewportSize({ width: 1280, height: 800 });
    await sleep(300);
    const p1280 = await checkBenchFileAtViewport(page, 'src/engine/parser.ts', 6, fParser?.hunks.map((h) => h.header) ?? [], '1280');
    const t1280 = await checkBenchFileAtViewport(page, 'src/engine/parser.test.ts', 11, fParserTest?.hunks.map((h) => h.header) ?? [], '1280');
    const a1280 = await checkBenchFileAtViewport(page, 'docs/ARCHITECTURE.md', 5, fArch?.hunks.map((h) => h.header) ?? [], '1280');
    recordAssertion(37, '渲染完整性@1280 · src/engine/parser.ts', p1280.found && p1280.domLines === 6 && p1280.missingHeaders.length === 0 && p1280.commentVisible && p1280.commentFocusable && p1280.commentInsideBlock && !p1280.clippedByAncestor && p1280.noWrapOk && p1280.scrollReachedEnd, JSON.stringify(p1280));
    recordAssertion(38, '渲染完整性@1280 · src/engine/parser.test.ts', t1280.found && t1280.domLines === 11 && t1280.missingHeaders.length === 0 && t1280.commentVisible && t1280.commentFocusable && t1280.commentInsideBlock && !t1280.clippedByAncestor && t1280.noWrapOk && t1280.scrollReachedEnd, JSON.stringify(t1280));
    recordAssertion(39, '渲染完整性@1280 · docs/ARCHITECTURE.md', a1280.found && a1280.domLines === 5 && a1280.missingHeaders.length === 0 && a1280.commentVisible && a1280.commentFocusable && a1280.commentInsideBlock && !a1280.clippedByAncestor && a1280.noWrapOk && a1280.scrollReachedEnd, JSON.stringify(a1280));

    // 1920x1080 in dark mode!
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await sleep(350);
    const p1920 = await checkBenchFileAtViewport(page, 'src/engine/parser.ts', 6, fParser?.hunks.map((h) => h.header) ?? [], '1920-dark');
    const t1920 = await checkBenchFileAtViewport(page, 'src/engine/parser.test.ts', 11, fParserTest?.hunks.map((h) => h.header) ?? [], '1920-dark');
    const a1920 = await checkBenchFileAtViewport(page, 'docs/ARCHITECTURE.md', 5, fArch?.hunks.map((h) => h.header) ?? [], '1920-dark');
    recordAssertion(40, '渲染完整性@1920(dark) · src/engine/parser.ts', p1920.found && p1920.domLines === 6 && p1920.missingHeaders.length === 0 && p1920.commentVisible && p1920.commentFocusable && p1920.commentInsideBlock && !p1920.clippedByAncestor && p1920.noWrapOk && p1920.scrollReachedEnd, JSON.stringify(p1920));
    recordAssertion(41, '渲染完整性@1920(dark) · src/engine/parser.test.ts', t1920.found && t1920.domLines === 11 && t1920.missingHeaders.length === 0 && t1920.commentVisible && t1920.commentFocusable && t1920.commentInsideBlock && !t1920.clippedByAncestor && t1920.noWrapOk && t1920.scrollReachedEnd, JSON.stringify(t1920));
    recordAssertion(42, '渲染完整性@1920(dark) · docs/ARCHITECTURE.md', a1920.found && a1920.domLines === 5 && a1920.missingHeaders.length === 0 && a1920.commentVisible && a1920.commentFocusable && a1920.commentInsideBlock && !a1920.clippedByAncestor && a1920.noWrapOk && a1920.scrollReachedEnd, JSON.stringify(a1920));
    await shot('c3-review-1920-dark');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

    // ── #33..#36: Benchmark at 900x800 ────────────────────────────────────
    await page.setViewportSize({ width: 900, height: 800 });
    await sleep(300);
    const narrowCheck = await page.evaluate(() => {
      const stage = document.querySelector('.main-stage');
      const center = document.querySelector('#center-pane');
      return {
        stageW: stage ? Math.round(stage.getBoundingClientRect().width) : 0,
        innerW: window.innerWidth,
        centerIsolated: center ? (center.hasAttribute('inert') || center.getAttribute('aria-hidden') === 'true') : true,
      };
    });
    recordAssertion(33, '窄屏 900x800 · 舞台占满宽且隔离隐藏 center-pane', narrowCheck.stageW >= 898 && narrowCheck.centerIsolated, JSON.stringify(narrowCheck));
    const p900 = await checkBenchFileAtViewport(page, 'src/engine/parser.ts', 6, fParser?.hunks.map((h) => h.header) ?? [], '900');
    const t900 = await checkBenchFileAtViewport(page, 'src/engine/parser.test.ts', 11, fParserTest?.hunks.map((h) => h.header) ?? [], '900');
    const a900 = await checkBenchFileAtViewport(page, 'docs/ARCHITECTURE.md', 5, fArch?.hunks.map((h) => h.header) ?? [], '900');
    recordAssertion(34, '渲染完整性@900 · src/engine/parser.ts', p900.found && p900.domLines === 6 && p900.missingHeaders.length === 0 && p900.commentVisible && p900.commentFocusable && p900.commentInsideBlock && !p900.clippedByAncestor && p900.noWrapOk && p900.scrollReachedEnd, JSON.stringify(p900));
    recordAssertion(35, '渲染完整性@900 · src/engine/parser.test.ts', t900.found && t900.domLines === 11 && t900.missingHeaders.length === 0 && t900.commentVisible && t900.commentFocusable && t900.commentInsideBlock && !t900.clippedByAncestor && t900.noWrapOk && t900.scrollReachedEnd, JSON.stringify(t900));
    recordAssertion(36, '渲染完整性@900 · docs/ARCHITECTURE.md', a900.found && a900.domLines === 5 && a900.missingHeaders.length === 0 && a900.commentVisible && a900.commentFocusable && a900.commentInsideBlock && !a900.clippedByAncestor && a900.noWrapOk && a900.scrollReachedEnd, JSON.stringify(a900));
    await shot('c3-review-900-light');

    await page.setViewportSize({ width: 1440, height: 900 });
    await sleep(300);
    const stillMax = await page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true);
    if (!stillMax) {
      await page.locator('#btn-delivery-review').click();
      await waitUntil(() => page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true), { label: 'restore review at 1440' });
    }

    // ── #12: Hunk real state (same-file 2 hunks + cross-file + reload persistence) ──
    const parserTestHunks = page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.test.ts"] .diff-hunk-block');
    const parserTestHunkCount = await parserTestHunks.count();
    const saveDecResp = page.waitForResponse(
      (res) => res.url().includes('/hunks/') && res.url().endsWith('/decision') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await parserTestHunks.nth(0).locator('button[data-decision="accepted"]').click();
    const decRes = await saveDecResp;
    if (decRes.status() !== 200) throw new Error(`Expected 200 saving hunk decision, got ${decRes.status()}`);
    await waitUntil(async () => (await parserTestHunks.nth(0).getAttribute('data-state')) === 'accepted', { label: 'parser.test hunk 0 accepted' });
    const siblingHunkState = parserTestHunkCount >= 2 ? await parserTestHunks.nth(1).getAttribute('data-state') : 'MISSING_SECOND_HUNK';
    const parserHunkState = await page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.ts"] .diff-hunk-block').first().getAttribute('data-state');
    const archHunkState = await page.locator('#diff-pane .diff-file-block[data-diff-path="docs/ARCHITECTURE.md"] .diff-hunk-block').first().getAttribute('data-state');
    // Reload persistence check (wait for authoritative GET /review to settle)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar .thread-row', { hasText: '基准交付线程' }).first().waitFor({ timeout: 20_000 });
    await page.locator('#left-sidebar .thread-row', { hasText: '基准交付线程' }).first().click();
    await page.locator('#btn-delivery-review').waitFor({ timeout: 15_000 });
    const reloadReviewResp = page.waitForResponse(
      (res) => res.url().includes(`/api/plans/${planBench.id}/review`) && res.request().method() === 'GET',
      { timeout: 15_000 },
    );
    await page.locator('#btn-delivery-review').click();
    await reloadReviewResp;
    await waitUntil(() => page.evaluate(() => document.querySelectorAll('#diff-pane .diff-file-block').length === 3), { label: 'reload bench diff' });
    await waitUntil(async () => (await page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.test.ts"] .diff-hunk-block').nth(0).getAttribute('data-state')) === 'accepted', { timeoutMs: 8_000, label: 'reloaded hunk 0 accepted' }).catch(() => {});
    const reloadedH0 = await page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.test.ts"] .diff-hunk-block').nth(0).getAttribute('data-state');
    const reloadedH1 = parserTestHunkCount >= 2 ? await page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.test.ts"] .diff-hunk-block').nth(1).getAttribute('data-state') : 'MISSING';
    recordAssertion(
      12,
      'hunk 真状态 · 同文件接受其一后另一 hunk 仍为未看且刷新一致',
      parserTestHunkCount >= 2 && siblingHunkState === 'pending' && parserHunkState === 'pending' && archHunkState === 'pending' && reloadedH0 === 'accepted' && reloadedH1 === 'pending',
      JSON.stringify({ parserTestHunkCount, siblingHunkState, parserHunkState, archHunkState, reloadedH0, reloadedH1 }),
    );

    // ── #26 & #27: SystemLogDock from full-width review (numeric parity + dock geometry) ──
    const expectedTotals = await page.locator('#review-totals').innerText();
    await page.keyboard.press(`${modKey}+k`);
    await page.locator('[role="dialog"]').waitFor({ timeout: 5_000 });
    await page.locator('[role="dialog"] [role="option"], [role="dialog"] button', { hasText: '系统日志' }).first().click();
    await page.locator('#system-log-dock').waitFor({ timeout: 10_000 });
    const dockMetrics = await page.evaluate(() => {
      const dock = document.querySelector('#system-log-dock');
      const composer = document.querySelector('.composer-shell') ?? document.querySelector('#composer-input');
      const stat = document.querySelector('#system-log-diff-stat');
      if (!dock || !composer) return null;
      const dr = dock.getBoundingClientRect();
      const cr = composer.getBoundingClientRect();
      return {
        dockTop: Math.round(dr.top),
        dockBottom: Math.round(dr.bottom),
        composerTop: Math.round(cr.top),
        noOverlap: dr.bottom <= cr.top + 2,
        statText: stat?.textContent?.trim() ?? '',
      };
    });
    const parseAddDel = (s) => {
      const addM = /\+(\d+)/.exec(s);
      const delM = /[−-](\d+)/.exec(s);
      return addM && delM ? { add: Number(addM[1]), del: Number(delM[1]) } : null;
    };
    const statPair = dockMetrics ? parseAddDel(dockMetrics.statText) : null;
    const expPair = parseAddDel(expectedTotals);
    recordAssertion(
      26,
      '数字同源 · SystemLogDock 规模统计(+/-)与 diff 严格一致',
      statPair !== null && expPair !== null && statPair.add === expPair.add && statPair.del === expPair.del,
      JSON.stringify({ dockMetrics, expectedTotals, statPair, expPair }),
    );
    recordAssertion(27, '系统日志 · 停靠布局不遮挡输入框', dockMetrics !== null && dockMetrics.noOverlap, JSON.stringify(dockMetrics));
    await shot('c3-syslog-dock-1440');
    await page.locator('#system-log-dock button[aria-label="关闭系统日志"]').click();

    // ── #13, #14, #15, #16, #18: Conflict + Gate + Merge Receipt + Refresh ─
    // Create real conflict on main for src/engine/parser.ts
    repo.writeFile('src/engine/parser.ts', 'export function parse() { return ["conflict_on_main"]; }\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'feat: conflicting main commit']);

    const refreshReadinessBtn = page.locator('#btn-delivery-refresh-readiness');
    if ((await refreshReadinessBtn.count()) > 0) {
      await refreshReadinessBtn.click();
      await sleep(800);
    }
    await page.locator('#btn-delivery-review').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true), { label: 'reenter full review for conflict check' });
    await waitUntil(() => page.evaluate(() => {
      const txt = document.querySelector('#review-gate-why')?.textContent ?? '';
      return txt.includes('有冲突') && !txt.includes('冲突检测尚未完成');
    }), {
      timeoutMs: 15_000,
      label: 'real conflict gate reason visible',
    });
    // ── #13 (plus disabled-state check before merge) ───────────────────────
    const disabledMergeInspect = await page.evaluate(() => {
      const btn = document.querySelector('#btn-review-merge');
      if (!btn) return null;
      const cs = getComputedStyle(btn);
      return {
        disabled: btn.hasAttribute('disabled'),
        opacity: Number.parseFloat(cs.opacity),
        color: cs.color,
        bg: cs.backgroundColor,
      };
    });
    recordSweep(
      'disabled-button-state (#btn-review-merge)',
      disabledMergeInspect !== null && disabledMergeInspect.disabled && disabledMergeInspect.opacity >= 0.4,
      JSON.stringify(disabledMergeInspect),
    );

    const mergeDisabledConflict = await page.locator('#btn-review-merge').isDisabled();
    const whyConflict = await page.locator('#review-gate-why').innerText();
    recordAssertion(13, '合入 gate · 冲突未解决 + hunk 未决定时不可合入', mergeDisabledConflict && /有冲突/.test(whyConflict), whyConflict);

    // Resolve conflict cleanly inside planBench.integrationWorktreePath (keep integration changes with -X ours)
    const intWtPath = planBench.integrationWorktreePath;
    execFileSync('git', ['merge', '-X', 'ours', '--no-edit', 'main'], { cwd: intWtPath });
    // Exit and re-enter full review so readiness reloads cleanly
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8_000 });
    await page.locator('#btn-delivery-refresh-readiness').click();
    await sleep(600);
    await page.locator('#btn-delivery-review').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-maximized') === true), { label: 'reenter review after conflict resolved' });
    await waitUntil(() => page.evaluate(() => {
      const why = document.querySelector('#review-gate-why')?.textContent ?? '';
      return document.querySelectorAll('#diff-pane .diff-file-block').length === 3 && !why.includes('冲突检测尚未完成');
    }), { label: 'review readiness loaded after conflict resolved' });

    // Reject docs/ARCHITECTURE.md hunk so skipped hunk handling is exercised; bulk-accept remaining pending hunks
    const archHunk = page.locator('#diff-pane .diff-file-block[data-diff-path="docs/ARCHITECTURE.md"] .diff-hunk-block').first();
    await archHunk.locator('button[data-decision="rejected"]').click();
    await waitUntil(async () => (await archHunk.getAttribute('data-state')) === 'rejected', { label: 'arch hunk rejected' });
    await sleep(300);
    await waitUntil(() => page.locator('#btn-review-accept-all').isEnabled(), { label: 'accept-all enabled' });
    await page.locator('#btn-review-accept-all').click();
    await waitUntil(async () => {
      const s = await page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.ts"] .diff-hunk-block').first().getAttribute('data-state');
      const t1 = await page.locator('#diff-pane .diff-file-block[data-diff-path="src/engine/parser.test.ts"] .diff-hunk-block').nth(1).getAttribute('data-state');
      return s === 'accepted' && t1 === 'accepted';
    }, { label: 'bulk accept finished' });
    // Override verify failure + bulk ack + individual re-lock verification
    const overrideCheck = page.locator('#review-override-verify');
    const overridePresent = (await overrideCheck.count()) === 1;
    if (!overridePresent) throw new Error('#review-override-verify missing for failing optional subtask');
    await overrideCheck.check();
    await page.locator('#review-bulk-ack').check();
    await waitUntil(() => page.locator('#btn-review-merge').isEnabled(), { label: 'merge gate unlocked' });
    // Uncheck override -> must re-lock
    await overrideCheck.uncheck();
    const relockedOverride = await page.locator('#btn-review-merge').isDisabled();
    await overrideCheck.check();
    // Uncheck bulk-ack -> must re-lock
    await page.locator('#review-bulk-ack').uncheck();
    const relockedBulk = await page.locator('#btn-review-merge').isDisabled();
    await page.locator('#review-bulk-ack').check();
    await waitUntil(() => page.locator('#btn-review-merge').isEnabled(), { label: 'merge gate re-unlocked' });
    recordAssertion(14, '合入 gate · 全部决定+解冲突+override+批量确认解锁且逐项撤销回锁', relockedOverride && relockedBulk && (await page.locator('#btn-review-merge').isEnabled()), JSON.stringify({ relockedOverride, relockedBulk }));

    // Open MergeReceiptDialog and inspect #15, #16
    await page.locator('#btn-review-merge').click();
    await page.locator('#merge-receipt-dialog').waitFor({ timeout: 8_000 });
    const receiptText = await page.locator('#merge-receipt-dialog').innerText();
    recordAssertion(15, '回执只说真话 · 不含"将先解冲突再合入"', !receiptText.includes('将先解冲突再合入'), receiptText.slice(0, 250));
    recordAssertion(16, '回执写明跳过被拒 hunk、目标分支与 override 失败', receiptText.includes('已拒绝') && receiptText.includes('main') && receiptText.includes('git revert -m 1') && receiptText.includes('验证失败') && receiptText.includes('你已勾选继续'), receiptText);
    await shot('c3-merge-receipt-dialog');

    await page.locator('#btn-merge-confirm').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#merge-receipt-dialog') === null), {
      timeoutMs: 25_000,
      label: 'merge completed and dialog closed',
    });

    // Exit full-width review and check post-merge state (#18) including reload persistence & remaining inbox count
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8_000 });
    await waitUntil(() => page.evaluate(() => {
      const merged = document.querySelector('#center-stream .delivery-receipt--merged') !== null;
      const activeRowMark = [...document.querySelectorAll('#left-sidebar .thread-row')]
        .find((r) => (r.textContent ?? '').includes('基准交付线程'))
        ?.querySelector('.mark')?.className ?? '';
      return merged && !activeRowMark.includes('mark--attend');
    }), { timeoutMs: 8_000, label: 'post-merge receipt and sidebar mark cleared' }).catch(() => {});
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar .thread-row', { hasText: '基准交付线程' }).first().waitFor({ timeout: 20_000 });
    await page.locator('#left-sidebar .thread-row', { hasText: '基准交付线程' }).first().click();
    await page.locator('#center-stream .delivery-receipt--merged').waitFor({ timeout: 15_000 });
    await waitUntil(() => page.evaluate(() => {
      const txt = document.querySelector('#nav-surface-inbox .attend-count, #btn-sidebar-attend .attend-count')?.textContent?.trim() ?? '0';
      return (Number.parseInt(txt, 10) || 0) >= 1;
    }), { timeoutMs: 10_000, label: 'remaining inbox attend count loaded after reload' }).catch(() => {});
    const postMergeInfo = await page.evaluate(() => {
      const streamText = document.querySelector('#center-stream')?.textContent ?? '';
      const activeRowMark = [...document.querySelectorAll('#left-sidebar .thread-row')]
        .find((r) => (r.textContent ?? '').includes('基准交付线程'))
        ?.querySelector('.mark')?.className ?? '';
      const attendCountText = document.querySelector('#nav-surface-inbox .attend-count, #btn-sidebar-attend .attend-count')?.textContent?.trim() ?? '0';
      return {
        hasMergedReceipt: streamText.includes('已合入 main'),
        stillWaiting: streamText.includes('待你验收'),
        activeRowMark,
        remainingAttendCount: Number.parseInt(attendCountText, 10) || 0,
      };
    });
    recordAssertion(
      18,
      '合入后状态刷新 · 刷新后仍非待验收、侧栏不琥珀且其余待办仍在',
      postMergeInfo.hasMergedReceipt && !postMergeInfo.stillWaiting && !postMergeInfo.activeRowMark.includes('mark--attend') && postMergeInfo.remainingAttendCount >= 1,
      JSON.stringify(postMergeInfo),
    );

    // ── D3-A 1659px vs 1660px auto-expand boundary (on unvisited ready_to_merge chDrop before dropping) ─
    for (const [bw, expectExpanded] of [
      [1659, false],
      [1660, true],
    ]) {
      const bCtx = await browser.newContext({ viewport: { width: bw, height: 900 }, colorScheme: 'light' });
      const bp = await bCtx.newPage();
      bp.on('pageerror', (err) => pageErrors.push(`[d3a-${bw}] ${String(err)}`));
      await bp.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
      await bp.locator('#left-sidebar .thread-row', { hasText: '放弃交付线程' }).first().waitFor({ timeout: 20_000 });
      await bp.locator('#left-sidebar .thread-row', { hasText: '放弃交付线程' }).first().click();
      await bp.locator('#plan-delivery-card').waitFor({ timeout: 15_000 });
      if (expectExpanded) {
        await waitUntil(
          () => bp.evaluate(() => !(document.querySelector('#diff-pane')?.classList.contains('is-collapsed') ?? true)),
          { timeoutMs: 8_000, label: `auto-expand at ${bw}px` },
        ).catch(() => {});
      } else {
        await sleep(500);
      }
      const d3aState = await bp.evaluate(() => ({
        collapsed: document.querySelector('#diff-pane')?.classList.contains('is-collapsed') ?? true,
        scope: document.querySelector('.wb-all-changes-pane')?.getAttribute('data-diff-scope') ?? null,
      }));
      recordSweep(
        `D3-A @${bw}px auto-expand=${expectExpanded}`,
        expectExpanded ? !d3aState.collapsed && d3aState.scope === 'all_plan' : d3aState.collapsed,
        JSON.stringify(d3aState),
      );
      await bCtx.close();
    }

    // ── #28: Drop delivery shows 已放弃 (not 已合入 main) ───────────────────
    await page.locator('#left-sidebar .thread-row', { hasText: '放弃交付线程' }).first().click();
    await page.locator('#btn-delivery-review').waitFor({ timeout: 15_000 });
    await page.locator('#btn-delivery-review').click();
    await page.locator('#btn-review-drop').waitFor({ timeout: 10_000 });
    await page.locator('#btn-review-drop').click();
    await page.locator('#drop-delivery-dialog').waitFor({ timeout: 8_000 });
    await page.locator('#btn-drop-confirm').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#drop-delivery-dialog') === null), {
      timeoutMs: 20_000,
      label: 'drop delivery completed',
    });
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8_000 });
    await waitUntil(() => page.evaluate(() => document.querySelector('#center-stream .delivery-receipt--dropped') !== null), {
      label: 'dropped receipt rendered',
    });
    const dropReceiptText = await page.locator('#center-stream .delivery-receipt--dropped').innerText();
    recordAssertion(28, '放弃交付 · 显示"已丢弃"而非"已合入 main"', (dropReceiptText.includes('已放弃') || dropReceiptText.includes('改动已丢弃')) && !dropReceiptText.includes('已合入 main'), dropReceiptText);

    // ── #23, #24, #25: Roundtable checks ──────────────────────────────────
    await page.locator('#left-sidebar .thread-row', { hasText: '圆桌评审基准' }).first().click();
    await page.locator('#room-queue').waitFor({ timeout: 15_000 });
    const roomInfo = await page.evaluate(() => {
      const nextWho = document.querySelector('#room-next-who')?.textContent?.trim() ?? '';
      const reasonEl = document.querySelector('#room-next-reason');
      const reasonText = reasonEl?.textContent?.trim() ?? '';
      const speakers = [...document.querySelectorAll('#center-stream .turn-header--group .turn-author > span:not(.v6-byline-mono):not(.v6-speech-stance)')].map((el) => el.textContent?.trim() ?? '');
      const lastSpeaker = speakers[speakers.length - 1] ?? '';
      const reasonFits = reasonEl ? reasonEl.scrollWidth <= reasonEl.clientWidth + 1 : false;
      const reasonClipped = reasonEl
        ? getComputedStyle(reasonEl).overflow === 'hidden' ||
          getComputedStyle(reasonEl).textOverflow === 'ellipsis' ||
          getComputedStyle(reasonEl).whiteSpace === 'nowrap'
        : true;
      return { nextWho, lastSpeaker, reasonText, reasonFits, reasonClipped };
    });
    recordAssertion(23, '圆桌 · 下一位不等于刚说完的人', roomInfo.lastSpeaker.length > 0 && roomInfo.nextWho.length > 0 && roomInfo.nextWho !== roomInfo.lastSpeaker, JSON.stringify(roomInfo));
    recordAssertion(24, '圆桌 · 理由可完整阅读（不截断）', roomInfo.reasonText.length > 0 && roomInfo.reasonFits && !roomInfo.reasonClipped, JSON.stringify(roomInfo));

    await page.locator('#room-req-create').click();
    await page.locator('#room-req-card').waitFor({ timeout: 15_000 });
    const collapsedRoomWb = await page.evaluate(() => document.querySelector('#diff-pane')?.classList.contains('is-collapsed') ?? true);
    if (collapsedRoomWb) {
      await page.locator('#btn-toggle-diff, #btn-toggle-workbench').first().click();
    }
    await page.locator('[data-ev-tab="artifacts"]').click();
    const artifactsText = await page.locator('#diff-pane').innerText();
    recordAssertion(25, '圆桌 · 证据台产物标签显示真实需求卡而非"未生成"', !artifactsText.includes('未生成') && artifactsText.includes('需求卡'), artifactsText.slice(0, 220));

    // ── #43: --sig-attend CSS whitelist across active stylesheets ─────────
    const styleAudit = await checkAttendWhitelistAndMinFont(page);
    recordAssertion(43, '语义色白名单 · --sig-attend 只出现在"需要你"相关选择器', styleAudit.attendViolations.length === 0, styleAudit.attendViolations.join(' | '));

    // ── Multi-Viewport & Dual-Theme Sweep (light & dark, breakpoints, zoom, reducedMotion) ─
    await page.locator('#left-sidebar .thread-row', { hasText: '基准交付线程' }).first().click();
    await sleep(400);
    const sweepMatrix = [
      { name: '1440x900-light', width: 1440, height: 900, theme: 'light' },
      { name: '1440x900-dark', width: 1440, height: 900, theme: 'dark' },
      { name: '1280x800-light', width: 1280, height: 800, theme: 'light' },
      { name: '1280x800-dark', width: 1280, height: 800, theme: 'dark' },
      { name: '900x800-light', width: 900, height: 800, theme: 'light' },
      { name: '900x800-dark', width: 900, height: 800, theme: 'dark' },
      { name: '1920x1080-light', width: 1920, height: 1080, theme: 'light' },
      { name: '1920x1080-dark', width: 1920, height: 1080, theme: 'dark' },
      { name: '720x800-light', width: 720, height: 800, theme: 'light' },
      { name: '1280x620-short', width: 1280, height: 620, theme: 'light' },
    ];
    for (const item of sweepMatrix) {
      await page.setViewportSize({ width: item.width, height: item.height });
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), item.theme);
      await sleep(250);
      const geo = await page.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      }));
      const audit = await checkAttendWhitelistAndMinFont(page);
      recordSweep(
        `${item.name} (overflow<=1 & font>=13 & sig-attend)`,
        geo.overflowX <= 1 && audit.minFont >= 13 && audit.attendViolations.length === 0,
        JSON.stringify({ overflowX: geo.overflowX, minFont: audit.minFont, worstFont: audit.worstFont, attendViolations: audit.attendViolations }),
      );
      await shot(`c3-sweep-${item.name}`);
    }

    // D3-A boundary widths 1023/1024 and 1319/1320
    await page.setViewportSize({ width: 1023, height: 800 });
    await sleep(250);
    const narrow1023 = await page.evaluate(() => ({
      matches1023: window.matchMedia('(max-width: 1023px)').matches,
      hasSplitSwitch: document.querySelector('#split-pane-switch') !== null,
      sidebarDrawerOrHidden: (() => {
        const sb = document.querySelector('#left-sidebar');
        if (!sb) return false;
        const r = sb.getBoundingClientRect();
        return r.width === 0 || getComputedStyle(sb).visibility === 'hidden' || sb.classList.contains('is-drawer');
      })(),
    }));
    recordSweep(
      'D3-A @1023px (narrow split-pane)',
      narrow1023.matches1023 && narrow1023.hasSplitSwitch && narrow1023.sidebarDrawerOrHidden,
      JSON.stringify(narrow1023),
    );

    for (const [w, expSidebar, expDiff] of [
      [1024, '232px', '390px'],
      [1319, '232px', '390px'],
      [1320, '260px', '460px'],
    ]) {
      await page.setViewportSize({ width: w, height: 800 });
      await sleep(200);
      const tokens = await page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        return {
          sidebarW: cs.getPropertyValue('--sidebar-w').trim(),
          diffpaneW: cs.getPropertyValue('--diffpane-w').trim(),
        };
      });
      recordSweep(`D3-A @${w}px`, tokens.sidebarW === expSidebar && tokens.diffpaneW === expDiff, JSON.stringify(tokens));
    }

    // Contrast (light & dark), modal focus trap + Esc restore, and copy hygiene
    await page.setViewportSize({ width: 1440, height: 900 });
    await sleep(200);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await sleep(150);
      const contrast = await page.evaluate(() => {
        const parseColor = (str) => {
          const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?/.exec(str);
          if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
          const hx = /^#([0-9a-f]{6})$/i.exec(str.trim());
          if (hx) {
            const n = Number.parseInt(hx[1], 16);
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
          }
          return null;
        };
        const lum = ([r, g, b]) => {
          const c = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        };
        const ratio = (fg, bg) => {
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const blend = (fg, bg) => {
          const a = fg[3] ?? 1;
          return [
            fg[0] * a + bg[0] * (1 - a),
            fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a),
            1,
          ];
        };
        const bodyCs = getComputedStyle(document.body);
        const rootCs = getComputedStyle(document.documentElement);
        const probe = document.createElement('button');
        probe.className = 'btn btn--verify';
        probe.style.position = 'fixed';
        probe.style.visibility = 'hidden';
        document.body.appendChild(probe);
        const btnCs = getComputedStyle(probe);
        const btnFg = parseColor(btnCs.color);
        const btnBg = parseColor(btnCs.backgroundColor);
        probe.remove();

        const bgCanvas = parseColor(bodyCs.backgroundColor) ?? parseColor(rootCs.getPropertyValue('--bg-canvas'));
        const textPrimRaw = parseColor(bodyCs.color);
        const textPrim = textPrimRaw && bgCanvas ? blend(textPrimRaw, bgCanvas) : textPrimRaw;
        return {
          textRatio: textPrim && bgCanvas ? Number(ratio(textPrim, bgCanvas).toFixed(2)) : 0,
          verifyRatio: btnFg && btnBg ? Number(ratio(btnFg, btnBg).toFixed(2)) : 0,
          verifySolidVar: rootCs.getPropertyValue('--sig-verify-solid').trim(),
        };
      });
      recordSweep(
        `contrast-${theme} (>=4.5:1)`,
        contrast.textRatio >= 4.5 && contrast.verifyRatio >= 4.5,
        JSON.stringify(contrast),
      );
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

    // Focus trap & Esc restore
    await page.locator('#composer-input').click();
    await page.keyboard.press(`${modKey}+k`);
    await page.locator('[role="dialog"]').waitFor({ timeout: 5_000 });
    const focusInDialog = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      return dlg !== null && dlg.contains(document.activeElement);
    });
    await page.keyboard.press('Escape');
    await sleep(150);
    const focusRestored = await page.evaluate(() => {
      const comp = document.querySelector('#composer-input');
      return comp !== null && document.activeElement === comp;
    });
    recordSweep('focus-trap-and-esc-restore', focusInDialog && focusRestored, JSON.stringify({ focusInDialog, focusRestored }));

    // Copy hygiene (no raw debug placeholders or internal state leaks)
    const copyHygiene = await page.evaluate(() => {
      const bad = /\b(undefined|NaN|awaiting_approval|ready_to_merge|working_tree|all_plan)\b|\[object Object\]|\[scenario:/;
      const skip = '#system-log-dock, pre, code, .mono, .diff-code, .turn-meta, .execution-failure-raw, script, style';
      const hits = [];
      for (const rootSel of ['#center-pane', '#left-sidebar', '#diff-pane']) {
        const root = document.querySelector(rootSel);
        if (!root) continue;
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
          const el = n.parentElement;
          if (!el || el.closest(skip)) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const t = (n.textContent ?? '').trim();
          if (!t) continue;
          const m = bad.exec(t);
          if (m) hits.push(`${rootSel}:${m[0]} -> ${t.slice(0, 60)}`);
        }
      }
      return hits;
    });
    recordSweep('copy-hygiene', copyHygiene.length === 0, copyHygiene.join(' | '));

    // Zoom check (125% zoom & deviceScaleFactor: 1.5 @ 1280x800)
    const zoomCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1.5,
      colorScheme: 'light',
    });
    try {
      const zp = await zoomCtx.newPage();
      zp.on('pageerror', (err) => pageErrors.push(`[zoom] ${String(err)}`));
      await zp.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
      await zp.locator('#left-sidebar').waitFor({ timeout: 20_000 });
      await zp.evaluate(() => {
        document.documentElement.style.zoom = '1.25';
      });
      await sleep(250);
      const zGeo = await zp.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      }));
      const zAudit = await checkAttendWhitelistAndMinFont(zp);
      recordSweep(
        'zoom-1.25-dsf-1.5 @1280x800',
        zGeo.overflowX <= 1 && zAudit.minFont >= 13,
        JSON.stringify({ overflowX: zGeo.overflowX, minFont: zAudit.minFont, worstFont: zAudit.worstFont }),
      );
      await zp.screenshot({ path: path.join(OUT, 'c3-sweep-zoom-125.png'), fullPage: false });
      capturedShots.push('c3-sweep-zoom-125.png');
    } finally {
      await zoomCtx.close();
    }

    // Reduced-motion check
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const rmCheck = await page.evaluate(() => {
      const m = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const runDot = document.querySelector('.mark--run');
      const anim = runDot ? getComputedStyle(runDot).animationName : 'none';
      return { matches: m, runDotAnim: anim };
    });
    recordSweep('reduced-motion', rmCheck.matches && (rmCheck.runDotAnim === 'none' || rmCheck.runDotAnim === ''), JSON.stringify(rmCheck));
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    await context.close();
    context = null;

    // ── #29..#32: Fresh daemon FirstRun ─────────────────────────────────────
    fresh = await startWave2Daemon({ label: 'c3-fresh', seedAuth: true });
    await fresh.api('PATCH', '/api/roster-agents/preset_main_planner', { enabled: true });
    await fresh.api('PATCH', '/api/roster-agents/preset_architect', { enabled: true });
    const freshRepo = fresh.createGitRepo({ label: 'c3-fresh-repo', files: { 'README.md': '# Fresh\n' } });
    const freshCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const fp = await freshCtx.newPage();
    fp.on('pageerror', (err) => pageErrors.push(`[fresh] ${String(err)}`));
    await fp.goto(`http://127.0.0.1:${fresh.port}/#token=${fresh.token}`, { waitUntil: 'domcontentloaded' });
    await fp.locator('#first-run').waitFor({ timeout: 25_000 });

    const promiseKinds = await fp.evaluate(() =>
      [...document.querySelectorAll('#first-run [data-promise-kind]')].map((el) => el.getAttribute('data-promise-kind')),
    );
    recordAssertion(
      29,
      '首启承诺枚举 === 收件箱 6 类 kind',
      JSON.stringify(promiseKinds) === JSON.stringify(['permission', 'plan', 'delivery', 'conflict', 'stalled', 'escape']),
      JSON.stringify(promiseKinds),
    );

    // Import freshRepo via FirstRun paste
    await fp.locator('#btn-firstrun-paste').click();
    await fp.locator('#firstrun-path').fill(freshRepo.repoDir);
    await fp.locator('[data-act="firstrun-import"]').click();
    await fp.locator('#firstrun-found').waitFor({ timeout: 20_000 });
    await waitUntil(() => fp.locator('.firstrun-intents [data-intent="ask"]').isEnabled(), { label: 'first-run intents ready' });

    // #30: ask intent -> empty thread
    await fp.locator('.firstrun-intents [data-intent="ask"]').click();
    await fp.locator('#center-stream').waitFor({ timeout: 15_000 });
    const askState = await fp.evaluate(() => ({
      turns: document.querySelectorAll('#center-stream .turn-entry').length,
      title: document.querySelector('#center-header')?.textContent?.trim() ?? '',
    }));
    recordAssertion(30, '首启意图 ask · 落到新建空线程', askState.turns === 0, JSON.stringify(askState));

    // Reopen FirstRun for #31 review & #32 plan (via new fresh page / reload into FirstRun by testing freshCtx or API)
    // Since FirstRun exits once a channel exists, test #31 and #32 on two fresh pages or separate fresh daemons / local FirstRun?
    // Wait: we can verify review & plan intents cleanly by spawning fresh2/fresh3 or checking the intent channels created via FirstRun!
    // Let's launch fresh2 for review & fresh3 for plan quickly in parallel? Or test fresh2 sequentially (~2s each).
    await freshCtx.close();
    await fresh.dispose();
    fresh = null;

    const fresh2 = await startWave2Daemon({ label: 'c3-fresh2', seedAuth: true });
    try {
      const fr2 = fresh2.createGitRepo({ label: 'c3-fr2', files: { 'README.md': '# F2\n' } });
      await fresh2.api('PATCH', '/api/roster-agents/preset_main_planner', { enabled: true });
      await fresh2.api('PATCH', '/api/roster-agents/preset_architect', { enabled: true });
      const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p2 = await ctx2.newPage();
      p2.on('pageerror', (err) => pageErrors.push(`[fresh2] ${String(err)}`));
      await p2.goto(`http://127.0.0.1:${fresh2.port}/#token=${fresh2.token}`, { waitUntil: 'domcontentloaded' });
      await p2.locator('#first-run').waitFor({ timeout: 20_000 });
      await p2.locator('#btn-firstrun-paste').click();
      await p2.locator('#firstrun-path').fill(fr2.repoDir);
      await p2.locator('[data-act="firstrun-import"]').click();
      await p2.locator('#firstrun-found').waitFor({ timeout: 20_000 });
      await waitUntil(() => p2.locator('.firstrun-intents [data-intent="review"]').isEnabled(), { label: 'review intent enabled' });
      await p2.locator('.firstrun-intents [data-intent="review"]').click();
      await p2.locator('#room-queue').waitFor({ timeout: 15_000 });
      const reviewState = await p2.evaluate(() => ({
        speeches: document.querySelectorAll('#center-stream .v6-speech-author').length,
        hasNext: (document.querySelector('#room-next-who')?.textContent?.trim() ?? '').length > 0,
      }));
      recordAssertion(31, '首启意图 review · 圆桌不崩溃且有默认下一位', reviewState.speeches === 0 && reviewState.hasNext, JSON.stringify(reviewState));
      await ctx2.close();
    } finally {
      await fresh2.dispose();
    }

    const fresh3 = await startWave2Daemon({ label: 'c3-fresh3', seedAuth: true });
    try {
      const fr3 = fresh3.createGitRepo({ label: 'c3-fr3', files: { 'README.md': '# F3\n' } });
      await fresh3.api('PATCH', '/api/roster-agents/preset_main_planner', { enabled: true });
      const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p3 = await ctx3.newPage();
      p3.on('pageerror', (err) => pageErrors.push(`[fresh3] ${String(err)}`));
      await p3.goto(`http://127.0.0.1:${fresh3.port}/#token=${fresh3.token}`, { waitUntil: 'domcontentloaded' });
      await p3.locator('#first-run').waitFor({ timeout: 20_000 });
      await p3.locator('#btn-firstrun-paste').click();
      await p3.locator('#firstrun-path').fill(fr3.repoDir);
      await p3.locator('[data-act="firstrun-import"]').click();
      await p3.locator('#firstrun-found').waitFor({ timeout: 20_000 });
      await waitUntil(() => p3.locator('.firstrun-intents [data-intent="plan"]').isEnabled(), { label: 'plan intent enabled' });
      await p3.locator('.firstrun-intents [data-intent="plan"]').click();
      await p3.locator('#composer-input').waitFor({ timeout: 15_000 });
      const planState = await p3.evaluate(() => ({
        composer: document.querySelector('#composer-input')?.value ?? '',
        turns: document.querySelectorAll('#center-stream .turn-entry').length,
      }));
      recordAssertion(32, '首启意图 plan · 预填计划指令且落到空线程', planState.turns === 0 && planState.composer.length > 0, JSON.stringify(planState));
      await ctx3.close();
    } finally {
      await fresh3.dispose();
    }

    // ── #44: Zero pageerror ───────────────────────────────────────────────
    recordAssertion(44, '运行期无 pageerror', pageErrors.length === 0, pageErrors.join(' || '));
  } finally {
    if (context !== null) {
      try { await context.close(); } catch { /* ignore */ }
    }
    if (fresh !== null) {
      try { await fresh.dispose(); } catch { /* ignore */ }
    }
    if (d !== null) {
      try { await d.dispose(); } catch { /* ignore */ }
    }
    await browser.close();
  }

  assertions.sort((a, b) => a.index - b.index);
  const failedAssertions = assertions.filter((a) => !a.ok);
  const failedSweeps = sweepResults.filter((s) => !s.ok);
  const summary = {
    totalAssertions: assertions.length,
    passedAssertions: assertions.length - failedAssertions.length,
    failedAssertions: failedAssertions.length,
    totalSweeps: sweepResults.length,
    passedSweeps: sweepResults.length - failedSweeps.length,
    failedSweeps: failedSweeps.length,
    pageErrors,
    consoleErrors: consoleErrors.slice(0, 30),
    capturedShots,
    assertions,
    sweepResults,
  };
  fs.writeFileSync(path.join(OUT, 'assertions-44.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log(
    `[C3 SUMMARY] Assertions: ${summary.passedAssertions}/${summary.totalAssertions} | Sweeps: ${summary.passedSweeps}/${summary.totalSweeps} | pageErrors=${pageErrors.length} | OUT=${OUT}`,
  );
  if (failedAssertions.length > 0 || failedSweeps.length > 0 || pageErrors.length > 0 || consoleErrors.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[C3 FATAL]', err);
  process.exitCode = 1;
});
