import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertConversationTypography } from '../harness/conversation-typography.mjs';
import { checkDelegationSurfaces } from '../harness/delegation-surfaces.mjs';
import { startWave2Daemon } from '../harness/journey-client.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function findSystemPlaywrightEntry() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const npxCacheDir = path.join(localAppData, 'npm-cache', '_npx');
    if (fs.existsSync(npxCacheDir)) {
      try {
        for (const ent of fs.readdirSync(npxCacheDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          candidates.push(
            path.join(npxCacheDir, ent.name, 'node_modules', 'playwright', 'index.mjs'),
          );
          candidates.push(
            path.join(npxCacheDir, ent.name, 'node_modules', 'playwright-core', 'index.mjs'),
          );
        }
      } catch {
        // Ignore unreadable npx cache.
      }
    }
  }
  const appData = process.env.APPDATA;
  if (appData) {
    candidates.push(path.join(appData, 'npm', 'node_modules', 'playwright', 'index.mjs'));
    candidates.push(path.join(appData, 'npm', 'node_modules', 'playwright-core', 'index.mjs'));
  }
  for (const sysRoot of ['/usr/local/lib/node_modules', '/usr/lib/node_modules']) {
    candidates.push(path.join(sysRoot, 'playwright', 'index.mjs'));
    candidates.push(path.join(sysRoot, 'playwright-core', 'index.mjs'));
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return null;
}

async function loadPlaywright() {
  const explicitPath = process.env.PLAYWRIGHT_MODULE_PATH;
  if (explicitPath && explicitPath.trim().length > 0) {
    const resolved = path.resolve(explicitPath);
    const mod = await import(pathToFileURL(resolved).href);
    return mod.default ?? mod;
  }
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const mod = await import(pkg);
      return mod.default ?? mod;
    } catch {
      // Try next candidate.
    }
  }
  const sysEntry = findSystemPlaywrightEntry();
  if (sysEntry !== null) {
    const mod = await import(pathToFileURL(sysEntry).href);
    return mod.default ?? mod;
  }
  throw new Error(
    'Unable to locate playwright or playwright-core. Set PLAYWRIGHT_MODULE_PATH or install playwright.',
  );
}

function resolveChromiumLaunchOptions() {
  const opts = { headless: true };
  const explicitExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicitExec && explicitExec.trim().length > 0 && fs.existsSync(explicitExec)) {
    return { ...opts, executablePath: explicitExec.trim() };
  }
  return opts;
}

