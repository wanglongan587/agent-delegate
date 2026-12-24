// Headless Chromium verification for all audit parity findings (Findings 1–6, HEAD freshness, Esc layering,
// Settings layout, EmptyThreadStarter, Tool Process Drawer, Search empty state & computed typography comparison).
//
// Usage: node tests/e2e-wave2/audit-parity-verify.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const PROTOTYPE_HTML = path.join(
  REPO_ROOT,
  'docs/design/2026-experience-redesign/prototype/dist/Agent-Delegate.html',
);

const BILINGUAL_FIXTURE_MD = [
  '# 渲染管线重构说明',
  '',
  '这是 **Parser 归一化** 与 `render` 输出阶段的一份评审摘要，混合中文排版与 English technical terms，用于核对字体回退、字重、行高与段落间距。',
  '',
  '第二段用于核对连续普通段落的段底外边距 `marginBottom` 与实际行盒高度是否与原型及设计规范一致。',
  '',
  '## 目标与边界',
  '',
  '- 将 CRLF / CR 行尾统一收敛到 `parse()` 一处处理',
  '',
  '- `render()` 只负责补齐末尾换行，不再重复清洗',
  '  - 子项 A：UTF-8 与 BOM 保持原样',
  '  - 子项 B：空行数量不折叠',
  '',
  '### 接口对照',
  '',
  '| 阶段 | 输入 | 输出 |',
  '| --- | --- | --- |',
  '| 解析 `parse` | 原始文本 | 归一化行数组 |',
  '| 渲染 `render` | 行数组 | 最终文本 |',
  '',
  '#### 代码示例',
  '',
  '> 行尾归一化只做一次，在解析入口处理。',
  '',
  '```ts',
  'export function parse(input: string): string[] {',
  '  return input.replace(/\\r\\n?/g, "\\n").split("\\n");',
  '}',
  '```',
  '',
  '参考：[CommonMark Spec](https://spec.commonmark.org/0.31.2/) 与文件 `README.md`。',
].join('\n');

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  runGit(dir, ['config', 'user.email', 'verify@example.com']);
  runGit(dir, ['config', 'user.name', 'Verify']);
  runGit(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Audit Fixture\n\nline 2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src.ts'), 'export const value = 1;\n', 'utf8');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'Initial commit']);
  return fs.realpathSync.native(dir);
}

