// Track 2 Design Decisions (F6–F7) 隔离 Wave2 Daemon + Chromium 真实浏览器实测探针
// 从仓库根运行：node docs/design/evidence/review-design-t2/probe-track2.mjs
// 输出：docs/design/evidence/review-design-t2/probe-track2-result.json 及 5 张截图
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-design-t2');
fs.mkdirSync(out, { recursive: true });

const { startWave2Daemon } = await import(
  pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs'))
);
const pwPath = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
const playwright = (await import(pathToFileURL(pwPath))).default;

const daemon = await startWave2Daemon({ label: 'track2-design', seedAuth: true });
const browser = await playwright.chromium.launch();

const result = {
  meta: {
    timestamp: new Date().toISOString(),
    method:
      'isolated-wave2-daemon + disposable-git-repo + Chromium Playwright; F7 real git diff + computed styles/contrast; F6 live WS turn_started/text_delta + route-simulated pending permission & abort',
  },
  f6_stopHierarchy: {},
  f7_diffSurfaceHierarchy: {},
  errors: [],
};

const fail = (msg) => {
  result.errors.push(msg);
  console.error('FAIL:', msg);
};

function parseCssRgb(str) {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(
    String(str ?? ''),
  );
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

function blendRgb(fg, bg) {
  return {
    r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
    g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
    b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
    a: 1,
  };
}

function relLum(c) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

function contrastRatio(fgStr, bgStr) {
  const fg = parseCssRgb(fgStr);
  const bg = parseCssRgb(bgStr);
  if (!fg || !bg) return null;
  const effFg = blendRgb(fg, bg);
  const l1 = relLum(effFg);
  const l2 = relLum(bg);
  return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(4));
}

