// M0 止血验收 E2E（红→绿→变异 的载体）
// 对应 07-FINAL-DESIGN §7（计划作用域 diff 仅前端接入 / P0）、§8.2 #8/#14、§10 M0、§11.1 #11/#21、P5。
// 断言查用户真正看到的 DOM/几何与真实网络请求，不查数据源。
// 截图输出目录可用 AD_SHOT_DIR 指定（默认 evidence/m0-after）；冻结目录只增不改。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/m0-after');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 500) });
  if (!ok) {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    throw new Error(`ASSERTION FAILED: ${name} :: ${detail}`);
  }
}

const DENYLIST =
  /\b(pending|ready|running|awaiting_review|awaiting_approval|changes_requested|merge_conflict|merged|paused|rate_limited|failed|cancelled|draft|ready_to_merge|queued|starting|stopping|completed|stopped|timed_out|working_tree|last_turn|all_plan|tool_use|app-server|allow_once|allow_session|planner-mcp|Worktree)\b|\[Planner Wakeup\]|Planner MCP|Proposed Execution Plan|Plan ID|\bSSE\b/;

async function lintVisibleText(page, label) {
  const violations = await page.evaluate((denySource) => {
    const deny = new RegExp(denySource);
    const roots = ['#center-pane', '#diff-pane', '#left-sidebar']
      .map((sel) => document.querySelector(sel))
      .filter(Boolean);
    const skipSel =
      '#system-log-dock, pre, code, .diff-file-body, .perm-cmd, .badge[data-adapter], .turn-meta, .execution-failure-raw, script, style, .system-log-dock';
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
        if (rect.width === 0 || rect.height === 0) continue; // 不可见文本不算上屏
        const m = deny.exec(text);
        if (m) out.push(`${m[0]} :: ${text.trim().slice(0, 80)}`);
      }
    }
    return out;
  }, DENYLIST.source);
  check(`DOM 白名单 lint · ${label}`, violations.length === 0, violations.join(' | '));
}

