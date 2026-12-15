// Track 1 Polish (F1–F5) 隔离 Wave2 Daemon + Chromium 真实浏览器实测探针
// 从仓库根运行：node docs/design/evidence/review-polish-t1/probe-track1.mjs
// 输出：docs/design/evidence/review-polish-t1/probe-track1-result.json 及 6 张截图
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-polish-t1');
fs.mkdirSync(out, { recursive: true });

const { startWave2Daemon } = await import(
  pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs'))
);
const pwPath = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
const playwright = (await import(pathToFileURL(pwPath))).default;

const daemon = await startWave2Daemon({ label: 'review-polish-t1', seedAuth: true });
const browser = await playwright.chromium.launch();

const result = {
  meta: {
    timestamp: new Date().toISOString(),
    method: 'isolated-wave2-daemon + disposable-git-repo + Chromium Playwright; real drag/keyboard/DOM rects; plan-review/subtask/409 route-simulated where marked',
  },
  f1_planTotals: {},
  f2_subtaskScope: {},
  f3_toastAvoidance: {},
  f4_header1024: {},
  f5_dragLimit1024: {},
  errors: [],
};

const fail = (msg) => {
  result.errors.push(msg);
  console.error('FAIL:', msg);
};

function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
}

try {
  // 一次性隔离 Git 仓库
  const repo = daemon.createGitRepo({ name: 'review-polish-t1-repo' });
  const baseLines = [
    '// header',
    'export const NAME = "track1";',
    'export const HEAD_VAL = "base-head";',
    'export const HEAD_NOTE = "note";',
  ];
  for (let i = 5; i <= 30; i += 1) baseLines.push(`export const MID_${i} = ${i};`);
  baseLines.push('export const TAIL_VAL = "base-tail";');
  repo.writeFile('src/two-hunk.ts', `${baseLines.join('\n')}\n`);
  repo.git(['add', '.']);
  repo.git(['commit', '-m', 'baseline']);

  const modLines = [...baseLines];
  modLines[2] = 'export const HEAD_VAL = "edited-head";';
  modLines[modLines.length - 1] = 'export const TAIL_VAL = "edited-tail";';
  repo.writeFile('src/two-hunk.ts', `${modLines.join('\n')}\n`);

  const ws = (
    await daemon.api('POST', '/api/workspaces', {
      repoPath: repo.repoDir,
      name: 'boundary-polish-repo',
    })
  ).json.workspace;
  const ag = (
    await daemon.api('POST', '/api/roster-agents', {
      displayName: '执行者',
      adapterId: 'claude-code',
    })
  ).json.agent;
  const chWork = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '轨道一边界实测会话',
      plannerAgentId: ag.id,
    })
  ).json.channel;
  const chPlan = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '计划口径与子任务作用域',
      plannerAgentId: ag.id,
    })
  ).json.channel;

  // =========================================================================
  // Part A: F3 (409 toast clear of alert) + F1 (plan review totals) + F2 (subtask scope)
  // =========================================================================
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => fail(`partA pageerror: ${e.message}`));

    const planId = 'plan_t1_probe';
    const decisionsMap = {};
    const planObj = {
      id: planId,
      workspaceId: ws.id,
      plannerChannelId: chPlan.id,
      title: 'Track1 审阅口径',
      status: 'ready_to_merge',
      targetBranch: 'main',
      integrationBranch: 'integration/t1',
      integrationWorktreePath: repo.repoDir,
      dirtySnapshotCommit: null,
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:01:00.000Z',
    };
    const planUnified = [
      'diff --git a/src/gate.ts b/src/gate.ts',
      '--- a/src/gate.ts',
      '+++ b/src/gate.ts',
      '@@ -1,3 +1,5 @@',
      ' export function gate() {',
      '-  return false;',
      '+  return true;',
      '+  // line2',
      '+  // line3',
      ' }',
      '@@ -20,2 +22,2 @@',
      '-  const x = 1;',
      '+  const x = 2;',
    ].join('\n');
    const reviewPayload = () => ({
      planId,
      decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({
        hunkKey,
        decision,
        updatedAt: '2026-12-15T01:02:00.000Z',
      })),
      bulkAccepted: false,
      mergeReadiness: {
        mainAhead: 0,
        conflictFiles: [],
        conflictCheckSupported: true,
        checkedAt: '2026-12-15T01:02:00.000Z',
      },
    });

    await page.route(`**/api/workspaces/${ws.id}/diff/revert`, async (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: '版本冲突',
          code: 'REVERT_CONFLICT',
          message: '文件已被其他回合修改，请刷新后重试',
        }),
      }),
    );
    await page.route(`**/api/workspaces/${ws.id}/plans`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ plans: [planObj] }),
      }),
    );
    await page.route(`**/api/plans/${planId}`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          plan: planObj,
          subtasks: [
            {
              id: 'sub_t1_ok',
              planId,
              seq: 1,
              title: '子任务模块A',
              description: '',
              roleCode: 'FE',
              status: 'completed',
              dependsOn: [],
              verifyStatus: 'passed',
              assignedAgentId: ag.id,
              createdAt: '2026-12-15T01:00:00.000Z',
              updatedAt: '2026-12-15T01:01:00.000Z',
            },
            {
              id: 'sub_t1_err',
              planId,
              seq: 2,
              title: '子任务异常用例',
              description: '',
              roleCode: 'FE',
              status: 'failed',
              dependsOn: [],
              verifyStatus: 'failed',
              assignedAgentId: ag.id,
              createdAt: '2026-12-15T01:00:00.000Z',
              updatedAt: '2026-12-15T01:01:00.000Z',
            },
          ],
          runs: [],
        }),
      }),
    );
    await page.route(`**/api/plans/${planId}/diff**`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          planId,
          subtaskId: null,
          baseRef: 'HEAD',
          headRef: 'integration/t1',
          dirtySnapshotCommit: null,
          files: [
            {
              path: 'src/gate.ts',
              status: 'modified',
              additions: 4,
              deletions: 2,
              previousPath: null,
            },
          ],
          unifiedDiff: planUnified,
          truncated: false,
        }),
      }),
    );
    await page.route(`**/api/subtasks/sub_t1_ok/diff**`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          planId,
          subtaskId: 'sub_t1_ok',
          baseRef: 'HEAD',
          headRef: 'subtask/t1',
          dirtySnapshotCommit: null,
          files: [
            { path: 'src/sub.ts', status: 'modified', additions: 2, deletions: 0, previousPath: null },
          ],
          unifiedDiff: [
            'diff --git a/src/sub.ts b/src/sub.ts',
            '--- a/src/sub.ts',
            '+++ b/src/sub.ts',
            '@@ -1,1 +1,3 @@',
            ' const a = 1;',
            '+const b = 2;',
            '+const c = 3;',
          ].join('\n'),
          truncated: false,
        }),
      }),
    );
    await page.route(`**/api/subtasks/sub_t1_err/diff**`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ invalid: true }),
      }),
    );
    await page.route(`**/api/plans/${planId}/review`, async (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(reviewPayload()),
      }),
    );
    await page.route(`**/api/plans/${planId}/hunks/*/decision`, async (route) => {
      const req = route.request();
      const body = JSON.parse(req.postData() || '{}');
      const rawKey = Buffer.from(
        decodeURIComponent(req.url().split('/hunks/')[1].split('/decision')[0]),
        'base64url',
      ).toString('utf8');
      if (body.decision === null) delete decisionsMap[rawKey];
      else decisionsMap[rawKey] = body.decision;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          planId,
          hunkKey: rawKey,
          decision: body.decision,
          decisions: reviewPayload().decisions,
        }),
      });
    });

    await page.addInitScript(() => {
      localStorage.setItem('color-scheme', 'dark');
      localStorage.removeItem('ad_workbench_explorer_open');
    });
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
      waitUntil: 'networkidle',
    });

    // F3: 409 conflict toast vs persistent .form-error alert
    await page.locator('button.thread-item', { hasText: '轨道一边界实测会话' }).first().click();
    await page.waitForSelector('#btn-toggle-diff');
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-file-block .diff-hunk-block button[data-act="revert-hunk"]', {
      timeout: 15000,
    });
    await page.locator('.diff-file-block .diff-hunk-block button[data-act="revert-hunk"]').first().click();
    await page.waitForSelector('#diff-pane .form-error[role="alert"]', { timeout: 10000 });
    await page.waitForSelector('.toast-stack .toast-card', { timeout: 10000 });
    await page.waitForTimeout(250);

    const f3 = await page.evaluate(() => {
      const r = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return {
          left: Math.round(b.left),
          right: Math.round(b.right),
          top: Math.round(b.top),
          bottom: Math.round(b.bottom),
        };
      };
      const alertRect = r(document.querySelector('#diff-pane .form-error[role="alert"]'));
      const barRect = r(document.querySelector('#diff-pane .wb-review-bar'));
      const toastRects = [...document.querySelectorAll('.toast-stack .toast-card')].map(r);
      const toastStackStyle = getComputedStyle(document.querySelector('.toast-stack'));
      return {
        alertRect,
        barRect,
        toastRects,
        toastBottom: toastStackStyle.bottom,
        toastTop: toastStackStyle.top,
      };
    });
    const alertOverlap = f3.toastRects.some((t) => rectsOverlap(t, f3.alertRect));
    const barOverlap = f3.toastRects.some((t) => rectsOverlap(t, f3.barRect));
    result.f3_toastAvoidance = { ...f3, alertOverlap, barOverlap };
    if (!f3.alertRect || f3.toastRects.length === 0) fail('F3: missing alert or toast rect');
    if (alertOverlap) fail(`F3: toast overlaps 409 alert (${JSON.stringify(f3)})`);
    if (barOverlap) fail(`F3: toast overlaps review bar (${JSON.stringify(f3)})`);
    await page.screenshot({ path: path.join(out, '01-f3-409-toast-clear-dark.png') });

    // F1 + F2: Plan review tab & toolbar sync after rejecting hunk + subtask scope & explorer overview
    await page.locator('button.thread-item', { hasText: '计划口径与子任务作用域' }).first().click();
    await page.waitForTimeout(500);
    if ((await page.locator('#diff-pane.is-collapsed').count()) > 0) {
      await page.locator('#btn-toggle-diff').click();
    }
    await page.waitForSelector('#diff-pane .review-hunk', { timeout: 15000 });
    const f1Before = await page.evaluate(() => ({
      tabLabel: document.querySelector('#diff-pane .wb-tab-btn')?.textContent?.trim(),
      tabTitle: document.querySelector('#diff-pane .wb-tab-btn')?.getAttribute('title'),
      totalsText: document.querySelector('#review-totals')?.textContent?.trim(),
      totalsBasis: document.querySelector('#review-totals')?.getAttribute('data-totals-basis'),
    }));

    // Reject the second hunk (+1 -1) -> expected effective totals +3 -1
    const secondRejectBtn = page
      .locator('#diff-pane .review-hunk')
      .nth(1)
      .locator('button', { hasText: '拒绝' })
      .first();
    await secondRejectBtn.click();
    await page.waitForTimeout(500);

    const f1After = await page.evaluate(() => {
      const r = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return {
          left: Math.round(b.left),
          right: Math.round(b.right),
          top: Math.round(b.top),
          bottom: Math.round(b.bottom),
        };
      };
      return {
        tabLabel: document.querySelector('#diff-pane .wb-tab-btn')?.textContent?.trim(),
        tabTitle: document.querySelector('#diff-pane .wb-tab-btn')?.getAttribute('title'),
        totalsText: document.querySelector('#review-totals')?.textContent?.trim(),
        totalsBasis: document.querySelector('#review-totals')?.getAttribute('data-totals-basis'),
        totalsTitle: document.querySelector('#review-totals')?.getAttribute('title'),
        reviewFootRect: r(document.querySelector('#diff-pane .wb-plan-review-foot')),
        toastRects: [...document.querySelectorAll('.toast-stack .toast-card')].map(r),
      };
    });
    const footOverlap = f1After.toastRects.some((t) => rectsOverlap(t, f1After.reviewFootRect));
    result.f1_planTotals = { before: f1Before, after: f1After, footOverlap };
    if (footOverlap) {
      fail(`F3(footer): toast overlaps .wb-plan-review-foot (${JSON.stringify(f1After)})`);
    }
    if (f1After.tabLabel !== '计划变更 (+3 -1)') {
      fail(`F1: expected tabLabel '计划变更 (+3 -1)', got '${f1After.tabLabel}'`);
    }
    if (!f1After.tabTitle?.includes('已排除 1 处拒绝') || !f1After.tabTitle?.includes('+4 -2')) {
      fail(`F1: tabTitle missing exclusion/raw info: ${f1After.tabTitle}`);
    }
    if (f1After.totalsBasis !== 'review-excluding-rejected') {
      fail(`F1: expected totalsBasis review-excluding-rejected, got ${f1After.totalsBasis}`);
    }
    await page.screenshot({ path: path.join(out, '02-f1-plan-totals-sync-dark.png') });

    // Open file explorer and switch to subtask scope (valid subtask, then error subtask)
    await page.locator('#btn-wb-toggle-explorer').click();
    await page.waitForSelector('.fe-overview-row', { timeout: 10000 });
    await page.locator('select.wb-subtask-select').selectOption('sub_t1_ok');
    await page.waitForSelector('.diff-file-block[data-diff-path="src/sub.ts"]', { timeout: 10000 });
    const f2Ok = await page.evaluate(() => ({
      tabLabel: document.querySelector('#diff-pane .wb-tab-btn')?.textContent?.trim(),
      tabTitle: document.querySelector('#diff-pane .wb-tab-btn')?.getAttribute('title'),
      explorerOverview: document.querySelector('.fe-overview-row')?.textContent?.trim(),
    }));
    await page.locator('select.wb-subtask-select').selectOption('sub_t1_err');
    await page.waitForSelector('#diff-pane .form-error[role="alert"]', { timeout: 10000 });
    const f2Err = await page.evaluate(() => ({
      tabLabel: document.querySelector('#diff-pane .wb-tab-btn')?.textContent?.trim(),
      tabTitle: document.querySelector('#diff-pane .wb-tab-btn')?.getAttribute('title'),
      explorerOverview: document.querySelector('.fe-overview-row')?.textContent?.trim(),
    }));
    result.f2_subtaskScope = { ok: f2Ok, error: f2Err };
    if (f2Ok.tabLabel !== '子任务变更 (+2 -0)') {
      fail(`F2(ok): expected '子任务变更 (+2 -0)', got '${f2Ok.tabLabel}'`);
    }
    if (!f2Ok.explorerOverview?.includes('子任务变更')) {
      fail(`F2(ok): explorer overview must include 子任务变更, got '${f2Ok.explorerOverview}'`);
    }
    if (!f2Err.tabLabel?.includes('子任务变更 (加载异常)') || f2Err.tabLabel?.includes('(+0 -0)')) {
      fail(`F2(err): expected '子任务变更 (加载异常)', got '${f2Err.tabLabel}'`);
    }
    await page.screenshot({ path: path.join(out, '03-f2-subtask-scope-dark.png') });

    await context.close();
  }

  // =========================================================================
  // Part B: F4 (1024px header spacing & truncation) + F5 (1024px manual drag & resize clamp)
  // =========================================================================
  for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => fail(`partB(${theme}) pageerror: ${e.message}`));

    await page.addInitScript((t) => {
      localStorage.setItem('color-scheme', t);
      localStorage.removeItem('ad_workbench_explorer_open');
    }, theme);
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
      waitUntil: 'networkidle',
    });
    await page.locator('button.thread-item', { hasText: '轨道一边界实测会话' }).first().click();
    await page.waitForSelector('#btn-toggle-diff');
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-file-block .diff-code-table .diff-line', { timeout: 15000 });
    await page.waitForTimeout(350);

    // F4 measurements at 1024x768
    const f4 = await page.evaluate(() => {
      const crumb = document.querySelector('#topbar-breadcrumb');
      const repoEl = document.querySelector('.center-header-repo');
      const h1 = document.querySelector('#center-header h1');
      const diffBtn = document.querySelector('#btn-toggle-diff');
      const r = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return {
          left: Math.round(b.left),
          right: Math.round(b.right),
          width: Math.round(b.width),
        };
      };
      const crumbRect = r(crumb);
      const repoRect = r(repoEl);
      const h1Rect = r(h1);
      const diffBtnRect = r(diffBtn);
      return {
        crumbRect,
        repoRect,
        repoTitle: repoEl?.getAttribute('title'),
        h1Rect,
        h1Title: h1?.getAttribute('title'),
        diffBtnRect,
        gapCrumbToDiffBtn:
          crumbRect && diffBtnRect ? Math.round(diffBtnRect.left - crumbRect.right) : null,
        gapH1ToDiffBtn:
          h1Rect && diffBtnRect ? Math.round(diffBtnRect.left - h1Rect.right) : null,
      };
    });
    result.f4_header1024[theme] = f4;
    if (!f4.repoTitle || !f4.repoTitle.includes('boundary-polish-repo')) {
      fail(`F4(${theme}): .center-header-repo missing full title tooltip`);
    }
    if ((f4.h1Rect?.width ?? 0) < 40) {
      fail(`F4(${theme}): h1 width too narrow at 1024px (${f4.h1Rect?.width}px)`);
    }
    if ((f4.gapCrumbToDiffBtn ?? 0) < 12) {
      fail(`F4(${theme}): gap between breadcrumb and diff stat pill < 12px (${f4.gapCrumbToDiffBtn}px)`);
    }
    await page.screenshot({ path: path.join(out, `04-f4-header-1024-${theme}.png`) });

    // F5: Real pointer drag on #pane-resizer all the way to clientX=80 (requesting 944px) at 1024x768
    const resizerBox = await page.locator('#pane-resizer').boundingBox();
    if (!resizerBox) {
      fail(`F5(${theme}): #pane-resizer boundingBox missing at 1024px`);
    } else {
      const startX = resizerBox.x + resizerBox.width / 2;
      const startY = resizerBox.y + resizerBox.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(80, startY, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(300);
    }

    const measurePane = () =>
      page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const pane = document.querySelector('#diff-pane');
        const center = document.querySelector('#center-pane');
        const resizer = document.querySelector('#pane-resizer');
        const pr = pane.getBoundingClientRect();
        const cr = center.getBoundingClientRect();
        const rect = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width) };
        };
        const close = document.querySelector('#btn-wb-close');
        const max = document.querySelector('#btn-wb-maximize');
        const revert = [...document.querySelectorAll('.diff-file-block button')].find((b) =>
          b.textContent?.includes('还原此块'),
        );
        return {
          viewport: vw,
          paneWidth: Math.round(pr.width),
          paneInlineWidth: pane.style.width,
          paneRight: Math.round(pr.right),
          paneOverflowPx: Math.max(0, Math.round(pr.right - vw)),
          rootScrollOverflow: Math.max(0, document.documentElement.scrollWidth - vw),
          centerWidth: Math.round(cr.width),
          ariaValuemax: resizer?.getAttribute('aria-valuemax'),
          ariaValuenow: resizer?.getAttribute('aria-valuenow'),
          closeRect: rect(close),
          maxRect: rect(max),
          revertHunkRect: rect(revert),
        };
      });

    const afterDrag1024 = await measurePane();
    await page.screenshot({ path: path.join(out, `05-f5-drag-limit-1024-${theme}.png`) });

    // Also test keyboard End at 1024px
    await page.locator('#pane-resizer').focus();
    await page.keyboard.press('End');
    await page.waitForTimeout(250);
    const afterEnd1024 = await measurePane();

    // Also test dragging to 680px at 1440px then shrinking viewport to 1024px
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    await page.locator('#pane-resizer').focus();
    await page.keyboard.press('End');
    await page.waitForTimeout(250);
    const at1440Max = await measurePane();

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForTimeout(350);
    const afterShrinkTo1024 = await measurePane();

    // Verify interactive reachability on clamped 1024px pane: maximize -> Esc -> close
    await page.locator('#btn-wb-maximize').click();
    await page.waitForTimeout(200);
    const maximizedCount = await page.locator('#diff-pane.is-maximized').count();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    const afterEscCount = await page.locator('#diff-pane.is-maximized').count();
    await page.locator('#btn-wb-close').click();
    await page.waitForTimeout(200);
    const collapsedCount = await page.locator('#diff-pane.is-collapsed').count();

    result.f5_dragLimit1024[theme] = {
      afterDrag1024,
      afterEnd1024,
      at1440Max,
      afterShrinkTo1024,
      interactions: { maximizedCount, afterEscCount, collapsedCount },
    };

    for (const [label, m] of [
      ['afterDrag1024', afterDrag1024],
      ['afterEnd1024', afterEnd1024],
      ['afterShrinkTo1024', afterShrinkTo1024],
    ]) {
      if (m.paneOverflowPx !== 0) fail(`F5(${theme}/${label}): paneOverflowPx=${m.paneOverflowPx}`);
      if (m.rootScrollOverflow !== 0) fail(`F5(${theme}/${label}): rootScrollOverflow=${m.rootScrollOverflow}`);
      if (m.paneWidth > 447) fail(`F5(${theme}/${label}): paneWidth=${m.paneWidth} > 447`);
      for (const [ctrl, rect] of [
        ['close', m.closeRect],
        ['maximize', m.maxRect],
        ['revertHunk', m.revertHunkRect],
      ]) {
        if (!rect || rect.left < 0 || rect.right > m.viewport) {
          fail(`F5(${theme}/${label}): ${ctrl} outside viewport (${JSON.stringify(rect)})`);
        }
      }
    }
    if (at1440Max.paneWidth !== 680) {
      fail(`F5(${theme}/at1440Max): expected 680px at 1440px, got ${at1440Max.paneWidth}px`);
    }
    if (maximizedCount !== 1 || afterEscCount !== 0 || collapsedCount !== 1) {
      fail(`F5(${theme}): maximize/Esc/close interaction failed`);
    }

    await context.close();
  }

  fs.writeFileSync(
    path.join(out, 'probe-track1-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length > 0) {
    process.exitCode = 1;
  } else {
    console.log('ALL TRACK 1 POLISH CHROMIUM PROBES PASSED');
  }
} finally {
  await browser.close();
  await daemon.dispose();
}
