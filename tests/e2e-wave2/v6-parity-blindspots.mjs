// Comprehensive browser regression for Presence v6 parity fixes (Items 1-11 + Blindspots).
// Boots an isolated Wave-2 daemon with fake CLIs and tests the built web SPA in real Chromium.
//
// Usage: node tests/e2e-wave2/v6-parity-blindspots.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { launchChromium } from './harness/browser.mjs';
import { startWave2Daemon } from './harness/wave2-client.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.V6_FIX_OUT
  ? path.resolve(process.env.V6_FIX_OUT)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/parity-fixes/browser');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const pageErrors = [];
const consoleErrors = [];

function record(id, status, detail = {}) {
  results.push({ id, status, ...detail });
  console.log(`[blindspots] ${status === 'pass' ? 'PASS' : 'FAIL'} ${id}`, JSON.stringify(detail));
}

async function runCheck(id, fn) {
  try {
    const detail = await fn();
    record(id, 'pass', detail ?? {});
  } catch (err) {
    record(id, 'fail', { error: err instanceof Error ? err.message : String(err) });
  }
}

function rectsOverlap(a, b, tol = 1) {
  if (!a || !b) return false;
  return !(
    a.right <= b.left + tol ||
    a.left >= b.right - tol ||
    a.bottom <= b.top + tol ||
    a.top >= b.bottom - tol
  );
}

async function capture(page, name) {
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page.waitForTimeout(180);
  const filePath = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: filePath });
  return filePath;
}

async function apiJson(d, method, p, body) {
  const res = await d.api(method, p, body);
  if (res.status >= 400) {
    throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json ?? res.text).slice(0, 300)}`);
  }
  return res.json;
}

async function poll(fn, { timeoutMs = 45_000, intervalMs = 400, label = 'cond' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function openAuthedPage(browser, daemon, { width = 1440, height = 900, colorScheme = 'light', reducedMotion = 'no-preference' } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme,
    reducedMotion,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!txt.includes('Failed to load resource') && !txt.includes('net::ERR_FAILED')) {
        consoleErrors.push(txt);
      }
    }
  });
  await page.goto(`${daemon.baseUrl}/#token=${daemon.token}`, { waitUntil: 'domcontentloaded' });
  await page.locator('#btn-toggle-sidebar:visible, #view-inbox:visible, #first-run:visible, #left-sidebar:visible').first().waitFor({ timeout: 15_000 });
  return { context, page };
}