function resolveFallbackBrowserExecutable() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `Horizontal overflow at ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

async function runBrowserSmoke() {
  const { chromium } = await loadPlaywright();
  let d = null;
  let browser = null;

  try {
    d = await startWave2Daemon({
      label: 'browser-smoke',
      seedAuth: true,
      env: { FAKE_PI_RPC: '1' },
    });
    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];
    const badResponses = [];

    const launchOpts = resolveChromiumLaunchOptions();
    try {
      browser = await chromium.launch(launchOpts);
    } catch (firstErr) {
      const fallbackExec = !launchOpts.executablePath ? resolveFallbackBrowserExecutable() : null;
      if (fallbackExec !== null) {
        browser = await chromium.launch({ headless: true, executablePath: fallbackExec });
      } else {
        throw firstErr;
      }
    }

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('requestfailed', (req) => {
      failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText ?? 'failed'})`);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        badResponses.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });

    // M2 真首启（07 §4 S8）：全新守护进程没有工作空间 → 数据加载完成后首屏换成真首启（无侧栏 / 无仓库 / 无引擎数）。
    // 冒烟需要工作台壳：等真首启出现后走「先进入工作台」出口（不建项目），后续断言保持不变。
    const firstRun = page.locator('#first-run');
    await firstRun.waitFor({ state: 'visible', timeout: 20_000 });
    assert.equal(await page.locator('aside#left-sidebar').count(), 0, '真首启首屏不得渲染侧栏');
    await firstRun.locator('[data-act="firstrun-skip"]').click();

    // 1. TokenGate bypass -> Studio shell rendered + #token= scrubbed + WS LIVE + 2-tab Settings
    await page.locator('aside#left-sidebar').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('main#center-pane').waitFor({ state: 'visible', timeout: 10_000 });

    const locationCheck = await page.evaluate(() => ({
      hash: window.location.hash,
      search: window.location.search,
      storedToken: window.sessionStorage.getItem('agent_delegate_daemon_token'),
    }));
    assert.equal(
      locationCheck.hash,
      '',
      `Expected #token= scrubbed from URL hash, got ${locationCheck.hash}`,
    );
    assert.equal(locationCheck.search, '', `Expected empty URL query, got ${locationCheck.search}`);
    assert.equal(locationCheck.storedToken, d.token);

    await page.locator('button.v6-engine-pill').click();
    const settingsNav = page.locator('nav[aria-label="设置分类"]');
    await settingsNav.waitFor({ state: 'visible', timeout: 10_000 });
    const navItems = await settingsNav.locator('.settings-category-tab').allTextContents();
    // Presence v6：设置页 3 项分类 tab（引擎 / 角色工坊 / 通用；记忆与规则独立为左侧第四主表面）
    assert.deepEqual(
      navItems.map((s) => s.trim()),
      ['引擎', '角色工坊', '通用'],
    );

    // 07 §8.2 #17 / A12：设置页「运行态总览」裸指标行（WebSocket/并发/轮次/Token）已移除；
    // 引擎卡保留额度与并发，这里改为断言引擎卡本身的内容。
    await page.waitForFunction(
      () => {
        const settingsEl = document.querySelector('#view-settings');
        const txt = settingsEl?.textContent ?? '';
        return (
          txt.includes('当前并发') &&
          txt.includes('Claude Code') &&
          txt.includes('OpenAI Codex') &&
          txt.includes('OpenCode') &&
          txt.includes('Pi Coding Agent') &&
          txt.includes('Cursor IDE') &&
          txt.includes('Google Antigravity') &&
          txt.includes('已探测')
        );
      },
      null,
      { timeout: 15_000 },
    );
    assert.equal(
      ((await page.locator('#view-settings').textContent()) ?? '').includes('沙箱'),
      false,
      'EnginesView must NOT contain "沙箱" wording',
    );

    // Switch to 角色工坊 (2nd Settings tab) -> RosterView & zero "沙箱"
    await settingsNav.locator('button', { hasText: '角色工坊' }).click();
    await page
      .locator('#view-settings')
      .getByRole('heading', { name: 'Main Planner' })
      .waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('#roster-name-input').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      ((await page.locator('#view-settings').textContent()) ?? '').includes('沙箱'),
      false,
      'RosterView must NOT contain "沙箱" wording',
    );

    await page.keyboard.press('Escape');
    await page
      .locator('aside[aria-label="主导航与工作空间列表"]')
      .waitFor({ state: 'visible', timeout: 10_000 });

    // 2. Real empty state -> Zero-config Git repo import & Non-Git local folder import
    const emptyGuide = page.locator('section[aria-label="导入工作目录引导"]');
    await emptyGuide.waitFor({ state: 'visible', timeout: 10_000 });

    const gitRepo = d.createGitRepo({ label: 'smoke-git' });
    const folderDir = path.join(d.isolatedTmp, 'Q4-PRD-Folder');
    fs.mkdirSync(folderDir, { recursive: true });
    fs.writeFileSync(path.join(folderDir, 'CLAUDE.md'), '# Q4 PRD Rules\n', 'utf8');

    // Import Git repo
    await emptyGuide.getByRole('button', { name: '导入本地项目或目录' }).click();
    const importDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await importDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await importDialog.locator('#input-import-path').fill(gitRepo.repoDir);
    await importDialog.getByRole('button', { name: '自动探测并导入' }).click();
    await importDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await page
      .locator('#topbar-breadcrumb')
      .getByText('main')
      .waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      await page.locator('#btn-cmd-palette').count(),
      0,
      '#btn-cmd-palette must be removed',
    );
    assert.equal(
      await page.locator('#btn-worktree-gc').count(),
      0,
      '#btn-worktree-gc must be removed',
    );

    // Import Non-Git local folder -> unified vocab "本地目录"
    await page.locator('#left-sidebar').getByRole('button', { name: '导入' }).click();
    await importDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await importDialog.locator('#input-import-path').fill(folderDir);
    await importDialog.getByRole('button', { name: '自动探测并导入' }).click();
    await importDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await page
      .locator('#topbar-breadcrumb')
      .getByText('本地目录')
      .waitFor({ state: 'visible', timeout: 10_000 });

    // Folder + menu hides 新建工作树; click 新建对话 -> zero modal local thread
    const folderWsRow = page
      .locator('#left-sidebar .ws-header-row', { hasText: 'Q4-PRD-Folder' })
      .first();
    await folderWsRow.hover();
    await folderWsRow.locator('button[aria-label="新建 Q4-PRD-Folder 协作"]').click();
    const folderMenu = page.locator(
      '#left-sidebar [role="menu"][aria-label="Q4-PRD-Folder 新建菜单"]',
    );
    await folderMenu.waitFor({ state: 'visible', timeout: 10_000 });
    assert.deepEqual(
      (await folderMenu.locator('[role="menuitem"]').allTextContents()).map((s) => s.trim()),
      ['新建对话', '新建群聊'],
    );
    await folderMenu.locator('[role="menuitem"]', { hasText: '新建对话' }).click();
    await page
      .locator('#center-header h1')
      .getByText(/新对话/)
      .waitFor({ state: 'visible', timeout: 10_000 });

    await checkDelegationSurfaces(page, { width: 1366, height: 768, draft: '订单回归草稿' });
    await page.locator('#composer-input').fill('');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Clean thread hides #btn-toggle-diff
    assert.equal(
      await page.locator('#btn-toggle-diff').count(),
      0,
      'Clean thread must hide 查看变更 button',
    );

    // 3. Git workspace -> + 3-in-1 menu -> 新建工作树 (Worktree header badge) + UnifiedComposer
    const gitWsRow = page.locator('#left-sidebar .ws-header-row', { hasText: 'repo' }).first();
    await gitWsRow.getByText('main').waitFor({ state: 'visible', timeout: 10_000 });

    await gitWsRow.hover();
    await gitWsRow.locator('button[aria-label^="新建 "][aria-label$=" 协作"]').click();
    const gitMenu = page.locator('#left-sidebar [role="menu"]').first();
    await gitMenu.waitFor({ state: 'visible', timeout: 10_000 });
    assert.deepEqual(
      (await gitMenu.locator('[role="menuitem"]').allTextContents()).map((s) => s.trim()),
      ['新建对话', '新建工作树', '新建群聊'],
    );
    await gitMenu.locator('[role="menuitem"]', { hasText: '新建工作树' }).click();
    // Presence v6：页头面包屑显示 repo，工作树隔离态在 .center-header-repo 的 title 属性中体现
    await page
      .locator('#topbar-breadcrumb .center-header-repo[title*="工作树"]')
      .waitFor({ state: 'visible', timeout: 10_000 });

    // UnifiedComposer selector hides xhigh on claude-code and shows xhigh on codex
    const roleCapsuleBtn = page.locator('#composer-mount button.capsule-btn').first();
    await roleCapsuleBtn.waitFor({ state: 'visible', timeout: 10_000 });
    const roleMenu = page.getByRole('menu', { name: '选择角色与模型' });
    const openModels = async () => {
      await roleCapsuleBtn.click();
      await roleMenu.getByRole('menuitem', { name: '指定模型' }).click();
    };
    const chooseAndInspectEffort = async (adapter, pin = false) => {
      await openModels();
      await roleMenu
        .locator('[data-model-id][data-adapter-id="' + adapter + '"]')
        .first()
        .click();
      const pinModel = page.getByRole('button', { name: '固定模型' });
      await pinModel.waitFor({ state: 'visible' });
      if (pin) {
        await pinModel.click();
        await pinModel.waitFor({ state: 'hidden' });
        await roleCapsuleBtn.getByText(/Codex/).waitFor({ state: 'visible' });
      }
      await openModels();
      await roleMenu
        .locator('[data-adapter-id="' + adapter + '"][aria-checked="true"]')
        .waitFor({ state: 'visible' });
      await roleMenu.getByRole('menuitem', { name: /推理强度/ }).click();
      const options = roleMenu.getByRole('group', { name: '推理强度' });
      await options
        .getByRole('menuitemradio', { name: '高', exact: true })
        .waitFor({ state: 'visible' });
      return options;
    };
    const claudeEfforts = await chooseAndInspectEffort('claude-code');
    assert.equal(
      await claudeEfforts.getByRole('menuitemradio', { name: '极高', exact: true }).count(),
      0,
    );
    await roleCapsuleBtn.click();
    // Both edit scenarios use the Codex fixture. Only the first turn overrides effort.
    const codexEfforts = await chooseAndInspectEffort('codex', true);
    await codexEfforts.getByRole('menuitemradio', { name: '极高', exact: true }).click();
    await roleMenu.waitFor({ state: 'hidden' });
    assert.match(await page.locator('.composer-turn-tag').innerText(), /极高/);

    // 4. Edit file in worktree -> conditional 查看变更 -> collapsed-by-default 侧栏 diff 面板（RightWorkbench）-> expand -> Unified/Split -> 还原/撤销 -> 丢弃变更 & 合入主分支
    const composer = page.locator('#composer-input');
    await composer.fill(
      '[scenario:worktree-edit] [edit:src/smoke-m3.ts] Create M3 smoke diff file',
    );
    const smokeSendButton = page.locator('#composer-mount button', { hasText: '发送' });
    if (await smokeSendButton.isDisabled()) {
      const diagnostics = {
        body: (await page.locator('body').innerText()).slice(-2000),
        capsule: await page.locator('#composer-mount button.capsule-btn').first().innerText(),
        title: await smokeSendButton.getAttribute('title'),
      };
      const smokeDiagDir = path.join(os.tmpdir(), 'ad-browser-smoke-e2e');
      fs.mkdirSync(smokeDiagDir, { recursive: true });
      fs.writeFileSync(
        path.join(smokeDiagDir, 'browser-smoke-disabled.json'),
        JSON.stringify(diagnostics, null, 2),
      );
      await page.screenshot({
        path: path.join(smokeDiagDir, 'browser-smoke-disabled.png'),
        fullPage: true,
      });
    }
    await smokeSendButton.click();
    await page
      .locator('#center-stream .turn-body')
      .getByText('Wrote src/smoke-m3.ts')
      .waitFor({ state: 'visible', timeout: 25_000 });
    await page.locator('.composer-turn-tag').waitFor({ state: 'hidden' });
    assert.match(await roleCapsuleBtn.innerText(), /Codex/);
    // Wait for turn completion & diff badge so the persisted message is stable before expanding the tool group
    const toggleDiffBtn = page.locator('#btn-toggle-diff');
    await toggleDiffBtn.waitFor({ state: 'visible', timeout: 15_000 });
    const shellGroupToggle = page
      .locator('#center-stream .turn-tool-group-toggle[aria-expanded="false"]', {
        hasText: /1 条命令|运行了命令/,
      })
      .first();
    await shellGroupToggle.waitFor({ state: 'visible', timeout: 15_000 });
    await shellGroupToggle.click();
    const shellRow = page.locator('#center-stream .turn-tool-row', { hasText: 'Bash' }).first();
    await shellRow.waitFor({ state: 'visible', timeout: 10_000 });
    if ((await shellRow.getAttribute('aria-expanded')) !== 'true') {
      await shellRow.click();
    }
    const shellCard = page.locator('#center-stream .codex-shell-card').first();
    await shellCard.waitFor({ state: 'visible', timeout: 10_000 });
    await shellCard
      .locator('.codex-shell-card-cmd')
      .getByText('$ write src/smoke-m3.ts')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await shellCard
      .locator('.codex-shell-card-foot')
      .getByText(/完成|exit 0|成功/)
      .waitFor({ state: 'visible', timeout: 10_000 });

    // Diff pane stays collapsed by default, conditional 查看变更 appears in topbar
    const diffPane = page.locator('#diff-pane');
    assert.equal(
      await diffPane.isVisible(),
      false,
      '侧栏 diff 面板 must stay collapsed by default',
    );
    assert.match((await toggleDiffBtn.textContent()) ?? '', /查看变更/);
    await toggleDiffBtn.click();

    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    assert.match((await diffPane.locator('.v6-ev-head').textContent()) ?? '', /变更/);
    await diffPane
      .locator('[data-ev-tab="changes"][aria-selected="true"]')
      .waitFor({ state: 'visible', timeout: 10_000 });
    const smokeFileBlock = diffPane.locator('[data-diff-path="src/smoke-m3.ts"]');
    await smokeFileBlock.waitFor({ state: 'visible', timeout: 15_000 });

    // Presence v6: compact rail shows summary cards; expand to Full-Width Review for hunks, Split/Unified & merge/discard
    const maximizeBtn = diffPane.locator('#btn-wb-maximize');
    await maximizeBtn.click();

    // Unified / 双栏对比 toggle
    const viewGroup = diffPane.locator('[role="group"][aria-label="对比视图模式"]');
    await viewGroup.getByRole('button', { name: '双栏对比' }).click();
    await smokeFileBlock
      .locator('.diff-split-grid')
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });
    await viewGroup.getByRole('button', { name: '统一视图' }).click();
    await smokeFileBlock
      .locator('.diff-code-table')
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    // Verify worktree action buttons 合入主分支 and 丢弃变更
    await diffPane
      .getByRole('button', { name: '合入主分支' })
      .waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane
      .getByRole('button', { name: '丢弃变更' })
      .waitFor({ state: 'visible', timeout: 10_000 });

    // File-level 还原 (with disk-write confirmation dialog) + 撤销还原
    await smokeFileBlock.locator('.diff-file-head').getByRole('button', { name: '还原' }).click();
    const confirmRevertBtn = page.locator('[data-act="confirm-revert"]');
    await confirmRevertBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await confirmRevertBtn.click();
    const undoRevertToastBtn = diffPane.locator('[data-act="toast-undo-revert"]');
    await undoRevertToastBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await undoRevertToastBtn.click();
    await smokeFileBlock
      .locator('.diff-file-head')
      .getByRole('button', { name: '还原' })
      .waitFor({ state: 'visible', timeout: 10_000 });

    // Return from Full-Width Review and collapse before responsive 900x800 check
    await assertNoHorizontalOverflow(page, 'worktree-diff 1440x900');
    await maximizeBtn.click();
    await toggleDiffBtn.click();
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });

    // Responsive 900x800 split-pane switcher (对话 / 变更) while file change is active
    await page.setViewportSize({ width: 900, height: 800 });
    const splitSwitch = page.locator('#center-header #split-pane-switch');
    await splitSwitch.waitFor({ state: 'visible', timeout: 10_000 });
    await assertNoHorizontalOverflow(page, '900x800 (stream)');
    await splitSwitch.getByRole('button', { name: '变更' }).click();
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await assertNoHorizontalOverflow(page, '900x800 (diff)');
    await page
      .locator('#stage-header #split-pane-switch')
      .getByRole('button', { name: '对话' })
      .click();
    await page.locator('#center-pane').waitFor({ state: 'visible', timeout: 10_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForFunction(() => !window.matchMedia('(max-width: 1023px)').matches, null, {
      timeout: 10_000,
    });

    // Merge worktree changes via 合入主分支 (Full-Width Review)
    // Returning to desktop after opening narrow diff restores per-channel open state
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await maximizeBtn.click();
    await diffPane.getByRole('button', { name: '合入主分支' }).click();
    const confirmMergeBtn = page.locator('#worktree-action-dialog #btn-worktree-confirm');
    await confirmMergeBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await confirmMergeBtn.click();
    // M0（07 §4 S4）：无计划线程空态改为「这个线程还没有计划，也没有改动」
    await diffPane.getByText(/这个线程还没有计划/).waitFor({ state: 'visible', timeout: 15_000 });
    await maximizeBtn.click();

    // Also verify 丢弃变更 on another worktree edit
    await composer.fill(
      '[scenario:worktree-edit] [edit:src/smoke-discard.ts] Create file to discard',
    );
    await page.locator('#composer-mount button', { hasText: '发送' }).click();
    await page
      .locator('#center-stream .turn-body')
      .getByText('Wrote src/smoke-discard.ts')
      .waitFor({ state: 'visible', timeout: 25_000 });
    if (!(await diffPane.isVisible())) {
      await toggleDiffBtn.click();
    }
    await diffPane
      .locator('[data-diff-path="src/smoke-discard.ts"]')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await maximizeBtn.click();
    await diffPane.getByRole('button', { name: '丢弃变更' }).click();
    const confirmDiscardBtn = page.locator('#worktree-action-dialog #btn-worktree-confirm');
    await confirmDiscardBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await confirmDiscardBtn.click();
    // M0（07 §4 S4）：无计划线程空态改为「这个线程还没有计划，也没有改动」
    await diffPane.getByText(/这个线程还没有计划/).waitFor({ state: 'visible', timeout: 15_000 });
    await maximizeBtn.click();
    await diffPane.locator('#btn-wb-close').click();
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });

    // 4b. Honest Evidence Bundle: planless thread keeps 未绑定计划; awaiting_approval plan renders 5 honest Not run receipts
    await page.keyboard.press('Control+Backslash');
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('[data-ev-tab="artifacts"]').click();
    await diffPane
      .getByText('验证记录（未绑定计划）')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('#btn-wb-close').click();
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });

    const rosterAgents = (await d.api('GET', '/api/roster-agents')).json?.agents ?? [];
    const workerAgent = rosterAgents.find((a) => a.enabled && !a.canDelegate) ?? rosterAgents[0];
    assert.ok(workerAgent, 'Expected at least one enabled roster agent for planner-mcp smoke');
    const plannerScenario = {
      scenario: 'planner-mcp',
      proposePlan: {
        title: 'Smoke Honest Evidence',
        summary: 'Verify 5-gate Not run receipts',
        subtasks: [
          {
            id: 'st_smoke_ev',
            title: 'Inspect evidence',
            prompt: '[scenario:echo] ok',
            assigneeRosterId: workerAgent.id,
            allowPaths: ['src/smoke-m3.ts'],
            verifyCommand: 'node -e "process.exit(0)"',
          },
        ],
      },
    };
    d.setScenario({
      antigravity: plannerScenario,
      'claude-code': plannerScenario,
      codex: plannerScenario,
      opencode: plannerScenario,
      pi: plannerScenario,
    });
    await gitWsRow.hover();
    await gitWsRow.locator('button[aria-label^="新建 "][aria-label$=" 协作"]').click();
    await gitMenu.waitFor({ state: 'visible', timeout: 10_000 });
    await gitMenu.locator('[role="menuitem"]', { hasText: '新建对话' }).click();
    await page
      .locator('#center-header h1')
      .getByText(/新对话/)
      .waitFor({ state: 'visible', timeout: 10_000 });
    await composer.fill('[scenario:planner-mcp] Propose honest evidence plan');
    await page.locator('#composer-mount button', { hasText: '发送' }).click();
    await page
      .locator('#center-stream')
      .getByText('Smoke Honest Evidence')
      .waitFor({ state: 'visible', timeout: 25_000 });
    await page.keyboard.press('Control+Backslash');
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('[data-ev-tab="artifacts"]').click();
    const bundleCard = diffPane.locator('[data-testid="honest-evidence-bundle"]');
    await bundleCard.waitFor({ state: 'visible', timeout: 10_000 });
    const bundleText = (await bundleCard.textContent()) ?? '';
    for (const gateId of [
      'verify',
      'red_check',
      'holdout',
      'characterization',
      'adversarial_review',
    ]) {
      const gateText = (await bundleCard.locator(`[data-gate-id="${gateId}"]`).textContent()) ?? '';
      assert.ok(
        gateText.includes('Not run'),
        `Expected ${gateId} to show Not run, got: ${gateText}`,
      );
    }
    for (const banned of [
      '已执行',
      'Red-Checked',
      'Holdout-Passed',
      'Characterization-Matched',
      'Cross-Family Approved',
    ]) {
      assert.equal(bundleText.includes(banned), false);
    }
    await diffPane.locator('#btn-wb-close').click();
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });
    d.setScenario({});

    // 5. Group Chat via + 3-in-1 menu -> >=2 checklist -> RoomMembersModal Auto/member + Lead -> @所有人 autocomplete
    await gitWsRow.hover();
    await gitWsRow.locator('button[aria-label^="新建 "][aria-label$=" 协作"]').click();
    await gitMenu.waitFor({ state: 'visible', timeout: 10_000 });
    await gitMenu.locator('[role="menuitem"]', { hasText: '新建群聊' }).click();

    const groupModal = page.locator('[role="dialog"][aria-modal="true"]', { hasText: '新建群聊' });
    await groupModal.waitFor({ state: 'visible', timeout: 10_000 });
    const createGroupSubmit = groupModal.getByRole('button', { name: /创建群聊/ });
    assert.equal(
      await createGroupSubmit.isDisabled(),
      true,
      '<2 members must disable group create button',
    );

    const checkboxes = groupModal.locator('label.check-row input[type="checkbox"]');
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();
    assert.equal(await createGroupSubmit.isDisabled(), false);
    await createGroupSubmit.click();
    await groupModal.waitFor({ state: 'hidden', timeout: 10_000 });

    const groupMenuBtn = page.locator('#btn-group-menu', { hasText: /群聊 \(2\)/ });
    await groupMenuBtn.waitFor({ state: 'visible', timeout: 10_000 });
    // M3 A2（07 §8.4）：头部 Auto 胶囊移除，默认回复策略收进成员管理弹窗。
    assert.equal(
      ((await page.locator('#center-header').textContent()) ?? '').includes('Auto'),
      false,
      'group header must NOT render the Auto capsule (M3 A2)',
    );

    // Open RoomMembersModal via Presence v6 group menu -> verify Auto/member & Lead badge
    await groupMenuBtn.click();
    await page.locator('#menu-item-group-members').click();
    const membersModal = page.locator('[role="dialog"][aria-modal="true"]', {
      hasText: '群成员与默认回复',
    });
    await membersModal.waitFor({ state: 'visible', timeout: 10_000 });
    await membersModal.getByText('Auto 智能路由').waitFor({ state: 'visible', timeout: 10_000 });
    await membersModal.getByText('指定成员回复').waitFor({ state: 'visible', timeout: 10_000 });
    await membersModal
      .getByText('主责 Lead', { exact: true })
      .waitFor({ state: 'visible', timeout: 10_000 });
    await membersModal.getByRole('button', { name: '完成' }).click();
    await membersModal.waitFor({ state: 'hidden', timeout: 10_000 });

    // Verify @所有人 autocomplete & broadcast reply
    await composer.fill('@');
    const mentionList = page.locator('[role="listbox"][aria-label="提及成员"]');
    await mentionList.waitFor({ state: 'visible', timeout: 10_000 });
    await mentionList.getByText('@所有人').waitFor({ state: 'visible', timeout: 10_000 });
    await mentionList.getByText('@所有人').click();
    await composer.fill('@所有人 Share brief group status');
    await page.locator('#composer-mount button', { hasText: '发送' }).click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '#center-stream .turn-entry:not(.turn-entry--user):not(.turn-entry--system)',
        ).length >= 2,
      null,
      { timeout: 25_000 },
    );

    // 6. Theme toggle + Draft preservation across Settings Esc + zero "沙箱" + zero overflow
    const draftText = 'Smoke draft preserved across settings';
    await composer.fill(draftText);
    await page.locator('button.sidebar-settings-trigger').click();
    await settingsNav.waitFor({ state: 'visible', timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page
      .locator('aside[aria-label="主导航与工作空间列表"]')
      .waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await composer.inputValue(), draftText);

    // 07 §8.2 #10：主题开关已从顶栏移到 设置·通用；顶栏不再有该按钮。
    assert.equal(await page.locator('#btn-toggle-theme').count(), 0, '主题开关不得再占顶栏');
    await page.locator('button.sidebar-settings-trigger').click();
    await settingsNav.waitFor({ state: 'visible', timeout: 10_000 });
    await settingsNav.locator('[data-settings-section="general"]').click();
    await page.locator('#settings-general').waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('[data-theme-option="light"]').click();
    assert.equal(
      await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
      'light',
    );
    await page.locator('[data-theme-option="dark"]').click();
    assert.equal(
      await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
      'dark',
    );
    await page.keyboard.press('Escape');
    await page
      .locator('aside[aria-label="主导航与工作空间列表"]')
      .waitFor({ state: 'visible', timeout: 10_000 });

    assert.equal(
      (await page.evaluate(() => document.body.innerText)).includes('沙箱'),
      false,
      'Production UI must NOT contain "沙箱" wording anywhere',
    );
    await checkDelegationSurfaces(page, { width: 1440, height: 900, draft: draftText });
    await assertNoHorizontalOverflow(page, 'final 1440x900');
    await page.setViewportSize({ width: 900, height: 800 });
    await checkDelegationSurfaces(page, { width: 900, height: 800, draft: draftText });
    await assertNoHorizontalOverflow(page, 'final 900x800');

    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected console error(s): ${consoleErrors.join(' | ')}`,
    );
    assert.deepEqual(
      failedRequests,
      [],
      `Unexpected failed request(s): ${failedRequests.join(' | ')}`,
    );
    assert.deepEqual(
      badResponses,
      [],
      `Unexpected >=400 HTTP response(s): ${badResponses.join(' | ')}`,
    );

    await context.close();
    await assertConversationTypography(browser);
    process.stdout.write(
      '[browser-smoke] PASS: TokenGate, WS LIVE, 2-tab Settings, Git/Folder import, + 3-in-1 creation, Worktree diff/revert/merge/discard, OpenMaus Group Chat + RoomMembersModal + @所有人, and zero horizontal overflow (1440x900 & 900x800) verified.\n',
    );
  } finally {
    if (browser !== null) {
      await browser.close();
    }
    if (d !== null) {
      await d.dispose();
    }
  }
}

runBrowserSmoke().catch((err) => {
  process.stderr.write(`[browser-smoke] FAIL: ${err?.stack || err}\n`);
  process.exit(1);
});
