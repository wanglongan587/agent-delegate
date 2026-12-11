// M2 收件箱与在场 E2E（红→绿→变异 的载体）
// 对应 07-FINAL-DESIGN §2 落地页规则 / §3.3 在场标记 / §4 S1 收件箱 · S8 真首启 / §5.2 在场三态 /
// §5.5 状态词典 / §6 失败态 / §8.2 #8 / §11.1 #9 #12 #13 #14 #15 #20 #21，以及 M2 完成定义。
// 断言查用户真正看到的 DOM / 几何与真实网络请求，不查数据源。
// 截图输出目录可用 AD_SHOT_DIR 指定（默认 evidence/m2-after）；冻结目录只增不改。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/m2-after');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 500) });
  if (!ok) {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    throw new Error(`ASSERTION FAILED: ${name} :: ${detail}`);
  }
}

/** 收件箱 kind 注册表（与 packages/web/src/client/lib/inbox-kinds.ts 同源；承诺枚举 === kind 集合）。 */
const EXPECTED_KINDS = ['permission', 'plan', 'delivery', 'conflict', 'stalled', 'escape'];
const BLOCKING_KINDS = ['permission', 'plan', 'delivery', 'conflict'];

const DENYLIST =
  /\b(pending|ready|running|awaiting_review|awaiting_approval|changes_requested|merge_conflict|merged|paused|rate_limited|failed|cancelled|draft|ready_to_merge|queued|starting|stopping|completed|stopped|timed_out|working_tree|last_turn|all_plan|tool_use|app-server|allow_once|allow_session|planner-mcp|Worktree)\b|\[Planner Wakeup\]|Planner MCP|Proposed Execution Plan|Plan ID|\bSSE\b/;

async function lintVisibleText(page, label) {
  const violations = await page.evaluate((denySource) => {
    const deny = new RegExp(denySource);
    const roots = ['#inbox-view', '#first-run', '#left-sidebar', '#center-pane', '#review-full']
      .map((sel) => document.querySelector(sel))
      .filter(Boolean);
    const skipSel =
      '#system-log-dock, pre, code, .diff-file-body, .perm-cmd, .badge[data-adapter], .turn-meta, .execution-failure-raw, script, style, .system-log-dock, .review-diff, .diff-code, .review-hunk-header, .mono';
    const out = [];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const el = node.parentElement;
        if (!el || el.closest(skipSel)) continue;
        const text = node.textContent ?? '';
        if (!text.trim()) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const m = deny.exec(text);
        if (m) out.push(`${m[0]} :: ${text.trim().slice(0, 80)}`);
      }
    }
    return out;
  }, DENYLIST.source);
  check(`DOM 白名单 lint · ${label}`, violations.length === 0, violations.join(' | '));
}

/** --sig-attend 只允许出现在「需要你」相关选择器；--sig-add 语义 ≤3 种（07 §3.1 / §11.1 #14/#21）。 */
async function lintSemanticColors(page, label) {
  const report = await page.evaluate(() => {
    const attendSelectors = [];
    const addSelectors = [];
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of rules) {
        if (!rule.selectorText || !rule.cssText) continue;
        if (/^:root/.test(rule.selectorText.trim())) continue;
        if (/var\(--sig-attend[),]/.test(rule.cssText)) attendSelectors.push(rule.selectorText);
        if (/var\(--sig-add[),]/.test(rule.cssText)) addSelectors.push(rule.selectorText);
      }
    }
    return { attendSelectors, addSelectors };
  });
  const attendOk = report.attendSelectors.every((sel) =>
    /(attend|delivery|fail|gate|unresolved|perm-|\.why|dag-node--failed|chip--attend|needs-you)/.test(sel),
  );
  check(`语义色 · --sig-attend 白名单 · ${label}`, attendOk, report.attendSelectors.join(' | '));
  const addGroups = new Set();
  for (const sel of report.addSelectors) {
    if (/diff-line--add|diff-stat-add|diff-add|\.add\b/.test(sel)) addGroups.add('diff-add');
    else if (/accepted|accept/.test(sel)) addGroups.add('accepted');
    else if (/merged|success|status-dot--ok|chip--add|badge--success|verify/.test(sel)) addGroups.add('merged-success');
    else addGroups.add(`other:${sel}`);
  }
  check(`语义色 · --sig-add 语义 ≤3 种 · ${label}`, addGroups.size <= 3, [...addGroups].join(' | '));
}

async function lintFontSizes(page, rootSelector, label) {
  const min = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return null;
    let smallest = Number.POSITIVE_INFINITY;
    let worst = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el || !(node.textContent ?? '').trim()) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const size = Number.parseFloat(getComputedStyle(el).fontSize);
      if (Number.isFinite(size) && size < smallest) {
        smallest = size;
        worst = `${el.className || el.tagName}:${(node.textContent ?? '').trim().slice(0, 24)}`;
      }
    }
    return { smallest, worst };
  }, rootSelector);
  check(`字阶 · ≥13px · ${label}`, min !== null && min.smallest >= 13, JSON.stringify(min));
}

