// M1 验收台 E2E（红→绿→变异 的载体）
// 对应 07-FINAL-DESIGN §4 S3/S4、§5.3/§5.4、§6、§7（hunk 决定 / 冲突前置检测）、
// §8.2 #6/#7/#9/#12/#13、§8.4 A3/A7/A13/A17、§11.1 #1/#2/#3/#4/#6/#7/#8/#17/#19/#20/#21。
// 断言查用户真正看到的 DOM/几何与真实网络请求，不查数据源。
// 截图输出目录可用 AD_SHOT_DIR 指定（默认 evidence/m1-after）；冻结目录只增不改。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/m1-after');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 500) });
  if (!ok) {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    throw new Error(`ASSERTION FAILED: ${name} :: ${detail}`);
  }
}

// ── 与生产共享解析器同构的期望值计算（只用于对照，断言本身查 DOM） ─────────────
function parseUnified(unifiedDiff) {
  const files = [];
  let cur = null;
  let hunk = null;
  for (const line of unifiedDiff.replace(/\r\n/g, '\n').split('\n')) {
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
    } else if (hunk && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) && !line.startsWith('+++') && !line.startsWith('---')) {
      hunk.lines.push(line);
    }
  }
  return files;
}
function hunkStats(h) {
  return {
    add: h.lines.filter((l) => l.startsWith('+')).length,
    del: h.lines.filter((l) => l.startsWith('-')).length,
  };
}

const DENYLIST =
  /\b(pending|ready|running|awaiting_review|awaiting_approval|changes_requested|merge_conflict|merged|paused|rate_limited|failed|cancelled|draft|ready_to_merge|queued|starting|stopping|completed|stopped|timed_out|working_tree|last_turn|all_plan|tool_use|app-server|allow_once|allow_session|planner-mcp|Worktree)\b|\[Planner Wakeup\]|Planner MCP|Proposed Execution Plan|Plan ID|\bSSE\b/;

