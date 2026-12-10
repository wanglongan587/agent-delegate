import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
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
    const mod = await import(pathToFileURL(path.resolve(explicitPath)).href);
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
  throw new Error('Unable to locate playwright or playwright-core.');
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

function gitSync(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

async function runFileWorkbenchE2E() {
  const { chromium } = await loadPlaywright();
  const screenshotDir = process.env.WORKBENCH_E2E_SCREENSHOT_DIR || '';
  let d = null;
  let browser = null;

  try {
    d = await startWave2Daemon({
      label: 'file-workbench-e2e',
      seedAuth: false,
    });

    // Seed rich files in Git repo (Markdown with GFM table + task list + local PNG, TS code, dirs)
    const gitRepo = d.createGitRepo({ label: 'wb-e2e' });
    const repoDir = gitRepo.repoDir;
    fs.mkdirSync(path.join(repoDir, 'docs', 'img'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    fs.writeFileSync(path.join(repoDir, 'docs', 'img', 'arch.png'), pngBytes);
    fs.writeFileSync(
      path.join(repoDir, 'AGENTS.md'),
      [
        '# 项目总览与验收手册',
        '',
        '![架构示意图](./docs/img/arch.png)',
        '',
        '| 交付物 | 路径 | 状态 |',
        '| :--- | :--- | :---: |',
        '| 指南文档 | `docs/GUIDE.md` | 已就绪 |',
        '| 核心源码 | `src/app.ts:2` | 已就绪 |',
        '',
        '- [x] 完成零依赖 GFM 表格与任务列表渲染',
        '- [ ] 持续迭代优化',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'GUIDE.md'),
      '# 架构指南\n\n点击返回 [AGENTS](../AGENTS.md)。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.ts'),
      [
        'export interface WorkbenchConfig {',
        '  readonly title: string; // target line 2',
        '  readonly maxTabs: number;',
        '}',
        '',
        'export function createConfig(): WorkbenchConfig {',
        '  return { title: "Codex Workbench", maxTabs: 12 };',
        '}',
      ].join('\n'),
      'utf8',
    );
    gitSync(repoDir, ['add', '.']);
    gitSync(repoDir, ['commit', '-m', 'seed workbench fixtures']);

    // Seed Non-Git folder workspace
    const folderDir = path.join(d.isolatedTmp, 'NonGit-PRD');
    fs.mkdirSync(path.join(folderDir, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(folderDir, 'specs', 'PRD.md'), '# Q4 PRD\n\nInitial draft\n', 'utf8');

    // Seed External safe reference file outside workspace
    const extDir = path.join(d.isolatedTmp, 'external-refs');
    fs.mkdirSync(extDir, { recursive: true });
    const extSpecPath = path.join(extDir, 'external-spec.md');
    fs.writeFileSync(extSpecPath, '# 外部只读规范\n\n来自工作区外的工具溯源文档。\n', 'utf8');

    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];
    const badResponses = [];
    const rawRequestUrls = [];

    try {
      browser = await chromium.launch({ headless: true });
    } catch (firstErr) {
      const fallbackExec = resolveFallbackBrowserExecutable();
      if (fallbackExec !== null) {
        browser = await chromium.launch({ headless: true, executablePath: fallbackExec });
      } else {
        throw firstErr;
      }
    }

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('request', (req) => {
      if (req.url().includes('/files/raw')) rawRequestUrls.push(req.url());
    });
    page.on('requestfailed', (req) => failedRequests.push(`${req.method()} ${req.url()}`));
    page.on('response', (res) => {
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
    });

    // Authenticate via #token=
    await page.goto(`${d.baseUrl}/#token=${encodeURIComponent(d.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('#left-sidebar').waitFor({ state: 'visible', timeout: 15_000 });

    // Import Git repo via API + Folder workspace via API
    const gitWsRes = await d.api('POST', '/api/workspaces', {
      name: 'agent-delegate-e2e',
      kind: 'git',
      repoPath: repoDir,
    });
    assert.equal(gitWsRes.status, 201);
    const gitWs = gitWsRes.json.workspace;

    const folderWsRes = await d.api('POST', '/api/workspaces', {
      name: 'NonGit-PRD',
      kind: 'folder',
      repoPath: folderDir,
    });
    assert.equal(folderWsRes.status, 201);

    // Wait for startup preset/doctor binding so fake CLI adapters are enabled
    await d.waitUntil(async () => {
      const r = await d.api('GET', '/api/roster-agents');
      return Array.isArray(r.json?.agents) && r.json.agents.some((a) => a.enabled);
    }, 15_000);
    const agentsRes = await d.api('GET', '/api/roster-agents');
    const enabledAgent = agentsRes.json.agents.find((a) => a.enabled) ?? agentsRes.json.agents[0];
    const agentId = enabledAgent?.id;
    assert.ok(agentId, 'Expected seeded enabled roster agent');

    // Create Worktree channel on Git repo bound to the enabled agent
    const chRes = await d.api('POST', `/api/workspaces/${gitWs.id}/channels`, {
      type: 'planner',
      title: 'Codex 工作台端到端验收',
      isolationMode: 'worktree',
      plannerAgentId: agentId,
      defaultRoleId: agentId,
    });
    assert.equal(chRes.status, 201);
    const ch = chRes.json.channel;

    const extUrl = pathToFileURL(extSpecPath).href;
    const dbPath = path.join(d.stateDir, 'state.db');
    const sqlitePath = fs.existsSync(dbPath)
      ? dbPath
      : fs.readdirSync(d.stateDir).find((f) => f.endsWith('.db') || f.endsWith('.sqlite'));
    assert.ok(sqlitePath, `Could not locate sqlite db in ${d.stateDir}`);
    const fullDbPath = path.isAbsolute(sqlitePath) ? sqlitePath : path.join(d.stateDir, sqlitePath);
    const db = new DatabaseSync(fullDbPath);
    try {
      db.prepare(
        `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
         VALUES (?, 'agent', ?, ?, ?, ?)`,
      ).run(
        ch.id,
        agentId,
        [
          '已完成代码巡检，关键文件如下：',
          '- 根目录手册：`AGENTS.md`',
          '- 核心配置行：`src/app.ts:2`',
          '- 指南链接：[查看指南](./docs/GUIDE.md)',
          '- 目录跳转：[打开 docs 目录](./docs)',
          `- 外部只读规范：[external-spec.md](${extUrl})`,
          '- 非文件路径 MIME：`application/json`（不应成为文件芯片）',
        ].join('\n'),
        JSON.stringify({
          inspectedFiles: ['AGENTS.md', 'src/app.ts', 'docs/GUIDE.md', extSpecPath],
        }),
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }

    // Reload to pick up workspaces & seeded channel cleanly
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar').getByText('Codex 工作台端到端验收').click();
    await page.locator('#center-header h1').getByText('Codex 工作台端到端验收').waitFor({ state: 'visible', timeout: 10_000 });

    // 1. Clean thread: #btn-toggle-diff hidden, #btn-toggle-workbench visible -> click opens Empty Quick Open + File Explorer
    assert.equal(await page.locator('#btn-toggle-diff').count(), 0, 'Clean thread must hide #btn-toggle-diff');
    const toggleWbBtn = page.locator('#btn-toggle-workbench');
    await toggleWbBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await toggleWbBtn.click();

    const diffPane = page.locator('#diff-pane');
    await diffPane.waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('#file-explorer-sidebar').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('.wb-empty-quick-open').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('[data-tree-file="AGENTS.md"]').waitFor({ state: 'visible', timeout: 10_000 });

    // 2. Single-click AGENTS.md in FileExplorer -> italic PreviewTab + GFM table + task list + AuthenticatedWorkspaceImage (Bearer Blob, zero ?token=)
    await diffPane.locator('[data-tree-file="AGENTS.md"]').click();
    await diffPane.locator('.wb-tab-shell.is-preview .wb-tab-label', { hasText: 'AGENTS.md' }).waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('.wb-markdown-article table.md-table').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await diffPane.locator('.wb-markdown-article input.md-task-checkbox').count(), 2);
    const mdImg = diffPane.locator('.wb-markdown-article img.md-workspace-img');
    await mdImg.waitFor({ state: 'visible', timeout: 10_000 });
    const imgSrc = await mdImg.getAttribute('src');
    assert.match(imgSrc ?? '', /^blob:/, 'Local image must be rendered via Blob ObjectURL');
    assert.ok(rawRequestUrls.length >= 1, 'Expected /files/raw request');
    for (const rawUrl of rawRequestUrls) {
      assert.equal(rawUrl.includes('token='), false, `/files/raw must NEVER contain ?token= (${rawUrl})`);
    }
    await diffPane.locator('.wb-floating-copy-btn').waitFor({ state: 'visible', timeout: 10_000 });

    // Expand docs/ in tree and single-click docs/GUIDE.md -> REUSES preview tab slot (still 1 tab)
    await diffPane.locator('[data-tree-dir="docs"]').click();
    await diffPane.locator('[data-tree-file="docs/GUIDE.md"]').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('[data-tree-file="docs/GUIDE.md"]').click();
    await diffPane.locator('.wb-tab-shell.is-preview .wb-tab-label', { hasText: 'GUIDE.md' }).waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await diffPane.locator('.wb-tab-shell').count(), 1, 'Tree single-click must reuse single PreviewTab slot');

    // Switch GUIDE.md to Source View via dropdown -> promotes to PinnedTab
    await diffPane.getByRole('button', { name: '查看源代码' }).click();
    await diffPane.getByRole('menuitem', { name: '源代码视图' }).click();
    await diffPane.locator('.wb-source-table').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await diffPane.locator('.wb-tab-shell.is-preview').count(), 0, 'Switching mode must pin PreviewTab');

    // 3. Quick Open Popover [+] -> open src/app.ts as 2nd PinnedTab
    await diffPane.locator('#btn-wb-quick-open').click();
    const quickInput = diffPane.locator('.quick-open-popover input.quick-open-input');
    await quickInput.waitFor({ state: 'visible', timeout: 10_000 });
    await quickInput.fill('app.ts');
    await diffPane.locator('.quick-open-popover .quick-open-item', { hasText: 'app.ts' }).first().click();
    await diffPane.locator('.wb-source-table .tok-kw').first().waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await diffPane.locator('.wb-tab-shell').count(), 2);

    // 4. Chat message chips & links:
    // - MIME `application/json` is NOT a clickable chip
    const stream = page.locator('#center-stream');
    assert.equal(
      await stream.locator('button.md-file-chip', { hasText: 'application/json' }).count(),
      0,
      'MIME application/json must not become a file chip',
    );
    // - Click `src/app.ts:2` -> highlights line 2 in source viewer (reuses existing tab, no duplicate)
    await stream.locator('button.md-file-chip', { hasText: 'src/app.ts:2' }).click();
    await diffPane.locator('.wb-source-line.is-highlighted[data-line-number="2"]').waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await diffPane.locator('.wb-tab-shell').count(), 2, 'Secondary click must reuse existing tab');

    // - Click root `AGENTS.md` chip -> opens pinned tab & renders GFM table
    await stream.locator('button.md-file-chip', { hasText: 'AGENTS.md' }).click();
    await diffPane.locator('.wb-markdown-article table.md-table').waitFor({ state: 'visible', timeout: 10_000 });

    // Capture Light Mode visual verification screenshot if requested
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await assertNoHorizontalOverflow(page, 'workbench-light 1440x900');
      await page.screenshot({ path: path.join(screenshotDir, 'workbench-light-1440.png') });
    }

    // - Click directory link [打开 docs 目录] -> reveals & highlights dir in explorer, no error tab
    await stream.locator('a.md-local-file-link', { hasText: '打开 docs 目录' }).click();
    await diffPane.locator('[data-tree-dir="docs"].is-highlighted-dir').waitFor({ state: 'visible', timeout: 10_000 });

    // - Click external safe file link -> opens with 外部只读 badge
    await stream.locator('a.md-local-file-link', { hasText: 'external-spec.md' }).click();
    await diffPane.locator('.wb-ext-badge', { hasText: '外部只读' }).waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('.wb-markdown-article').getByText('外部只读规范').waitFor({ state: 'visible', timeout: 10_000 });

    // 5. Worktree Edit -> Changed Files Tree + Single-File Diff <-> Preview + All Changes Scope + Merge Migration
    const composer = page.locator('#composer-input');
    await composer.fill('[scenario:worktree-edit] [edit:docs/GUIDE.md] Update guide in worktree');
    await page.locator('#composer-mount button', { hasText: '发送' }).click();
    await stream.locator('.turn-body').getByText('Wrote docs/GUIDE.md').waitFor({ state: 'visible', timeout: 25_000 });

    // Changed files tree shows GUIDE.md; wait for WS refresh & click it -> opens GUIDE.md tab in diff mode (cross-intent transition!)
    const changedGuideRow = diffPane.locator('[data-fe-section="changed"] .fe-row--file', {
      hasText: 'GUIDE.md',
    });
    await changedGuideRow.waitFor({ state: 'visible', timeout: 15_000 });
    await changedGuideRow.click();
    await diffPane.locator('[data-diff-path="docs/GUIDE.md"]').waitFor({ state: 'visible', timeout: 15_000 });

    // Toggle back to rendered Markdown via 预览渲染, then back to diff via 显示更改
    await diffPane.getByRole('button', { name: '预览渲染' }).click();
    await diffPane.locator('.wb-markdown-article').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.getByRole('button', { name: '显示更改' }).click();
    await diffPane.locator('[data-diff-path="docs/GUIDE.md"]').waitFor({ state: 'visible', timeout: 10_000 });

    // Click ≡ 所有更改 overview row -> opens All Changes tab with scope selector & Merge button
    await diffPane.locator('.fe-overview-row', { hasText: '所有更改' }).click();
    await diffPane.locator('select[aria-label="变更作用域"]').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('select[aria-label="变更作用域"]').selectOption('last_turn');
    await diffPane.locator('select[aria-label="变更作用域"]').selectOption('working_tree');

    // Switch to Dark Mode and take dark screenshot
    const themeBtn = page.locator('#btn-toggle-theme');
    await themeBtn.click(); // light
    await themeBtn.click(); // dark
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dark');
    if (screenshotDir) {
      await diffPane.locator('.wb-tab-btn', { hasText: 'AGENTS.md' }).click();
      await diffPane.locator('.wb-markdown-article table.md-table').waitFor({ state: 'visible', timeout: 10_000 });
      await page.screenshot({ path: path.join(screenshotDir, 'workbench-dark-1440.png') });
      await diffPane.locator('.fe-overview-row', { hasText: '所有更改' }).click();
    }

    // Merge worktree changes -> GUIDE.md tab smoothly migrates from diff to rendered content with notice!
    await diffPane.getByRole('button', { name: '合入主分支' }).click();
    // M0（07 §4 S4）：无计划线程空态改为「这个线程还没有计划，也没有改动」
    await diffPane.getByText(/这个线程还没有计划/).waitFor({ state: 'visible', timeout: 15_000 });
    await diffPane.locator('.wb-tab-btn', { hasText: 'GUIDE.md' }).click();
    await diffPane.locator('.wb-inline-banner--info', { hasText: '合入主分支' }).waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('.wb-markdown-article').waitFor({ state: 'visible', timeout: 10_000 });

    // 6. Maximize [↗↙] + Esc restore + Responsive 1200x800 overlay drawer + Last-tab auto-collapse
    await diffPane.locator('#btn-wb-maximize').click();
    assert.equal(await page.locator('#center-pane').isVisible(), false, 'Maximize must hide #center-pane');
    await assertNoHorizontalOverflow(page, 'workbench-maximized 1440x900');
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ state: 'visible', timeout: 10_000 });

    // Responsive 1200x800: explorer collapses to overlay drawer, zero overflow
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForTimeout(150);
    assert.equal(
      await diffPane.locator('#file-explorer-sidebar').isVisible(),
      false,
      'Explorer must default collapsed on 1200px viewport',
    );
    await diffPane.locator('#btn-wb-toggle-explorer').click();
    await diffPane.locator('#file-explorer-sidebar').waitFor({ state: 'visible', timeout: 10_000 });
    await assertNoHorizontalOverflow(page, 'workbench-overlay-drawer 1200x800');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Close every open tab -> closing the last tab automatically collapses RightWorkbench
    let safety = 12;
    while ((await diffPane.locator('.wb-tab-close').count()) > 0 && safety > 0) {
      await diffPane.locator('.wb-tab-close').first().click();
      safety -= 1;
    }
    await diffPane.waitFor({ state: 'hidden', timeout: 10_000 });

    // 7. Non-Git folder workspace: open workbench, browse & filter files without .git
    await page.locator('#left-sidebar .ws-header', { hasText: 'NonGit-PRD' }).click();
    await page.locator('#left-sidebar .ws-header-row', { hasText: 'NonGit-PRD' }).hover();
    await page.locator('#left-sidebar button[aria-label="新建 NonGit-PRD 协作"]').click();
    await page.locator('#left-sidebar [role="menuitem"]', { hasText: '新建对话' }).click();
    await page.locator('#btn-toggle-workbench').click();
    await diffPane.locator('#file-explorer-sidebar').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('#file-explorer-sidebar input.fe-filter-input').fill('PRD');
    await diffPane.locator('[data-tree-file="specs/PRD.md"]').waitFor({ state: 'visible', timeout: 10_000 });
    await diffPane.locator('[data-tree-file="specs/PRD.md"]').click();
    await diffPane.locator('.wb-markdown-article').getByText('Q4 PRD').waitFor({ state: 'visible', timeout: 10_000 });

    await assertNoHorizontalOverflow(page, 'folder-workbench 1440x900');

    assert.deepEqual(badResponses, [], `Unexpected >=400 HTTP response(s): ${badResponses.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console error(s): ${consoleErrors.join(' | ')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed request(s): ${failedRequests.join(' | ')}`);

    await context.close();
    process.stdout.write(
      '[file-workbench-e2e] PASS: All Q1-Q9 scenarios verified end-to-end in real Chromium (Preview/Pinned tabs, GFM tables & tasks, Bearer Blob images, syntax highlight, line anchors, directory fallback, external read-only provenance, worktree diff/scope/merge migration, folder workspace search, maximize/Esc, responsive overlay drawer, last-tab auto-collapse, zero errors & zero overflow).\n',
    );
  } finally {
    if (browser !== null) await browser.close();
    if (d !== null) await d.dispose();
  }
}

runFileWorkbenchE2E().catch((err) => {
  process.stderr.write(`[file-workbench-e2e] FAIL: ${err?.stack || err}\n`);
  process.exit(1);
});