async function measurePrototypeTypography(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(PROTOTYPE_HTML).href, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(300);
  // Open Thread t1 (渲染管线归一化重构)
  await page.evaluate(() => {
    document.querySelector('[data-act="open"][data-arg="t1"]')?.click();
  });
  await page.waitForTimeout(300);
  const protoMetrics = await page.evaluate(() => {
    const p = document.querySelector('.prose p');
    const h3 = document.querySelector('.prose h3');
    const strong = document.querySelector('.prose :is(b, strong)');
    const code = document.querySelector('.prose p > code');
    const rootStyle = getComputedStyle(document.documentElement);
    const cs = (el) => {
      if (!el) return null;
      const s = getComputedStyle(el);
      return {
        fontFamily: s.fontFamily,
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        lineHeight: s.lineHeight,
        marginBottom: s.marginBottom,
        width: el.getBoundingClientRect().width,
      };
    };
    return {
      rootFontSans: rootStyle.getPropertyValue('--font-sans').trim(),
      rootFontMono: rootStyle.getPropertyValue('--font-mono').trim(),
      p: cs(p),
      h3: cs(h3),
      strong: cs(strong),
      inlineCode: cs(code),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });

  // Verify Prototype Settings hides app sidebar and Esc returns to previous view (t1)
  await page.click('[data-act="surface"][data-arg="settings"]');
  await page.waitForTimeout(200);
  const protoSettingsCheck = await page.evaluate(() => ({
    sidebarHidden: document.querySelector('aside.sidebar') === null,
    appClass: document.getElementById('app')?.className ?? '',
    hasSearchBtn: document.querySelector('[data-act="palette"]') !== null,
  }));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const protoEscBack = await page.evaluate(() => ({
    returnedToThread: document.querySelector('.prose') !== null,
  }));

  await ctx.close();
  return { protoMetrics, protoSettingsCheck, protoEscBack };
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-audit-parity-'));
  const repoDir = initTempRepo(path.join(tempRoot, 'repo'));
  let daemon = null;
  let browser = null;

  try {
    daemon = await startWave2Daemon({ env: {} });
    const api = async (method, urlPath, body) => {
      const res = await fetch(`${daemon.baseUrl}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status}: ${JSON.stringify(json)}`);
      return json;
    };

    const { workspace } = await api('POST', '/api/workspaces', { path: repoDir, name: 'audit-verify' });
    const { agents } = await api('GET', '/api/roster-agents');
    let mp = agents.find((a) => a.monogram === 'MP') ?? agents[0];
    if (!mp.enabled) {
      const patched = await api('PATCH', `/api/roster-agents/${mp.id}`, { enabled: true });
      mp = patched.agent ?? mp;
    }

    const { channel: chRich } = await api('POST', `/api/workspaces/${workspace.id}/channels`, {
      type: 'planner',
      title: '富文本与工具过程校验',
      defaultRoleId: mp.id,
      plannerAgentId: mp.id,
    });
    const { channel: chEmpty } = await api('POST', `/api/workspaces/${workspace.id}/channels`, {
      type: 'planner',
      title: '空对话校验',
      defaultRoleId: mp.id,
      plannerAgentId: mp.id,
    });

    // Seed rich markdown + thinking + grep/read/bash tool message via SQLite directly? No — use HTTP messages API if supported, else inject via fake scenario?
    // Check if POST /messages allows senderType='agent' or store via daemon's SQLite db!
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(daemon.stateDir, 'state.sqlite'));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
       VALUES (?, 'user', NULL, ?, '{}', ?)`,
    ).run(chRich.id, '请给出渲染管线重构说明并检查 parser', now);
    db.prepare(
      `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
       VALUES (?, 'agent', ?, ?, ?, ?)`,
    ).run(
      chRich.id,
      mp.id,
      BILINGUAL_FIXTURE_MD,
      JSON.stringify({
        durationMs: 14000,
        thinking: 'First inspect README.md and grep for normalizeLineEndings across source files.',
        timeline: [
          {
            kind: 'tool_call',
            toolCallId: 'tc_r1',
            toolName: 'Read',
            category: 'read',
            summary: 'README.md',
            targetPaths: ['README.md'],
            outputPreview: '# Audit Fixture\n\nline 2',
            isError: false,
          },
          {
            kind: 'tool_call',
            toolCallId: 'tc_g1',
            toolName: 'Grep',
            category: 'search',
            summary: 'normalizeLineEndings · src.ts',
            targetPaths: ['src.ts'],
            outputPreview: 'src.ts:1:normalizeLineEndings\nsrc.ts:2:normalizeLineEndings',
            isError: false,
          },
          {
            kind: 'tool_call',
            toolCallId: 'tc_g2',
            toolName: 'Grep',
            category: 'search',
            summary: 'Grep',
            isError: false,
          },
          {
            kind: 'tool_call',
            toolCallId: 'tc_b1',
            toolName: 'Bash',
            category: 'bash',
            summary: 'git branch --show-current',
            command: 'git branch --show-current',
            outputPreview: 'main\n[exit 0]',
            isError: false,
          },
          ...Array.from({ length: 10 }, (_, i) => ({
            kind: 'tool_call',
            toolCallId: `tc_rx_${i}`,
            toolName: 'Read',
            category: 'read',
            summary: `src/mod${i}.ts`,
            targetPaths: [`src/mod${i}.ts`],
            outputPreview: 'a\nb\nc',
            isError: false,
          })),
          { kind: 'text', text: BILINGUAL_FIXTURE_MD },
        ],
      }),
      now,
    );
    db.close();

    // Modify README.md on disk so working-tree diff has 1 real file
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Audit Fixture\n\nline 2 updated\nline 3\n', 'utf8');

    browser = await launchChromium();
    const proto = await measurePrototypeTypography(browser);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(`${daemon.baseUrl}/#token=${daemon.token}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#left-sidebar', { timeout: 15000 });

    // Open rich thread
    await page.getByText('富文本与工具过程校验').first().click();
    await page.waitForSelector('.center-stream .turn-entry:not(.turn-entry--user) .markdown-view h1', { timeout: 10000 });
    await page.waitForTimeout(300);

    // 1. Typography measurement on live app
    const appMetrics = await page.evaluate(() => {
      const md = document.querySelector('.center-stream .turn-entry:not(.turn-entry--user) .markdown-view');
      const p = md?.querySelector(':scope > p');
      const h1 = md?.querySelector('h1');
      const h2 = md?.querySelector('h2');
      const h3 = md?.querySelector('h3');
      const h4 = md?.querySelector('h4');
      const strong = md?.querySelector('strong');
      const liP = md?.querySelector('li > p');
      const liUl = md?.querySelector('li > ul');
      const inlineCode = md?.querySelector(':not(pre) > code');
      const rootStyle = getComputedStyle(document.documentElement);
      const cs = (el) => {
        if (!el) return null;
        const s = getComputedStyle(el);
        return {
          fontFamily: s.fontFamily,
          fontSize: s.fontSize,
          fontWeight: s.fontWeight,
          lineHeight: s.lineHeight,
          marginTop: s.marginTop,
          marginBottom: s.marginBottom,
          width: Math.round(el.getBoundingClientRect().width * 100) / 100,
        };
      };
      return {
        rootFontSans: rootStyle.getPropertyValue('--font-sans').trim(),
        rootFontMono: rootStyle.getPropertyValue('--font-mono').trim(),
        p: cs(p),
        h1: cs(h1),
        h2: cs(h2),
        h3: cs(h3),
        h4: cs(h4),
        strong: cs(strong),
        liP: cs(liP),
        liUl: cs(liUl),
        inlineCode: cs(inlineCode),
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        evToggleBg: getComputedStyle(document.querySelector('#btn-toggle-diff, #btn-toggle-workbench')).backgroundColor,
        idleChipPresent: document.querySelector('.v6-header-status') !== null,
      };
    });

    const normFont = (s) => s.replace(/\s*,\s*/g, ', ').trim();
    assert.equal(normFont(appMetrics.rootFontSans), normFont(proto.protoMetrics.rootFontSans), 'App and Prototype --font-sans MUST match verbatim');
    assert.equal(normFont(appMetrics.rootFontMono), normFont(proto.protoMetrics.rootFontMono), 'App and Prototype --font-mono MUST match verbatim');
    assert.equal(appMetrics.p.fontSize, '15.5px');
    assert.equal(appMetrics.p.marginBottom, '16px');
    assert.ok(appMetrics.p.width <= 810.5, `Reading width ${appMetrics.p.width} must be <= 810px`);
    assert.equal(appMetrics.h1.fontSize, '22px');
    assert.equal(appMetrics.h2.fontSize, '20px');
    assert.equal(appMetrics.h3.fontSize, '20px');
    assert.equal(appMetrics.h4.fontSize, '16.5px');
    assert.equal(appMetrics.strong.fontWeight, proto.protoMetrics.strong.fontWeight);
    assert.equal(appMetrics.h3.lineHeight, proto.protoMetrics.h3.lineHeight);
    assert.equal(appMetrics.p.lineHeight, proto.protoMetrics.p.lineHeight);
    assert.equal(appMetrics.inlineCode.fontSize, proto.protoMetrics.inlineCode.fontSize);
    assert.equal(appMetrics.liUl.marginTop, '6px');
    assert.ok(appMetrics.overflowX <= 0, `1440px overflowX=${appMetrics.overflowX}`);
    assert.equal(appMetrics.idleChipPresent, false, 'Idle non-plan thread must hide redundant 已完成 chip');

    // 2. Unified Tool Process Drawer check
    const headCounts = await page.evaluate(() => {
      const head = document.querySelector('.v6-agent-turn-head');
      return {
        thinkingToggles: head?.querySelectorAll('.turn-thinking-header').length ?? 0,
        toolToggles: head?.querySelectorAll('.turn-tool-group-toggle').length ?? 0,
        summaryText: head?.querySelector('.turn-tool-group-toggle')?.textContent ?? '',
      };
    });
    assert.equal(headCounts.thinkingToggles, 0);
    assert.equal(headCounts.toolToggles, 1);
    assert.match(headCounts.summaryText, /已读取 11 个文件 · 2 次搜索 · 1 条命令 · 用时 14s/);

    await page.click('.turn-tool-group-toggle');
    await page.waitForSelector('.turn-tool-list-scroll');
    const drawerState = await page.evaluate(() => {
      const scrollEl = document.querySelector('.turn-tool-list-scroll');
      const txt = document.querySelector('.turn-tool-group-body')?.textContent ?? '';
      return {
        hasThinking: txt.includes('First inspect README.md'),
        hasFilterBar: document.querySelector('.turn-tool-filter-bar') !== null,
        hasGrepQuery: txt.includes('normalizeLineEndings'),
        hasGrepHits: txt.includes('2 hits'),
        hasUnavailable: txt.includes('参数不可用'),
        hasExpandedShellCard: document.querySelector('.codex-shell-card') !== null,
        scrollMaxH: scrollEl ? parseFloat(getComputedStyle(scrollEl).maxHeight) : 0,
      };
    });
    assert.equal(drawerState.hasThinking, true);
    assert.equal(drawerState.hasFilterBar, true);
    assert.equal(drawerState.hasGrepQuery, true);
    assert.equal(drawerState.hasGrepHits, true);
    assert.equal(drawerState.hasUnavailable, true);
    assert.equal(drawerState.hasExpandedShellCard, false);
    assert.ok(drawerState.scrollMaxH > 0 && drawerState.scrollMaxH <= 400);

    // 3. Evidence Bench -> File tab -> "打开" menu Esc priority + outside click + reopen clean
    await page.click('#btn-toggle-diff, #btn-toggle-workbench');
    await page.waitForSelector('#diff-pane:not(.is-collapsed)');
    await page.waitForSelector('[data-testid="wb-workspace-scope-notice"]');
    await page.click('[data-ev-tab="files"]');
    await page.click('#btn-wb-quick-open');
    await page.waitForSelector('.quick-open-popover-portal');
    await page.fill('.quick-open-popover-portal input', 'README.md');
    const readmeOpt = page.locator('.quick-open-popover-portal button[role="option"]', { hasText: 'README.md' }).first();
    await readmeOpt.waitFor({ state: 'visible', timeout: 10000 });
    await readmeOpt.click();
    await page.waitForSelector('button[aria-label="在外部编辑器中打开"]', { timeout: 10000 });
    await page.click('button[aria-label="在外部编辑器中打开"]');
    await page.waitForSelector('[role="menu"][aria-label="外部打开菜单"]');
    // 1st Esc closes menu ONLY, keeps workbench open, restores focus
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    const esc1 = await page.evaluate(() => ({
      menuGone: document.querySelector('[role="menu"][aria-label="外部打开菜单"]') === null,
      workbenchStillOpen: !document.getElementById('diff-pane')?.classList.contains('is-collapsed'),
      focusBackOnOpen: document.activeElement?.getAttribute('aria-label') === '在外部编辑器中打开',
    }));
    assert.equal(esc1.menuGone, true);
    assert.equal(esc1.workbenchStillOpen, true);
    assert.equal(esc1.focusBackOnOpen, true);

    // Reopen menu, outside click closes it
    await page.click('button[aria-label="在外部编辑器中打开"]');
    await page.waitForSelector('[role="menu"][aria-label="外部打开菜单"]');
    await page.mouse.click(400, 300);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[role="menu"][aria-label="外部打开菜单"]').count(), 0);

    // Reopen menu, 2nd Esc after 1st Esc closes workbench; reopening workbench has NO stale menu
    await page.click('button[aria-label="在外部编辑器中打开"]');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#diff-pane.is-collapsed').count(), 1);
    await page.click('#btn-toggle-diff, #btn-toggle-workbench');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[role="menu"][aria-label="外部打开菜单"]').count(), 0);

    // Close workbench before branch checks
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // 4. Context Freshness: real git branch switch + window focus refresh -> Sidebar, Composer & Popover match live HEAD
    const readBranchDisplays = async () =>
      page.evaluate(() => ({
        sidebarBranch: document.querySelector('.ws-branch')?.textContent?.trim() ?? '',
        composerBranch: document.querySelector('.composer-context-branch')?.textContent?.trim() ?? '',
      }));

    const bMain = await readBranchDisplays();
    assert.equal(bMain.sidebarBranch, 'main');
    assert.equal(bMain.composerBranch, 'main');

    runGit(repoDir, ['checkout', '-b', 'feat/live-branch']);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(
      () => document.querySelector('.ws-branch')?.textContent?.trim() === 'feat/live-branch',
      { timeout: 10000 },
    );
    const bFeat = await readBranchDisplays();
    assert.equal(bFeat.sidebarBranch, 'feat/live-branch');
    assert.equal(bFeat.composerBranch, 'feat/live-branch');

    // Open composer popover -> verify live HEAD vs defaultBranch row + persist note
    await page.click('.composer-role-trigger');
    await page.waitForSelector('.composer-role-menu');
    const popText = await page.locator('.composer-role-menu').textContent();
    assert.match(popText ?? '', /当前分支[\s\S]*feat\/live-branch/);
    assert.match(popText ?? '', /默认分支[\s\S]*main/);
    assert.match(popText ?? '', /仅对当前会话生效并自动保存/);
    await page.keyboard.press('Escape');

    // Detached HEAD
    const headSha = runGit(repoDir, ['rev-parse', '--short', 'HEAD']);
    runGit(repoDir, ['checkout', '--detach', 'HEAD']);
    await page.waitForTimeout(2200);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(
      (sha) => document.querySelector('.ws-branch')?.textContent?.trim() === `HEAD@${sha}`,
      headSha,
      { timeout: 10000 },
    );

    // 5. EmptyThreadStarter always-visible hint & draft-only click
    await page.getByText('空对话校验').first().click();
    await page.waitForSelector('[data-testid="starter-draft-hint"]');
    assert.match(
      (await page.locator('[data-testid="starter-draft-hint"]').textContent()) ?? '',
      /仅填入下方输入框，不会自动发送/,
    );
    await page.click('.v6-start-btn');
    const draftVal = await page.locator('#composer-input').inputValue();
    assert.ok(draftVal.length > 0);
    await page.fill('#composer-input', '');
    assert.equal(await page.locator('.composer-primary-cta').isDisabled(), true);

    // 6. Settings hides app sidebar + Ctrl+K works + Esc returns cleanly
    await page.click('#btn-sidebar-settings');
    await page.waitForSelector('#view-settings:not(.is-inactive)');
    const settingsCheck = await page.evaluate(() => ({
      sidebarHidden: document.getElementById('left-sidebar') === null || getComputedStyle(document.getElementById('left-sidebar')).display === 'none',
    }));
    assert.equal(settingsCheck.sidebarHidden, true);

    await page.keyboard.press('Control+k');
    await page.waitForSelector('#cmd-palette');
    await page.fill('#cmd-palette input', 'zzzz');
    await page.waitForTimeout(150);
    assert.match((await page.locator('#cmd-palette').textContent()) ?? '', /没有匹配|无匹配/);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#cmd-palette').count(), 0);
    assert.equal(await page.locator('#view-settings:not(.is-inactive)').count(), 1);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#view-settings:not(.is-inactive)').count(), 0);

    // 7. Narrow viewport (390x844) zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(mobileOverflow <= 0, `390px overflowX=${mobileOverflow}`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          prototype: proto,
          appMetrics,
          headCounts,
          drawerState,
          esc1,
          bMain,
          bFeat,
          detachedSha: headSha,
          settingsCheck,
          mobileOverflow,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser?.close();
    await daemon?.dispose?.();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[audit-parity-verify] FAILED:', err);
  process.exit(1);
});