try {
  // 1) 一次性隔离 Git 仓库，构造真实 2-hunk 修改
  const repo = daemon.createGitRepo({ name: 'track2-design-repo' });
  const baseLines = [
    '// Surface hierarchy verification fixture',
    'export interface DiffSurfacePalette {',
    '  readonly fileHeaderBg: string;',
    '  readonly hunkBarBg: string;',
    '  readonly codeCanvasBg: string;',
    '}',
  ];
  for (let i = 7; i <= 26; i += 1) {
    baseLines.push(`export const STEP_${i} = ${i};`);
  }
  baseLines.push('export const LIGHT_MODE_DEFAULT = "legacy-2pct";');
  repo.writeFile('src/surface-hierarchy.ts', `${baseLines.join('\n')}\n`);
  repo.git(['add', '.']);
  repo.git(['commit', '-m', 'baseline']);

  const modLines = [...baseLines];
  modLines[2] = '  readonly fileHeaderBg: "#ECEEF2";';
  modLines[3] = '  readonly hunkBarBg: "#F3F4F6";';
  modLines[modLines.length - 1] = 'export const LIGHT_MODE_DEFAULT = "three-tier-light";';
  repo.writeFile('src/surface-hierarchy.ts', `${modLines.join('\n')}\n`);

  const ws = (
    await daemon.api('POST', '/api/workspaces', {
      repoPath: repo.repoDir,
      name: 'track2-design-repo',
    })
  ).json.workspace;
  const ag = (
    await daemon.api('POST', '/api/roster-agents', {
      displayName: '执行者',
      adapterId: 'claude-code',
    })
  ).json.agent;
  const ch = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '轨道二设计取舍实测',
      plannerAgentId: ag.id,
    })
  ).json.channel;

  // =========================================================================
  // Part A: F6 — Execution Screen Permission Primary CTA vs Secondary Stop CTA (Dark & Light)
  // =========================================================================
  for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => fail(`F6-${theme} pageerror: ${e.message}`));

    let abortRequested = 0;
    let activeRunInjected = false;
    const permRecord = {
      requestId: `perm_t2_${theme}`,
      runId: 'run_t2_live',
      sessionId: 'sess_t2_live',
      workspaceId: ws.id,
      channelId: ch.id,
      agentId: ag.id,
      toolName: 'bash',
      category: 'bash',
      description: '运行 Web 包类型检查与构建验证',
      command: 'pnpm --filter @agent-delegate/web run typecheck',
      status: 'pending',
      decision: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };

    await page.route('**/api/permissions**', async (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ requests: [permRecord] }),
        });
      }
      return route.continue();
    });

    await page.route(`**/api/channels/${ch.id}/abort`, async (route) => {
      abortRequested += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          channelId: ch.id,
          abortedRunIds: ['run_t2_live'],
          clearedQueueCount: 0,
          status: 'aborted',
        }),
      });
    });

    let injectRunningFrames = null;
    await page.routeWebSocket('**/ws**', (wsRoute) => {
      const server = wsRoute.connectToServer();
      wsRoute.onMessage((msg) => server.send(msg));
      server.onMessage((msg) => {
        wsRoute.send(msg);
      });
      injectRunningFrames = () => {
        if (activeRunInjected) return;
        activeRunInjected = true;
        const now = new Date().toISOString();
        wsRoute.send(
          JSON.stringify({
            type: 'event',
            event: {
              seq_id: 90001,
              event_type: 'agent.turn_started',
              workspace_id: ws.id,
              channel_id: ch.id,
              run_id: 'run_t2_live',
              created_at: now,
              payload: {
                runId: 'run_t2_live',
                sessionId: 'sess_t2_live',
                agentId: ag.id,
                adapterId: 'claude-code',
                channelId: ch.id,
              },
            },
          }),
        );
        wsRoute.send(
          JSON.stringify({
            type: 'event',
            event: {
              seq_id: 90002,
              event_type: 'agent.text_delta',
              workspace_id: ws.id,
              channel_id: ch.id,
              run_id: 'run_t2_live',
              created_at: now,
              payload: {
                runId: 'run_t2_live',
                sessionId: 'sess_t2_live',
                agentId: ag.id,
                delta: '正在执行构建检查，需要确认运行 typecheck 命令后继续。',
              },
            },
          }),
        );
      };
    });

    await page.addInitScript((t) => {
      window.localStorage.setItem('color-scheme', t);
      window.localStorage.removeItem('ad_workbench_explorer_open');
    }, theme);

    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
      waitUntil: 'networkidle',
    });
    await page.locator('button.thread-item', { hasText: '轨道二设计取舍实测' }).first().click();
    await page.waitForSelector('#composer-input', { timeout: 15000 });
    await page.waitForTimeout(300);

    // Measure idle 发送 button rect & class before run starts
    const idleSendMetrics = await page.evaluate(() => {
      const btn = document.querySelector('#composer-mount .composer-primary-cta');
      if (!btn) return null;
      const cs = getComputedStyle(btn);
      const r = btn.getBoundingClientRect();
      return {
        text: btn.textContent?.trim(),
        classes: Array.from(btn.classList),
        width: Math.round(r.width),
        height: Math.round(r.height),
        bg: cs.backgroundColor,
        color: cs.color,
        borderColor: cs.borderColor,
      };
    });

    // Inject active run stream over WS
    if (injectRunningFrames) {
      injectRunningFrames();
    }
    await page.waitForFunction(
      () => {
        const stop = document.querySelector('#composer-mount .composer-stop-cta');
        const allow = Array.from(document.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === '仅允许本次',
        );
        return Boolean(stop && allow);
      },
      { timeout: 10000 },
    );
    await page.waitForTimeout(250);

    const runningMetrics = await page.evaluate(() => {
      const allButtons = Array.from(document.querySelectorAll('button'));
      const stopBtn = document.querySelector('#composer-mount .composer-stop-cta');
      const allowBtn = allButtons.find((b) => b.textContent?.trim() === '仅允许本次');
      const shell = document.querySelector('#composer-mount .ui-composer-shell');
      const primaryButtons = allButtons
        .filter((b) => {
          const r = b.getBoundingClientRect();
          return (
            r.width > 0 &&
            r.height > 0 &&
            (b.classList.contains('ui-btn--primary') || b.classList.contains('btn-primary'))
          );
        })
        .map((b) => b.textContent?.trim());

      const inspect = (el) => {
        if (!el) return null;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent?.trim(),
          classes: Array.from(el.classList),
          width: Math.round(r.width),
          height: Math.round(r.height),
          bg: cs.backgroundColor,
          color: cs.color,
          borderColor: cs.borderColor,
          borderWidth: cs.borderTopWidth,
        };
      };

      return {
        theme: document.documentElement.getAttribute('data-theme'),
        shellBg: shell ? getComputedStyle(shell).backgroundColor : null,
        stop: inspect(stopBtn),
        allowOnce: inspect(allowBtn),
        visiblePrimaryButtons: primaryButtons,
      };
    });

    const shotName =
      theme === 'dark' ? '01-f6-approval-and-stop-dark.png' : '02-f6-approval-and-stop-light.png';
    await page.screenshot({ path: path.join(out, shotName) });

    // Click Stop and confirm B-05 modal if queue state is unknown, verifying /abort fires
    await page.click('#composer-mount .composer-stop-cta');
    await page.waitForTimeout(200);
    let stopConfirmModalOpened = false;
    const confirmBtn = page.locator('.modal-dialog button.ui-btn--danger').first();
    if (await confirmBtn.isVisible().catch(() => false)) {
      stopConfirmModalOpened = true;
      await confirmBtn.click();
      await page.waitForTimeout(300);
    }

    const stopContrast = contrastRatio(runningMetrics.stop?.color, runningMetrics.stop?.bg);
    const allowContrast = contrastRatio(runningMetrics.allowOnce?.color, runningMetrics.allowOnce?.bg);

    result.f6_stopHierarchy[theme] = {
      screenshot: shotName,
      idleSend: idleSendMetrics,
      running: runningMetrics,
      stopTextContrast: stopContrast,
      allowTextContrast: allowContrast,
      zeroClsWidthMatch:
        idleSendMetrics?.width === runningMetrics.stop?.width &&
        idleSendMetrics?.height === runningMetrics.stop?.height,
      stopConfirmModalOpened,
      abortRequested,
    };

    if (
      !runningMetrics.stop?.classes.includes('ui-btn--secondary') ||
      runningMetrics.stop?.classes.includes('ui-btn--primary')
    ) {
      fail(`F6-${theme}: Stop CTA must be secondary outlined, got ${JSON.stringify(runningMetrics.stop?.classes)}`);
    }
    if (
      runningMetrics.visiblePrimaryButtons.length !== 1 ||
      runningMetrics.visiblePrimaryButtons[0] !== '仅允许本次'
    ) {
      fail(
        `F6-${theme}: Expected sole visible primary CTA ["仅允许本次"], got ${JSON.stringify(runningMetrics.visiblePrimaryButtons)}`,
      );
    }
    const expectedStopBg = theme === 'dark' ? 'rgb(11, 12, 14)' : 'rgb(250, 250, 251)';
    const expectedStopBorder =
      theme === 'dark' ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)';
    if (runningMetrics.stop?.bg !== expectedStopBg) {
      fail(
        `F6-${theme}: Stop CTA expected --bg-canvas (${expectedStopBg}), got ${runningMetrics.stop?.bg}`,
      );
    }
    if (runningMetrics.stop?.borderColor !== expectedStopBorder) {
      fail(
        `F6-${theme}: Stop CTA expected --border-subtle-emphasis (${expectedStopBorder}), got ${runningMetrics.stop?.borderColor}`,
      );
    }
    if (runningMetrics.stop?.bg === runningMetrics.allowOnce?.bg) {
      fail(`F6-${theme}: Stop CTA background must not match solid primary approval CTA`);
    }
    if (!result.f6_stopHierarchy[theme].zeroClsWidthMatch) {
      fail(`F6-${theme}: Idle 发送 (${idleSendMetrics?.width}x${idleSendMetrics?.height}) vs 停止 (${runningMetrics.stop?.width}x${runningMetrics.stop?.height}) size mismatch`);
    }
    if (stopContrast === null || stopContrast < 4.5) {
      fail(`F6-${theme}: Stop CTA text contrast ${stopContrast} < 4.5`);
    }
    if (abortRequested !== 1) {
      fail(`F6-${theme}: Clicking secondary Stop CTA expected 1 /abort request, got ${abortRequested}`);
    }

    await context.close();
  }

  // =========================================================================
  // Part B: F7 — Diff 3-Tier Surface Hierarchy (Light 1440, Light 1024, Dark 1440 control)
  // =========================================================================
  const diffCases = [
    { key: 'light1440', theme: 'light', width: 1440, height: 900, shot: '03-f7-diff-hierarchy-light-1440.png' },
    { key: 'light1024', theme: 'light', width: 1024, height: 768, shot: '04-f7-diff-hierarchy-light-1024.png' },
    { key: 'dark1440', theme: 'dark', width: 1440, height: 900, shot: '05-f7-diff-hierarchy-dark-1440.png' },
  ];

  for (const tc of diffCases) {
    const context = await browser.newContext({ viewport: { width: tc.width, height: tc.height } });
    const page = await context.newPage();
    page.on('pageerror', (e) => fail(`F7-${tc.key} pageerror: ${e.message}`));

    await page.addInitScript((t) => {
      window.localStorage.setItem('color-scheme', t);
      window.localStorage.removeItem('ad_workbench_explorer_open');
    }, tc.theme);

    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
      waitUntil: 'networkidle',
    });
    await page.locator('button.thread-item', { hasText: '轨道二设计取舍实测' }).first().click();
    await page.waitForSelector('#btn-toggle-diff', { timeout: 15000 });

    // Open RightWorkbench Diff pane if not already open
    const diffAlreadyOpen = await page.locator('#diff-pane').isVisible().catch(() => false);
    if (!diffAlreadyOpen) {
      await page.click('#btn-toggle-diff');
    }
    await page.waitForSelector('.diff-file-head', { timeout: 15000 });
    await page.waitForSelector('.diff-hunk-bar', { timeout: 15000 });
    await page.waitForTimeout(300);

    const metrics = await page.evaluate(() => {
      const rootCs = getComputedStyle(document.documentElement);
      const sidebar = document.querySelector('.left-sidebar');
      const fileBlock = document.querySelector('.diff-file-block');
      const fileHead = document.querySelector('.diff-file-head');
      const hunkBar = document.querySelector('.diff-hunk-bar');
      const fileBase = document.querySelector('.diff-file-head .file-basename');
      const fileDir = document.querySelector('.diff-file-head .file-dirname');
      const statAdd = document.querySelector('.diff-file-head .diff-stat-add');
      const statDel = document.querySelector('.diff-file-head .diff-stat-del');
      const closeBtn = document.querySelector('#btn-wb-close');
      const maxBtn = document.querySelector('#btn-wb-maximize');
      const revertHunkBtn = Array.from(document.querySelectorAll('.diff-hunk-bar button')).find(
        (b) => b.textContent?.includes('还原'),
      );

      const inViewport = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth + 1;
      };

      return {
        theme: document.documentElement.getAttribute('data-theme'),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        rootScrollOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        tokens: {
          bgCanvas: rootCs.getPropertyValue('--bg-canvas').trim(),
          bgSidebar: rootCs.getPropertyValue('--bg-sidebar').trim(),
          bgSurface: rootCs.getPropertyValue('--bg-surface').trim(),
          diffFileHeadBg: rootCs.getPropertyValue('--diff-file-head-bg').trim(),
          diffHunkBarBg: rootCs.getPropertyValue('--diff-hunk-bar-bg').trim(),
        },
        surfaces: {
          sidebarBg: sidebar ? getComputedStyle(sidebar).backgroundColor : null,
          fileBlockBg: fileBlock ? getComputedStyle(fileBlock).backgroundColor : null,
          fileHeadBg: fileHead ? getComputedStyle(fileHead).backgroundColor : null,
          hunkBarBg: hunkBar ? getComputedStyle(hunkBar).backgroundColor : null,
        },
        textColors: {
          fileBaseColor: fileBase ? getComputedStyle(fileBase).color : null,
          fileDirColor: fileDir ? getComputedStyle(fileDir).color : null,
          statAddColor: statAdd ? getComputedStyle(statAdd).color : null,
          statDelColor: statDel ? getComputedStyle(statDel).color : null,
          hunkBarColor: hunkBar ? getComputedStyle(hunkBar).color : null,
        },
        controlsInViewport: {
          close: inViewport(closeBtn),
          maximize: inViewport(maxBtn),
          revertHunk: inViewport(revertHunkBtn),
        },
      };
    });

    await page.screenshot({ path: path.join(out, tc.shot) });

    const headRgb = parseCssRgb(metrics.surfaces.fileHeadBg);
    const hunkRgb = parseCssRgb(metrics.surfaces.hunkBarBg);
    const blockRgb = parseCssRgb(metrics.surfaces.fileBlockBg);
    const lumHead = headRgb ? Number(relLum(headRgb).toFixed(4)) : null;
    const lumHunk = hunkRgb ? Number(relLum(hunkRgb).toFixed(4)) : null;
    const lumBlock = blockRgb ? Number(relLum(blockRgb).toFixed(4)) : null;

    const contrasts = {
      fileBaseOnHead: contrastRatio(metrics.textColors.fileBaseColor, metrics.surfaces.fileHeadBg),
      fileDirOnHead: contrastRatio(metrics.textColors.fileDirColor, metrics.surfaces.fileHeadBg),
      statAddOnHead: contrastRatio(metrics.textColors.statAddColor, metrics.surfaces.fileHeadBg),
      statDelOnHead: contrastRatio(metrics.textColors.statDelColor, metrics.surfaces.fileHeadBg),
      hunkTextOnHunkBar: contrastRatio(metrics.textColors.hunkBarColor, metrics.surfaces.hunkBarBg),
    };

    result.f7_diffSurfaceHierarchy[tc.key] = {
      screenshot: tc.shot,
      ...metrics,
      luminance: {
        fileHead: lumHead,
        hunkBar: lumHunk,
        codeCanvas: lumBlock,
        deltaHeadToCanvas:
          lumHead !== null && lumBlock !== null ? Number((lumBlock - lumHead).toFixed(4)) : null,
        deltaHunkToCanvas:
          lumHunk !== null && lumBlock !== null ? Number((lumBlock - lumHunk).toFixed(4)) : null,
      },
      contrasts,
    };

    if (metrics.rootScrollOverflow > 0) {
      fail(`F7-${tc.key}: horizontal overflow ${metrics.rootScrollOverflow}px`);
    }
    if (
      !metrics.controlsInViewport.close ||
      !metrics.controlsInViewport.maximize ||
      !metrics.controlsInViewport.revertHunk
    ) {
      fail(`F7-${tc.key}: Diff controls outside viewport: ${JSON.stringify(metrics.controlsInViewport)}`);
    }

    if (tc.theme === 'light') {
      if (metrics.surfaces.fileHeadBg !== 'rgb(236, 238, 242)') {
        fail(`F7-${tc.key}: expected fileHead rgb(236, 238, 242), got ${metrics.surfaces.fileHeadBg}`);
      }
      if (metrics.surfaces.hunkBarBg !== 'rgb(243, 244, 246)') {
        fail(`F7-${tc.key}: expected hunkBar rgb(243, 244, 246), got ${metrics.surfaces.hunkBarBg}`);
      }
      if (metrics.surfaces.fileBlockBg !== 'rgb(250, 250, 251)') {
        fail(`F7-${tc.key}: expected fileBlock rgb(250, 250, 251), got ${metrics.surfaces.fileBlockBg}`);
      }
      if (metrics.surfaces.sidebarBg !== 'rgb(243, 244, 246)') {
        fail(`F7-${tc.key}: global sidebar must stay rgb(243, 244, 246), got ${metrics.surfaces.sidebarBg}`);
      }
      if (!(lumHead < lumHunk && lumHunk < lumBlock)) {
        fail(`F7-${tc.key}: luminance ladder not monotonic (${lumHead}, ${lumHunk}, ${lumBlock})`);
      }
      for (const [k, v] of Object.entries(contrasts)) {
        if (v === null || v < 4.5) {
          fail(`F7-${tc.key}: contrast ${k}=${v} < 4.5`);
        }
      }
    } else {
      if (metrics.surfaces.fileHeadBg !== 'rgb(17, 18, 21)') {
        fail(`F7-${tc.key}: dark fileHead regressed to ${metrics.surfaces.fileHeadBg}`);
      }
      if (metrics.surfaces.hunkBarBg !== 'rgb(23, 24, 28)') {
        fail(`F7-${tc.key}: dark hunkBar regressed to ${metrics.surfaces.hunkBarBg}`);
      }
      if (metrics.surfaces.fileBlockBg !== 'rgb(11, 12, 14)') {
        fail(`F7-${tc.key}: dark fileBlock regressed to ${metrics.surfaces.fileBlockBg}`);
      }
    }

    await context.close();
  }
} finally {
  await browser.close();
  await daemon.dispose();
}

const outJson = path.join(out, 'probe-track2-result.json');
fs.writeFileSync(outJson, JSON.stringify(result, null, 2));
console.log(`Wrote ${outJson}`);
if (result.errors.length > 0) {
  console.error('TRACK 2 PROBE FAILED:', result.errors);
  process.exit(1);
}
console.log('ALL TRACK 2 DESIGN CHROMIUM PROBES PASSED');