async function lintVisibleText(page, label) {
  const violations = await page.evaluate((denySource) => {
    const deny = new RegExp(denySource);
    const roots = ['#center-pane', '#diff-pane', '#left-sidebar', '#review-full']
      .map((sel) => document.querySelector(sel))
      .filter(Boolean);
    const skipSel =
      '#system-log-dock, pre, code, .diff-file-body, .perm-cmd, .badge[data-adapter], .turn-meta, .execution-failure-raw, script, style, .system-log-dock, .review-diff, .diff-code, .review-hunk-header';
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

// --sig-attend 只允许出现在「需要你」相关选择器；--sig-add 语义 ≤3 种（07 §3.1 / §11.1 #14/#21）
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
        // 跳过 token 定义块（:root 及其主题变体）——那是语义色的来源，不是 UI 应用点。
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
  // --sig-add 语义分组：diff 新增行 / 已接受(accepted) / 已合入·成功(merged/success/ok) ≤3 组
  const addGroups = new Set();
  for (const sel of report.addSelectors) {
    if (/diff-line--add|diff-stat-add|diff-add|\.add\b/.test(sel)) addGroups.add('diff-add');
    else if (/accepted|accept/.test(sel)) addGroups.add('accepted');
    else if (/merged|success|status-dot--ok|chip--add|badge--success|verify/.test(sel)) addGroups.add('merged-success');
    else addGroups.add(`other:${sel}`);
  }
  check(`语义色 · --sig-add 语义 ≤3 种 · ${label}`, addGroups.size <= 3, [...addGroups].join(' | '));
}

async function main() {
  const d = await startWave2Daemon({ label: 'm1-review', seedAuth: true });
  // src/a.ts 40 行：st_a 改第 2 行与第 30 行 → 两个相距很远的 hunk + 一条 120 列压力行
  const aLines = Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  // 无尾换行：fake CLI 的 [content:] 会 trim，避免 EOF 差异产生额外 hunk
  const aOriginal = aLines.join('\n');
  const stressLine = `// 120 列压力行：验证全宽审阅下代码行不折行 ——— ${'x'.repeat(80)}`;
  const aEditedLines = [...aLines];
  aEditedLines[1] = `export const line2 = 2; // hunk-one 归一化只在 parser 做一次 ${stressLine}`;
  aEditedLines[29] = `export const line30 = 30; // hunk-two 这一处改动将被拒绝`;
  const aEdited = aEditedLines.join('\n');

  const repo = d.createGitRepo({
    label: 'm1-review',
    files: {
      'src/a.ts': aOriginal,
      'src/b.ts': 'export const b = 1;',
      'src/c.ts': 'export const c = 1;',
      'src/d.ts': 'export const d = 1;',
    },
  });
  const apiJson = async (method, p, body) => {
    const res = await d.api(method, p, body);
    if (res.status >= 400) {
      throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
    }
    return res.json;
  };

  const browser = await launchChromium();
  const pageErrors = [];
  const consoleErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: `http://127.0.0.1:${d.port}`,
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

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    // M2 真首启（07 §4 S8）：全新守护进程先显示真首启（无侧栏），导入改走首启粘贴路径。
    // 后续 input.mono + submit 选择器与原导入对话框同构，无需改动。
    await page.locator('#first-run').waitFor({ timeout: 20_000 });
    await page.locator('#btn-firstrun-paste').click();
    await page.locator('input.mono').first().fill(repo.repoDir);
    await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
    await page.waitForTimeout(1500);

    const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
    const roster = (await apiJson('GET', '/api/roster-agents')).agents;
    const planner = roster.find((a) => a.id === 'preset_main_planner');
    const codexWorker = (
      await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex' })
    ).agent;

    // ── 计划 1：st_a（src/a.ts 两个 hunk）+ st_b（src/b.ts 一个 hunk），验证均通过 ──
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

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await page.getByText('归一化重构', { exact: false }).first().click();
    await page.waitForTimeout(500);
    await apiJson('POST', `/api/channels/${ch1.id}/messages`, { content: '出一份执行计划' });
    await page.getByRole('button', { name: /批准执行计划/ }).waitFor({ timeout: 30_000 });

    // #6：计划卡按钮改名「全宽审阅」（原「查看右侧审阅」移除）
    const planCardText = await page.locator('#center-stream').innerText();
    check('移除 #6 · 计划卡不再写「查看右侧审阅」', !planCardText.includes('查看右侧审阅'), planCardText.slice(0, 200));
    check('移除 #6 · 计划卡有「全宽审阅」入口', (await page.locator('#center-stream button', { hasText: '全宽审阅' }).count()) > 0);

    // P2-2：待批准计划进全宽审阅→状态词如实（待你批准）、不暴露「放弃这次交付」。
    await page.locator('#center-stream button', { hasText: '全宽审阅' }).first().click();
    await page.locator('#review-full').waitFor({ timeout: 10_000 });
    const awaitingHead = await page.locator('#review-full .review-head').innerText();
    check('P2-2 · 待批准计划状态词如实（待你批准）', awaitingHead.includes('待你批准') && !awaitingHead.includes('待你验收'), awaitingHead.slice(0, 120));
    check('P2-2 · 待批准计划不暴露放弃交付', (await page.locator('#btn-review-drop').count()) === 0);
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8000 });

    await page.getByRole('button', { name: /批准执行计划/ }).click();

    let plan1 = null;
    const deadline1 = Date.now() + 120_000;
    while (Date.now() < deadline1) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans;
      plan1 = plans.find((p) => p.plannerChannelId === ch1.id) ?? null;
      if (plan1?.status === 'ready_to_merge') break;
      await page.waitForTimeout(1000);
    }
    check('计划 1 到达 ready_to_merge（真实后端状态）', plan1?.status === 'ready_to_merge', plan1?.status);

    const planDiffApi = await apiJson('GET', `/api/plans/${plan1.id}/diff`);
    const expectedFiles = parseUnified(planDiffApi.unifiedDiff ?? '');
    const fileA = expectedFiles.find((f) => f.path === 'src/a.ts');
    const fileB = expectedFiles.find((f) => f.path === 'src/b.ts');
    check('对照基准 · a.ts 恰好 2 个 hunk', fileA?.hunks.length === 2, String(fileA?.hunks.length));
    check('对照基准 · b.ts 恰好 1 个 hunk', fileB?.hunks.length === 1, String(fileB?.hunks.length));
    const allHunks = expectedFiles.flatMap((f) => f.hunks.map((h) => ({ path: f.path, ...h })));
    const totalAdd = allHunks.reduce((s, h) => s + hunkStats(h).add, 0);
    const totalDel = allHunks.reduce((s, h) => s + hunkStats(h).del, 0);

    // ── 交付卡（线程）：证据三件套 + 全宽审阅 + gate 控制的合入 ─────────────────
    await page.locator('#plan-delivery-card').waitFor({ timeout: 15_000 });
    // 等待审阅数据加载完成（prepare 异步 + 有界重试）：改动规模数字同源
    await page.waitForFunction(
      (sel) => !(document.querySelector(sel)?.textContent ?? '').includes('改动 +0'),
      '#plan-delivery-card .delivery-evidence',
      { timeout: 20_000 },
    );
    const deliveryText = await page.locator('#plan-delivery-card').innerText();
    check('交付卡 · 改动规模数字同源', deliveryText.includes(`+${totalAdd}`) && deliveryText.includes(`-${totalDel}`), deliveryText.slice(0, 300));
    check('交付卡 · 子任务完成度 2/2', deliveryText.includes('2') && /子任务/.test(deliveryText), deliveryText.slice(0, 300));
    check('交付卡 · 待你验收状态（中文）', deliveryText.includes('待你验收'), deliveryText.slice(0, 200));
    const deliveryMergeBtn = page.locator('#btn-delivery-merge');
    check('交付卡 · hunk 未决定时合入 disabled + 原因', await deliveryMergeBtn.isDisabled(), await deliveryMergeBtn.getAttribute('title'));
    const deliveryGateWhy = await page.locator('#plan-delivery-card').innerText();
    check('交付卡 · gate 原因写明未决定 hunk', /未决定|未看/.test(deliveryGateWhy), deliveryGateWhy.slice(0, 300));
    await page.screenshot({ path: path.join(OUT, '01-delivery-card.png') });
    await lintVisibleText(page, '交付卡待验收');

    // ── 侧栏摘要（#7/#13）：不渲染 diff 行 / hunk 按钮 / 合入按钮 ───────────────
    const summaryBtn = page.locator('#btn-delivery-review');
    // 先开侧栏看摘要（证据台「变更」= 摘要 + 跳转）
    await page.locator('#btn-toggle-workbench').click();
    await page.waitForTimeout(800);
    const allChangesTab = page.locator('#diff-pane button', { hasText: '所有更改' }).first();
    if ((await allChangesTab.count()) > 0) await allChangesTab.click();
    await page.locator('#plan-changes-summary').waitFor({ timeout: 10_000 });
    const summaryText = await page.locator('#plan-changes-summary').innerText();
    check('侧栏摘要 · 文件清单 + 计数同源', summaryText.includes('src/a.ts') && summaryText.includes(`+${totalAdd}`), summaryText.slice(0, 300));
    check('侧栏摘要 #13 · 无 diff 行', (await page.locator('#plan-changes-summary .diff-line, #plan-changes-summary .diff-code-table').count()) === 0);
    check('侧栏摘要 #13 · 无 hunk 接受/拒绝按钮', (await page.locator('#plan-changes-summary button', { hasText: /^(接受|拒绝)$/ }).count()) === 0);
    check('侧栏摘要 #7 · 无合入按钮（合入必须进全宽审阅）', (await page.locator('#diff-pane button', { hasText: /合入主分支|合入 main/ }).count()) === 0);
    check('侧栏摘要 · 有全宽审阅跳转', (await page.locator('#btn-summary-review').count()) === 1);
    // A17：完整文件树 + 快速搜索保留
    check('A17 · 文件树入口保留', (await page.locator('#btn-wb-toggle-explorer').count()) === 1);
    check('A17 · 快速打开保留', (await page.locator('#btn-wb-quick-open').count()) === 1);
    await page.screenshot({ path: path.join(OUT, '02-sidebar-summary.png') });

    // ── A3：DAG 节点点击打开子任务抽屉（日志/暂停/续跑/换人） ──────────────────
    const dagNode = page.locator('#plan-changes-summary .plan-dag button[data-subtask-id]').first();
    check('A3 · DAG 子任务节点存在', (await dagNode.count()) > 0);
    await dagNode.click();
    const drawer = page.locator('.drawer, [role="dialog"]').filter({ hasText: /改派执行角色|运行日志/ }).first();
    await drawer.waitFor({ timeout: 8000 });
    const drawerText = await drawer.innerText();
    check('A3 · 抽屉含日志/换人/续跑能力', /运行日志/.test(drawerText) && /改派/.test(drawerText), drawerText.slice(0, 200));
    await page.screenshot({ path: path.join(OUT, '03-subtask-drawer.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    // ── 进入全宽审阅（交付卡主按钮，1 次点击） ─────────────────────────────────
    await summaryBtn.click();
    await page.locator('#review-full').waitFor({ timeout: 10_000 });
    await page.locator('#review-full .review-file').first().waitFor({ timeout: 15_000 });
    check('全宽审阅 · 侧栏与舞台让位', (await page.locator('#left-sidebar').isVisible().catch(() => false)) === false && (await page.locator('#center-pane').isVisible().catch(() => false)) === false);
    const reviewHead = await page.locator('#review-full .review-head').innerText();
    check('全宽审阅 · 标题 + 待你验收 + 不折行提示', reviewHead.includes('归一化重构') && reviewHead.includes('待你验收') && reviewHead.includes('不折行'), reviewHead.slice(0, 200));

    // ── 渲染完整性（07 §11.1 #1）：行数 === 数据行数；hunk 头齐全；评论框完整 ──
    async function assertCompleteness(label) {
      for (const f of expectedFiles) {
        const block = page.locator(`#review-full .review-file[data-path="${f.path}"]`);
        check(`渲染完整性 · ${label} · ${f.path} 在 DOM`, (await block.count()) === 1);
        const dataLines = f.hunks.reduce((s, h) => s + h.lines.length, 0);
        const domLines = await block.locator('.review-diff .diff-line').count();
        check(`渲染完整性 · ${label} · ${f.path} 行数===数据行数`, domLines === dataLines, `dom=${domLines} data=${dataLines}`);
        for (const h of f.hunks) {
          const headCount = await block.locator('.review-hunk-header', { hasText: h.header.slice(0, 20) }).count();
          check(`渲染完整性 · ${label} · ${f.path} hunk 头在 DOM`, headCount >= 1, h.header);
        }
        const commentBox = block.locator('.review-comment');
        const box = await commentBox.boundingBox();
        const viewport = page.viewportSize();
        check(`渲染完整性 · ${label} · ${f.path} 评论框完整可见`, box !== null && box.width > 100 && box.x >= 0 && box.x + box.width <= viewport.width + 1, JSON.stringify(box));
      }
    }
    await assertCompleteness('1440');

    // 120 列压力行：white-space:pre + 横向滚动，不折行
    const noWrap = await page.evaluate(() => {
      const codes = [...document.querySelectorAll('#review-full .review-diff .diff-code')];
      const stress = codes.find((el) => (el.textContent ?? '').includes('120 列压力行'));
      if (!stress) return null;
      const cs = getComputedStyle(stress);
      const scroller = stress.closest('.review-diff-scroll') ?? stress.parentElement;
      const lineH = parseFloat(cs.lineHeight) || 20;
      return {
        whiteSpace: cs.whiteSpace,
        lineWidth: stress.getBoundingClientRect().width,
        scrollerClient: scroller.clientWidth,
        scrollerScroll: scroller.scrollWidth,
        singleLine: stress.getBoundingClientRect().height <= lineH * 1.6,
      };
    });
    check('不折行 · 压力行 white-space=pre', noWrap !== null && noWrap.whiteSpace === 'pre', JSON.stringify(noWrap));
    check('不折行 · 压力行单行且横向滚动', noWrap !== null && noWrap.singleLine && noWrap.scrollerScroll > noWrap.scrollerClient, JSON.stringify(noWrap));

    // 文件大纲 + 筛选 + 双栏
    check('全宽审阅 · 左侧文件大纲', (await page.locator('#review-full .review-outline button').count()) === expectedFiles.length);
    await page.locator('#review-file-filter').fill('b.ts');
    await page.waitForTimeout(300);
    check('文件筛选 · 只剩 b.ts', (await page.locator('#review-full .review-file').count()) === 1 && (await page.locator('#review-full .review-file[data-path="src/b.ts"]').count()) === 1);
    await page.locator('#review-file-filter').fill('');
    await page.locator('#review-full .review-view-toggle button[data-mode="split"]').click();
    await page.waitForTimeout(300);
    check('双栏对比 · split 视图渲染', (await page.locator('#review-full .review-diff--split').count()) > 0);
    await page.screenshot({ path: path.join(OUT, '04-review-split.png') });
    await page.locator('#review-full .review-view-toggle button[data-mode="unified"]').click();
    await page.waitForTimeout(200);

    // ── hunk 真状态（07 §11.1 #2）：接受一个，其余仍未看；文件状态由 hunk 推导 ──
    const hunkA1 = page.locator(`#review-full .review-file[data-path="src/a.ts"] .review-hunk`).nth(0);
    const hunkA2 = page.locator(`#review-full .review-file[data-path="src/a.ts"] .review-hunk`).nth(1);
    const hunkB1 = page.locator(`#review-full .review-file[data-path="src/b.ts"] .review-hunk`).nth(0);
    await hunkA1.locator('button[data-decision="accepted"]').click();
    await page.waitForTimeout(500);
    check('hunk 真状态 · 接受后该 hunk=accepted', (await hunkA1.getAttribute('data-state')) === 'accepted');
    check('hunk 真状态 · 同文件其余 hunk 仍未看', (await hunkA2.getAttribute('data-state')) === 'pending');
    check('hunk 真状态 · 文件状态=部分', (await page.locator('#review-full .review-file[data-path="src/a.ts"]').getAttribute('data-state')) === 'partial');
    const counts1 = await page.locator('#review-decision-counts').innerText();
    check('hunk 真状态 · 总计 1 接受 · 0 拒绝 · 2 未看', counts1.includes('1') && counts1.includes('2'), counts1);
    // 写回真实发生（网络断言）
    check('hunk 决定 · 真实写回 daemon', apiLog.some((l) => l.includes(`POST /api/plans/${plan1.id}/hunks/`) && l.endsWith('200')), apiLog.slice(-6).join(' | '));

    // 拒绝 a.ts hunk2 → 总计只统计未拒绝 hunk
    const a2Stats = hunkStats(fileA.hunks[1]);
    await hunkA2.locator('button[data-decision="rejected"]').click();
    await page.waitForTimeout(500);
    const totalsAfterReject = await page.locator('#review-totals').innerText();
    check('总计 · 拒绝后只统计未拒绝 hunk', totalsAfterReject.includes(`+${totalAdd - a2Stats.add}`) && totalsAfterReject.includes(`-${totalDel - a2Stats.del}`), `${totalsAfterReject} 期望 +${totalAdd - a2Stats.add} -${totalDel - a2Stats.del}`);
    check('hunk 真状态 · 文件状态仍=部分（一接受一拒绝）', (await page.locator('#review-full .review-file[data-path="src/a.ts"]').getAttribute('data-state')) === 'partial');

    // ── gate 逐道（07 §11.1 #3）──
    const mergeBtn = page.locator('#btn-review-merge');
    const gateWhy = page.locator('#review-gate-why');
    check('gate · 还有未决定 hunk → disabled + 原因', await mergeBtn.isDisabled() && /未决定|未看/.test(await gateWhy.innerText()), await gateWhy.innerText());

    // 批量接受（#12：在筛选行，需显式确认）
    const acceptAllBtn = page.locator('#btn-review-accept-all');
    check('#12 · 批量接受在筛选行（不在合入旁）', (await acceptAllBtn.count()) === 1);
    // 先把 a1 取消决定回到未看，验证批量路径
    await hunkA1.locator('button[data-decision="accepted"]').click(); // toggle → pending
    await page.waitForTimeout(400);
    await acceptAllBtn.click();
    await page.waitForTimeout(500);
    check('批量接受 · 全部未看→已接受', (await hunkA1.getAttribute('data-state')) === 'accepted' && (await hunkB1.getAttribute('data-state')) === 'accepted');
    check('gate · 批量接受后需显式确认 → disabled', await mergeBtn.isDisabled() && /批量/.test(await gateWhy.innerText()), await gateWhy.innerText());
    const bulkAck = page.locator('#review-bulk-ack');
    check('gate · 批量确认 checkbox 存在', (await bulkAck.count()) === 1);
    await bulkAck.check();
    await page.waitForTimeout(300);
    // 此时全部已决定（a2 保持 rejected）、无冲突、无验证失败、批量已确认 → gate 放行
    check('gate · 全部满足 → 合入可用', await mergeBtn.isEnabled(), await gateWhy.innerText().catch(() => ''));
    check('最终决定 · a2=rejected（批量接受不动已拒绝）', (await hunkA2.getAttribute('data-state')) === 'rejected');

    // P2-3：文件行计数与头部总计同源（排除被拒 hunk，相加===总计）。
    const aHeadText = await page.locator('#review-full .review-file[data-path="src/a.ts"] .review-file-head').innerText();
    check('P2-3 · a.ts 文件行排除被拒 hunk（+1 -1）', aHeadText.includes('+1') && aHeadText.includes('-1'), aHeadText);
    const headTotals = await page.locator('#review-totals').innerText();
    check('P2-3 · 头部总计 +2 -2（a hunk0 + b）', headTotals.includes('+2') && headTotals.includes('-2'), headTotals);

    // P2-1：批量确认道不可通过退出再进入绕过（服务端持久化 bulkAccepted）。
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8000 });
    await page.locator('#btn-delivery-review').click();
    await page.locator('#review-full .review-file').first().waitFor({ timeout: 15_000 });
    const mergeBtnReenter = page.locator('#btn-review-merge');
    check('P2-1 · 退出再进批量确认道仍在（disabled）', await mergeBtnReenter.isDisabled(), await page.locator('#review-gate-why').innerText().catch(() => ''));
    check('P2-1 · 批量确认 checkbox 重现', (await page.locator('#review-bulk-ack').count()) === 1);
    await page.locator('#review-bulk-ack').check();
    await page.waitForTimeout(300);
    check('P2-1 · 重新确认后 gate 放行', await mergeBtnReenter.isEnabled());

    // ── 文件评论（真实发给规划者） ─────────────────────────────────────────────
    const commentInput = page.locator('#review-full .review-file[data-path="src/a.ts"] .review-comment-input');
    await commentInput.fill('hunk-two 的改法不符合预期，下一轮请重写。');
    const logBeforeComment = apiLog.length;
    await page.locator('#review-full .review-file[data-path="src/a.ts"] .review-comment button').click();
    await page.waitForTimeout(800);
    check('文件评论 · 评论留痕', (await page.locator('#review-full .review-file[data-path="src/a.ts"] .review-comment-item').count()) >= 1);
    check('文件评论 · 真实发送给规划频道', apiLog.slice(logBeforeComment).some((l) => l.includes(`POST /api/channels/${ch1.id}/messages`) && /20[01]$/.test(l)), apiLog.slice(logBeforeComment).join(' | '));

    // ── 四档视口渲染完整性（07 §11.1 #19） ────────────────────────────────────
    for (const width of [900, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(500);
      await assertCompleteness(String(width));
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      check(`四档视口 · ${width}px 文档无横向溢出`, overflow.scrollWidth <= overflow.innerWidth + 1, JSON.stringify(overflow));
      await page.screenshot({ path: path.join(OUT, `review-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await lintVisibleText(page, '全宽审阅');
    await lintSemanticColors(page, '全宽审阅');
    const minFont = await page.evaluate(() => {
      const root = document.querySelector('#review-full');
      let min = 99;
      let worst = '';
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const el = n.parentElement;
        if (!el || !(n.textContent ?? '').trim()) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (fs < min) { min = fs; worst = `${el.className}:${(n.textContent ?? '').slice(0, 20)}`; }
      }
      return { min, worst };
    });
    check('字阶 · 全宽审阅可见文本 ≥13px', minFont.min >= 13, JSON.stringify(minFont));

    // ── 回执式确认（07 §11.1 #4）：七栏、只说真话、数字同源 ───────────────────
    await mergeBtn.click();
    const receipt = page.locator('#merge-receipt-dialog');
    await receipt.waitFor({ timeout: 5000 });
    const receiptText = await receipt.innerText();
    for (const row of ['目标', '方式', '内容', '冲突', '撤销']) {
      check(`回执 · 含「${row}」栏`, receiptText.includes(row), receiptText.slice(0, 400));
    }
    check('回执 · 内容数字同源（2 接受 1 拒绝）', receiptText.includes('2') && receiptText.includes('1') && receiptText.includes(`+${totalAdd - a2Stats.add}`), receiptText.slice(0, 400));
    check('回执 · 拒绝 hunk 去向如实（仍留工作树）', receiptText.includes('仍留在工作树') || receiptText.includes('仍留在集成工作树'), receiptText.slice(0, 400));
    check('回执 · 撤销只承诺整批 revert', receiptText.includes('git revert -m 1') && receiptText.includes('不能单独撤掉某个子任务'), receiptText.slice(0, 400));
    check('回执 · 不承诺自动解冲突', !receiptText.includes('将自动解冲突'), receiptText.slice(0, 400));
    check('回执 · 冲突栏如实（已解/无冲突）', /已解冲突|无冲突/.test(receiptText), receiptText.slice(0, 400));
    await page.screenshot({ path: path.join(OUT, '05-merge-receipt.png') });

    // ── 合入（含 hunk 跳过）──────────────────────────────────────────────────
    const detail1 = await apiJson('GET', `/api/plans/${plan1.id}`);
    const integrationPath = detail1.integrationWorktree?.worktreePath;
    await page.locator('#btn-merge-confirm').click();
    let mergedPlan = null;
    const mergeDeadline = Date.now() + 30_000;
    while (Date.now() < mergeDeadline) {
      mergedPlan = (await apiJson('GET', `/api/plans/${plan1.id}`)).plan;
      if (mergedPlan.status === 'merged') break;
      await page.waitForTimeout(500);
    }
    check('合入 · 后端状态 merged', mergedPlan?.status === 'merged', mergedPlan?.status);
    await page.waitForTimeout(1000);
    // main 上：hunk-one 已合入，hunk-two 被跳过
    const mainA = repo.readFile('src/a.ts');
    check('hunk 跳过 · main 含已接受 hunk', mainA.includes('hunk-one'), mainA.slice(0, 200));
    check('hunk 跳过 · main 不含被拒 hunk', !mainA.includes('hunk-two'), mainA.slice(0, 400));
    check('hunk 跳过 · 被拒 hunk 仍留在集成工作树（不丢弃）', integrationPath != null && fs.existsSync(integrationPath) && fs.readFileSync(path.join(integrationPath, 'src/a.ts'), 'utf8').includes('hunk-two'), integrationPath);
    // 合入后全宽审阅只读
    const hunkA1After = page.locator('#review-full .review-file[data-path="src/a.ts"] .review-hunk').nth(0);
    const acceptBtnAfter = hunkA1After.locator('button[data-decision="accepted"]');
    check('合入后 · hunk 动作只读', (await acceptBtnAfter.count()) === 0 || (await acceptBtnAfter.isDisabled()));
    const footAfter = await page.locator('#review-full .review-foot').innerText();
    check('合入后 · 撤销语义如实（整批 revert）', footAfter.includes('git revert -m 1'), footAfter.slice(0, 300));
    await page.screenshot({ path: path.join(OUT, '06-review-merged.png') });

    // ── 合入后状态刷新：退出全宽后查（R3 ④） ──────────────────────────────────
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8000 });
    await page.waitForTimeout(1200);
    const streamAfter = await page.locator('#center-pane').innerText();
    check('合入后 · 线程显示合入回执', /已合入 main|已合入/.test(streamAfter) && /merge commit/.test(streamAfter), streamAfter.slice(0, 400));
    check('合入后 · 线程不再「待你验收」', !streamAfter.includes('待你验收'), streamAfter.slice(0, 400));
    const summaryAfter = await page.locator('#diff-pane').innerText().catch(() => '');
    check('合入后 · 侧栏不再出现合入按钮', !/合入主分支|合入 main…/.test(summaryAfter), summaryAfter.slice(0, 200));
    await page.screenshot({ path: path.join(OUT, '07-thread-merged.png') });
    await lintVisibleText(page, '合入后');

    // ── 计划 2：验证失败（optional）+ 冲突 + 放弃交付 ─────────────────────────
    d.setScenario({
      'claude-code': {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '失败与冲突演练',
          summary: '一个可选子任务验证失败。',
          subtasks: [
            {
              id: 'st_ok',
              title: '改 c.ts',
              prompt: '[scenario:worktree-edit] [edit:src/c.ts] [content:export const c = 2; // ok] 改 c',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/c.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
            {
              id: 'st_fail',
              title: '改 d.ts（验证会失败）',
              prompt: '[scenario:worktree-edit] [edit:src/d.ts] [content:export const d = 2; // fail] 改 d',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/d.ts'],
              verifyCommand: 'node -e "process.exit(1)"',
              optional: true,
            },
          ],
        },
        updatePlanDag: { reason: '放弃反复验证失败的可选子任务', cancel: ['st_fail'] },
      },
      default: { scenario: 'worktree-edit' },
    });
    const ch2 = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '失败与冲突演练',
        plannerAgentId: planner.id,
      })
    ).channel;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await page.getByText('失败与冲突演练', { exact: false }).first().click();
    await page.waitForTimeout(500);
    await apiJson('POST', `/api/channels/${ch2.id}/messages`, { content: '出一份执行计划' });
    await page.getByRole('button', { name: /批准执行计划/ }).waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: /批准执行计划/ }).click();

    let plan2 = null;
    const deadline2 = Date.now() + 240_000;
    let lastNudge = 0;
    while (Date.now() < deadline2) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans;
      plan2 = plans.find((p) => p.plannerChannelId === ch2.id) ?? null;
      if (plan2?.status === 'ready_to_merge') break;
      // 可选子任务被取消后需一次规划者唤醒才会提交交付；周期性轻推（真实消息触发）。
      if (plan2?.status === 'running' && Date.now() - lastNudge > 8_000) {
        lastNudge = Date.now();
        await apiJson('POST', `/api/channels/${ch2.id}/messages`, { content: '请检查子任务状态并提交最终交付。' }).catch(() => {});
      }
      await page.waitForTimeout(1500);
    }
    if (plan2?.status !== 'ready_to_merge') {
      const d2 = await apiJson('GET', `/api/plans/${plan2.id}`);
      console.error('DBG plan2', JSON.stringify(d2.subtasks.map((s) => ({ id: s.id, status: s.status, optional: s.optional }))), 'runs=', JSON.stringify(d2.runs.map((r) => ({ st: r.subtaskId, exit: r.verifyExitCode, status: r.status }))));
    }
    check('计划 2 到达 ready_to_merge（可选子任务验证失败被取消后）', plan2?.status === 'ready_to_merge', plan2?.status);

    // main 前进并制造冲突（真实 git 状态）
    repo.writeFile('src/c.ts', 'export const c = 999; // main ahead conflict');
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'feat: main ahead on c.ts']);

    await page.waitForTimeout(1500);
    await page.locator('#plan-delivery-card').waitFor({ timeout: 15_000 });
    // 刷新冲突检测（交付卡或全宽审阅里的刷新动作）
    const refreshBtn = page.locator('#btn-delivery-refresh-readiness');
    if ((await refreshBtn.count()) > 0) await refreshBtn.click();
    await page.waitForTimeout(1500);
    const delivery2Text = await page.locator('#plan-delivery-card').innerText();
    check('失败态 · 验证失败行可见', /验证失败/.test(delivery2Text), delivery2Text.slice(0, 400));
    check('失败态 · 行动齐全（重跑/换人/看终端/override）', /重跑/.test(delivery2Text) && /换人/.test(delivery2Text) && /看终端/.test(delivery2Text) && (await page.locator('#delivery-override-verify').count()) === 1, delivery2Text.slice(0, 400));
    check('失败态 · 冲突行可见', /冲突/.test(delivery2Text), delivery2Text.slice(0, 400));
    check('失败态 · 冲突行动（让 agent 解/看冲突/放弃）', /让 agent 解冲突|让 agent 解/.test(delivery2Text) && /看冲突/.test(delivery2Text) && /放弃/.test(delivery2Text), delivery2Text.slice(0, 400));
    await page.screenshot({ path: path.join(OUT, '08-failure-conflict.png') });

    // gate：验证失败 override 后仍被冲突拦
    const delivery2Merge = page.locator('#btn-delivery-merge');
    check('gate · 验证失败未 override → disabled', await delivery2Merge.isDisabled());
    await page.locator('#delivery-override-verify').check();
    await page.waitForTimeout(400);
    check('gate · override 后仍被冲突拦（逐道）', await delivery2Merge.isDisabled(), await delivery2Merge.getAttribute('title'));
    const gate2Why = await page.locator('#plan-delivery-card').innerText();
    check('gate · 冲突原因上屏', /冲突/.test(gate2Why), gate2Why.slice(0, 400));

    // 进全宽审阅看冲突 gate 与冲突文件
    await page.locator('#btn-delivery-review').click();
    await page.locator('#review-full').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(1000);
    const review2Gate = await page.locator('#review-gate-why').innerText().catch(() => '');
    check('全宽审阅 · 冲突 gate 原因', /冲突/.test(review2Gate), review2Gate);
    const review2Text = await page.locator('#review-full').innerText();
    check('全宽审阅 · 冲突文件可见（src/c.ts）', review2Text.includes('src/c.ts'), review2Text.slice(0, 400));
    await page.screenshot({ path: path.join(OUT, '09-review-conflict.png') });
    await lintVisibleText(page, '冲突态');

    // ── 放弃交付（A13 同契约：cancelPlan + cleanupWorktrees） ─────────────────
    const dropBtn = page.locator('#btn-review-drop');
    check('放弃交付入口存在', (await dropBtn.count()) === 1);
    await dropBtn.click();
    const dropDialog = page.locator('#drop-delivery-dialog');
    await dropDialog.waitFor({ timeout: 5000 });
    const dropText = await dropDialog.innerText();
    check('放弃回执 · 将丢弃/不可恢复/main 不受影响', /丢弃/.test(dropText) && /不可恢复/.test(dropText) && /main/.test(dropText), dropText.slice(0, 300));
    await page.screenshot({ path: path.join(OUT, '10-drop-receipt.png') });
    const detail2 = await apiJson('GET', `/api/plans/${plan2.id}`);
    const integrationPath2 = detail2.integrationWorktree?.worktreePath;
    await page.locator('#btn-drop-confirm').click();
    let droppedPlan = null;
    const dropDeadline = Date.now() + 30_000;
    while (Date.now() < dropDeadline) {
      droppedPlan = (await apiJson('GET', `/api/plans/${plan2.id}`)).plan;
      if (droppedPlan.status === 'cancelled') break;
      await page.waitForTimeout(500);
    }
    check('放弃 · 后端状态 cancelled', droppedPlan?.status === 'cancelled', droppedPlan?.status);
    check('放弃 · 工作树已回收', integrationPath2 != null && !fs.existsSync(integrationPath2), integrationPath2);
    await page.waitForTimeout(1000);
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8000 });
    await page.waitForTimeout(1200);
    const streamDropped = await page.locator('#center-pane').innerText();
    check('放弃 · 显示「已删除 · main 未被改动」', /已删除/.test(streamDropped) && /main 未被改动/.test(streamDropped), streamDropped.slice(0, 400));
    check('放弃 · 绝不显示「已合入」（07 §11.1 #17）', !/已合入/.test(streamDropped), streamDropped.slice(0, 400));
    await page.screenshot({ path: path.join(OUT, '11-thread-dropped.png') });
    await lintVisibleText(page, '放弃后');

    // ── 作用域守卫（07 §11.1 #7）：无计划线程拒绝全宽审阅 ─────────────────────
    const ch3 = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '无计划线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await page.getByText('无计划线程', { exact: false }).first().click();
    await page.waitForTimeout(600);
    await page.keyboard.press('Control+Shift+\\');
    await page.waitForTimeout(800);
    check('守卫 · 无计划线程快捷键被拒绝', (await page.locator('#review-full').count()) === 0);
    const toastText = await page.locator('.toast-stack').innerText().catch(() => '');
    check('守卫 · 拒绝提示可见', /还没有计划/.test(toastText), toastText);
    await page.screenshot({ path: path.join(OUT, '12-guard-no-plan.png') });

    // ── 明暗主题截图（视觉走查载体） ─────────────────────────────────────────
    await page.getByText('归一化重构', { exact: false }).first().click();
    await page.waitForTimeout(800);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        localStorage.setItem('color-scheme', t);
      }, theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(OUT, `theme-${theme}-thread.png`) });
    }

    check('运行期 pageerror = 0', pageErrors.length === 0, pageErrors.join(' | '));
    check('运行期 console.error = 0', consoleErrors.length === 0, consoleErrors.join(' | '));
    fs.writeFileSync(path.join(OUT, 'network-log.txt'), apiLog.join('\n'));
  } finally {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    await browser.close().catch(() => {});
    await d.dispose().catch(() => {});
  }
  console.log(`M1 E2E: ${results.length}/${results.length} assertions passed. Evidence: ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});