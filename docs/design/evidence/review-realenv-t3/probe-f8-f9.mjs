// Track 3 (F8 & F9) Real-Environment Verification Probe
// - F8: Windows native Microsoft Pinyin IME candidate window via Win32 SendInput + desktop capture
// - F9: Native browser 200% zoom via real Ctrl++ keystrokes across all 4 core screens
// Usage: node docs/design/evidence/review-realenv-t3/probe-f8-f9.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-realenv-t3');
fs.mkdirSync(out, { recursive: true });
const psHelper = path.join(out, 'win32-input.ps1');

const { startWave2Daemon } = await import(
  pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs'))
);
const pwPath = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
const playwright = (await import(pathToFileURL(pwPath))).default;

function runWin32(action, extraArgs = []) {
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psHelper, '-Action', action, ...extraArgs],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const result = {
  meta: {
    timestamp: new Date().toISOString(),
    platform: process.platform,
    method:
      'headed-chromium + Win32-SendInput + native-Microsoft-Pinyin-IME + native-Ctrl+Plus-200%-zoom + isolated-wave2-daemon',
  },
  f8_nativeIme: {
    imeSwitchInfo: null,
    candidateTriggered: false,
    usedShiftToggle: false,
    caseA_pickCandidate: null,
    caseB_enterDuringComposition: null,
    caseC_escDuringCompositionInCommandDialog: null,
    caseD_enterAfterCompositionSends: null,
    eventTrace: [],
  },
  f9_nativeZoom200: {
    baseDpr: null,
    baseInnerWidth: null,
    baseInnerHeight: null,
    zoomSteps: [],
    finalZoomPct: null,
    finalDpr: null,
    finalInnerWidth: null,
    finalInnerHeight: null,
    screens: {},
    resetZoomPct: null,
  },
  errors: [],
  findings: [],
};

const fail = (msg) => {
  result.errors.push(msg);
  console.error('FAIL:', msg);
};

const daemon = await startWave2Daemon({ label: 'track3-f8-f9', seedAuth: true });
let browser = null;

