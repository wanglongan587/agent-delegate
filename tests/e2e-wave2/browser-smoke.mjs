import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { startWave2Daemon } from './harness/wave2-client.mjs';

function findSystemPlaywrightEntry() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const npxCacheDir = path.join(localAppData, 'npm-cache', '_npx');
    if (fs.existsSync(npxCacheDir)) {
      try {
        for (const ent of fs.readdirSync(npxCacheDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          candidates.push(path.join(npxCacheDir, ent.name, 'node_modules', 'playwright', 'index.mjs'));
          candidates.push(path.join(npxCacheDir, ent.name, 'node_modules', 'playwright-core', 'index.mjs'));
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
    metrics.scrollWidth <= metrics.innerWidth,
    `Horizontal overflow at ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

function seedBrowserSmokeExternalSessions(extHome, oldRepoDir) {
  const writePriv = (relPath, data) => {
    const abs = path.join(extHome, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  };
  writePriv('.codex/auth.json', { token: 'fake-codex-token' });
  writePriv('.claude/.credentials.json', { claudeAiOauth: { accessToken: 'fake-claude-token' } });
  writePriv('.pi/agent/auth.json', { anthropic: { type: 'api_key', key: 'fake-pi-key' } });
  writePriv('.pi/agent/models.json', {
    providers: {
      anthropic: { models: [{ id: 'claude-sonnet-4-5' }] },
      openai: { models: [{ id: 'gpt-5-codex' }] },
    },
  });
  writePriv('.local/share/opencode/auth.json', {
    anthropic: { type: 'api', key: 'fake-opencode-key' },
  });

  // 1. Claude Code
  const claudeProj = path.join(extHome, '.claude', 'projects', 'D--smoke-old-repo');
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.writeFileSync(
    path.join(claudeProj, 'cc_smoke_1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        uuid: 'cc_s_u1',
        parentUuid: null,
        sessionId: 'cc_smoke_1',
        cwd: oldRepoDir,
        gitBranch: 'feat/auth',
        timestamp: '2026-12-01T09:00:00.000Z',
        message: { role: 'user', content: '修复鉴权中间件并核对工作区隔离规则' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cc_s_a1',
        parentUuid: 'cc_s_u1',
        sessionId: 'cc_smoke_1',
        cwd: oldRepoDir,
        timestamp: '2026-12-01T09:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Verified auth middleware and worktree isolation boundaries.' }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 2. Codex (.jsonl.zst + ZDR encrypted_content + state_5.sqlite)
  const codexHome = path.join(extHome, '.codex');
  const codexSessionsDir = path.join(codexHome, 'sessions', '2026', '12', '02');
  fs.mkdirSync(codexSessionsDir, { recursive: true });
  const codexZstPath = path.join(codexSessionsDir, 'rollout-2026-12-02-codex_smoke_1.jsonl.zst');
  const codexLines = [
    JSON.stringify({
      timestamp: '2026-12-02T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'codex_smoke_1', cwd: oldRepoDir },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: '分析工作区隔离并发锁问题' },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:02.000Z',
      type: 'response_item',
      payload: { type: 'reasoning', encrypted_content: 'SMOKE_OPAQUE_ZDR_CIPHERTEXT' },
    }),
    JSON.stringify({
      timestamp: '2026-12-02T10:00:03.000Z',
      type: 'event_msg',
      payload: { type: 'agent_message', message: '已定位并修复锁竞争。' },
    }),
  ].join('\n') + '\n';
  fs.writeFileSync(codexZstPath, zlib.zstdCompressSync(Buffer.from(codexLines, 'utf8')));

  const codexDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  try {
    codexDb.exec(
      'CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, git_branch TEXT, model TEXT, rollout_path TEXT, created_at TEXT, updated_at INTEGER);',
    );
    codexDb
      .prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'codex_smoke_1',
        'Codex 工作区隔离调试',
        oldRepoDir,
        'fix/lock',
        'gpt-5-codex',
        codexZstPath,
        '2026-12-02T10:00:00.000Z',
        1764669603000,
      );
  } finally {
    codexDb.close();
  }

  // 3. OpenCode (opencode.db with synthetic compaction row)
  const ocDir = path.join(extHome, '.local', 'share', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'));
  try {
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    ocDb
      .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)')
      .run('oc_smoke_1', 'OpenCode 构建缓存优化', oldRepoDir, 1764660000000, 1764660010000);
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('oc_sm_1', 'oc_smoke_1', 'user', 1764660001000, JSON.stringify({ role: 'user' }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
      .run('oc_sp_1', 'oc_sm_1', 'oc_smoke_1', 1764660001000, JSON.stringify({ type: 'text', text: '优化 pnpm 构建缓存' }));
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('oc_sm_cmp', 'oc_smoke_1', 'assistant', 1764660002000, JSON.stringify({ role: 'assistant', mode: 'compaction', summary: true }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
      .run('oc_sp_cmp', 'oc_sm_cmp', 'oc_smoke_1', 1764660002000, JSON.stringify({ type: 'compaction', text: 'Synthetic compaction' }));
    ocDb
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
      .run('oc_sm_2', 'oc_smoke_1', 'assistant', 1764660003000, JSON.stringify({ role: 'assistant' }));
    ocDb
      .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
      .run('oc_sp_2', 'oc_sm_2', 'oc_smoke_1', 1764660003000, JSON.stringify({ type: 'text', text: '增量缓存已开启。' }));
  } finally {
    ocDb.close();
  }

  // 4. Pi v3 conversation tree
  const piDir = path.join(extHome, '.pi', 'agent', 'sessions', 'proj-smoke');
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, 'pi_smoke_1.jsonl'),
    [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi_smoke_1',
        timestamp: '2026-12-03T11:00:00.000Z',
        cwd: oldRepoDir,
      }),
      JSON.stringify({
        type: 'message',
        id: 'pi_s_u1',
        parentId: null,
        timestamp: '2026-12-03T11:00:01.000Z',
        message: { role: 'user', content: '设计路由树策略' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'pi_s_a1',
        parentId: 'pi_s_u1',
        timestamp: '2026-12-03T11:00:02.000Z',
        message: { role: 'assistant', content: 'Pi tree branch response.' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 5. Cursor IDE state.vscdb
  const cursorWs = path.join(extHome, 'AppData', 'Roaming', 'Cursor', 'User', 'workspaceStorage', 'ws_smoke_1');
  fs.mkdirSync(cursorWs, { recursive: true });
  fs.writeFileSync(
    path.join(cursorWs, 'workspace.json'),
    JSON.stringify({ folder: `file:///${oldRepoDir.replace(/\\/g, '/')}` }),
    'utf8',
  );
  const cursorDb = new DatabaseSync(path.join(cursorWs, 'state.vscdb'));
  try {
    cursorDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
    cursorDb
      .prepare('INSERT INTO ItemTable VALUES (?, ?)')
      .run(
        'composer.composerData',
        JSON.stringify({
          allComposers: [
            {
              composerId: 'cur_smoke_1',
              name: 'Cursor IDE 布局调试',
              createdAt: 1764750000000,
              lastUpdatedAt: 1764750050000,
              conversation: [
                { type: 1, bubbleId: 'cb_s1', text: '修复 900x800 滚动条溢出' },
                { type: 2, bubbleId: 'cb_s2', text: 'Added overflow-wrap: anywhere on paths.' },
              ],
            },
          ],
        }),
      );
  } finally {
    cursorDb.close();
  }

  // 6. Antigravity conversation_summaries.db + brain/<id>
  const agyRoot = path.join(extHome, '.gemini', 'antigravity');
  const agyBrain = path.join(agyRoot, 'brain', 'agy_smoke_1');
  fs.mkdirSync(agyBrain, { recursive: true });
  const agyDb = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
  try {
    agyDb.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_path TEXT, model TEXT, created_at TEXT, updated_at TEXT);',
    );
    agyDb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'agy_smoke_1',
        'Antigravity 架构评审',
        oldRepoDir,
        'gemini-2.5-pro',
        '2026-12-04T08:00:00.000Z',
        '2026-12-04T08:05:00.000Z',
      );
  } finally {
    agyDb.close();
  }
  fs.writeFileSync(path.join(agyBrain, 'task.md'), '# Antigravity Smoke Task\n', 'utf8');
}