async function setTheme(page, theme) {
  await page.evaluate((t) => {
    localStorage.setItem('color-scheme', t);
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
  await page.waitForTimeout(120);
}

async function main() {
  const browser = await launchChromium();
  let d = null;
  let dEmpty = null;

  try {
    // ── Seed main isolated daemon ────────────────────────────────────────
    d = await startWave2Daemon({ label: 'v6fix', seedAuth: true, env: { FAKE_PI_RPC: '1' } });
    const repo = d.createGitRepo({
      label: 'parity-repo',
      files: {
        'README.md': '# Parity Repo\n\nTest repo for v6 parity acceptance.\n',
        'AGENTS.md': '# Rules\n\nKeep changes minimal.\n',
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 2;\n',
      },
    });
    const ws = (await apiJson(d, 'POST', '/api/workspaces', { name: 'Parity Repo', repoPath: repo.repoDir })).workspace;
    const planner = (await apiJson(d, 'PATCH', '/api/roster-agents/preset_main_planner', { enabled: true })).agent;
    const architect = (await apiJson(d, 'PATCH', '/api/roster-agents/preset_architect', { enabled: true })).agent;
    const reviewer = (await apiJson(d, 'PATCH', '/api/roster-agents/preset_code_reviewer', { enabled: true })).agent;
    const codexWorker = (
      await apiJson(d, 'POST', '/api/roster-agents', {
        displayName: 'Codex Worker',
        monogram: 'CX',
        adapterId: 'codex',
        canDelegate: false,
        defaultTrustMode: 'sandbox_smart',
        specialtySummary: 'Worker',
      })
    ).agent;

    // Seed a rich planner thread + room + requirement card + failed subtask plan ready_to_merge
    const chThread = (
      await apiJson(d, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '主线程：文档与暗色布局',
        plannerAgentId: planner.id,
      })
    ).channel;
    const db = new DatabaseSync(path.join(d.stateDir, 'state.sqlite'));
    try {
      const now = new Date().toISOString();
      const insertMsg = db.prepare(
        'INSERT INTO messages (channel_id,sender_type,sender_agent_id,content,metadata_json,created_at) VALUES (?,?,?,?,?,?)',
      );
      insertMsg.run(chThread.id, 'user', null, '整理一下 src/a.ts 和文档锚点。', '{}', now);
      insertMsg.run(
        chThread.id,
        'agent',
        planner.id,
        '# 概述\n\n点击 [跳转锚点](#sec-detail) 测试 reduced-motion。\n\n## 详情\n\n' +
          '内容段落。'.repeat(25) +
          '\n\n### sec-detail\n\n锚点目标 `src/a.ts`。',
        JSON.stringify({ durationMs: 4200, changedFiles: [{ path: 'src/a.ts', status: 'modified', added: 2, removed: 0 }] }),
        now,
      );
    } finally {
      db.close();
    }

    // Create a plan with a failing verify command so delivery card has 换人 / 看终端
    const failPropose = {
      title: '验证失败交付计划',
      summary: '用于验证审阅失败阻断放弃交付、以及换人/看终端不同意图。',
      subtasks: [
        {
          id: 'st_fail_verify',
          title: '触发验证失败',
          prompt: '[scenario:worktree-edit] [edit:src/a.ts] [content:export const a = 2;\n] modify a',
          assigneeRosterId: codexWorker.id,
          allowPaths: ['src/a.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ],
    };
    d.setScenario({
      [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: failPropose },
      default: { scenario: 'worktree-edit' },
    });
    const chDelivery = (
      await apiJson(d, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '交付验收：验证失败场景',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson(d, 'POST', `/api/channels/${chDelivery.id}/messages`, { content: '生成执行计划。' });
    const planDeliv = await poll(async () => {
      const res = await apiJson(d, 'GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chDelivery.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chDelivery.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'planDeliv awaiting_approval' });
    await apiJson(d, 'POST', `/api/plans/${planDeliv.id}/approve`, { baselineMode: 'clean_head' });
    const delivReady = await poll(async () => {
      const det = await apiJson(d, 'GET', `/api/plans/${planDeliv.id}`);
      return det.plan.status === 'ready_to_merge' ? det : null;
    }, { timeoutMs: 120_000, intervalMs: 1000, label: 'planDeliv ready_to_merge' });
    // Mark latest run verify_exit_code=1 so PlanDeliveryCard renders 换人 / 看终端 with real verify output
    const dbFail = new DatabaseSync(path.join(d.stateDir, 'state.sqlite'));
    try {
      const stId = delivReady.subtasks[0].id;
      const runId = delivReady.runs[delivReady.runs.length - 1].id;
      dbFail.prepare('UPDATE subtasks SET status = ?, latest_summary = ? WHERE id = ?').run('failed', 'VERIFY_FAIL_MARKER', stId);
      dbFail.prepare('UPDATE subtask_runs SET status = ?, verify_exit_code = 1, verify_output_tail = ? WHERE id = ?').run(
        'failed',
        'VERIFY_OUT_MARKER\nVERIFY_FAIL_MARKER: assertion failed in src/a.test.ts',
        runId,
      );
    } finally {
      dbFail.close();
    }

    // Create a room with a requirement card
    const chRoom = (
      await apiJson(d, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '圆桌：通知位置验收',
        isolationMode: 'local',
        defaultResponderMode: 'auto',
        members: [{ rosterAgentId: planner.id }, { rosterAgentId: architect.id }, { rosterAgentId: reviewer.id }],
      })
    ).channel;
    await apiJson(d, 'POST', `/api/channels/${chRoom.id}/messages`, {
      content: '请讨论 src/a.ts 的导出接口是否保留向后兼容。',
    });
    await poll(async () => {
      const res = await apiJson(d, 'GET', `/api/channels/${chRoom.id}/messages`);
      return (res.messages ?? []).some((m) => m.senderType === 'agent');
    }, { timeoutMs: 45_000, label: 'room agent reply' });
    const cardRes = await apiJson(d, 'POST', `/api/channels/${chRoom.id}/requirement-cards`, {});
    const roomCard = cardRes.card ?? cardRes.requirementCard ?? cardRes;
    console.log('[blindspots] seeded room card', roomCard?.id);

    // ── TEST 1: Roundtable Handoff Toast Position & Zero Collision ───────
    await runCheck('item-1-toast-handoff-collision', async () => {
      const measurements = {};
      const viewports = [
        { name: '1440x900', width: 1440, height: 900, mobile: false },
        { name: '1100x800', width: 1100, height: 800, mobile: false },
        { name: '900x800', width: 900, height: 800, mobile: false },
        { name: '390x844', width: 390, height: 844, mobile: true },
      ];
      for (const vp of viewports) {
        const { context, page } = await openAuthedPage(browser, d, { width: vp.width, height: vp.height });
        try {
          // Intercept handoff with a synthetic channel ID so chThread is never mutated
          const mockChannel = { ...chThread, id: 'ch_handoff_mock', title: '需求：模拟转交' };
          await page.route('**/api/requirement-cards/*/handoff', async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                card: { ...roomCard, status: 'handed_off', targetPlannerChannelId: mockChannel.id },
                channel: mockChannel,
              }),
            });
          });
          await page.route('**/api/channels/ch_handoff_mock*', async (route) => {
            const url = route.request().url();
            if (url.includes('/messages')) {
              await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: [] }) });
              return;
            }
            if (url.includes('/requirement-cards')) {
              await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ cards: [{ ...roomCard, status: 'handed_off', targetPlannerChannelId: mockChannel.id }] }) });
              return;
            }
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channel: mockChannel, members: [], sessions: [] }) });
          });
          if (vp.mobile || vp.width < 1024) {
            await page.locator('#btn-toggle-sidebar').first().click();
            await page.waitForTimeout(150);
          }
          await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: /^圆桌：通知位置验收/ }).first().click();
          await page.locator('#room-req-handoff').waitFor({ timeout: 10_000 }).catch(async (e) => {
            const dbg = await page.evaluate(() => ({
              title: document.querySelector('#center-header')?.textContent?.trim(),
              streamLen: document.querySelector('#center-stream')?.textContent?.length ?? 0,
              cards: [...document.querySelectorAll('[id^="room-req-"]')].map((x) => x.id),
              url: location.href,
            }));
            throw new Error(`${e.message} | dbg=${JSON.stringify(dbg)}`);
          });
          await page.locator('#room-req-handoff').click();
          await page.locator('.toast-stack.v6-toasts .v6-toast').first().waitFor({ timeout: 8_000 });
          await page.waitForTimeout(220);

          const m = await page.evaluate(() => {
            const stack = document.querySelector('.toast-stack.v6-toasts');
            const toast = document.querySelector('.toast-stack.v6-toasts .v6-toast');
            const sRect = stack.getBoundingClientRect();
            const tRect = toast.getBoundingClientRect();
            const cs = getComputedStyle(toast);
            const ss = getComputedStyle(stack);
            const grab = (sel) => {
              const el = document.querySelector(sel);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0
                ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
                : null;
            };
            const headerBtns = [...document.querySelectorAll('#center-header button, .stage-header button')]
              .map((el) => el.getBoundingClientRect())
              .filter((r) => r.width > 0 && r.height > 0)
              .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
            return {
              vw: window.innerWidth,
              vh: window.innerHeight,
              stackZ: ss.zIndex,
              toastRadius: cs.borderRadius,
              toastBg: cs.backgroundColor,
              toastRect: { left: tRect.left, top: tRect.top, right: tRect.right, bottom: tRect.bottom, width: tRect.width, height: tRect.height },
              stackRect: { left: sRect.left, top: sRect.top, right: sRect.right, bottom: sRect.bottom },
              header: grab('#center-header'),
              stageHeader: grab('.stage-header'),
              roomQueue: grab('#room-queue'),
              composer: grab('.composer-shell-main'),
              sendBtn: grab('.composer-primary-cta'),
              headerBtns,
            };
          });
          await capture(page, `toast-handoff-${vp.name}`);

          const tr = m.toastRect;
          const centerOffset = Math.abs((tr.left + tr.right) / 2 - m.vw / 2);
          assert.ok(centerOffset <= 4, `${vp.name} toast not horizontally centered: offset=${centerOffset}`);
          assert.ok(tr.left >= 0 && tr.right <= m.vw && tr.top >= 0 && tr.bottom <= m.vh, `${vp.name} toast overflowed viewport: ${JSON.stringify(tr)}`);
          assert.equal(m.toastRadius, '14px', `${vp.name} toast radius must be 14px (--r-xl), got ${m.toastRadius}`);
          assert.equal(m.stackZ, '90', `${vp.name} toast z-index must be 90, got ${m.stackZ}`);
          if (vp.mobile) {
            assert.ok(tr.bottom > m.vh * 0.45, `${vp.name} mobile toast should be bottom-aligned`);
          } else {
            assert.ok(tr.top < m.vh * 0.45, `${vp.name} desktop toast should be top-aligned`);
          }
          assert.equal(rectsOverlap(tr, m.composer), false, `${vp.name} toast overlaps composer`);
          assert.equal(rectsOverlap(tr, m.sendBtn), false, `${vp.name} toast overlaps send button`);
          assert.equal(rectsOverlap(tr, m.header), false, `${vp.name} toast overlaps #center-header`);
          assert.equal(rectsOverlap(tr, m.roomQueue), false, `${vp.name} toast overlaps #room-queue`);
          for (const hb of m.headerBtns) {
            assert.equal(rectsOverlap(tr, hb), false, `${vp.name} toast overlaps header button`);
          }
          measurements[vp.name] = {
            centerOffset: Number(centerOffset.toFixed(2)),
            toastRect: tr,
            radius: m.toastRadius,
            zIndex: m.stackZ,
            composerGap: m.composer ? Number((m.composer.top - tr.bottom).toFixed(2)) : null,
            headerGap: m.header ? Number((tr.top - m.header.bottom).toFixed(2)) : null,
          };
        } finally {
          await context.close();
        }
      }
      return measurements;
    });

    // ── TEST 2: Dark mode 6 pages × 4 viewports ─────────────────────────
    await runCheck('dark-mode-6-pages-4-viewports', async () => {
      const matrix = [];
      const viewports = [
        { width: 1440, height: 900 },
        { width: 1100, height: 800 },
        { width: 900, height: 800 },
        { width: 390, height: 844 },
      ];
      for (const vp of viewports) {
        const { context, page } = await openAuthedPage(browser, d, { ...vp, colorScheme: 'dark' });
        try {
          await setTheme(page, 'dark');
          const openSurface = async (navId) => {
            if (vp.width < 1024 && (await page.locator('#left-sidebar').evaluate((el) => !el.classList.contains('is-open')))) {
              await page.locator('#btn-toggle-sidebar').first().click();
              await page.waitForTimeout(160);
            }
            await page.locator(navId).click();
            await page.waitForTimeout(200);
          };
          const checkOverflow = async (label) => {
            const info = await page.evaluate(() => ({
              theme: document.documentElement.getAttribute('data-theme'),
              overflowX: document.documentElement.scrollWidth - window.innerWidth,
            }));
            assert.equal(info.theme, 'dark', `${label} not in dark mode`);
            assert.ok(info.overflowX <= 1, `${label} overflowX=${info.overflowX}`);
            await capture(page, `dark-${label}-${vp.width}x${vp.height}`);
            matrix.push({ label, viewport: `${vp.width}x${vp.height}`, ...info });
          };

          await openSurface('#nav-surface-inbox');
          await page.locator('#view-inbox').waitFor();
          await checkOverflow('inbox');

          if (vp.width < 1024 && (await page.locator('#left-sidebar').evaluate((el) => !el.classList.contains('is-open')))) {
            await page.locator('#btn-toggle-sidebar').first().click();
            await page.waitForTimeout(160);
          }
          await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click().catch(async (e) => {
            const rows = await page.evaluate(() => [...document.querySelectorAll('#left-sidebar .thread-title')].map((x) => x.textContent));
            throw new Error(`${e.message} | rows=${JSON.stringify(rows)}`);
          });
          await page.waitForTimeout(200);
          await checkOverflow('thread');

          await openSurface('#nav-surface-rooms');
          await page.waitForTimeout(200);
          await checkOverflow('room');

          await openSurface('#sidebar-assets');
          await page.waitForTimeout(250);
          await checkOverflow('memory');

          if (vp.width < 1024) {
            await page.locator('#btn-toggle-sidebar').first().click();
            await page.waitForTimeout(160);
          }
          await page.locator('#btn-sidebar-settings').click();
          await page.locator('#settings-tab-engines').waitFor();
          await checkOverflow('settings-engines');

          await page.locator('#settings-tab-roster').click();
          await page.waitForTimeout(180);
          await checkOverflow('settings-roster');

          await page.locator('#settings-tab-general').click();
          await page.waitForTimeout(180);
          await checkOverflow('settings-general');
        } finally {
          await context.close();
        }
      }
      return { count: matrix.length, maxOverflow: Math.max(...matrix.map((m) => m.overflowX)) };
    });

    // ── TEST 3: Exact breakpoints 760/761 & 860/861 ─────────────────────
    await runCheck('exact-breakpoints-760-761-and-860-861', async () => {
      const bp = {};
      // Settings 860 vs 861
      for (const w of [861, 860]) {
        const { context, page } = await openAuthedPage(browser, d, { width: w, height: 800 });
        try {
          await page.locator('#btn-toggle-sidebar').first().click();
          await page.waitForTimeout(150);
          await page.locator('#btn-sidebar-settings').click();
          await page.locator('#settings-tab-engines').waitFor();
          await page.waitForTimeout(150);
          bp[`settings_${w}`] = await page.evaluate(() => {
            const shell = document.querySelector('.settings-shell');
            const tabs = document.querySelector('.settings-category-tabs');
            const csShell = getComputedStyle(shell);
            const csTabs = getComputedStyle(tabs);
            return { display: csShell.display, gridCols: csShell.gridTemplateColumns, flexDir: csShell.flexDirection, tabsDir: csTabs.flexDirection };
          });
          await capture(page, `bp-settings-${w}`);
        } finally {
          await context.close();
        }
      }
      assert.equal(bp.settings_861.tabsDir, 'column', '861px settings tabs must be vertical column');
      assert.equal(bp.settings_860.tabsDir, 'row', '860px settings tabs must be horizontal row');

      // Inbox .desk container 760 vs 761 (find exact viewport width producing desk=760/761)
      const { context, page } = await openAuthedPage(browser, d, { width: 860, height: 800 });
      try {
        await page.locator('#btn-toggle-sidebar').first().click();
        await page.waitForTimeout(120);
        await page.locator('#nav-surface-inbox').click();
        await page.locator('#view-inbox .desk').waitFor();
        // Wait for at least 1 card (delivery plan)
        await page.locator('.desk-ticket:visible, #mobile-items:visible').first().waitFor({ timeout: 10_000 });
        const delta = await page.evaluate(() => {
          const desk = document.querySelector('.desk');
          return window.innerWidth - desk.getBoundingClientRect().width;
        });
        for (const targetDesk of [761, 760]) {
          let vw = Math.round(targetDesk + delta);
          let info = null;
          for (let attempt = 0; attempt < 8; attempt += 1) {
            await page.setViewportSize({ width: vw, height: 800 });
            await page.waitForTimeout(140);
            info = await page.evaluate(() => {
              const desk = document.querySelector('.desk');
              const sel = document.querySelector('#mobile-items');
              const tickets = document.querySelector('.desk-tickets');
              const rawW = desk.getBoundingClientRect().width;
              return {
                vw: window.innerWidth,
                deskWidthRaw: Number(rawW.toFixed(2)),
                deskWidth: Math.round(rawW),
                mobileSelectDisplay: sel ? getComputedStyle(sel).display : null,
                ticketsDisplay: tickets ? getComputedStyle(tickets).display : null,
              };
            });
            if (targetDesk === 761 && info.deskWidthRaw > 760 && info.deskWidthRaw <= 761.5) break;
            if (targetDesk === 760 && info.deskWidthRaw <= 760 && info.deskWidthRaw >= 758.5) break;
            vw -= info.deskWidthRaw > targetDesk ? Math.max(1, Math.ceil(info.deskWidthRaw - targetDesk)) : -1;
          }
          bp[`desk_${targetDesk}`] = info;
          await capture(page, `bp-desk-${targetDesk}`);
        }
        assert.equal(bp.desk_761.mobileSelectDisplay, 'none', `desk=761 must hide mobile select: ${JSON.stringify(bp.desk_761)}`);
        assert.notEqual(bp.desk_761.ticketsDisplay, 'none', `desk=761 must show ticket list`);
        assert.equal(bp.desk_760.mobileSelectDisplay, 'block', `desk=760 must show mobile select: ${JSON.stringify(bp.desk_760)}`);
        assert.equal(bp.desk_760.ticketsDisplay, 'none', `desk=760 must hide ticket list`);
      } finally {
        await context.close();
      }
      return bp;
    });

    // ── TEST 4: Item 2 — Inbox slow / error / retry / partial / real empty ──
    dEmpty = await startWave2Daemon({ label: 'v6empty', seedAuth: true });
    const emptyRepo = dEmpty.createGitRepo({ label: 'empty-repo' });
    await apiJson(dEmpty, 'POST', '/api/workspaces', { name: 'Empty WS', repoPath: emptyRepo.repoDir });
    await runCheck('item-2-inbox-loading-error-partial-empty', async () => {
      const { context, page } = await openAuthedPage(browser, dEmpty, { width: 1440, height: 900 });
      let item2Step = 'init';
      try {
        let mode = 'slow';
        let releaseSlow;
        const slowStarted = new Promise((res) => { releaseSlow = res; });
        await page.route(/\/api\/permissions(\/|$|\?)/, async (route) => {
          if (mode === 'slow') {
            releaseSlow();
            await sleep(1800);
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: [] }) });
          } else if (mode === 'fail') {
            await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'controlled permissions 500' }) });
          } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: [] }) });
          }
        });
        item2Step = 'slow-reload';
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#nav-surface-inbox').waitFor({ timeout: 10_000 }).catch(async (e) => {
          throw new Error(`step=${item2Step} ${e.message} url=${page.url()} text=${(await page.locator('body').innerText()).slice(0, 200)}`);
        });
        item2Step = 'slow-click';
        await page.locator('#nav-surface-inbox').click();
        await slowStarted;
        await page.waitForTimeout(100);
        const loadingState = await page.locator('[data-empty-state]').getAttribute('data-empty-state');
        const loadingText = await page.locator('#view-inbox').innerText();
        assert.equal(loadingState, 'loading', `expected loading state, got ${loadingState}`);
        assert.equal(loadingText.includes('需要你的事都处理完了'), false, 'must NOT show fake complete empty while loading');
        await capture(page, 'inbox-initial-loading');

        item2Step = 'slow-complete';
        await page.locator('[data-empty-state="complete"]').waitFor({ timeout: 10_000 });
        await capture(page, 'inbox-real-empty');

        // Failure state
        item2Step = 'fail-reload';
        mode = 'fail';
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#nav-surface-inbox').waitFor({ timeout: 10_000 }).catch(async (e) => {
          throw new Error(`step=${item2Step} ${e.message} url=${page.url()}`);
        });
        item2Step = 'fail-click';
        await page.locator('#nav-surface-inbox').click();
        item2Step = 'fail-wait';
        await page.locator('[data-empty-state="error"], [data-testid="inbox-error-bar"]').first().waitFor({ timeout: 10_000 }).catch(async (e) => {
          const dbg = await page.evaluate(() => ({
            emptyState: document.querySelector('[data-empty-state]')?.getAttribute('data-empty-state'),
            text: document.querySelector('#view-inbox')?.innerText?.slice(0, 300),
          }));
          throw new Error(`step=${item2Step} ${e.message} | dbg=${JSON.stringify(dbg)}`);
        });
        const errText = await page.locator('#view-inbox').innerText();
        assert.equal(errText.includes('需要你的事都处理完了'), false, 'must NOT show complete empty on failure');
        await capture(page, 'inbox-error');

        // Retry -> recovers to real empty
        item2Step = 'retry';
        mode = 'ok';
        await page.locator('[data-act="inbox-empty-retry"], [data-act="inbox-retry"]').first().click();
        await page.locator('[data-empty-state="complete"]').waitFor({ timeout: 10_000 });

        // Partial scan (daemon reports activeRuns > 0 with 0 events)
        item2Step = 'partial-reload';
        await page.route(/\/api\/runtime\/status(\?|$)/, async (route) => {
          const resp = await route.fetch();
          const json = await resp.json();
          await route.fulfill({ response: resp, body: JSON.stringify({ ...json, activeRuns: 4 }) });
        });
        await page.route(/\/api\/events(\?|$)/, async (route) => {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [], latestSeqId: 100, hasMore: false }) });
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#nav-surface-inbox').waitFor({ timeout: 10_000 }).catch(async (e) => {
          throw new Error(`step=${item2Step} ${e.message} url=${page.url()}`);
        });
        item2Step = 'partial-click';
        await page.locator('#nav-surface-inbox').click();
        item2Step = 'partial-wait';
        await page.locator('[data-empty-state="incomplete"]').waitFor({ timeout: 10_000 });
        const partialBadge = await page.locator('[data-desk-group="now"] .desk-group-count').innerText();
        assert.equal(partialBadge.trim(), '0?', `incomplete badge must be 0?, got ${partialBadge}`);
        await capture(page, 'inbox-partial-scan');
        return { loadingState, partialBadge: partialBadge.trim() };
      } catch (err) {
        const dbg = await page.evaluate(() => ({
          url: location.href,
          activePanels: [...document.querySelectorAll('.view-panel:not(.is-inactive)')].map((x) => x.id),
          emptyState: document.querySelector('[data-empty-state]')?.getAttribute('data-empty-state') ?? null,
          body: document.body.innerText.slice(0, 260),
        })).catch(() => null);
        throw new Error(`item2Step=${item2Step} ${err.message} | dbg=${JSON.stringify(dbg)}`);
      } finally {
        await context.close();
      }
    });

    // ── TEST 5: Items 3 & 9 — TodoDrawer confirm + Inbox late request isolation ─
    await runCheck('items-3-and-9-tododrawer-confirm-and-late-request', async () => {
      const { context, page } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
      try {
        const permA = {
          requestId: 'req_perm_a',
          workspaceId: ws.id,
          channelId: chThread.id,
          planId: null,
          subtaskId: null,
          runId: null,
          agentId: planner.id,
          category: 'command',
          toolName: 'bash',
          description: '执行命令：echo PERM_A_TEST',
          command: 'echo PERM_A_TEST',
          targetPaths: [],
          status: 'pending',
          createdAt: new Date(Date.now() - 5000).toISOString(),
        };
        const permB = {
          requestId: 'req_perm_b',
          workspaceId: ws.id,
          channelId: chThread.id,
          planId: null,
          subtaskId: null,
          runId: null,
          agentId: planner.id,
          category: 'command',
          toolName: 'bash',
          description: '执行命令：echo PERM_B_TEST',
          command: 'echo PERM_B_TEST',
          targetPaths: [],
          status: 'pending',
          createdAt: new Date(Date.now() - 10_000).toISOString(),
        };
        let resolvedList = [];
        let resolveList = [permA, permB];
        let delayMode = false;
        let releaseB;
        const bStarted = new Promise((res) => { releaseB = res; });
        await page.route(/\/api\/permissions(\/|$|\?)/, async (route) => {
          const url = route.request().url();
          if (route.request().method() === 'POST' && url.includes('/resolve')) {
            const body = JSON.parse(route.request().postData() || '{}');
            const reqId = url.includes('req_perm_a') ? 'req_perm_a' : 'req_perm_b';
            resolvedList.push({ reqId, decision: body.decision, at: Date.now() });
            if (reqId === 'req_perm_a' && delayMode) {
              await sleep(1000);
              await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'LATE_ERROR_CARD_A' }) });
              return;
            }
            if (reqId === 'req_perm_b' && delayMode) {
              releaseB();
              await sleep(1800);
              resolveList = resolveList.filter((r) => r.requestId !== reqId);
              await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
              return;
            }
            resolveList = resolveList.filter((r) => r.requestId !== reqId);
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
            return;
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: resolveList }) });
        });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#btn-sidebar-attend').waitFor({ state: 'attached', timeout: 10_000 });
        // #btn-sidebar-attend is intentionally sr-only until :focus-visible in Presence v6 shell
        await page.locator('#btn-sidebar-attend').focus();
        await page.keyboard.press('Enter');
        await page.locator('[data-act="perm-allow-session"]').first().waitFor({ timeout: 10_000 });
        const trigger = page.locator('[data-act="perm-allow-session"]').first();
        await trigger.focus();
        await trigger.click();
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor({ timeout: 5_000 });
        assert.equal(resolvedList.length, 0, 'TodoDrawer must not resolve before confirmation');
        await capture(page, 'tododrawer-session-confirm');

        // Cancel returns focus & keeps drawer open
        await page.locator('[data-act="desk-confirm-cancel"]').click();
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor({ state: 'hidden' });
        assert.equal(resolvedList.length, 0);
        const focusAfterCancel = await page.evaluate(() => document.activeElement?.getAttribute('data-act'));
        assert.equal(focusAfterCancel, 'perm-allow-session', `focus did not return to trigger: ${focusAfterCancel}`);

        // Esc closes only confirm dialog, keeps TodoDrawer open
        await trigger.click();
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#todo-drawer-content').isVisible(), true, 'TodoDrawer must stay open after Esc on confirm');

        // Close drawer & test Item 9 in InboxView
        await page.keyboard.press('Escape');
        await page.locator('#todo-drawer-content').waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
        // Wait for #btn-sidebar-attend focus-visible collapse so layout settles before clicking #nav-surface-inbox
        await page.evaluate(() => document.activeElement?.blur?.());
        await page.waitForTimeout(120);
        await page.locator('#nav-surface-inbox').click();
        await page.locator('#view-inbox').waitFor({ timeout: 5_000 }).catch(() => {});
        await page.locator('[data-ticket-id="permission:req_perm_a"]').waitFor({ timeout: 10_000 }).catch(async (e) => {
          const dbg = await page.evaluate(() => ({
            tickets: [...document.querySelectorAll('[data-ticket-id]')].map((x) => x.getAttribute('data-ticket-id')),
            drawerOpen: Boolean(document.querySelector('#todo-drawer-content')),
            hasViewInbox: Boolean(document.querySelector('#view-inbox')),
            inboxClass: document.querySelector('#view-inbox')?.className ?? null,
            activePanels: [...document.querySelectorAll('.view-panel:not(.is-inactive)')].map((x) => x.id),
            navInboxActive: document.querySelector('#nav-surface-inbox')?.className ?? null,
          }));
          throw new Error(`${e.message} | dbg=${JSON.stringify(dbg)}`);
        });
        delayMode = true;
        await page.locator('[data-ticket-id="permission:req_perm_a"]').click();
        await page.locator('[data-act="desk-perm-allow-once"]').click();
        await page.locator('[data-ticket-id="permission:req_perm_b"]').click();
        // B must be immediately actionable while A is still in-flight!
        await page.locator('[data-act="desk-perm-allow-once"]').click();
        await bStarted;
        // Wait until A fails (1000ms) while B (1800ms) is still selected & active
        await sleep(1300);
        const cardBText = await page.locator('.desk-decision').innerText();
        assert.equal(cardBText.includes('PERM_B_TEST'), true, 'card B must remain active while its own resolve is pending');
        assert.equal(cardBText.includes('LATE_ERROR_CARD_A'), false, 'late error from A must not pollute B');
        assert.ok(resolvedList.some((r) => r.reqId === 'req_perm_b'), 'card B must not be blocked by global inFlightRef');
        // Wait for B to complete and verify A's error IS preserved on A itself
        await page.locator('[data-ticket-id="permission:req_perm_b"]').waitFor({ state: 'hidden', timeout: 5_000 });
        await sleep(150);
        const cardAText = await page.locator('.desk-decision').innerText();
        assert.equal(cardAText.includes('LATE_ERROR_CARD_A'), true, 'late error from A should remain preserved on card A');
        return { focusAfterCancel, resolvedList };
      } finally {
        await context.close();
      }
    });

    // ── TEST 6: Item 4 — Review load failure blocks drop delivery ───────
    await runCheck('item-4-review-fail-blocks-drop', async () => {
      const { context, page } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
      try {
        let failReview = true;
        await page.route(`**/api/plans/${planDeliv.id}/review`, async (route) => {
          if (failReview) {
            await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'REVIEW_ENDPOINT_503' }) });
          } else {
            await route.continue();
          }
        });
        await page.locator('#left-sidebar .thread-row').filter({ hasText: '交付验收：验证失败场景' }).first().click();
        await page.locator('[data-testid="delivery-review-error"]').waitFor({ timeout: 10_000 });
        await capture(page, 'delivery-review-error');

        // Enter full review and confirm drop button is disabled & error banner visible
        await page.locator('#btn-delivery-review').click();
        await page.locator('[data-testid="review-error-banner"]').waitFor({ timeout: 10_000 });
        const dropDisabled = await page.locator('#btn-review-drop').isDisabled();
        assert.equal(dropDisabled, true, '#btn-review-drop must be disabled when review load failed');
        assert.equal(await page.locator('#drop-delivery-dialog').count(), 0);
        await capture(page, 'review-drop-blocked');

        // Retry recovers
        failReview = false;
        await page.locator('[data-act="review-retry-load"]').click();
        await page.waitForFunction(() => {
          const btn = document.querySelector('#btn-review-drop');
          return btn && !btn.disabled;
        }, { timeout: 10_000 });
        await page.locator('#btn-review-drop').click();
        await page.locator('#drop-delivery-dialog').waitFor({ timeout: 5_000 });
        const dropText = await page.locator('#drop-delivery-dialog').innerText();
        assert.match(dropText, /1 个子任务/);
        await capture(page, 'drop-dialog-after-retry');
        await page.locator('#drop-delivery-dialog button', { hasText: '取消' }).click();
        return { dropDisabled };
      } finally {
        await context.close();
      }
    });

    // ── TEST 7: Item 7 — Delivery Card 换人 vs 看终端 ───────────────────
    await runCheck('item-7-subtask-reassign-vs-terminal', async () => {
      const { context, page } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
      try {
        await page.locator('#left-sidebar .thread-row').filter({ hasText: '交付验收：验证失败场景' }).first().click();
        await page.locator('[data-act="delivery-subtask-terminal"]').first().waitFor({ timeout: 10_000 });
        await page.locator('[data-act="delivery-subtask-terminal"]').first().click();
        await page.locator('.subtask-tech-details[open]').waitFor({ timeout: 10_000 });
        await page.waitForTimeout(400);
        const termFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
        assert.equal(termFocus, 'subtask-verify-output', `expected verify output focus, got ${termFocus}`);
        await capture(page, 'subtask-terminal-focused');

        await page.keyboard.press('Escape');
        await page.locator('[data-act="delivery-subtask-reassign"]').first().click();
        await page.locator('select[aria-label="改派执行角色"]').waitFor();
        await page.waitForTimeout(250);
        const detailsOpenReassign = await page.locator('.subtask-tech-details').evaluate((el) => el.open);
        const reassignFocus = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
        assert.equal(detailsOpenReassign, false, 'reassign intent must not force expand tech details');
        assert.equal(reassignFocus, '改派执行角色', `expected reassign select focus, got ${reassignFocus}`);
        return { termFocus, reassignFocus, detailsOpenReassign };
      } finally {
        await context.close();
      }
    });

    // ── TEST 8: Items 5, 6, 8, 11 + Palette + RoomMembers + SystemLog + Roster narrow ─
    await runCheck('items-5-6-8-11-and-modals', async () => {
      const { context, page } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
      try {
        // Item 11: Command Palette keyboard & unified labels
        await page.locator('#btn-sidebar-search').click();
        await page.locator('#cmd-palette-input').waitFor();
        await page.locator('#cmd-palette-input').fill('角色工坊');
        await page.waitForTimeout(100);
        const palText = await page.locator('#cmd-palette-list').innerText();
        assert.match(palText, /角色工坊/);
        await page.keyboard.press('Home');
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Escape');
        await page.locator('#cmd-palette').waitFor({ state: 'hidden' });
        const palFocusReturn = await page.evaluate(() => document.activeElement?.id);
        assert.equal(palFocusReturn, 'btn-sidebar-search', `palette Esc focus returned to ${palFocusReturn}`);

        // Open Settings -> Roster via palette Enter
        await page.locator('#btn-sidebar-search').click();
        await page.locator('#cmd-palette-input').fill('角色工坊');
        await page.waitForTimeout(100);
        await page.keyboard.press('Enter');
        await page.locator('#settings-tab-roster[aria-selected="true"]').waitFor({ timeout: 5_000 });

        // Item 8: New role draft Cancel goes through UnsavedChangesDialog
        await page.locator('#btn-roster-create').click();
        await page.locator('#roster-name-input').fill('未保存新角色');
        await page.locator('#btn-roster-cancel-create').click();
        await page.locator('#unsaved-changes-dialog').waitFor();
        await page.locator('#btn-unsaved-stay').click();
        assert.equal(await page.locator('#roster-name-input').inputValue(), '未保存新角色');

        // Item 5: Keyboard switch settings tab blocked by unsaved guard keeps focus & aria-selected
        const rosterTab = page.locator('#settings-tab-roster');
        await rosterTab.focus();
        await page.keyboard.press('ArrowRight');
        await page.locator('#unsaved-changes-dialog').waitFor();
        await page.locator('#btn-unsaved-stay').click();
        assert.equal(await rosterTab.getAttribute('aria-selected'), 'true');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-tab-roster');
        await rosterTab.focus();
        await page.keyboard.press('ArrowRight');
        await page.locator('#btn-unsaved-discard').click();
        assert.equal(await page.locator('#settings-tab-general').getAttribute('aria-selected'), 'true');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-tab-general');

        // Exit Settings
        await page.keyboard.press('Escape');
        await page.locator('#left-sidebar').waitFor();

        // Item 6: Workspace Import idempotency (channels load fails for newly created workspace until retry)
        let wsCreateCount = 0;
        let createdWsId = null;
        let failNewCh = true;
        await page.route('**/api/workspaces', async (route) => {
          if (route.request().method() === 'POST') {
            wsCreateCount += 1;
            const resp = await route.fetch();
            const json = await resp.json().catch(() => null);
            createdWsId = json?.workspace?.id ?? null;
            await route.fulfill({ response: resp, body: JSON.stringify(json) });
            return;
          }
          await route.continue();
        });
        await page.route('**/api/workspaces/*/channels*', async (route) => {
          const url = route.request().url();
          if (failNewCh && createdWsId && url.includes(`/api/workspaces/${createdWsId}/channels`)) {
            await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'channels 500' }) });
            return;
          }
          await route.continue();
        });
        await page.locator('button:has-text("导入")').first().click();
        await page.locator('#workspace-import-form').waitFor();
        await page.locator('button', { hasText: '新建无目录自由空间' }).click();
        await page.locator('#input-virtual-name').fill('幂等空间');
        await page.locator('[data-act="workspace-import-submit"]').click();
        await page.locator('[data-testid="workspace-import-partial-error"]').waitFor({ timeout: 8_000 });
        assert.equal(wsCreateCount, 1);
        await capture(page, 'workspace-import-partial-fail');
        failNewCh = false;
        await page.locator('[data-act="workspace-import-retry-load"]').click();
        await page.locator('#workspace-import-form').waitFor({ state: 'hidden', timeout: 8_000 });
        assert.equal(wsCreateCount, 1, 'retry must NEVER call POST /api/workspaces again');

        // SystemLogDock (on planner thread) & RoomMembersModal (on group room)
        await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
        await page.locator('#btn-toggle-syslog').click();
        await page.locator('#system-log-dock').waitFor();
        await capture(page, 'system-log-dock');
        await page.locator('#btn-toggle-syslog').click();

        await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: /^圆桌：通知位置验收/ }).first().click();
        await page.locator('#btn-group-menu').waitFor({ timeout: 8_000 });
        await page.locator('#btn-group-menu').click();
        await page.locator('#menu-item-group-members').waitFor({ timeout: 5_000 });
        await page.locator('#menu-item-group-members').click();
        await page.locator('[role="dialog"]').waitFor();
        await capture(page, 'room-members-modal');
        await page.keyboard.press('Escape');

        // Verify RoomMembersModal empty-roster copy & redirect to 设置 → 角色工坊
        const { context: rmEmptyCtx, page: rmEmptyPage } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
        try {
          await rmEmptyPage.route('**/api/roster-agents', async (route) => {
            if (route.request().method() === 'GET') {
              await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents: [] }) });
              return;
            }
            await route.continue();
          });
          await rmEmptyPage.reload({ waitUntil: 'domcontentloaded' });
          await rmEmptyPage.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: /^圆桌：通知位置验收/ }).first().click();
          await rmEmptyPage.locator('#btn-group-menu').waitFor({ timeout: 8_000 });
          await rmEmptyPage.locator('#btn-group-menu').click();
          await rmEmptyPage.locator('#menu-item-group-members').waitFor({ timeout: 5_000 });
          await rmEmptyPage.locator('#menu-item-group-members').click();
          await rmEmptyPage.locator('[data-act="room-members-open-roster"]').waitFor({ timeout: 5_000 });
          const emptyMembersText = await rmEmptyPage.locator('[role="dialog"]').innerText();
          assert.match(emptyMembersText, /设置 → 角色工坊/);
          await rmEmptyPage.locator('[data-act="room-members-open-roster"]').click();
          await rmEmptyPage.locator('#settings-tab-roster[aria-selected="true"]').waitFor({ timeout: 5_000 });
        } finally {
          await rmEmptyCtx.close();
        }
        return { wsCreateCount, palFocusReturn, roomMembersRosterRedirect: true };
      } finally {
        await context.close();
      }
    });

    // ── TEST 9: Item 10 Reduced Motion + TokenGate + FirstRun ───────────
    await runCheck('item-10-reduced-motion-and-tokengate-firstrun', async () => {
      // Reduced motion
      const { context: rmCtx, page: rmPage } = await openAuthedPage(browser, d, { reducedMotion: 'reduce' });
      try {
        await rmPage.locator('#left-sidebar .thread-row').filter({ hasText: '主线程' }).first().click();
        await rmPage.locator('a[href="#sec-detail"]').first().waitFor({ timeout: 10_000 });
        const scrollBehavior = await rmPage.evaluate(() => {
          const orig = Element.prototype.scrollIntoView;
          let captured = null;
          Element.prototype.scrollIntoView = function (opts) {
            captured = typeof opts === 'object' ? opts?.behavior : null;
            return orig.call(this, opts);
          };
          document.querySelector('a[href="#sec-detail"]').click();
          Element.prototype.scrollIntoView = orig;
          return captured;
        });
        assert.equal(scrollBehavior, 'auto', `reduced motion scrollIntoView must use auto, got ${scrollBehavior}`);
      } finally {
        await rmCtx.close();
      }

      // TokenGate desktop & mobile focus
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        const ctx = await browser.newContext({ viewport: vp });
        const page = await ctx.newPage();
        try {
          await page.goto(`${d.baseUrl}/`, { waitUntil: 'domcontentloaded' });
          await page.locator('#daemon-token-input').waitFor();
          await page.locator('button[type="submit"]').click();
          assert.equal(await page.evaluate(() => document.activeElement?.id), 'daemon-token-input');
          assert.equal(await page.locator('#daemon-token-input').getAttribute('aria-invalid'), 'true');
          await page.locator('#daemon-token-input').fill('wrong-token');
          await page.locator('button[type="submit"]').click();
          await page.locator('#daemon-token-error').waitFor();
          assert.equal(await page.evaluate(() => document.activeElement?.id), 'daemon-token-input');
          await capture(page, `tokengate-error-${vp.width}x${vp.height}`);
        } finally {
          await ctx.close();
        }
      }

      // FirstRun found / error / no-engine + paste Esc focus return
      const dZero = await startWave2Daemon({ label: 'v6zero', seedAuth: true });
      try {
        const zRepo = dZero.createGitRepo({ label: 'zero-repo' });
        const { context: zCtx, page: zPage } = await openAuthedPage(browser, dZero, { width: 1440, height: 900 });
        try {
          await zPage.locator('#first-run').waitFor({ timeout: 10_000 });
          await zPage.locator('#btn-firstrun-paste').click();
          await zPage.locator('#firstrun-path').waitFor();
          await zPage.keyboard.press('Escape');
          await zPage.waitForTimeout(120);
          assert.equal(await zPage.evaluate(() => document.activeElement?.id), 'btn-firstrun-paste');

          // Doctor error + no-engine states (regex matches BOTH /api/doctor and /api/doctor/scan)
          await zPage.route(/\/api\/doctor(\/|$|\?)/, async (route) => {
            await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'doctor probe fail' }) });
          });
          await zPage.reload({ waitUntil: 'domcontentloaded' });
          await zPage.locator('#first-run').waitFor({ timeout: 10_000 });
          await zPage.locator('#btn-firstrun-paste').click();
          await zPage.locator('#firstrun-path').fill(zRepo.repoDir);
          await zPage.locator('[data-act="firstrun-import"]').click();
          await zPage.locator('[data-act="firstrun-retry-doctor"]').waitFor({ timeout: 8_000 }).catch(async (e) => {
            const dbg = await zPage.evaluate(() => document.querySelector('#first-run')?.innerText?.slice(0, 400));
            throw new Error(`${e.message} | dbg=${JSON.stringify(dbg)}`);
          });
          await capture(zPage, 'firstrun-doctor-error');

          const existingWs = (await apiJson(dZero, 'GET', '/api/workspaces')).workspaces ?? [];
          for (const w of existingWs) {
            await apiJson(dZero, 'DELETE', `/api/workspaces/${w.id}`);
          }
          await zPage.unroute(/\/api\/doctor(\/|$|\?)/);
          await zPage.route(/\/api\/doctor(\/|$|\?)/, async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                adapters: [{ adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' }],
                readyAdapterCount: 0,
                totalAdapterCount: 1,
              }),
            });
          });
          await zPage.route(/\/api\/drivers\/models(\?|$)/, async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ engines: [], scannedAt: new Date().toISOString() }),
            });
          });
          await zPage.route(/\/api\/roster-agents(\?|$)/, async (route) => {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents: [] }) });
          });
          await zPage.reload({ waitUntil: 'domcontentloaded' });
          await zPage.locator('#first-run').waitFor({ timeout: 10_000 });
          await zPage.locator('#btn-firstrun-paste').click();
          await zPage.locator('#firstrun-path').fill(zRepo.repoDir);
          await zPage.locator('[data-act="firstrun-import"]').click();
          await zPage.locator('[data-testid="firstrun-no-engine-note"]').waitFor({ timeout: 8_000 });
          const noteText = await zPage.locator('[data-testid="firstrun-no-engine-note"]').innerText();
          assert.match(noteText, /设置 → 引擎/);
          await capture(zPage, 'firstrun-no-engine');
        } finally {
          await zCtx.close();
        }
      } finally {
        await dZero.dispose();
      }
      return { ok: true };
    });

    // ── TEST 10: Extra blindspots — reading 760/761, file browse, roster narrow/fail, merge/drop receipts, snapshot restore ─
    await runCheck('extra-blindspots-reading-files-roster-receipts-snapshot', async () => {
      const detail = {};
      // 1) Reading container 760 vs 761 breakpoint
      const { context: rCtx, page: rPage } = await openAuthedPage(browser, d, { width: 1080, height: 800 });
      try {
        await rPage.locator('#left-sidebar .thread-row').filter({ hasText: '主线程' }).first().click();
        await rPage.locator('#center-stream').waitFor();
        const delta = await rPage.evaluate(() => {
          const cs = document.querySelector('#center-stream');
          return window.innerWidth - cs.getBoundingClientRect().width;
        });
        for (const target of [761, 760]) {
          const vw = Math.round(target + delta);
          await rPage.setViewportSize({ width: vw, height: 800 });
          await rPage.waitForTimeout(150);
          detail[`reading_${target}`] = await rPage.evaluate(() => {
            const cs = document.querySelector('#center-stream');
            const st = getComputedStyle(cs);
            return {
              vw: window.innerWidth,
              readingW: Math.round(cs.getBoundingClientRect().width),
              paddingLeft: st.paddingLeft,
              paddingRight: st.paddingRight,
              paddingTop: st.paddingTop,
            };
          });
        }
        await capture(rPage, 'bp-reading-760');
      } finally {
        await rCtx.close();
      }

      // 2) RosterView narrow (900x800 & 390x844) list -> detail -> back restoring focus + save failure/retry
      for (const vp of [{ width: 900, height: 800 }, { width: 390, height: 844 }]) {
        const { context: rosCtx, page: rosPage } = await openAuthedPage(browser, d, vp);
        try {
          await rosPage.locator('#btn-toggle-sidebar').first().click();
          await rosPage.waitForTimeout(140);
          await rosPage.locator('#btn-sidebar-settings').click();
          await rosPage.locator('#settings-tab-roster').click();
          await rosPage.locator('.roster-role-row').first().waitFor({ timeout: 8_000 });
          const firstAgentId = await rosPage.locator('.roster-role-row').first().getAttribute('data-agent-id');
          await rosPage.locator('.roster-role-row').first().click();
          await rosPage.locator('#btn-roster-back-list').waitFor({ timeout: 5_000 });
          if (vp.width === 390) {
            // Test save failure & retry preserving draft
            let failSave = true;
            await rosPage.route('**/api/roster-agents/*', async (route) => {
              if (route.request().method() === 'PATCH' && failSave) {
                await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'ROSTER_SAVE_500' }) });
                return;
              }
              await route.continue();
            });
            const origName = await rosPage.locator('#roster-name-input').inputValue();
            await rosPage.locator('#roster-name-input').fill(`${origName} 临时草稿`);
            await rosPage.locator('#btn-roster-save').click();
            await rosPage.locator('#btn-roster-retry-save').waitFor({ timeout: 8_000 });
            assert.match(await rosPage.locator('.roster-error-bar').innerText(), /ROSTER_SAVE_500/);
            assert.equal(await rosPage.locator('#roster-name-input').inputValue(), `${origName} 临时草稿`);
            await capture(rosPage, 'roster-narrow-save-fail-390');
            // Revert draft cleanly
            await rosPage.locator('#roster-name-input').fill(origName);
          } else {
            await capture(rosPage, 'roster-narrow-detail-900');
          }
          await rosPage.locator('#btn-roster-back-list').click();
          await rosPage.locator(`.roster-role-row[data-agent-id="${firstAgentId}"]`).waitFor({ timeout: 5_000 });
          await rosPage.waitForTimeout(160);
          const backFocus = await rosPage.evaluate(() => document.activeElement?.getAttribute('data-agent-id'));
          detail[`roster_back_${vp.width}`] = { backFocus, firstAgentId };
        } finally {
          await rosCtx.close();
        }
      }

      // 3) Evidence Files browsing + reduced-motion outline/source scroll
      const { context: fCtx, page: fPage } = await openAuthedPage(browser, d, { width: 1440, height: 900, reducedMotion: 'reduce' });
      try {
        await fPage.locator('#left-sidebar .thread-row').filter({ hasText: '主线程' }).first().click();
        await fPage.locator('.v6-ev-toggle-btn').click();
        await fPage.locator('#diff-pane:not(.is-collapsed)').waitFor();
        await fPage.locator('.v6-ev-tab', { hasText: '文件' }).click();
        await fPage.waitForTimeout(300);
        const fileBtn = fPage.locator('#diff-pane button, #diff-pane [role="treeitem"]').filter({ hasText: 'README.md' }).first();
        if (await fileBtn.isVisible().catch(() => false)) {
          await fileBtn.click();
          await fPage.waitForTimeout(250);
          detail.openedFile = 'README.md';
        }
        await capture(fPage, 'evidence-files-browse');
        detail.filesTabVisible = await fPage.locator('#diff-pane .v6-ev-tab[aria-selected="true"]').innerText();
      } finally {
        await fCtx.close();
      }

      // 4) Snapshot restore dialog (controlled snapshot list on workspace worktrees endpoint)
      const { context: sCtx, page: sPage } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
      try {
        let restorePostCount = 0;
        const snapNow = new Date().toISOString();
        await sPage.route('**/api/workspaces/*/worktrees', async (route) => {
          if (route.request().method() === 'GET') {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                workspaceId: ws.id,
                maxSlots: 4,
                activeCount: 1,
                worktreeInclude: [],
                snapshots: [
                  {
                    id: 'snap_demo_1',
                    workspaceId: ws.id,
                    planId: null,
                    channelId: chThread.id,
                    worktreePath: repo.repoDir,
                    baseCommit: '1111111111111111',
                    headCommit: '2222222222222222',
                    snapshotRef: 'refs/delegate/snapshots/snap_demo_1',
                    branchName: 'snap/before-refactor',
                    state: 'active',
                    lastUsedAt: snapNow,
                    createdAt: snapNow,
                    protected: false,
                    protectedReason: null,
                    changedFilesCount: 1,
                  },
                ],
              }),
            });
            return;
          }
          await route.continue();
        });
        await sPage.route('**/api/workspaces/*/worktrees/*/restore', async (route) => {
          restorePostCount += 1;
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { message: 'must not restore on cancel' } }) });
        });
        await sPage.route('**/api/workspaces/*/diff*', async (route) => {
          if (route.request().url().includes('snapshotId=snap_demo_1')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                workspaceId: ws.id,
                workspaceKind: 'git',
                scope: 'working_tree',
                scopeLabel: '快照：snap/before-refactor',
                totalAdditions: 1,
                totalDeletions: 0,
                files: [],
                generatedAt: snapNow,
                targetPath: null,
                availableRoleCodes: [],
                truncated: false,
              }),
            });
            return;
          }
          await route.continue();
        });
        await sPage.reload({ waitUntil: 'domcontentloaded' });
        await sPage.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
        await sPage.locator('.v6-ev-toggle-btn').click();
        await sPage.locator('#diff-pane:not(.is-collapsed)').waitFor();
        await sPage.locator('.v6-ev-tab', { hasText: '变更' }).click();
        await sPage.locator('.wb-snapshot-select').waitFor({ timeout: 8_000 });
        await sPage.locator('.wb-snapshot-select').selectOption('snap_demo_1');
        await sPage.locator('#btn-open-snapshot-restore').waitFor({ timeout: 8_000 });
        await sPage.locator('#btn-open-snapshot-restore').click();
        await sPage.locator('#snapshot-restore-dialog').waitFor({ timeout: 5_000 });
        const snapDialogText = await sPage.locator('#snapshot-restore-dialog').innerText();
        assert.match(snapDialogText, /snap\/before-refactor/);
        await capture(sPage, 'snapshot-restore-dialog');
        await sPage.locator('#btn-snapshot-restore-cancel').click();
        await sPage.locator('#snapshot-restore-dialog').waitFor({ state: 'hidden', timeout: 5_000 });
        assert.equal(restorePostCount, 0, 'cancelling snapshot restore must not call restore API');
        detail.snapshotCheck = { opened: true, cancelled: true, restorePostCount };
      } finally {
        await sCtx.close();
      }

      // 5) Dedicated plan for Drop receipt & Merge receipt
      const cleanDropPropose = {
        title: '放弃回执测试计划',
        summary: '测试放弃交付回执',
        subtasks: [
          {
            id: 'st_drop_rcpt',
            title: '修改 b.ts',
            prompt: '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 99;\n] mod b',
            assigneeRosterId: codexWorker.id,
            allowPaths: ['src/b.ts'],
            verifyCommand: 'node -e "process.exit(0)"',
          },
        ],
      };
      d.setScenario({ [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: cleanDropPropose }, default: { scenario: 'worktree-edit' } });
      const chDrop = (await apiJson(d, 'POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '放弃回执测试', plannerAgentId: planner.id })).channel;
      await apiJson(d, 'POST', `/api/channels/${chDrop.id}/messages`, { content: '生成放弃计划' });
      const pDrop = await poll(async () => {
        const res = await apiJson(d, 'GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chDrop.id}`);
        return (res.plans ?? []).find((p) => p.plannerChannelId === chDrop.id && p.status === 'awaiting_approval') ?? null;
      }, { label: 'pDrop awaiting' });
      await apiJson(d, 'POST', `/api/plans/${pDrop.id}/approve`, { baselineMode: 'clean_head' });
      await poll(async () => (await apiJson(d, 'GET', `/api/plans/${pDrop.id}`)).plan.status === 'ready_to_merge', { timeoutMs: 120_000, label: 'pDrop ready' });

      const cleanMergePropose = {
        title: '合入回执测试计划',
        summary: '测试合入回执',
        subtasks: [
          {
            id: 'st_merge_rcpt',
            title: '修改 b.ts 以便合入',
            prompt: '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 42;\n] mod b',
            assigneeRosterId: codexWorker.id,
            allowPaths: ['src/b.ts'],
            verifyCommand: 'node -e "process.exit(0)"',
          },
        ],
      };
      d.setScenario({ [planner.adapterId]: { scenario: 'planner-mcp', proposePlan: cleanMergePropose }, default: { scenario: 'worktree-edit' } });
      const chMerge = (await apiJson(d, 'POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '合入回执测试', plannerAgentId: planner.id })).channel;
      await apiJson(d, 'POST', `/api/channels/${chMerge.id}/messages`, { content: '生成合入计划' });
      const pMerge = await poll(async () => {
        const res = await apiJson(d, 'GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chMerge.id}`);
        return (res.plans ?? []).find((p) => p.plannerChannelId === chMerge.id && p.status === 'awaiting_approval') ?? null;
      }, { label: 'pMerge awaiting' });
      await apiJson(d, 'POST', `/api/plans/${pMerge.id}/approve`, { baselineMode: 'clean_head' });
      await poll(async () => (await apiJson(d, 'GET', `/api/plans/${pMerge.id}`)).plan.status === 'ready_to_merge', { timeoutMs: 120_000, label: 'pMerge ready' });

      const { context: rcCtx, page: rcPage } = await openAuthedPage(browser, d, { width: 1440, height: 900 });
      try {
        // Drop receipt
        await rcPage.locator('#left-sidebar .thread-row').filter({ hasText: '放弃回执测试' }).first().click();
        await rcPage.locator('#btn-delivery-review').waitFor({ timeout: 10_000 });
        await rcPage.locator('#btn-delivery-review').click();
        await rcPage.locator('#btn-review-drop').waitFor({ timeout: 10_000 });
        await rcPage.waitForFunction(() => !document.querySelector('#btn-review-drop')?.disabled, { timeout: 10_000 });
        await rcPage.locator('#btn-review-drop').click();
        await rcPage.locator('#btn-drop-confirm').waitFor({ timeout: 5_000 });
        await rcPage.locator('#btn-drop-confirm').click();
        await rcPage.locator('.delivery-receipt--dropped').waitFor({ state: 'attached', timeout: 15_000 });
        await rcPage.keyboard.press('Escape');
        await rcPage.locator('.delivery-receipt--dropped').waitFor({ state: 'visible', timeout: 10_000 });
        await capture(rcPage, 'receipt-dropped');

        // Merge receipt
        await rcPage.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '合入回执测试' }).first().click();
        await rcPage.locator('#btn-delivery-review').waitFor({ timeout: 10_000 });
        await rcPage.locator('#btn-delivery-review').click();
        await rcPage.locator('#btn-review-accept-all').waitFor({ timeout: 10_000 });
        await rcPage.waitForFunction(() => {
          const btn = document.querySelector('#btn-review-accept-all');
          return btn && !btn.disabled;
        }, { timeout: 10_000 });
        await rcPage.locator('#btn-review-accept-all').click();
        await rcPage.locator('#review-bulk-ack').waitFor({ timeout: 8_000 }).catch(async () => {
          const dbg = await rcPage.evaluate(() => ({
            acceptAllDisabled: document.querySelector('#btn-review-accept-all')?.disabled ?? null,
            mergeDisabled: document.querySelector('#btn-review-merge')?.disabled ?? null,
            reviewFooter: document.querySelector('.wb-plan-review-foot')?.innerText?.slice(0, 200) ?? null,
            err: document.querySelector('[data-testid="review-error-banner"]')?.innerText ?? null,
          }));
          console.log('[blindspots] bulk-ack dbg:', JSON.stringify(dbg));
        });
        await rcPage.locator('#review-bulk-ack').waitFor({ state: 'visible', timeout: 8_000 });
        await rcPage.waitForFunction(() => {
          const box = document.querySelector('#review-bulk-ack');
          return box && !box.disabled;
        }, { timeout: 8_000 });
        await rcPage.locator('#review-bulk-ack').check();
        await rcPage.waitForFunction(() => !document.querySelector('#btn-review-merge')?.disabled, { timeout: 10_000 });
        await rcPage.locator('#btn-review-merge').click();
        await rcPage.locator('#btn-merge-confirm').waitFor({ timeout: 5_000 });
        await rcPage.locator('#btn-merge-confirm').click();
        await rcPage.locator('.delivery-receipt--merged').waitFor({ state: 'attached', timeout: 15_000 });
        await rcPage.keyboard.press('Escape');
        await rcPage.locator('.delivery-receipt--merged').waitFor({ state: 'visible', timeout: 10_000 });
        await capture(rcPage, 'receipt-merged');
        detail.receipts = { dropped: true, merged: true };
      } finally {
        await rcCtx.close();
      }
      return detail;
    });

    const summary = {
      passed: results.filter((r) => r.status === 'pass').length,
      failed: results.filter((r) => r.status === 'fail').length,
      pageErrors,
      consoleErrors,
      results,
    };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(summary, null, 2));
    console.log(`[blindspots] DONE passed=${summary.passed} failed=${summary.failed} pageErrors=${pageErrors.length} consoleErrors=${consoleErrors.length}`);
    if (summary.failed > 0 || pageErrors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close().catch(() => {});
    await dEmpty?.dispose().catch(() => {});
    await d?.dispose().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