try {
  // Prepare isolated git repo with real 2-hunk diff for F9 review screen
  const repo = daemon.createGitRepo({ name: 'track3-f8-f9-repo' });
  const baseLines = [
    '// Track 3 F8/F9 fixture',
    'export function greet(name: string): string {',
    '  return `Hello, ${name}`;',
    '}',
  ];
  for (let i = 5; i <= 22; i += 1) {
    baseLines.push(`export const ROW_${i} = ${i};`);
  }
  baseLines.push('export const VERSION = "1.0.0";');
  repo.writeFile('src/app.ts', `${baseLines.join('\n')}\n`);
  repo.git(['add', '.']);
  repo.git(['commit', '-m', 'init']);

  const modLines = [...baseLines];
  modLines[2] = '  return `你好, ${name}!`;';
  modLines[modLines.length - 1] = 'export const VERSION = "2.0.0";';
  repo.writeFile('src/app.ts', `${modLines.join('\n')}\n`);

  const ws = (
    await daemon.api('POST', '/api/workspaces', {
      repoPath: repo.repoDir,
      name: 'track3-f8-f9-repo',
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
      title: '轨道三实机输入法与缩放',
      plannerAgentId: ag.id,
    })
  ).json.channel;

  // Launch headed Chromium for genuine OS IME & native browser zoom
  browser = await playwright.chromium.launch({
    headless: false,
    args: ['--window-size=1440,900', '--window-position=60,30', '--disable-infobars'],
  });

  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  page.on('pageerror', (e) => fail(`pageerror: ${e.message}`));

  // Track real message POST requests to isolated Wave2 daemon (no mock response needed!)
  let messagePostCount = 0;
  let lastPostedContent = null;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes(`/api/channels/${ch.id}/messages`)) {
      messagePostCount += 1;
      try {
        lastPostedContent = req.postDataJSON()?.content ?? null;
      } catch {
        lastPostedContent = req.postData() ?? null;
      }
    }
  });

  // Authenticate via hash token & set dark theme
  await page.addInitScript(() => {
    window.localStorage.setItem('color-scheme', 'dark');
    window.localStorage.removeItem('ad_workbench_explorer_open');
  });

  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
    waitUntil: 'networkidle',
  });
  await page.locator('button.thread-item', { hasText: '轨道三实机输入法与缩放' }).first().click();
  await page.waitForSelector('#composer-input', { timeout: 15000 });
  await sleep(400);

  // Set unique window title suffix so Win32 locates this exact Chromium window reliably
  const markerTitle = 'Agent Delegate T3 RealEnv';
  await page.evaluate((t) => {
    document.title = t;
  }, markerTitle);
  await sleep(150);

  const focusInfo = runWin32('focus', ['-TitlePattern', markerTitle]);
  console.log('Focused window:', JSON.stringify(focusInfo));

  // =========================================================================
  // PART 1: F8 — Native Windows Microsoft Pinyin IME Candidate Window
  // =========================================================================
  await page.evaluate(() => {
    window.__t3ImeTrace = [];
    const logEvent = (phase, ev) => {
      const target = ev.target;
      window.__t3ImeTrace.push({
        t: Math.round(performance.now()),
        phase,
        type: ev.type,
        targetId: target?.id ?? target?.tagName ?? '',
        key: ev.key ?? null,
        code: ev.code ?? null,
        keyCode: ev.keyCode ?? null,
        isComposing: typeof ev.isComposing === 'boolean' ? ev.isComposing : null,
        data: ev.data ?? null,
        inputType: ev.inputType ?? null,
        defaultPrevented: typeof ev.defaultPrevented === 'boolean' ? ev.defaultPrevented : null,
        value: typeof target?.value === 'string' ? target.value : null,
      });
    };
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend', 'keydown', 'input']) {
      document.addEventListener(type, (ev) => logEvent('capture', ev), true);
    }
  });

  await page.click('#composer-input');
  await sleep(150);

  // Switch Chromium window to Microsoft Pinyin Chinese mode
  const imeSwitch = runWin32('ime-zh', ['-TitlePattern', markerTitle]);
  result.f8_nativeIme.imeSwitchInfo = imeSwitch;
  console.log('IME switch:', JSON.stringify(imeSwitch));
  await sleep(250);

  // Probe typing 'nihao' via genuine Win32 SendInput
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'N,I,H,A,O', '-DelayMs', '70']);
  await sleep(350);

  let compStarted = await page.evaluate(() =>
    window.__t3ImeTrace.some((e) => e.type === 'compositionstart'),
  );

  // If Microsoft Pinyin was in English sub-mode, clear textarea, tap Shift to toggle CN mode, and retry
  if (!compStarted) {
    console.log('First attempt did not trigger compositionstart; toggling Microsoft Pinyin CN mode via Shift...');
    result.f8_nativeIme.usedShiftToggle = true;
    await page.evaluate(() => {
      const ta = document.querySelector('#composer-input');
      if (ta) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      window.__t3ImeTrace.length = 0;
    });
    await page.click('#composer-input');
    await sleep(100);
    runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'SHIFT', '-DelayMs', '120']);
    await sleep(250);
    runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'N,I,H,A,O', '-DelayMs', '70']);
    await sleep(400);
    compStarted = await page.evaluate(() =>
      window.__t3ImeTrace.some((e) => e.type === 'compositionstart'),
    );
  }

  result.f8_nativeIme.candidateTriggered = compStarted;
  if (!compStarted) {
    fail('F8: Windows native Microsoft Pinyin did not trigger compositionstart');
  }

  // Capture real OS desktop region showing Microsoft Pinyin candidate window!
  const cap1 = runWin32('capture', [
    '-TitlePattern',
    markerTitle,
    '-OutPath',
    path.join(out, 'f8-01-ime-candidate-window.png'),
  ]);
  console.log('Captured F8 candidate window:', JSON.stringify(cap1));

  // Case 8A: Press Space to commit first candidate ("你好") — must NOT submit!
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'SPACE', '-DelayMs', '80']);
  await sleep(350);
  const caseA = await page.evaluate(() => ({
    textareaValue: document.querySelector('#composer-input')?.value ?? '',
    compositionStartCount: window.__t3ImeTrace.filter((e) => e.type === 'compositionstart').length,
    compositionUpdateCount: window.__t3ImeTrace.filter((e) => e.type === 'compositionupdate').length,
    compositionEndCount: window.__t3ImeTrace.filter((e) => e.type === 'compositionend').length,
    lastCompositionEndData:
      [...window.__t3ImeTrace].reverse().find((e) => e.type === 'compositionend')?.data ?? null,
    has229Keydown: window.__t3ImeTrace.some((e) => e.type === 'keydown' && e.keyCode === 229),
    hasIsComposingKeydown: window.__t3ImeTrace.some((e) => e.type === 'keydown' && e.isComposing === true),
  }));
  caseA.messagePostCount = messagePostCount;
  caseA.containsCJK = /[\u4e00-\u9fff]/.test(caseA.textareaValue);
  result.f8_nativeIme.caseA_pickCandidate = caseA;
  console.log('F8 Case A:', JSON.stringify(caseA));
  if (caseA.messagePostCount !== 0) fail(`F8 Case A: expected 0 message posts on Space commit, got ${caseA.messagePostCount}`);
  if (!caseA.containsCJK) fail(`F8 Case A: expected CJK candidate committed, got "${caseA.textareaValue}"`);

  // Case 8B: Type 'ceshi' to open candidate window, then press ENTER to commit pinyin text — must NOT submit!
  const traceLenBeforeB = await page.evaluate(() => window.__t3ImeTrace.length);
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'C,E,S,H,I', '-DelayMs', '70']);
  await sleep(350);
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'ENTER', '-DelayMs', '80']);
  await sleep(400);
  const caseB = await page.evaluate((startIdx) => {
    const slice = window.__t3ImeTrace.slice(startIdx);
    return {
      textareaValue: document.querySelector('#composer-input')?.value ?? '',
      enterKeydowns: slice.filter((e) => e.type === 'keydown' && (e.key === 'Enter' || e.code === 'Enter' || e.keyCode === 229 || e.keyCode === 13)),
      compositionEnds: slice.filter((e) => e.type === 'compositionend').map((e) => e.data),
    };
  }, traceLenBeforeB);
  caseB.messagePostCount = messagePostCount;
  result.f8_nativeIme.caseB_enterDuringComposition = caseB;
  console.log('F8 Case B:', JSON.stringify({ textareaValue: caseB.textareaValue, messagePostCount: caseB.messagePostCount, compositionEnds: caseB.compositionEnds }));
  if (caseB.messagePostCount !== 0) {
    fail(`F8 Case B: Enter during Microsoft Pinyin composition accidentally submitted message (posts=${caseB.messagePostCount})!`);
    result.findings.push('F8-BUG: Enter during native Microsoft Pinyin composition submitted message');
  }
  runWin32('capture', [
    '-TitlePattern',
    markerTitle,
    '-OutPath',
    path.join(out, 'f8-02-after-ime-enter-no-send.png'),
  ]);

  // Case 8C: Open Command Palette (Ctrl+K), type Chinese 'zhong' to pop candidate window, press ESC -> must cancel IME ONLY and keep Command Palette open!
  runWin32('combo', ['-TitlePattern', markerTitle, '-Keys', 'CTRL+K', '-DelayMs', '100']);
  await sleep(300);
  const cmdOpenBefore = await page.locator('.ui-command-dialog').isVisible().catch(() => false);
  const traceLenBeforeC = await page.evaluate(() => window.__t3ImeTrace.length);
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'Z,H,O,N,G', '-DelayMs', '70']);
  await sleep(350);
  runWin32('capture', [
    '-TitlePattern',
    markerTitle,
    '-OutPath',
    path.join(out, 'f8-03-cmd-palette-ime-candidate.png'),
  ]);
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'ESC', '-DelayMs', '100']);
  await sleep(350);
  const cmdOpenAfterFirstEsc = await page.locator('.ui-command-dialog').isVisible().catch(() => false);
  const caseC = await page.evaluate((startIdx) => {
    const slice = window.__t3ImeTrace.slice(startIdx);
    return {
      compStarts: slice.filter((e) => e.type === 'compositionstart').length,
      compEnds: slice.filter((e) => e.type === 'compositionend').length,
      escKeydowns: slice.filter((e) => e.type === 'keydown' && (e.key === 'Escape' || e.code === 'Escape' || e.keyCode === 27 || e.keyCode === 229)),
    };
  }, traceLenBeforeC);
  caseC.cmdOpenBefore = cmdOpenBefore;
  caseC.cmdOpenAfterFirstEsc = cmdOpenAfterFirstEsc;
  // Second Esc should close Command Palette cleanly
  if (cmdOpenAfterFirstEsc) {
    runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'ESC', '-DelayMs', '100']);
    await sleep(300);
  }
  caseC.cmdOpenAfterSecondEsc = await page.locator('.ui-command-dialog').isVisible().catch(() => false);
  result.f8_nativeIme.caseC_escDuringCompositionInCommandDialog = caseC;
  console.log('F8 Case C:', JSON.stringify({ cmdOpenBefore, cmdOpenAfterFirstEsc, cmdOpenAfterSecondEsc: caseC.cmdOpenAfterSecondEsc, compStarts: caseC.compStarts, compEnds: caseC.compEnds }));
  if (!cmdOpenBefore) {
    fail('F8 Case C: Ctrl+K did not open CommandDialog');
  } else if (!cmdOpenAfterFirstEsc) {
    fail('F8 Case C: Pressing Esc during native Microsoft Pinyin composition closed CommandDialog instead of only cancelling IME!');
    result.findings.push('F8-BUG: Esc during native Microsoft Pinyin composition closed CommandDialog');
  } else if (caseC.cmdOpenAfterSecondEsc) {
    fail('F8 Case C: Second Esc did not close CommandDialog');
  }

  // Case 8D: Switch back to textarea (non-composing) and press Enter -> MUST send once!
  await page.click('#composer-input');
  await sleep(150);
  const valBeforeSend = await page.locator('#composer-input').inputValue();
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'ENTER', '-DelayMs', '80']);
  await sleep(400);
  result.f8_nativeIme.caseD_enterAfterCompositionSends = {
    valueBeforeSend: valBeforeSend,
    messagePostCount,
    lastPostedContent,
  };
  console.log('F8 Case D:', JSON.stringify(result.f8_nativeIme.caseD_enterAfterCompositionSends));
  if (messagePostCount !== 1) {
    fail(`F8 Case D: expected 1 message post on non-composing Enter, got ${messagePostCount}`);
  }

  // Save compact trace (last 120 events)
  result.f8_nativeIme.eventTrace = await page.evaluate(() => window.__t3ImeTrace.slice(-120));

  // Switch back to EN layout cleanly before F9
  runWin32('ime-en', ['-TitlePattern', markerTitle]);
  await sleep(150);

  // =========================================================================
  // PART 2: F9 — Native Browser 200% Zoom (Real Ctrl++ Keystrokes)
  // =========================================================================
  // Create a clean empty channel for F9 Screen 1 (Empty state)
  const chEmpty = (
    await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, {
      type: 'planner',
      title: '轨道三原生200缩放空态',
      plannerAgentId: ag.id,
    })
  ).json.channel;

  // Reload to pick up clean empty channel at 100% first, select it, then press native Ctrl+= to 200%
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, {
    waitUntil: 'networkidle',
  });
  await page.locator('button.thread-item', { hasText: '轨道三原生200缩放空态' }).first().click();
  await page.waitForSelector('#composer-input', { timeout: 15000 });
  await page.evaluate((t) => {
    document.title = t;
  }, markerTitle);
  await sleep(300);

  // Reset any zoom first with Ctrl+0
  runWin32('combo', ['-TitlePattern', markerTitle, '-Keys', 'CTRL+0', '-DelayMs', '100']);
  await sleep(300);

  const baseMetrics = await page.evaluate(() => ({
    dpr: window.devicePixelRatio,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
  }));
  result.f9_nativeZoom200.baseDpr = baseMetrics.dpr;
  result.f9_nativeZoom200.baseInnerWidth = baseMetrics.innerWidth;
  result.f9_nativeZoom200.baseInnerHeight = baseMetrics.innerHeight;
  console.log('F9 base metrics:', JSON.stringify(baseMetrics));

  // Press real Ctrl+= until browser native zoom reaches 200%
  for (let step = 1; step <= 8; step += 1) {
    runWin32('combo', ['-TitlePattern', markerTitle, '-Keys', 'CTRL+EQUAL', '-DelayMs', '120']);
    await sleep(250);
    const m = await page.evaluate((baseDpr) => ({
      dpr: window.devicePixelRatio,
      zoomPct: Math.round((window.devicePixelRatio / baseDpr) * 100),
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }), baseMetrics.dpr);
    result.f9_nativeZoom200.zoomSteps.push({ step, ...m });
    if (m.zoomPct >= 200) break;
  }

  const zoomed = await page.evaluate((baseDpr) => ({
    dpr: window.devicePixelRatio,
    zoomPct: Math.round((window.devicePixelRatio / baseDpr) * 100),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }), baseMetrics.dpr);
  result.f9_nativeZoom200.finalZoomPct = zoomed.zoomPct;
  result.f9_nativeZoom200.finalDpr = zoomed.dpr;
  result.f9_nativeZoom200.finalInnerWidth = zoomed.innerWidth;
  result.f9_nativeZoom200.finalInnerHeight = zoomed.innerHeight;
  console.log('F9 zoomed metrics:', JSON.stringify(zoomed));

  if (zoomed.zoomPct < 195 || zoomed.zoomPct > 205) {
    fail(`F9: Failed to reach native 200% zoom via Ctrl+= (got ${zoomed.zoomPct}%)`);
  }

  async function measureScreen(name, extraCheckSelectors = []) {
    await sleep(300);
    const m = await page.evaluate((selectors) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const docEl = document.documentElement;
      const rootOverflowX = Math.max(0, docEl.scrollWidth - docEl.clientWidth);
      const bodyOverflowX = Math.max(0, document.body.scrollWidth - document.body.clientWidth);
      const appShell = document.querySelector('.app-shell');
      const appShellOverflowX = appShell ? Math.max(0, appShell.scrollWidth - appShell.clientWidth) : 0;

      const checks = {};
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) {
          checks[sel] = { exists: false };
          continue;
        }
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        checks[sel] = {
          exists: true,
          visible: rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none',
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            right: Math.round(rect.right),
            bottom: Math.round(rect.bottom),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          clippedRight: rect.right > vw + 1,
          clippedLeft: rect.left < -1,
          clippedBottom: rect.bottom > vh + 1,
          inViewportX: rect.left >= -1 && rect.right <= vw + 1,
        };
      }
      return {
        theme: document.documentElement.dataset.theme || 'auto',
        vw,
        vh,
        rootOverflowX,
        bodyOverflowX,
        appShellOverflowX,
        checks,
      };
    }, extraCheckSelectors);

    runWin32('capture', [
      '-TitlePattern',
      markerTitle,
      '-OutPath',
      path.join(out, `f9-${name}.png`),
    ]);
    return m;
  }

  // Screen 1: Empty / Chat screen at native 200% zoom (Dark)
  const s1Dark = await measureScreen('01-empty-dark-zoom200', [
    '#composer-input',
    '.composer-primary-cta',
    '.stage-header',
  ]);
  result.f9_nativeZoom200.screens.emptyDark = s1Dark;

  // Screen 2: Execution screen with pending permission at native 200% zoom
  await page.route('**/api/permissions**', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          requests: [
            {
              requestId: 'perm_f9_zoom',
              runId: 'run_f9_live',
              sessionId: 'sess_f9_live',
              workspaceId: ws.id,
              channelId: chEmpty.id,
              agentId: ag.id,
              toolName: 'bash',
              category: 'bash',
              description: '执行原生 200% 缩放边界验证命令',
              command: 'pnpm --filter @agent-delegate/web test',
              status: 'pending',
              decision: null,
              createdAt: new Date().toISOString(),
              resolvedAt: null,
            },
          ],
        }),
      });
    }
    return route.continue();
  });

  // Reload preserving Chromium native 200% zoom, then use Ctrl+B in narrow 200% layout to select channel
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate((t) => {
    document.title = t;
  }, markerTitle);
  await sleep(400);
  const composerVisibleAfterReload = await page.locator('#composer-input').isVisible().catch(() => false);
  if (!composerVisibleAfterReload) {
    runWin32('combo', ['-TitlePattern', markerTitle, '-Keys', 'CTRL+B', '-DelayMs', '100']);
    await sleep(350);
    await page.locator('button.thread-item', { hasText: '轨道三原生200缩放空态' }).first().click();
  }
  await page.waitForSelector('#composer-input', { timeout: 15000 });
  await sleep(600);
  const s2Exec = await measureScreen('02-execution-approval-dark-zoom200', [
    '.inline-approval-card',
    '.inline-approval-card .ui-btn--primary',
    '#composer-input',
  ]);
  result.f9_nativeZoom200.screens.executionDark = s2Exec;

  // Screen 3: Review Diff screen at native 200% zoom (Dark + Light)
  // At 200% zoom (712px narrow viewport), topbar shows segmented "对话 | 变更" or #btn-toggle-diff
  const narrowDiffTab = page.locator('button', { hasText: /^变更$/ }).first();
  const desktopDiffBtn = page.locator('#btn-toggle-diff');
  if (await narrowDiffTab.isVisible().catch(() => false)) {
    await narrowDiffTab.click();
    await sleep(500);
  } else if (await desktopDiffBtn.isVisible().catch(() => false)) {
    await desktopDiffBtn.click();
    await sleep(500);
  }
  const s3DiffDark = await measureScreen('03-review-diff-dark-zoom200', [
    '.right-workbench',
    '#btn-wb-close',
    '.diff-file-head',
  ]);
  result.f9_nativeZoom200.screens.reviewDark = s3DiffDark;

  // Switch to light theme at 200% zoom and check Review Diff
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    localStorage.setItem('color-scheme', 'light');
  });
  await sleep(300);
  const s3DiffLight = await measureScreen('04-review-diff-light-zoom200', [
    '.right-workbench',
    '#btn-wb-close',
    '.diff-file-head',
  ]);
  result.f9_nativeZoom200.screens.reviewLight = s3DiffLight;

  // Close review workbench and verify return to chat stream
  const closeWb = page.locator('#btn-wb-close');
  if (await closeWb.isVisible()) {
    await closeWb.click();
    await sleep(350);
  }
  const returnedToStream = await page.locator('#composer-input').isVisible().catch(() => false);
  result.f9_nativeZoom200.screens.reviewCloseReturnedToStream = returnedToStream;

  // Screen 4: Settings / Roster screen at native 200% zoom (Dark)
  // Open narrow drawer via Ctrl+B and click "设置" to enter the real Settings / Roster screen
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    localStorage.setItem('color-scheme', 'dark');
  });
  runWin32('focus', ['-TitlePattern', markerTitle]);
  await sleep(100);
  runWin32('combo', ['-TitlePattern', markerTitle, '-Keys', 'CTRL+B', '-DelayMs', '100']);
  await sleep(350);
  const settingsBtn = page.locator('aside button', { hasText: '设置' }).first();
  await settingsBtn.click();
  await page.waitForSelector('.settings-view, .settings-shell, .roster-page, .settings-tabs', { timeout: 10000 });
  await sleep(450);
  const s4Settings = await measureScreen('05-settings-dark-zoom200', [
    '.settings-view, .settings-shell, .roster-page',
    '.settings-tabs, .settings-nav',
  ]);
  result.f9_nativeZoom200.screens.settingsDark = s4Settings;

  // Verify Esc returns from settings to chat stream
  runWin32('type-vk', ['-TitlePattern', markerTitle, '-Keys', 'ESC', '-DelayMs', '100']);
  await sleep(450);
  const escReturned = await page.locator('#composer-input').isVisible().catch(() => false);
  result.f9_nativeZoom200.screens.settingsEscReturnedToStream = escReturned;
  if (!escReturned) {
    fail('F9 Settings: Esc did not return from Settings to chat stream at native 200% zoom');
  }

  // Check overflow invariants on all F9 screens
  for (const [k, s] of Object.entries(result.f9_nativeZoom200.screens)) {
    if (s && typeof s === 'object' && 'rootOverflowX' in s) {
      if (s.rootOverflowX > 0 || s.bodyOverflowX > 0 || s.appShellOverflowX > 0) {
        const msg = `F9 ${k}: horizontal overflow detected (root=${s.rootOverflowX}, body=${s.bodyOverflowX}, shell=${s.appShellOverflowX})`;
        fail(msg);
        result.findings.push(msg);
      }
      for (const [sel, info] of Object.entries(s.checks ?? {})) {
        if (info.exists && info.visible && !info.inViewportX) {
          const msg = `F9 ${k}: element ${sel} clipped horizontally at native 200% zoom (${JSON.stringify(info.rect)}, vw=${s.vw})`;
          fail(msg);
          result.findings.push(msg);
        }
      }
    }
  }

  // Reset zoom with Ctrl+0
  runWin32('combo', ['-TitlePattern', markerTitle, '-Keys', 'CTRL+0', '-DelayMs', '100']);
  await sleep(250);
  result.f9_nativeZoom200.resetZoomPct = await page.evaluate(
    (baseDpr) => Math.round((window.devicePixelRatio / baseDpr) * 100),
    baseMetrics.dpr,
  );
  console.log('F9 reset zoom pct:', result.f9_nativeZoom200.resetZoomPct);
} catch (err) {
  fail(`Unhandled error: ${err?.stack || err}`);
} finally {
  if (browser) await browser.close().catch(() => {});
  await daemon.dispose().catch(() => {});
  fs.writeFileSync(
    path.join(out, 'f8-f9-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
}

if (result.errors.length > 0) {
  console.error(`F8/F9 PROBE FINISHED WITH ${result.errors.length} FAILURE(S).`);
  process.exit(1);
} else {
  console.log('F8/F9 REAL-ENV PROBE PASSED (0 errors).');
}