async function runBrowserSmoke() {
  const { chromium } = await loadPlaywright();
  const extRoot = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-smoke-ext-')),
  );
  let d = null;
  let browser = null;

  try {
    const extHome = path.join(extRoot, 'home');
    const oldRepoDir = path.join(extRoot, 'old-repo');
    fs.mkdirSync(extHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(oldRepoDir, { recursive: true });
    seedBrowserSmokeExternalSessions(extHome, oldRepoDir);

    d = await startWave2Daemon({
      label: 'browser-smoke',
      seedAuth: false,
      env: {
        HOME: extHome,
        USERPROFILE: extHome,
        APPDATA: path.join(extHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(extHome, 'AppData', 'Local'),
        XDG_DATA_HOME: path.join(extHome, '.local', 'share'),
        XDG_CONFIG_HOME: path.join(extHome, '.config'),
        CODEX_HOME: path.join(extHome, '.codex'),
        PI_CODING_AGENT_DIR: path.join(extHome, '.pi', 'agent'),
        AGENT_DELEGATE_AUTO_SCAN_NATIVE_SESSIONS: '0',
      },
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

    // 1. TokenGate bypass -> Studio shell rendered + #token= scrubbed + WS LIVE
    await page.locator('aside#left-sidebar').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('main#center-pane').waitFor({ state: 'visible', timeout: 10_000 });

    const locationCheck = await page.evaluate(() => ({
      hash: window.location.hash,
      search: window.location.search,
      storedToken: window.sessionStorage.getItem('agent_delegate_daemon_token'),
    }));
    assert.equal(locationCheck.hash, '', `Expected #token= scrubbed from URL hash, got ${locationCheck.hash}`);
    assert.equal(locationCheck.search, '', `Expected empty URL query, got ${locationCheck.search}`);
    assert.equal(locationCheck.storedToken, d.token);

    // Verify WS connection reaches LIVE in Settings -> Engines, 4 executable drivers + 2 readonly integrations, and zero "沙箱" wording
    await page.locator('button.sidebar-health-trigger').click();
    await page.locator('aside[aria-label="设置导航栏"]').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const settingsEl = document.querySelector('#view-settings');
        const txt = settingsEl?.textContent ?? '';
        return (
          txt.includes('WebSocket: LIVE') &&
          txt.includes('Claude Code') &&
          txt.includes('OpenAI Codex') &&
          txt.includes('OpenCode') &&
          txt.includes('Pi Coding Agent') &&
          txt.includes('Cursor IDE') &&
          txt.includes('Google Antigravity') &&
          txt.includes('仅只读索引与资产同步集成 · 不参与命令执行') &&
          txt.includes('已探测')
        );
      },
      null,
      { timeout: 15_000 },
    );
    const enginesText = await page.locator('#view-settings').textContent();
    assert.equal(
      (enginesText ?? '').includes('沙箱'),
      false,
      'EnginesView must NOT contain "沙箱" wording',
    );
    await page.keyboard.press('Escape');
    await page.locator('aside[aria-label="主导航与工作空间列表"]').waitFor({ state: 'visible', timeout: 10_000 });

    // 2. Real empty state -> Zero-config Git repo import & Non-Git office folder import
    const emptyGuide = page.locator('section[aria-label="导入工作目录引导"]');
    await emptyGuide.waitFor({ state: 'visible', timeout: 10_000 });

    const gitRepo = d.createGitRepo({ label: 'smoke-git' });
    gitRepo.writeFile('.gitignore', '.env.local\n');
    gitRepo.writeFile('.worktreeinclude', '.env.local\n');
    gitRepo.git(['add', '.gitignore', '.worktreeinclude']);
    gitRepo.git(['commit', '-m', 'chore: add worktreeinclude']);
    gitRepo.writeFile('.env.local', 'SMOKE_ENV=1\n');

    const officeDir = path.join(d.isolatedTmp, 'Q4-PRD-Office');
    fs.mkdirSync(officeDir, { recursive: true });
    fs.writeFileSync(path.join(officeDir, 'CLAUDE.md'), '# Q4 PRD Rules\n', 'utf8');

    // Import Git repo
    await emptyGuide.getByRole('button', { name: '导入本地项目或文档目录' }).click();
    const importDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await importDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await importDialog.locator('#input-import-path').fill(gitRepo.repoDir);
    await importDialog.getByRole('button', { name: '自动探测并导入' }).click();
    await importDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    await page.locator('#topbar-breadcrumb').getByText('main').waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('#btn-worktree-gc').waitFor({ state: 'visible', timeout: 10_000 });

    // Import Non-Git office folder -> hides WT & branch, maps review vocab
    await page.locator('#left-sidebar').getByRole('button', { name: '导入' }).click();
    await importDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await importDialog.locator('#input-import-path').fill(officeDir);
    await importDialog.getByRole('button', { name: '自动探测并导入' }).click();
    await importDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    await page
      .locator('#topbar-breadcrumb')
      .getByText('本地文档目录 · 原地读写')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('#btn-worktree-gc').waitFor({ state: 'detached', timeout: 10_000 });

    // Modify office file on disk and toggle Diff pane open via Ctrl+\ to verify office review vocabulary & pure-JS folder diff
    fs.writeFileSync(path.join(officeDir, 'CLAUDE.md'), '# Q4 PRD Rules\nUpdated office draft line\n', 'utf8');
    await page.keyboard.press('Control+Backslash');
    const diffPane = page.locator('#diff-pane');
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    const officeDiffText = await diffPane.textContent();
    assert.match(officeDiffText ?? '', /文档修订对比/);
    assert.match(officeDiffText ?? '', /行内修订/);
    assert.match(officeDiffText ?? '', /双栏对照/);
    assert.match(officeDiffText ?? '', /确认全部修订/);

    const officeScopeSelect = diffPane.locator('select[aria-label="选择审阅作用域"]');
    await officeScopeSelect.selectOption('working_tree');
    await diffPane.locator('[data-diff-path="CLAUDE.md"]').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.getByRole('button', { name: '双栏对照' }).click();
    await diffPane.locator('.diff-split-grid').first().waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.getByRole('button', { name: '行内修订' }).click();
    await diffPane.locator('.diff-code-table').first().waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      (await page.evaluate(() => document.body.innerText)).includes('沙箱'),
      false,
      'Office Diff workbench must NOT contain "沙箱" wording',
    );

    await page.keyboard.press('Control+Backslash');
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });

    // 3. Switch back to Git workspace -> Thread & RFC creation + Pin/Unpin + Smart auto-collapse diff pane (Ctrl+\)
    const gitWsBtn = page.locator('#left-sidebar button.ws-header', { hasText: 'repo' }).first();
    await gitWsBtn.click();
    await page.locator('#btn-worktree-gc').waitFor({ state: 'visible', timeout: 10_000 });

    // Create normal thread via sidebar top action
    await page.locator('#left-sidebar button.sidebar-action-btn', { hasText: '新建对话' }).click();
    await page.locator('#center-header h1').getByText(/新对话/).waitFor({ state: 'visible', timeout: 10_000 });

    // Verify UnifiedComposer Role · Model · Effort selector hides 'xhigh' on claude-code (Main Planner)
    // and displays 'xhigh' when switching to a codex role (Backend Executor), driven by real /api/drivers/models.
    const roleCapsuleBtn = page.locator('#composer-mount button.capsule-btn', { hasText: 'Main Planner' });
    await roleCapsuleBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await roleCapsuleBtn.click();
    const roleMenu = page.locator('[role="menu"][aria-label="选择角色与会话模型"]');
    await roleMenu.waitFor({ state: 'visible', timeout: 10_000 });
    const effortGroup = roleMenu.locator('[role="group"][aria-label="本会话推理强度覆盖"]');
    await effortGroup.getByRole('button', { name: 'high', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      await effortGroup.getByRole('button', { name: 'xhigh', exact: true }).count(),
      0,
      'Claude Code role must hide unsupported xhigh effort option',
    );

    // Switch to Codex specialist role (Backend Executor) -> 'xhigh' must appear
    await roleMenu.locator('button.pop-item', { hasText: 'Backend Executor' }).click();
    await roleMenu.waitFor({ state: 'hidden', timeout: 10_000 });
    const codexCapsuleBtn = page.locator('#composer-mount button.capsule-btn', { hasText: 'Backend Executor' });
    await codexCapsuleBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await codexCapsuleBtn.click();
    await roleMenu.waitFor({ state: 'visible', timeout: 10_000 });
    await effortGroup.getByRole('button', { name: 'xhigh', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      await effortGroup.getByRole('button', { name: 'xhigh', exact: true }).count(),
      1,
      'Codex role must display xhigh effort option',
    );
    await codexCapsuleBtn.click();
    await roleMenu.waitFor({ state: 'hidden', timeout: 10_000 });

    // M3 Git Diff Workbench + Keep/Undo + Inline Comment Anchor + WorktreeGcDialog (15-slot LRU)
    const composer = page.locator('#composer-input');
    await composer.fill('[scenario:worktree-edit] [edit:src/smoke-m3.ts] Create M3 smoke diff file');
    await page.locator('#composer-mount button', { hasText: '发送' }).click();

    await page.locator('#center-stream').getByText('Wrote src/smoke-m3.ts').waitFor({ state: 'visible', timeout: 25_000 });
    await page.locator('#center-header button', { hasText: '展开审阅' }).click();

    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    const smokeFileBlock = diffPane.locator('[data-diff-path="src/smoke-m3.ts"]');
    await smokeFileBlock.waitFor({ state: 'visible', timeout: 15_000 });

    const gitDiffHeaderText = await diffPane.locator('.diff-header').textContent();
    assert.match(gitDiffHeaderText ?? '', /代码 Diff 审阅/);

    // Verify 4-scope select & Unified/Split toggle
    const gitScopeSelect = diffPane.locator('select[aria-label="选择审阅作用域"]');
    const scopeOptionValues = await gitScopeSelect
      .locator('option')
      .evaluateAll((opts) => opts.map((o) => o.value));
    assert.ok(scopeOptionValues.includes('last_turn'));
    assert.ok(scopeOptionValues.includes('all_plan'));
    assert.ok(scopeOptionValues.includes('working_tree'));
    await gitScopeSelect.selectOption('working_tree');
    await smokeFileBlock.waitFor({ state: 'visible', timeout: 10_000 });
    await gitScopeSelect.selectOption('last_turn');
    await smokeFileBlock.waitFor({ state: 'visible', timeout: 10_000 });

    const viewGroup = diffPane.locator('[role="group"][aria-label="对比视图模式"]');
    await viewGroup.getByRole('button', { name: 'Split' }).click();
    await smokeFileBlock.locator('.diff-split-grid').first().waitFor({ state: 'visible', timeout: 10_000 });
    await viewGroup.getByRole('button', { name: 'Unified' }).click();
    await smokeFileBlock.locator('.diff-code-table').first().waitFor({ state: 'visible', timeout: 10_000 });

    // Non-blocking Keep + Cancel Keep mark
    await smokeFileBlock.locator('.diff-file-head').getByRole('button', { name: 'Keep' }).click();
    await smokeFileBlock.locator('.diff-file-head').getByRole('button', { name: '取消保留' }).waitFor({ state: 'visible', timeout: 10_000 });
    await smokeFileBlock.locator('.diff-file-head').getByRole('button', { name: '取消保留' }).click();
    await smokeFileBlock.locator('.diff-file-head').getByRole('button', { name: 'Keep' }).waitFor({ state: 'visible', timeout: 10_000 });

    // Inline + comment anchor -> adds anchor pill to UnifiedComposer
    await smokeFileBlock.locator('.diff-line').first().hover();
    await smokeFileBlock.locator('.diff-line-add-btn').first().click({ force: true });
    const inlineCommentInput = smokeFileBlock.locator('#inline-comment-input');
    await inlineCommentInput.waitFor({ state: 'visible', timeout: 10_000 });
    await inlineCommentInput.fill('Check M3 smoke anchor');
    await smokeFileBlock.getByRole('button', { name: '添加至返工输入框' }).click();
    const anchorPill = page.locator('#composer-mount .anchor-pill', { hasText: 'smoke-m3.ts:L' });
    await anchorPill.waitFor({ state: 'visible', timeout: 10_000 });
    await anchorPill.locator('button[aria-label="移除批注"]').click();
    await anchorPill.waitFor({ state: 'detached', timeout: 10_000 });

    // #btn-worktree-gc -> <WorktreeGcDialog />
    await page.locator('#btn-worktree-gc').click();
    const gcDialog = page.locator('[role="dialog"][aria-modal="true"]', {
      hasText: '双层隔离工作树与快照回收',
    });
    await gcDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () => /[1-9]\d*\s*\/\s*15/.test(document.querySelector('[role="dialog"]')?.textContent ?? ''),
      null,
      { timeout: 10_000 },
    );
    const gcText = await gcDialog.textContent();
    assert.match(gcText ?? '', /[1-9]\d*\s*\/\s*15/);
    assert.match(gcText ?? '', /\.env\.local/);
    assert.equal((gcText ?? '').includes('沙箱'), false, 'WorktreeGcDialog must NOT contain "沙箱"');
    await gcDialog.getByRole('button', { name: '完成' }).click();
    await gcDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.waitForFunction(
      () => /[1-9]\d*\/15 WT/.test(document.querySelector('#top-wt-label')?.textContent ?? ''),
      null,
      { timeout: 10_000 },
    );

    // Create RFC review room via workspace overflow menu
    const gitWsRow = page.locator('#left-sidebar .ws-header-row', { hasText: 'repo' }).first();
    await gitWsRow.hover();
    await gitWsRow.locator('button[aria-label$="更多操作"]').click();
    await page.locator('#left-sidebar [role="menuitem"]', { hasText: '新建方案评审室' }).click();
    await page.locator('#center-header h1').getByText(/方案评审室/).waitFor({ state: 'visible', timeout: 10_000 });

    // Verify RFC room header rule controls (debate / audit / roundtable)
    const headerRuleGroup = page.locator('#center-header [role="group"][aria-label="评审室模式"]');
    await headerRuleGroup.getByRole('button', { name: '红蓝对抗' }).waitFor({ state: 'visible', timeout: 10_000 });
    await headerRuleGroup.getByRole('button', { name: '边界挑刺' }).waitFor({ state: 'visible', timeout: 10_000 });
    await headerRuleGroup.getByRole('button', { name: '自由研讨' }).waitFor({ state: 'visible', timeout: 10_000 });

    // Post an RFC topic message so RfcFooterControls renders with rule controls + 收敛并锁定决议
    await composer.fill('Discuss M2 API boundary and error recovery');
    await page.locator('#composer-mount button', { hasText: '发送' }).click();
    const rfcFooter = page.locator('[aria-label="评审室议事控制"]');
    await rfcFooter.waitFor({ state: 'visible', timeout: 10_000 });
    await rfcFooter.locator('[role="group"][aria-label="切换评审议事规则"]').getByRole('button', { name: '红蓝对抗' }).waitFor({ state: 'visible', timeout: 10_000 });
    await rfcFooter.locator('[role="group"][aria-label="切换评审议事规则"]').getByRole('button', { name: '边界挑刺' }).waitFor({ state: 'visible', timeout: 10_000 });
    await rfcFooter.locator('[role="group"][aria-label="切换评审议事规则"]').getByRole('button', { name: '自由研讨' }).waitFor({ state: 'visible', timeout: 10_000 });
    await rfcFooter.getByRole('button', { name: '收敛并锁定决议' }).waitFor({ state: 'visible', timeout: 10_000 });

    // Smart auto-collapse diff pane on RFC room + Ctrl+\ toggle
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.keyboard.press('Control+Backslash');
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await page.keyboard.press('Control+Backslash');
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });

    // Pin & Unpin RFC thread
    const rfcRow = page.locator('#left-sidebar .thread-row:not(.thread-row--pinned)', { hasText: '方案评审室' }).first();
    await rfcRow.hover();
    await rfcRow.locator('button[aria-label^="置顶 "]').click();
    const pinnedHeading = page.locator('#left-sidebar .sidebar-section-head', { hasText: '置顶' });
    await pinnedHeading.waitFor({ state: 'visible', timeout: 10_000 });

    const pinnedRow = page.locator('#left-sidebar .thread-row--pinned', { hasText: '方案评审室' }).first();
    await pinnedRow.hover();
    await pinnedRow.locator('button[aria-label^="取消置顶 "]').click();
    await pinnedHeading.waitFor({ state: 'detached', timeout: 10_000 });

    // 4. Two-tier Settings transition (Settings -> Esc / Back preserves composerDraft) & RosterView zero "沙箱" check
    const draftText = 'Smoke draft preserved across settings';
    await composer.fill(draftText);
    assert.equal(await composer.inputValue(), draftText);

    await page.locator('button.sidebar-settings-trigger').click();
    await page.locator('aside[aria-label="设置导航栏"]').waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('aside[aria-label="设置导航栏"] button', { hasText: '角色工坊' }).click();
    await page.locator('#view-settings').getByRole('heading', { name: 'Main Planner' }).waitFor({ state: 'visible', timeout: 10_000 });
    const rosterText = await page.locator('#view-settings').textContent();
    assert.equal(
      (rosterText ?? '').includes('沙箱'),
      false,
      'RosterView must NOT contain "沙箱" wording',
    );

    await page.keyboard.press('Escape');
    await page.locator('aside[aria-label="主导航与工作空间列表"]').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await composer.inputValue(), draftText);

    await page.locator('button.sidebar-settings-trigger').click();
    await page.locator('button.sidebar-back-btn').click();
    await page.locator('aside[aria-label="主导航与工作空间列表"]').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await composer.inputValue(), draftText);

    // 5. Light / Dark theme toggle
    const themeBtn = page.locator('#btn-toggle-theme');
    await themeBtn.click(); // system -> light
    const lightTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    assert.equal(lightTheme, 'light');
    await themeBtn.click(); // light -> dark
    const darkTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    assert.equal(darkTheme, 'dark');

    // 5b. Silent Git Init upgrade on Q4-PRD-Office -> kind='git', unlocks #btn-worktree-gc + Worktree switcher
    const officeWsBtn = page.locator('#left-sidebar button.ws-header', { hasText: 'Q4-PRD-Office' }).first();
    await officeWsBtn.click();
    await page
      .locator('#topbar-breadcrumb')
      .getByText('本地文档目录 · 原地读写')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('#left-sidebar button.sidebar-action-btn', { hasText: '新建对话' }).click();
    const silentInitBtn = page.locator('#composer-mount button.capsule-btn', {
      hasText: '开启并发隔离保护 (静默 git init)',
    });
    await silentInitBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await silentInitBtn.click();
    const silentInitModal = page.locator('[role="dialog"][aria-modal="true"]', {
      hasText: '开启并发隔离保护 (静默 git init)',
    });
    await silentInitModal.waitFor({ state: 'visible', timeout: 10_000 });
    await silentInitModal.getByRole('button', { name: '确认初始化并开启隔离' }).click();
    await silentInitModal.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.locator('#topbar-breadcrumb').getByText('main').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('#btn-worktree-gc').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      (await page.evaluate(() => document.body.innerText)).includes('沙箱'),
      false,
      'Production UI must NOT contain "沙箱" wording anywhere',
    );

    // 5c. M4 External Session Library (#view-sessions) — Ctrl+2, 6-source scan, CJK search, ZDR/compaction/Cursor checks, BriefingHandoffDialog, and responsive 1440x900 & 900x800
    await page.keyboard.press('Control+2');
    const sessionsView = page.locator('#view-sessions');
    await sessionsView.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () => !document.querySelector('#view-sessions')?.classList.contains('is-inactive'),
      null,
      { timeout: 10_000 },
    );

    // Open & close 扫描根目录 modal cleanly
    await sessionsView.getByRole('button', { name: '扫描根目录' }).click();
    const scanRootsModal = page.locator('[role="dialog"][aria-modal="true"]', {
      hasText: '配置只读扫描根目录',
    });
    await scanRootsModal.waitFor({ state: 'visible', timeout: 10_000 });
    await scanRootsModal.getByRole('button', { name: '取消' }).click();
    await scanRootsModal.waitFor({ state: 'hidden', timeout: 10_000 });

    // Click 增量扫描 and wait for all 6 sources
    await sessionsView.getByRole('button', { name: '增量扫描' }).click();
    await page.waitForFunction(
      () => {
        const view = document.querySelector('#view-sessions');
        const txt = view?.textContent ?? '';
        return (
          txt.includes('共 6 条') &&
          txt.includes('Claude Code') &&
          txt.includes('OpenAI Codex') &&
          txt.includes('OpenCode') &&
          txt.includes('Pi v3') &&
          txt.includes('Cursor IDE') &&
          txt.includes('Antigravity 2.0')
        );
      },
      null,
      { timeout: 15_000 },
    );

    // CJK FTS5 >= 3 chars ("工作区隔离") & 1..2 char fallback ("鉴权")
    const ftsInput = sessionsView.locator('#input-fts-search');
    await ftsInput.fill('工作区隔离');
    await page.waitForFunction(
      () => document.querySelectorAll('#view-sessions .session-row').length === 2,
      null,
      { timeout: 10_000 },
    );
    await ftsInput.fill('鉴权');
    await page.waitForFunction(
      () => {
        const rows = document.querySelectorAll('#view-sessions .session-row');
        return rows.length === 1 && (rows[0]?.textContent ?? '').includes('Claude Code');
      },
      null,
      { timeout: 10_000 },
    );
    await ftsInput.fill('');
    await page.waitForFunction(
      () => document.querySelectorAll('#view-sessions .session-row').length === 6,
      null,
      { timeout: 10_000 },
    );

    // Verify Codex ZDR badge
    await sessionsView.locator('.session-row', { hasText: 'OpenAI Codex' }).first().click();
    await sessionsView
      .locator('.session-transcript-item')
      .getByText('· ZDR 加密推理块（只读跳过）', { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    // Verify OpenCode compaction badge
    await sessionsView.locator('.session-row', { hasText: 'OpenCode' }).first().click();
    await sessionsView
      .locator('.session-transcript-item')
      .getByText(/已过滤 1 条合成压缩行/)
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });

    // Verify Cursor IDE disabled Safe Fork button & closed storage notice
    await sessionsView.locator('.session-row', { hasText: 'Cursor IDE' }).first().click();
    await sessionsView.getByText(/封闭 IDE 存储提示/).waitFor({ state: 'visible', timeout: 10_000 });
    const safeForkBtn = sessionsView.getByRole('button', { name: '安全分叉恢复' });
    assert.equal(await safeForkBtn.isDisabled(), true, 'Cursor IDE Safe Fork button must be disabled');

    // Verify zero "沙箱" and zero horizontal overflow at 1440x900 & 900x800 in #view-sessions
    assert.equal(
      ((await sessionsView.textContent()) ?? '').includes('沙箱'),
      false,
      'SessionsView must NOT contain "沙箱" wording',
    );
    await assertNoHorizontalOverflow(page, 'sessions 1440x900');

    await page.setViewportSize({ width: 900, height: 800 });
    await assertNoHorizontalOverflow(page, 'sessions 900x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Open <BriefingHandoffDialog /> -> verify real UTF-8 byte counter (2-4 KiB) -> handoff -> returns to #view-workspaces
    await sessionsView.getByRole('button', { name: '生成简报转交' }).click();
    const handoffDialog = page.locator('[role="dialog"][aria-modal="true"]', {
      hasText: '生成简报转交',
    });
    await handoffDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
        const txt = dlg?.textContent ?? '';
        const m = /(\d+\.\d{2})\s*KiB\s*·\s*2–4 KiB 确定性简报/.exec(txt);
        if (!m) return false;
        const kib = Number(m[1]);
        return kib >= 2.0 && kib <= 4.0;
      },
      null,
      { timeout: 10_000 },
    );
    assert.equal(
      ((await handoffDialog.textContent()) ?? '').includes('沙箱'),
      false,
      'BriefingHandoffDialog must NOT contain "沙箱" wording',
    );
    await handoffDialog.getByRole('button', { name: '确认交接并启动' }).click();
    await handoffDialog.waitFor({ state: 'hidden', timeout: 15_000 });
    await page.waitForFunction(
      () => document.querySelector('#view-sessions')?.classList.contains('is-inactive') === true,
      null,
      { timeout: 10_000 },
    );
    await page.locator('#center-stream').getByText(/跨工具会话交接简报/).waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('#center-stream .msg-row--agent, #center-stream [data-sender-type="agent"]').length >= 1 ||
        (document.querySelector('#center-stream')?.textContent ?? '').includes('Fresh session') ||
        (document.querySelector('#center-stream')?.textContent ?? '').includes('已完成'),
      null,
      { timeout: 20_000 },
    ).catch(() => {});

    // 6. Responsive zero horizontal overflow at BOTH 1440x900 AND 900x800
    await assertNoHorizontalOverflow(page, '1440x900');

    await page.setViewportSize({ width: 900, height: 800 });
    const splitSwitch = page.locator('#split-pane-switch');
    await splitSwitch.waitFor({ state: 'visible', timeout: 10_000 });
    await assertNoHorizontalOverflow(page, '900x800 (stream)');

    await splitSwitch.getByRole('button', { name: '审阅' }).click();
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await assertNoHorizontalOverflow(page, '900x800 (diff)');

    await splitSwitch.getByRole('button', { name: '对话' }).click();
    await page.locator('#center-pane').waitFor({ state: 'visible', timeout: 10_000 });
    await assertNoHorizontalOverflow(page, '900x800 (back to stream)');
    await page.setViewportSize({ width: 1440, height: 900 });

    // 7. M5 UI flows: 资产同步 (#view-assets), 场景预设 (Ctrl+3 ScenariosView), & live ScenarioReceiptRail + ReceiptPopover
    await gitWsBtn.click();
    await page.locator('#left-sidebar button.sidebar-action-btn', { hasText: '新建对话' }).click();
    await page.locator('#center-header h1').getByText(/新对话/).waitFor({ state: 'visible', timeout: 10_000 });

    // 7a. Click 资产同步 -> #view-assets (Skills Matrix, BackupsPopover, MCP Hub tab, Memory Rules tab)
    await page.locator('#left-sidebar button.sidebar-assets-trigger').click();
    const assetsView = page.locator('#view-assets');
    await assetsView.waitFor({ state: 'visible', timeout: 10_000 });
    await assetsView.getByText(/跨 6 类本地工具技能分发矩阵/).waitFor({ state: 'visible', timeout: 10_000 });
    for (const cliLabel of ['Claude', 'Codex', 'OpenCode', 'Pi', 'Cursor', 'Antigravity']) {
      await assetsView.locator('table.matrix-table thead th', { hasText: cliLabel }).first().waitFor({ state: 'visible', timeout: 10_000 });
    }

    // BackupsPopover ("回滚快照 (0/30)" or count)
    await assetsView.getByRole('button', { name: /回滚快照/ }).click();
    const backupsPopover = assetsView.locator('section[aria-label="资产同步回滚快照（最多 30 份）"]');
    await backupsPopover.waitFor({ state: 'visible', timeout: 10_000 });
    assert.match((await backupsPopover.textContent()) ?? '', /滚动回滚快照 \(\d+\/30\)/);
    await backupsPopover.getByRole('button', { name: '关闭快照面板' }).click();
    await backupsPopover.waitFor({ state: 'detached', timeout: 10_000 });

    assert.equal(
      ((await assetsView.textContent()) ?? '').includes('沙箱'),
      false,
      'AssetsView Skills tab must NOT contain "沙箱" wording',
    );
    await assertNoHorizontalOverflow(page, 'assets-skills 1440x900');
    await page.setViewportSize({ width: 900, height: 800 });
    await assertNoHorizontalOverflow(page, 'assets-skills 900x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    // MCP Hub tab
    await assetsView.getByRole('tab', { name: /MCP Hub/ }).click();
    await assetsView.getByText(/Delegate MCP Hub 与 AST 跨端配置同步/).waitFor({ state: 'visible', timeout: 10_000 });
    await assetsView.getByText(/仅保存环境变量名，绝不落盘明文密钥/).waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      ((await assetsView.textContent()) ?? '').includes('沙箱'),
      false,
      'AssetsView MCP tab must NOT contain "沙箱" wording',
    );
    await assertNoHorizontalOverflow(page, 'assets-mcp 1440x900');
    await page.setViewportSize({ width: 900, height: 800 });
    await assertNoHorizontalOverflow(page, 'assets-mcp 900x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Memory Rules tab + create real memory block
    await assetsView.getByRole('tab', { name: /记忆与规则/ }).click();
    await assetsView.getByText(/跨端记忆与规则护栏/).waitFor({ state: 'visible', timeout: 10_000 });
    await assetsView.getByText(/Codex 启用总量上限 \(32 KiB\)/).waitFor({ state: 'visible', timeout: 10_000 });
    await assetsView.getByRole('button', { name: '新建记忆块' }).click();
    await assetsView.locator('#mem-block-name').fill('smoke-m5-rule');
    await assetsView.locator('#mem-block-title').fill('M5 Smoke Rule');
    await assetsView.locator('#mem-block-content').fill('# M5 Smoke Rule\nVerify live receipt.\n');
    await assetsView.getByRole('button', { name: '创建记忆块' }).click();
    await assetsView.locator('.memory-list-col').getByText('M5 Smoke Rule').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      ((await assetsView.textContent()) ?? '').includes('沙箱'),
      false,
      'AssetsView Memory tab must NOT contain "沙箱" wording',
    );
    await assertNoHorizontalOverflow(page, 'assets-memory 1440x900');
    await page.setViewportSize({ width: 900, height: 800 });
    await assertNoHorizontalOverflow(page, 'assets-memory 900x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    // 7b. Switch to 场景预设 (Ctrl+3) -> ScenariosView inside #view-settings
    await page.keyboard.press('Control+3');
    const settingsView = page.locator('#view-settings');
    await settingsView.getByText('业务场景动态装配').waitFor({ state: 'visible', timeout: 10_000 });
    await settingsView.getByText(/工作区隔离配置/).first().waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      ((await settingsView.textContent()) ?? '').includes('沙箱'),
      false,
      'ScenariosView must NOT contain "沙箱" wording',
    );
    await assertNoHorizontalOverflow(page, 'settings-scenarios 1440x900');
    await page.setViewportSize({ width: 900, height: 800 });
    await assertNoHorizontalOverflow(page, 'settings-scenarios 900x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Create custom scenario mounting M5 Smoke Rule and activate on current channel
    await settingsView.getByRole('button', { name: '新建业务场景' }).click();
    await settingsView.locator('#scenario-name-input').fill('M5 Smoke Scenario');
    const memRow = settingsView.locator('label.check-row', { hasText: 'M5 Smoke Rule' }).first();
    await memRow.waitFor({ state: 'visible', timeout: 10_000 });
    await memRow.locator('input[type="checkbox"]').check();
    await settingsView.getByRole('button', { name: '创建业务场景' }).click();
    const activateScenBtn = settingsView.getByRole('button', { name: '在当前对话激活' });
    await activateScenBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await activateScenBtn.click();

    // 7c. Back in #view-workspaces -> ScenarioReceiptRail + real live receipt + ReceiptPopover
    const scenarioRail = page.locator('[aria-label="当前业务场景与上下文交付回执"]');
    await scenarioRail.waitFor({ state: 'visible', timeout: 10_000 });
    await scenarioRail.getByText('M5 Smoke Scenario').waitFor({ state: 'visible', timeout: 10_000 });
    await scenarioRail.getByText(/工作区隔离配置/).waitFor({ state: 'visible', timeout: 10_000 });

    await composer.fill('[scenario:happy-tools] Verify live scenario receipt');
    await page.locator('#composer-mount button', { hasText: '发送' }).click();
    await page.locator('#center-stream').getByText('Read README.md and completed tool execution.').waitFor({ state: 'visible', timeout: 25_000 });
    await scenarioRail.getByText(/已注入/).waitFor({ state: 'visible', timeout: 15_000 });

    const receiptBtn = scenarioRail.getByRole('button', { name: /回执 \d+\/\d+ 已验证/ });
    await receiptBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await receiptBtn.click();
    const receiptPop = page.locator('#pop-receipt');
    await receiptPop.waitFor({ state: 'visible', timeout: 10_000 });
    await receiptPop.getByText('工作区隔离配置').waitFor({ state: 'visible', timeout: 10_000 });
    await receiptPop.getByText('M5 Smoke Rule').waitFor({ state: 'visible', timeout: 10_000 });
    await receiptPop.getByText('已注入 (injected)').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      ((await receiptPop.textContent()) ?? '').includes('沙箱'),
      false,
      'ReceiptPopover must NOT contain "沙箱" wording',
    );
    await receiptPop.getByRole('button', { name: '关闭回执详情' }).click();
    await receiptPop.waitFor({ state: 'detached', timeout: 10_000 });

    assert.equal(
      (await page.evaluate(() => document.body.innerText)).includes('沙箱'),
      false,
      'M5 Studio UI must NOT contain "沙箱" wording anywhere',
    );
    await assertNoHorizontalOverflow(page, 'workspaces-m5-receipt 1440x900');
    await page.setViewportSize({ width: 900, height: 800 });
    await assertNoHorizontalOverflow(page, 'workspaces-m5-receipt 900x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console error(s): ${consoleErrors.join(' | ')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed request(s): ${failedRequests.join(' | ')}`);
    assert.deepEqual(badResponses, [], `Unexpected >=400 HTTP response(s): ${badResponses.join(' | ')}`);

    await context.close();
    process.stdout.write(
      '[browser-smoke] PASS: v4 Studio auth, WS LIVE, zero-config Git & Office import, thread/RFC + Pin/Unpin + Ctrl+\\, two-tier Settings draft preservation, Light/Dark theme, M4 #view-sessions, M5 #view-assets / ScenariosView (Ctrl+3) / ScenarioReceiptRail + ReceiptPopover, and zero horizontal overflow (1440x900 & 900x800) verified.\n',
    );
  } finally {
    if (browser !== null) {
      await browser.close();
    }
    if (d !== null) {
      await d.dispose();
    }
    fs.rmSync(extRoot, { recursive: true, force: true });
  }
}

runBrowserSmoke().catch((err) => {
  process.stderr.write(`[browser-smoke] FAIL: ${err?.stack || err}\n`);
  process.exit(1);
});