async function readSidebarPresence(page) {
  return page.evaluate(() => {
    const out = {};
    for (const row of document.querySelectorAll('#left-sidebar .thread-row')) {
      const title = row.querySelector('.thread-title')?.textContent?.trim() ?? '';
      const mark = row.querySelector('.mark[data-presence]');
      out[title] = mark?.getAttribute('data-presence') ?? null;
    }
    return out;
  });
}

async function readInboxCards(page) {
  return page.evaluate(() => {
    const cards = [];
    for (const el of document.querySelectorAll('#inbox-view .inbox-card')) {
      cards.push({
        kind: el.getAttribute('data-kind'),
        id: el.getAttribute('data-card-id'),
        blocking: !el.classList.contains('inbox-card--later'),
        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
      });
    }
    return cards;
  });
}

function orderOf(kind) {
  return EXPECTED_KINDS.indexOf(kind);
}

async function main() {
  const browser = await launchChromium();
  const pageErrors = [];
  const consoleErrors = [];

  // ───────────────────────── 守护进程 A：真首启 + 收件箱全套 ─────────────────────────
  const d = await startWave2Daemon({ label: 'm2-inbox', seedAuth: true });
  try {
    const aLines = Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
    const aOriginal = aLines.join('\n');
    const aEditedLines = [...aLines];
    aEditedLines[1] = 'export const line2 = 2; // 归一化只在 parser 做一次';
    const aEdited = aEditedLines.join('\n');

    const repo = d.createGitRepo({
      label: 'm2-inbox',
      files: {
        'src/a.ts': aOriginal,
        'src/b.ts': 'export const b = 1;',
        'src/index.ts': 'export const index = 1;\n',
      },
    });

    const apiJson = async (method, p, body) => {
      const res = await d.api(method, p, body);
      if (res.status >= 400) {
        throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
      }
      return res.json;
    };

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // 模拟「离开 N 分钟」：在页面脚本运行前把持久化的最后活跃时间写成 N 分钟前。
    // （不能用 evaluate 写完再 reload：旧页面转隐藏时会如实把最后活跃时间刷新成现在。）
    await context.addInitScript(() => {
      try {
        const seed = globalThis.sessionStorage?.getItem('ad:e2e-seed-away') ?? null;
        const seeded = globalThis.sessionStorage?.getItem('ad:e2e-seeded') ?? null;
        if (seed !== null && seeded === null) {
          globalThis.localStorage?.setItem('ad:last-active-at', seed);
          globalThis.sessionStorage?.setItem('ad:e2e-seeded', '1');
        }
      } catch {
        // 存储不可用时跳过（E2E 会因断言失败而暴露）
      }
    });
    const page = await context.newPage();
    const apiLog = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      const u = res.url();
      if (u.includes('/api/')) {
        apiLog.push(`${res.request().method()} ${u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')} ${res.status()}`);
      }
    });

    // ── 真首启（07 §4 S8 / §11.2 #21）：无侧栏 / 无仓库 / 无引擎数 ────────────────
    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    const firstRunPresent = await page
      .locator('#first-run')
      .waitFor({ timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    check(
      '真首启 · 首屏是真首启（不是带侧栏的工作台壳）',
      firstRunPresent,
      await page.evaluate(() => (document.body.innerText ?? '').replace(/\s+/g, ' ').slice(0, 200)),
    );
    check('真首启 · 首屏无侧栏', (await page.locator('#left-sidebar').count()) === 0);
    check('真首启 · 首屏无顶栏', (await page.locator('.topbar').count()) === 0);
    const firstRunText = await page.locator('#first-run').innerText();
    check('真首启 · 首屏无仓库/引擎数', !/引擎就绪|引擎可用|\d+\s*\/\s*\d+/.test(firstRunText), firstRunText.slice(0, 200));
    const promiseKinds = await page.evaluate(() =>
      [...document.querySelectorAll('#first-run [data-promise-kind]')].map((el) => el.getAttribute('data-promise-kind')),
    );
    check('真首启 · 承诺枚举 === kind 集合', JSON.stringify(promiseKinds) === JSON.stringify(EXPECTED_KINDS), promiseKinds.join(','));
    check('真首启 · 三句承诺', /本地优先/.test(firstRunText) && /先计划后动手/.test(firstRunText) && /只在这些时候叫你/.test(firstRunText));
    await page.screenshot({ path: path.join(OUT, '01-first-run.png') });
    await lintVisibleText(page, '真首启');
    await lintFontSizes(page, '#first-run', '真首启');

    // 选择项目文件夹：浏览器里没有系统选择器 → 必须如实说明并落到粘贴路径，不得假装选到了目录
    await page.locator('#btn-firstrun-pick').click();
    await page.locator('[data-act="firstrun-pick-note"]').waitFor({ timeout: 5000 });
    const pickNote = await page.locator('[data-act="firstrun-pick-note"]').innerText();
    check('真首启 · 无法打开选择器时如实说明', /无法打开系统文件夹选择器/.test(pickNote), pickNote);
    await page.locator('#firstrun-path').fill(repo.repoDir);
    await page.locator('[data-act="firstrun-import"]').click();
    await page.locator('#firstrun-found').waitFor({ timeout: 20_000 });

    // 意图入口必须出现在选完项目之后
    const intentsBefore = await page.locator('#first-run [data-intent]').count();
    check('真首启 · 意图入口在选完项目之后出现', intentsBefore === 3, String(intentsBefore));
    const foundText = await page.locator('#firstrun-found').innerText();
    check('真首启 · 发现清单如实（git 仓库 + CLI 数 + 角色数）', /git 仓库/.test(foundText) && /发现 \d+ 个 CLI/.test(foundText) && /个角色可用/.test(foundText), foundText.slice(0, 300));
    await page.screenshot({ path: path.join(OUT, '02-first-run-found.png') });

    // 意图 1：问一个问题 → 新建空线程（空 transcript 不崩溃，A9 starter 保留）
    await page.locator('#first-run [data-intent="ask"]').click();
    const paneVisible = await page
      .locator('#center-pane')
      .waitFor({ timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    check('真首启 · 意图落到线程（空 transcript 不崩溃）', paneVisible, pageErrors.join(' | '));
    await page.waitForFunction(
      () => /开始对话/.test(document.querySelector('#center-stream')?.textContent ?? ''),
      null,
      { timeout: 20_000 },
    );
    const emptyThreadText = await page.locator('#center-stream').innerText();
    check('真首启 · 意图落到新建空线程', /开始对话/.test(emptyThreadText), emptyThreadText.slice(0, 200));
    await page.waitForFunction(
      () => (document.querySelector('#composer-input')?.value ?? '').length > 0,
      null,
      { timeout: 20_000 },
    );
    const composerValue = await page.locator('#composer-input').inputValue();
    check('真首启 · 意图预填草稿（不自动发送）', composerValue.length > 0, composerValue.slice(0, 80));
    check('真首启 · 意图路径无 pageerror', pageErrors.length === 0, pageErrors.join(' | '));
    await page.screenshot({ path: path.join(OUT, '03-empty-thread.png') });

    const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
    const roster = (await apiJson('GET', '/api/roster-agents')).agents;
    const planner = roster.find((a) => a.id === 'preset_main_planner') ?? roster[0];
    const codexWorker = (
      await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex' })
    ).agent;
    const piWorker = (
      await apiJson('POST', '/api/roster-agents', { displayName: 'Pi 执行者', adapterId: 'pi' })
    ).agent;

    // ── 计划 P1：待你批准（演示数据一致性：待批准计划没有执行动作与权限请求） ────────
    d.setScenario({
      'claude-code': {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '归一化重构',
          summary: '把行尾归一化收敛到 parser。',
          subtasks: [
            {
              id: 'st_a',
              title: '改 a.ts',
              prompt: `[scenario:worktree-edit] [edit:src/a.ts] [content:${aEdited}] 改 a`,
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/a.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
            {
              id: 'st_b',
              title: '改 b.ts',
              prompt: '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 2; // done] 改 b',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/b.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });

    const ch1 = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '归一化重构',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${ch1.id}/messages`, { content: '出一份执行计划' });

    let plan1 = null;
    const deadlinePlan = Date.now() + 60_000;
    while (Date.now() < deadlinePlan) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${ch1.id}`)).plans;
      plan1 = plans.find((p) => p.status === 'awaiting_approval') ?? null;
      if (plan1 !== null) break;
      await page.waitForTimeout(800);
    }
    check('夹具 · 计划 P1 到达 awaiting_approval', plan1 !== null, String(plan1?.status));

    // ── 打开收件箱 ────────────────────────────────────────────────────────────
    await page.locator('#sidebar-inbox').click();
    await page.locator('#inbox-view').waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="plan"]').length > 0,
      null,
      { timeout: 20_000 },
    );

    let cards = await readInboxCards(page);
    const planCard = cards.find((c) => c.kind === 'plan');
    check('收件箱 · 待批准计划卡上屏', planCard !== undefined, JSON.stringify(cards.map((c) => c.kind)));
    check('收件箱 · 计划卡不承诺重叠检测（未实现能力不上屏）', !/不重叠|已校验/.test(planCard?.text ?? ''), planCard?.text?.slice(0, 200));
    check('收件箱 · 计划卡写明批准后才动文件', /批准后才会创建工作树/.test(planCard?.text ?? ''), planCard?.text?.slice(0, 200));
    const runningRowsForPlan = await page.evaluate(() =>
      [...document.querySelectorAll('#inbox-running .run-row')].map((r) => r.textContent ?? ''),
    );
    const planDetailAwaiting = await apiJson('GET', `/api/plans/${plan1.id}`);
    check(
      '演示数据一致性 · 待批准计划没有执行动作（无子任务 run）',
      planDetailAwaiting.runs.length === 0,
      JSON.stringify(planDetailAwaiting.runs.map((r) => r.status)),
    );
    check(
      '演示数据一致性 · 待批准计划没有子任务在「正在跑」里',
      runningRowsForPlan.every((t) => !t.includes('改 a.ts') && !t.includes('改 b.ts')),
      runningRowsForPlan.join(' | '),
    );
    check(
      '演示数据一致性 · 待批准计划没有权限请求',
      cards.every((c) => c.kind !== 'permission' || !c.text.includes('归一化重构')),
      JSON.stringify(cards.filter((c) => c.kind === 'permission')),
    );
    check(
      '演示数据一致性 · 同一线程不同时有计划卡与交付/冲突卡',
      cards.filter((c) => c.id?.endsWith(plan1.id) === true).length <= 1,
      JSON.stringify(cards.map((c) => c.id)),
    );

    // ── 权限卡：就地完成一次批准 + 一次拒绝（不跳转） ────────────────────────────
    const chPerm = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '权限夹具线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    const startGateRun = async () =>
      apiJson('POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] 需要你裁决',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['src/a.ts'],
        workspaceId: ws.id,
        channelId: chPerm.id,
      });

    await startGateRun();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="permission"]').length > 0,
      null,
      { timeout: 25_000 },
    );
    const permCard = page.locator('#inbox-view .inbox-card[data-kind="permission"]').first();
    const permText = await permCard.innerText();
    check('权限卡 · 做什么 / 类别 / 命令上屏', /做什么/.test(permText) && /类别/.test(permText), permText.slice(0, 300));
    const primaryButtons = await permCard.evaluate((el) =>
      [...el.querySelectorAll('button')].map((b) => ({
        text: (b.textContent ?? '').trim(),
        primary: b.classList.contains('btn-primary'),
      })),
    );
    const primaries = primaryButtons.filter((b) => b.primary);
    check(
      '权限卡 · 主按钮唯一且为「仅允许本次」（07 §4 S1 / §11.2 #18）',
      primaries.length === 1 && primaries[0]?.text === '仅允许本次',
      JSON.stringify(primaryButtons),
    );
    await page.screenshot({ path: path.join(OUT, '04-inbox-permission.png') });
    await lintVisibleText(page, '权限卡');

    await permCard.locator('[data-act="perm-once"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="permission"]').length === 0,
      null,
      { timeout: 20_000 },
    );
    check('收件箱 · 批准后就地完成（仍在收件箱）', (await page.locator('#inbox-view').count()) === 1);
    check('收件箱 · 批准后权限卡消失', (await page.locator('#inbox-view .inbox-card[data-kind="permission"]').count()) === 0);

    await startGateRun();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="permission"]').length > 0,
      null,
      { timeout: 25_000 },
    );
    await page.locator('#inbox-view .inbox-card[data-kind="permission"] [data-act="perm-deny"]').first().click();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="permission"]').length === 0,
      null,
      { timeout: 20_000 },
    );
    check('收件箱 · 拒绝后就地完成（仍在收件箱）', (await page.locator('#inbox-view').count()) === 1);

    // ── 交付卡：主按钮=全宽审阅；合入恒 disabled 且写明原因 ──────────────────────
    await apiJson('POST', `/api/plans/${plan1.id}/approve`, { baselineMode: 'clean_head' });
    let plan1Ready = null;
    const deadlineReady = Date.now() + 120_000;
    let lastNudge = 0;
    while (Date.now() < deadlineReady) {
      const detail = await apiJson('GET', `/api/plans/${plan1.id}`);
      plan1Ready = detail.plan;
      if (detail.plan.status === 'ready_to_merge') break;
      if (Date.now() - lastNudge > 8_000) {
        lastNudge = Date.now();
        await apiJson('POST', `/api/channels/${ch1.id}/messages`, { content: '请检查子任务状态并提交最终交付。' }).catch(() => {});
      }
      await page.waitForTimeout(1200);
    }
    check('夹具 · 计划 P1 到达 ready_to_merge', plan1Ready?.status === 'ready_to_merge', plan1Ready?.status);

    await page.locator('[data-act="inbox-refresh"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="delivery"]').length > 0,
      null,
      { timeout: 25_000 },
    );
    const deliveryCard = page.locator('#inbox-view .inbox-card[data-kind="delivery"]').first();
    const deliveryText = await deliveryCard.innerText();
    const planDiff = await apiJson('GET', `/api/plans/${plan1.id}/diff`);
    const expectedAdd = (planDiff.files ?? []).reduce((s, f) => s + (f.additions ?? 0), 0);
    const expectedDel = (planDiff.files ?? []).reduce((s, f) => s + (f.deletions ?? 0), 0);
    check(
      '交付卡 · 改动规模与计划 diff 同源',
      deliveryText.includes(`+${expectedAdd}`) && deliveryText.includes(`−${expectedDel}`),
      `${deliveryText.slice(0, 200)} :: expected +${expectedAdd} −${expectedDel}`,
    );
    check('交付卡 · 子任务完成度 + 验证上屏', /子任务/.test(deliveryText) && /验证/.test(deliveryText), deliveryText.slice(0, 300));
    // 「本次共叫你 N 次」必须是真实计数：批准 1 + 该计划子任务的权限请求数 + 本次验收 1
    const allPerms = (await apiJson('GET', '/api/permissions')).requests;
    const planSubtaskIds = new Set((await apiJson('GET', `/api/plans/${plan1.id}`)).subtasks.map((s) => s.id));
    const permCallsForPlan = allPerms.filter((p) => p.subtaskId !== null && planSubtaskIds.has(p.subtaskId)).length;
    const expectedCalled = 1 + permCallsForPlan + 1;
    const calledMatch = /本次共叫你 (\d+) 次/.exec(deliveryText);
    check(
      '交付卡 · 「本次共叫你 N 次」是真实计数（值也对）',
      calledMatch !== null && Number(calledMatch[1]) === expectedCalled,
      `${calledMatch?.[1] ?? 'none'} vs expected ${expectedCalled}`,
    );
    const mergeBtn = deliveryCard.locator('[data-act="delivery-merge"]');
    check('交付卡 · 合入恒 disabled', await mergeBtn.isDisabled());
    check('交付卡 · 写明「合入必须进全宽审阅」', /合入必须进全宽审阅/.test(deliveryText), deliveryText.slice(0, 300));
    check('交付卡 · 主按钮是全宽审阅（钴蓝交付路径）', (await deliveryCard.locator('[data-act="delivery-review"].btn--verify').count()) === 1);
    await page.screenshot({ path: path.join(OUT, '05-inbox-delivery.png') });

    // 收件箱交付卡必须能进全宽审阅（R3 致命 A / §11.1 #15）
    await deliveryCard.locator('[data-act="delivery-review"]').click();
    const reviewOpened = await page
      .locator('#review-full')
      .waitFor({ timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    check(
      '收件箱 · 交付卡能进全宽审阅',
      reviewOpened,
      await page.evaluate(() => (document.body.innerText ?? '').replace(/\s+/g, ' ').slice(0, 200)),
    );
    // 数字同源（07 §11.1 #6）：全宽审阅必须显示与收件箱卡同一组 +N −M（等加载完成再断言，不拍加载态）
    await page.waitForFunction(
      (expected) => {
        const el = document.querySelector('#review-totals');
        const text = el?.textContent ?? '';
        return text.includes(`+${expected.add}`) && text.includes(`-${expected.del}`);
      },
      { add: expectedAdd, del: expectedDel },
      { timeout: 25_000 },
    );
    const reviewTotalsText = await page.locator('#review-totals').innerText();
    check(
      '数字同源 · 全宽审阅与收件箱卡同一组 +N −M',
      reviewTotalsText.includes(`+${expectedAdd}`) && reviewTotalsText.includes(`-${expectedDel}`),
      `${reviewTotalsText} vs +${expectedAdd} -${expectedDel}`,
    );
    await page.screenshot({ path: path.join(OUT, '06-review-from-inbox.png') });
    await page.keyboard.press('Escape');
    await page.locator('#inbox-view').waitFor({ timeout: 10_000 });
    check('收件箱 · Esc 退出全宽审阅后回到收件箱', (await page.locator('#inbox-view').count()) === 1);

    // ── 冲突卡（真实 git 状态：main 前进并冲突） ────────────────────────────────
    repo.writeFile('src/a.ts', `${aLines[0]}\nexport const line2 = 2; // main 上的冲突改动\n${aLines.slice(2).join('\n')}`);
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'feat: main ahead on a.ts']);
    await page.locator('[data-act="inbox-refresh"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="conflict"]').length > 0,
      null,
      { timeout: 25_000 },
    );
    const conflictCard = page.locator('#inbox-view .inbox-card[data-kind="conflict"]').first();
    const conflictText = await conflictCard.innerText();
    check('冲突卡 · 冲突文件与 main 前进上屏', /src\/a\.ts/.test(conflictText) && /main/.test(conflictText), conflictText.slice(0, 300));
    check(
      '冲突卡 · 三行动齐全',
      (await conflictCard.locator('[data-act="conflict-agent"]').count()) === 1 &&
        (await conflictCard.locator('[data-act="conflict-view"]').count()) === 1 &&
        (await conflictCard.locator('[data-act="conflict-drop"]').count()) === 1,
    );
    await page.screenshot({ path: path.join(OUT, '07-inbox-conflict.png') });

    // ── 越界已放行卡（pi；真实 outOfScopePaths） ────────────────────────────────
    d.setScenario({
      'claude-code': {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '越界夹具计划',
          summary: 'pi 子任务写允许路径之外的文件。',
          subtasks: [
            {
              id: 'st_oob',
              title: '越界写入',
              prompt: '[scenario:allow-paths-violation] [violation:outside-forbidden.txt] 越界写',
              assigneeRosterId: piWorker.id,
              allowPaths: ['src/index.ts'],
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });
    const chEsc = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '越界夹具线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', `/api/channels/${chEsc.id}/messages`, { content: '出一份越界夹具计划' });
    let escPlan = null;
    const deadlineEsc = Date.now() + 60_000;
    while (Date.now() < deadlineEsc) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chEsc.id}`)).plans;
      escPlan = plans.find((p) => p.status === 'awaiting_approval') ?? null;
      if (escPlan !== null) break;
      await page.waitForTimeout(800);
    }
    check('夹具 · 越界计划到达 awaiting_approval', escPlan !== null, String(escPlan?.status));
    await apiJson('POST', `/api/plans/${escPlan.id}/approve`, { baselineMode: 'clean_head' });

    let escRun = null;
    const deadlineEscRun = Date.now() + 90_000;
    while (Date.now() < deadlineEscRun) {
      const detail = await apiJson('GET', `/api/plans/${escPlan.id}`);
      escRun = detail.runs.find((r) => r.adapterId === 'pi' && r.outOfScopePaths.length > 0) ?? null;
      if (escRun !== null) break;
      await page.waitForTimeout(1200);
    }
    check('夹具 · pi 子任务越界路径落库', escRun !== null, JSON.stringify(escRun?.outOfScopePaths ?? []));

    await page.locator('[data-act="inbox-refresh"]').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#inbox-view .inbox-card[data-kind="escape"]').length > 0,
      null,
      { timeout: 25_000 },
    );
    const escapeCard = page.locator('#inbox-view .inbox-card[data-kind="escape"]').first();
    const escapeText = await escapeCard.innerText();
    check('越界卡 · 越界文件上屏', /outside-forbidden\.txt/.test(escapeText), escapeText.slice(0, 300));
    check('越界卡 · 如实写明已判失败且未合入', /已判失败/.test(escapeText) && /未进入集成工作树/.test(escapeText), escapeText.slice(0, 400));
    check('越界卡 · 不沿用与事实不符的旧文案', !/只能在验收时/.test(escapeText), escapeText.slice(0, 300));
    check('越界卡 · 归入「可以先不管」且不琥珀', (await escapeCard.evaluate((el) => el.classList.contains('inbox-card--later'))) === true);
    await page.screenshot({ path: path.join(OUT, '08-inbox-escape.png') });

    // ── 「正在跑」单行条（真实活跃 run）+ 无进展不误报 ────────────────────────────
    const chRun = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '长跑夹具线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson('POST', '/api/driver-runs', {
      adapterId: 'claude-code',
      prompt: '[scenario:hang] 长跑',
      cwd: repo.repoDir,
      workspaceId: ws.id,
      channelId: chRun.id,
    });
    await page.locator('[data-act="inbox-refresh"]').click();
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#inbox-running .run-row')].some((r) =>
          (r.textContent ?? '').includes('长跑夹具线程'),
        ),
      null,
      { timeout: 25_000 },
    );
    const runRow = page.locator('#inbox-running .run-row', { hasText: '长跑夹具线程' }).first();
    const runRowText = await runRow.innerText();
    check(
      '正在跑 · 单行条（agent · 进行时 · 线程 · 计时）',
      /长跑夹具线程/.test(runRowText) && /\d+[smh]/.test(runRowText) && /Main Planner/.test(runRowText),
      runRowText.slice(0, 200),
    );
    check('正在跑 · 不是卡片网格', (await page.locator('#inbox-running .inbox-card').count()) === 0);
    check('正在跑 · 插话 / 停止入口', (await runRow.locator('[data-act="steer-open"]').count()) === 1 && (await runRow.locator('[data-act="stop-open"]').count()) === 1);
    cards = await readInboxCards(page);
    check('无进展 · 有输出时不误报', cards.every((c) => c.kind !== 'stalled'), JSON.stringify(cards.map((c) => c.kind)));
    await runRow.locator('[data-act="stop-open"]').click();
    const stopConfirmText = await runRow.innerText();
    check('停止 · 破坏性操作说明后果', /不会自动回滚/.test(stopConfirmText), stopConfirmText.slice(0, 200));
    await runRow.locator('[data-act="stop-abort"]').click();
    await page.screenshot({ path: path.join(OUT, '09-inbox-running.png') });

    // ── 排序：阻塞区按「能不能不管」，可先不管单独分区 ───────────────────────────
    cards = await readInboxCards(page);
    const blockingKinds = cards.filter((c) => c.blocking).map((c) => c.kind);
    const laterKinds = cards.filter((c) => !c.blocking).map((c) => c.kind);
    check(
      '排序 · 阻塞区顺序 = 权限 > 计划 > 交付 > 冲突',
      JSON.stringify(blockingKinds) === JSON.stringify([...blockingKinds].sort((a, b) => orderOf(a) - orderOf(b))),
      blockingKinds.join(','),
    );
    check('排序 · 阻塞区只含阻塞 kind', blockingKinds.every((k) => BLOCKING_KINDS.includes(k)), blockingKinds.join(','));
    check('排序 · 可先不管区只含非阻塞 kind', laterKinds.every((k) => !BLOCKING_KINDS.includes(k)), laterKinds.join(','));
    const sectionLabels = await page.evaluate(() =>
      [...document.querySelectorAll('#inbox-view .inbox-section-head h2')].map((h) => (h.textContent ?? '').trim()),
    );
    check('分区 · 需要你 / 可以先不管 / 正在跑', ['需要你', '可以先不管', '正在跑'].every((l) => sectionLabels.includes(l)), sectionLabels.join(','));

    // ── 在场三态（侧栏） ───────────────────────────────────────────────────────
    const presence = await readSidebarPresence(page);
    check('在场 · 有阻塞卡的线程是需要你（琥珀）', presence['归一化重构'] === 'attend', JSON.stringify(presence));
    check('在场 · 有活跃 run 的线程是进行中', presence['长跑夹具线程'] === 'run', JSON.stringify(presence));
    check('在场 · 选中项不得无条件显示进行中', presence['新问题'] === 'done', JSON.stringify(presence));
    const attendMarks = await page.evaluate(() =>
      [...document.querySelectorAll('#inbox-view .inbox-card--attend .mark[data-presence]')].map((m) =>
        m.getAttribute('data-presence'),
      ),
    );
    check('在场 · 阻塞卡用琥珀缺口', attendMarks.length > 0 && attendMarks.every((p) => p === 'attend'), attendMarks.join(','));

    await lintVisibleText(page, '收件箱');
    await lintSemanticColors(page, '收件箱');
    await lintFontSizes(page, '#inbox-view', '收件箱');

    // ── 简报 + 落地页规则（真实持久化的最后活跃时间） ───────────────────────────
    await page.evaluate(() => {
      globalThis.sessionStorage.setItem('ad:e2e-seed-away', new Date(Date.now() - 42 * 60_000).toISOString());
      globalThis.sessionStorage.removeItem('ad:e2e-seeded');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    try {
      await page.locator('#inbox-view').waitFor({ timeout: 20_000 });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        firstRun: document.querySelector('#first-run') !== null,
        inbox: document.querySelector('#inbox-view') !== null,
        workspaces: document.querySelector('#view-workspaces') !== null,
        lastActive: globalThis.localStorage.getItem('ad:last-active-at'),
        body: (document.body.innerText ?? '').replace(/\s+/g, ' ').slice(0, 400),
      }));
      console.error('DIAG landing', JSON.stringify(diag), 'pageErrors=', pageErrors.join('|'), 'consoleErrors=', consoleErrors.join('|'));
      throw err;
    }
    check('落地页 · 离开 ≥30 分钟且有需要你 → 落在收件箱', (await page.locator('#inbox-view').count()) === 1);
    await page.locator('#inbox-brief').waitFor({ timeout: 20_000 });
    const briefText = await page.locator('#inbox-brief').innerText();
    check('简报 · 离开时长如实', /你离开的 4[0-9] 分钟里/.test(briefText), briefText.slice(0, 200));
    check('简报 · 只说真实事实（等待数 / 交付数）', /件事在等你/.test(briefText), briefText.slice(0, 300));
    await page.screenshot({ path: path.join(OUT, '10-inbox-brief.png') });

    await page.evaluate(() => {
      globalThis.sessionStorage.setItem('ad:e2e-seed-away', new Date(Date.now() - 29 * 60_000).toISOString());
      globalThis.sessionStorage.removeItem('ad:e2e-seeded');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#view-workspaces').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    check('简报 · 离开 <30 分钟不出现', (await page.locator('#inbox-brief').count()) === 0);
    check('落地页 · 离开 <30 分钟续上次线程', (await page.locator('#view-workspaces').count()) === 1);

    // ── 四档视口：收件箱几何（无横向溢出 / 无竖排 / 卡不裁切） ──────────────────
    await page.locator('#sidebar-inbox').click();
    await page.locator('#inbox-view').waitFor({ timeout: 10_000 });
    for (const [w, h] of [
      [900, 900],
      [1280, 900],
      [1440, 900],
      [1920, 1080],
    ]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(500);
      const geo = await page.evaluate(() => {
        const view = document.querySelector('#inbox-view');
        const stage = document.querySelector('.main-stage');
        const cardsEls = [...document.querySelectorAll('#inbox-view .inbox-card')];
        const rowEls = [...document.querySelectorAll('#inbox-running .run-row')];
        const briefEl = document.querySelector('#inbox-brief');
        const vertical = cardsEls.some((el) => {
          const style = getComputedStyle(el);
          return style.writingMode.includes('vertical');
        });
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          viewWidth: view?.getBoundingClientRect().width ?? 0,
          stageWidth: stage?.getBoundingClientRect().width ?? 0,
          cardClipped: cardsEls.some((el) => el.scrollWidth > el.clientWidth + 1),
          rowClipped: rowEls.some((el) => el.scrollWidth > el.clientWidth + 1),
          briefClipped: briefEl !== null && briefEl.scrollWidth > briefEl.clientWidth + 1,
          vertical,
          headClipped: (() => {
            const head = document.querySelector('#inbox-view .inbox-head');
            return head !== null && head.scrollWidth > head.clientWidth + 1;
          })(),
        };
      });
      check(`视口 ${w} · 无横向溢出`, geo.docOverflow <= 0, JSON.stringify(geo));
      check(
        `视口 ${w} · 卡 / 正在跑条 / 简报 / 页头不裁切`,
        !geo.cardClipped && !geo.rowClipped && !geo.briefClipped && !geo.headClipped,
        JSON.stringify(geo),
      );
      check(`视口 ${w} · 无竖排`, !geo.vertical, JSON.stringify(geo));
      if (w >= 1280) {
        check(`视口 ${w} · 正文列 ≥560px`, geo.viewWidth >= 560, JSON.stringify(geo));
      } else {
        check(`视口 ${w} · 舞台占满宽（窄屏）`, geo.stageWidth >= w - 2, JSON.stringify(geo));
      }
      await page.screenshot({ path: path.join(OUT, `inbox-${w}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // ── 运行期错误 ─────────────────────────────────────────────────────────────
    check('运行期 · pageerror = 0', pageErrors.length === 0, pageErrors.join(' | '));
    check('运行期 · console.error = 0', consoleErrors.length === 0, consoleErrors.join(' | '));

    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    fs.writeFileSync(path.join(OUT, 'network-log.txt'), apiLog.join('\n'));
    console.log(`M2 E2E (daemon A): ${results.length} assertions passed`);
    await context.close();
  } finally {
    await d.dispose();
  }

  // ───────────────────────── 守护进程 B/C：另外两条意图路径 + 空收件箱 ─────────────────────────
  for (const intent of ['review', 'plan']) {
    const d2 = await startWave2Daemon({ label: `m2-intent-${intent}`, seedAuth: true });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (err) => errors.push(String(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
      });
      await page.goto(`http://127.0.0.1:${d2.port}/#token=${d2.token}`, { waitUntil: 'domcontentloaded' });
      await page.locator('#first-run').waitFor({ timeout: 20_000 });
      // A5：自由空间（virtual）作为首启次级路径
      await page.locator('#btn-firstrun-virtual').click();
      await page.locator('#firstrun-found').waitFor({ timeout: 20_000 });
      const foundText = await page.locator('#firstrun-found').innerText();
      check(`真首启 · ${intent} · 自由空间发现清单`, /自由空间/.test(foundText), foundText.slice(0, 200));
      await page.locator(`#first-run [data-intent="${intent}"]`).click();
      const paneVisible = await page
        .locator('#center-pane')
        .waitFor({ timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      check(`真首启 · ${intent} · 意图落到线程（空 transcript 不崩溃）`, paneVisible, errors.join(' | '));
      await page.waitForFunction(
        (expected) => (document.querySelector('#center-stream')?.textContent ?? '').includes(expected),
        intent === 'review' ? '开始群聊协作' : '开始对话',
        { timeout: 20_000 },
      );
      const streamText = await page.locator('#center-stream').innerText();
      if (intent === 'review') {
        check('真首启 · 意图「评审」落到新建空圆桌', /开始群聊协作/.test(streamText), streamText.slice(0, 200));
      } else {
        check('真首启 · 意图「拆任务」落到新建空线程', /开始对话/.test(streamText), streamText.slice(0, 200));
      }
      check(`真首启 · ${intent} 路径无 pageerror / console.error`, errors.length === 0, errors.join(' | '));

      // 空收件箱：承诺枚举仍 === kind 集合
      await page.locator('#sidebar-inbox').click();
      await page.locator('#inbox-view').waitFor({ timeout: 10_000 });
      await page.locator('#inbox-empty').waitFor({ timeout: 15_000 });
      const emptyKinds = await page.evaluate(() =>
        [...document.querySelectorAll('#inbox-empty [data-promise-kind]')].map((el) => el.getAttribute('data-promise-kind')),
      );
      check(`空收件箱 · ${intent} · 承诺枚举 === kind 集合`, JSON.stringify(emptyKinds) === JSON.stringify(EXPECTED_KINDS), emptyKinds.join(','));
      check(`空收件箱 · ${intent} · 无死白空态（有说明与动作）`, /没有需要你的事/.test(await page.locator('#inbox-empty').innerText()));
      await page.screenshot({ path: path.join(OUT, `11-empty-inbox-${intent}.png`) });
      await ctx.close();
    } finally {
      await d2.dispose();
    }
  }

  fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
  console.log(`M2 E2E: ${results.length} assertions passed`);
  await browser.close();
}

await main();