async function main() {
  const d = await startWave2Daemon({ label: 'm0-review', seedAuth: true });
  const repo = d.createGitRepo({
    label: 'm0-review',
    files: { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' },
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
    let injectDiffFailure = false;
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        // 故障注入（route.abort）必然产生资源加载错误，不属于应用 console 错误
        if (injectDiffFailure && msg.text().includes('Failed to load resource')) {
          return;
        }
        consoleErrors.push(msg.text());
      }
    });
    page.on('response', (res) => {
      const u = res.url();
      if (u.includes('/api/')) {
        apiLog.push(`${res.request().method()} ${u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')} ${res.status()}`);
      }
    });
    await page.route('**/api/plans/*/diff', (route) => {
      if (injectDiffFailure) {
        void route.abort('failed');
      } else {
        void route.continue();
      }
    });

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /导入本地项目或目录/ }).first().click();
    await page.locator('input.mono').first().fill(repo.repoDir);
    await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
    await page.waitForTimeout(1500);

    const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
    const roster = (await apiJson('GET', '/api/roster-agents')).agents;
    const planner = roster.find((a) => a.id === 'preset_main_planner');
    const codexWorker = (
      await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex' })
    ).agent;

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
              prompt: '[scenario:worktree-edit] [edit:src/a.ts] 改 a',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/a.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });

    const ch = (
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
    await apiJson('POST', `/api/channels/${ch.id}/messages`, { content: '出一份执行计划' });
    await page.getByRole('button', { name: /批准执行计划/ }).waitFor({ timeout: 30_000 });
    await page.screenshot({ path: path.join(OUT, '01-plan-card.png') });
    await page.getByRole('button', { name: /批准执行计划/ }).click();

    // 等计划到达 ready_to_merge（真实状态，不是演示数据）
    let plan = null;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans;
      plan = plans.find((p) => p.plannerChannelId === ch.id) ?? null;
      if (plan?.status === 'ready_to_merge') break;
      await page.waitForTimeout(1000);
    }
    check('计划到达 ready_to_merge（真实后端状态）', plan?.status === 'ready_to_merge', plan?.status);
    const planDiffApi = await apiJson('GET', `/api/plans/${plan.id}/diff`);
    const expectedFiles = planDiffApi.files.map((f) => `${f.path} +${f.additions} -${f.deletions}`);
    check('API 计划 diff 有数据（对照基准）', expectedFiles.length > 0, JSON.stringify(expectedFiles));

    // ── P0 核心：2 次点击内看到完整计划 diff ─────────────────────────────
    const logStart = apiLog.length;
    let clicks = 0;
    const goBtn = page.getByRole('button', { name: /前往代码变更/ });
    if ((await goBtn.count()) > 0) {
      await goBtn.first().click();
      clicks += 1;
    }
    await page.locator('#diff-pane .diff-file-block').first().waitFor({ timeout: 15_000 });
    const planDiffRequested = apiLog
      .slice(logStart)
      .some((l) => l.includes(`GET /api/plans/${plan.id}/diff`) && l.endsWith('200'));
    check('P0 · 点击后 UI 真实请求 /api/plans/:id/diff', planDiffRequested, apiLog.slice(logStart).join(' | '));
    check('P0 · 2 次点击内看到完整 diff', clicks <= 2 && (await page.locator('#diff-pane .diff-file-block').count()) === planDiffApi.files.length, `clicks=${clicks}`);

    const paneText = await page.locator('#diff-pane').innerText();
    for (const f of planDiffApi.files) {
      check(`P0 · 文件 ${f.path} 在 DOM 且计数同源`, paneText.includes(f.path) && paneText.includes(`+${f.additions}`) && paneText.includes(`-${f.deletions}`), paneText.slice(0, 200));
    }
    check('P0 · 不再显示「暂无文件变更」', !paneText.includes('暂无文件变更'), paneText.slice(0, 200));
    const scopeValue = await page.locator('#diff-pane select.wb-scope-select').inputValue();
    check('P0 · 默认作用域 = 计划总计（all_plan）', scopeValue === 'all_plan', scopeValue);
    const scopeOptions = await page.locator('#diff-pane select.wb-scope-select option').allTextContents();
    check('P0 · 作用域下拉含「计划总计」', scopeOptions.some((o) => o.includes('计划总计')), scopeOptions.join('|'));

    // hunk 头在 DOM（渲染完整性）
    const hunkHeads = await page.locator('#diff-pane .diff-hunk-bar').count();
    check('渲染完整性 · hunk 头在 DOM', hunkHeads > 0, `hunkHeads=${hunkHeads}`);

    // 合入 gate：ready_to_merge → 可合入
    const mergeBtn = page.locator('#diff-pane button', { hasText: '合入主分支' }).first();
    check('合入 gate · ready_to_merge 时合入按钮可用', await mergeBtn.isEnabled(), await mergeBtn.getAttribute('disabled'));
    // 复核 F1：切作用域不得绕过 gate（working_tree 视图无改动 → disabled + 诚实原因）
    const scopeSelect = page.locator('#diff-pane select.wb-scope-select');
    await scopeSelect.selectOption('working_tree');
    await page.waitForTimeout(800);
    const wtText = await page.locator('#diff-pane').innerText();
    const mergeBtnWt = page.locator('#diff-pane button', { hasText: '合入主分支' }).first();
    const wtDisabled = (await mergeBtnWt.count()) === 0 || (await mergeBtnWt.isDisabled());
    check('合入 gate · 切到 working_tree 不得绕过（disabled + 原因）', wtDisabled && wtText.includes('不能合入'), wtText.slice(0, 200));
    await scopeSelect.selectOption('all_plan');
    await page.locator('#diff-pane .diff-file-block').first().waitFor({ timeout: 15_000 });
    await page.screenshot({ path: path.join(OUT, '02-plan-diff-ready.png') });
    await lintVisibleText(page, '计划待验收态');

    // ── 内部文本收口 + 系统日志停靠面板 ──────────────────────────────────
    const streamText = await page.locator('#center-stream').innerText();
    check('内部文本收口 · 对话流无 Planner MCP 回执', !streamText.includes('Planner MCP'), streamText.slice(0, 300));
    check('内部文本收口 · 对话流无 [Planner Wakeup]', !streamText.includes('[Planner Wakeup]'));
    check('内部文本收口 · 对话流无计划提案回显（裸 Plan ID）', !streamText.includes('Proposed Execution Plan') && !streamText.includes('Plan ID'), streamText.slice(0, 300));

    await page.locator('#btn-toggle-system-log').click();
    const dock = page.locator('#system-log-dock');
    await dock.waitFor({ state: 'visible', timeout: 5000 });
    const dockText = await dock.innerText();
    check('系统日志 · 内部回执进入停靠面板', dockText.includes('Planner MCP phase complete'), dockText.slice(0, 300));

    // 几何：停靠面板不遮挡输入框
    const geometry = await page.evaluate(() => {
      const dockEl = document.querySelector('#system-log-dock');
      const composerEl = document.querySelector('#composer-input');
      if (!dockEl || !composerEl) return null;
      const a = dockEl.getBoundingClientRect();
      const b = composerEl.getBoundingClientRect();
      const overlap = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return { overlap, composerVisible: b.width > 0 && b.height > 0, dockBottom: a.bottom, composerTop: b.top };
    });
    check('系统日志停靠 · 不遮挡输入框（几何断言）', geometry !== null && !geometry.overlap && geometry.composerVisible, JSON.stringify(geometry));

    // 搜索过滤
    const searchBox = dock.locator('input[type="search"], input.system-log-search').first();
    await searchBox.fill('propose_plan');
    await page.waitForTimeout(200);
    const filteredText = await dock.innerText();
    check('系统日志 · 关键词搜索过滤', filteredText.includes('propose_plan') && !filteredText.includes('submit_final_delivery'), filteredText.slice(0, 300));
    await searchBox.fill('');

    // 复制全部
    await dock.locator('button', { hasText: '复制全部' }).click();
    await page.waitForTimeout(300);
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    check('系统日志 · 复制全部写入剪贴板', clipboard.includes('Planner MCP phase complete'), clipboard.slice(0, 120));
    await page.screenshot({ path: path.join(OUT, '03-system-log-dock.png') });
    await dock.locator('button[aria-label="关闭系统日志"]').click();
    await dock.waitFor({ state: 'hidden', timeout: 5000 });

    // ── 失败态：错误 + 重试 + 查看日志，禁止「暂无文件变更」 ───────────────
    injectDiffFailure = true;
    await scopeSelect.selectOption('working_tree');
    await page.waitForTimeout(400);
    await scopeSelect.selectOption('all_plan');
    await page.locator('#diff-pane .form-error').waitFor({ timeout: 10_000 });
    const errText = await page.locator('#diff-pane').innerText();
    check('失败态 · 显示错误而非「暂无文件变更」', !errText.includes('暂无文件变更'), errText.slice(0, 200));
    check('失败态 · 重试按钮存在', (await page.locator('#diff-pane .form-error button', { hasText: '重试' }).count()) > 0);
    check('失败态 · 查看日志按钮存在', (await page.locator('#diff-pane .form-error button', { hasText: '查看日志' }).count()) > 0);
    await page.screenshot({ path: path.join(OUT, '04-diff-error-state.png') });
    injectDiffFailure = false;
    await page.locator('#diff-pane .form-error button', { hasText: '重试' }).click();
    await page.locator('#diff-pane .diff-file-block').first().waitFor({ timeout: 15_000 });
    check('失败态 · 重试后恢复完整 diff', (await page.locator('#diff-pane .diff-file-block').count()) === planDiffApi.files.length);

    // ── 合入后状态刷新 + gate 变化 ──────────────────────────────────────
    await mergeBtn.click();
    let mergedPlan = null;
    const mergeDeadline = Date.now() + 30_000;
    while (Date.now() < mergeDeadline) {
      mergedPlan = (await apiJson('GET', `/api/plans/${plan.id}`)).plan;
      if (mergedPlan.status === 'merged') break;
      await page.waitForTimeout(500);
    }
    check('合入后 · 后端状态 merged', mergedPlan?.status === 'merged', mergedPlan?.status);
    await page.waitForTimeout(1200);
    const afterMergeText = await page.locator('#diff-pane').innerText();
    check('合入后 · 面板不再出现裸 merged 枚举', !/\bmerged\b/.test(afterMergeText), afterMergeText.slice(0, 300));
    const mergeBtnAfter = page.locator('#diff-pane button', { hasText: '合入主分支' }).first();
    const mergeDisabledAfter = (await mergeBtnAfter.count()) === 0 || (await mergeBtnAfter.isDisabled());
    check('合入后 · 合入按钮按 gate 关闭', mergeDisabledAfter, afterMergeText.slice(0, 200));
    check('合入后 · gate 理由上屏（不能合入：已合入 main）', afterMergeText.includes('不能合入：已合入 main'), afterMergeText.slice(0, 300));
    await page.screenshot({ path: path.join(OUT, '05-after-merge.png') });
    await lintVisibleText(page, '合入后');

    // ── 无计划线程的空态 ────────────────────────────────────────────────
    const ch2 = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '无计划线程',
        plannerAgentId: planner.id,
      })
    ).channel;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await page.getByText('无计划线程', { exact: false }).first().click();
    await page.waitForTimeout(500);
    await page.locator('#btn-toggle-workbench').click();
    await page.waitForTimeout(800);
    const allChangesRow = page.locator('#diff-pane button', { hasText: '所有更改' }).first();
    if ((await allChangesRow.count()) > 0) {
      await allChangesRow.click();
      await page.waitForTimeout(800);
    }
    const noPlanText = await page.locator('#diff-pane').innerText();
    check('无计划线程 · 显示「这个线程还没有计划」', noPlanText.includes('这个线程还没有计划'), noPlanText.slice(0, 300));
    check('无计划线程 · 不显示「暂无文件变更」式死空态', !noPlanText.includes('当前工作区暂无文件变更'));
    await page.screenshot({ path: path.join(OUT, '06-no-plan-thread.png') });
    await lintVisibleText(page, '无计划线程');

    // ── 四档视口截图 + 渲染完整性 ───────────────────────────────────────
    await page.getByText('归一化重构', { exact: false }).first().click();
    await page.waitForTimeout(600);
    const goBtn2 = page.getByRole('button', { name: /前往代码变更/ });
    if ((await goBtn2.count()) > 0) await goBtn2.first().click();
    await page.locator('#btn-toggle-workbench').click().catch(() => {});
    await page.waitForTimeout(800);
    for (const width of [900, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(600);
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      check(`四档视口 · ${width}px 无横向溢出`, overflow.scrollWidth <= overflow.innerWidth + 1, JSON.stringify(overflow));
      await page.screenshot({ path: path.join(OUT, `viewport-${width}.png`) });
    }

    check('运行期 pageerror = 0', pageErrors.length === 0, pageErrors.join(' | '));
    check('运行期 console.error = 0', consoleErrors.length === 0, consoleErrors.join(' | '));
    fs.writeFileSync(path.join(OUT, 'network-log.txt'), apiLog.join('\n'));
  } finally {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    await browser.close().catch(() => {});
    await d.dispose().catch(() => {});
  }
  console.log(`M0 E2E: ${results.length}/${results.length} assertions passed. Evidence: ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});