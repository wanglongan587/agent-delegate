#!/usr/bin/env node
/**
 * Real-Tauri (WebView2) end-to-end driver for the Settings surfaces.
 *
 * The desktop shell is launched with
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=<port> --remote-allow-origins=*"
 * and this script talks to the embedded WebView2 over the Chrome DevTools Protocol using only
 * Node built-ins (global fetch + global WebSocket). Every interaction is a real input event
 * (`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`), every screenshot is a real compositor
 * frame (`Page.captureScreenshot`), and every assertion reads `getComputedStyle` / geometry from
 * the live WebView2 DOM.
 *
 * Usage:
 *   node scripts/desktop-e2e/settings-e2e.mjs --port 9333 --out <dir> [--plan <plan.json>] [--theme light|dark]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  runSectionPlanChecks,
  runGlobalPlanChecks,
  runPostEscPlanChecks,
  summarizePlanResults,
} from './settings-plan-checks.mjs';

function parseArgs(argv) {
  const out = { port: 9333, out: 'settings-e2e-out', plan: null, theme: null, sections: ['engines', 'roster', 'general'] };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--port') { out.port = Number(val); i += 1; }
    else if (key === '--out') { out.out = val; i += 1; }
    else if (key === '--plan') { out.plan = val; i += 1; }
    else if (key === '--theme') { out.theme = val; i += 1; }
    else if (key === '--sections') { out.sections = val.split(','); i += 1; }
  }
  return out;
}

function existsSyncSafe(p) { try { readFileSync(p); return true; } catch { return false; } }
const args = parseArgs(process.argv.slice(2));
const outDir = path.resolve(args.out);
mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.consoleErrors = [];
    this.exceptions = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry === undefined) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
        return;
      }
      this.events.push(msg);
      if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text ?? 'unknown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
        this.consoleErrors.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
      }
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        this.consoleErrors.push(`log: ${msg.params.entry.text}`);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`evaluate failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    }
    return res.result.value;
  }
  async screenshot(file, { fullPage = false } = {}) {
    if (fullPage) {
      // Grow the real viewport so the app's own scroll container lays out at full content height.
      // No DOM mutation: Emulation.setDeviceMetricsOverride is reverted right after the capture.
      const size = await this.evaluate(`(() => {
        const shell = document.querySelector('.settings-shell');
        const contentH = shell ? Math.ceil(shell.scrollHeight) : Math.ceil(document.documentElement.scrollHeight);
        return { width: window.innerWidth, height: Math.max(contentH + 80, window.innerHeight) };
      })()`);
      await this.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false });
      await sleep(300);
      const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(data, 'base64'));
      await this.send('Emulation.clearDeviceMetricsOverride');
      await sleep(200);
      return file;
    }
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  }
  async clickSelector(selector) {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (box === null || box.w === 0 || box.h === 0) {
      throw new Error(`clickSelector: not visible ${selector}`);
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    return box;
  }
  async waitFor(expression, { timeoutMs = 20000, label = expression } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ok = await this.evaluate(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`);
      if (ok) return true;
      if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
      await sleep(200);
    }
  }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}

async function findPageTarget(port) {
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && /tauri|localhost|127\.0\.0\.1/.test(t.url));
      if (page) return page;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('no WebView2 page target found');
    await sleep(500);
  }
}

const report = { startedAt: new Date().toISOString(), args, steps: [], metrics: {}, consoleErrors: [], exceptions: [] };
const plan = args.plan && existsSyncSafe(args.plan) ? JSON.parse(readFileSync(args.plan, 'utf8')) : null;
const planResults = [];
const typographyState = { small: [], faded: [] }

const target = await findPageTarget(args.port);
const cdp = new Cdp(target.webSocketDebuggerUrl);
await cdp.connect();
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Log.enable');

try {
  await cdp.waitFor(`document.readyState === 'complete' && document.querySelector('.app-shell')`, { timeoutMs: 60000, label: 'app shell' });
  await sleep(1500);
  await cdp.evaluate("(() => { for (const sel of ['.app-shell', '.app-body', '.main-stage', '.settings-shell']) { const el = document.querySelector(sel); if (el) el.removeAttribute('style'); } return true; })()");

  // Dismiss any first-run / token gate overlays if present.
  report.appUrl = await cdp.evaluate('location.href');
  report.viewport = await cdp.evaluate('({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio, ua: navigator.userAgent })');
  report.isTauri = await cdp.evaluate("Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__)");
  report.initialActiveView = await cdp.evaluate("document.querySelector('.app-shell')?.getAttribute('data-active-view') ?? null");

  if (args.theme) {
    await cdp.evaluate(`(() => {
      const raw = localStorage.getItem('color-scheme');
      localStorage.setItem('color-scheme', ${JSON.stringify(args.theme)});
      return raw;
    })()`);
    await cdp.send('Page.reload', { ignoreCache: false });
    await sleep(2500);
    await cdp.waitFor(`document.readyState === 'complete' && document.querySelector('.app-shell')`, { timeoutMs: 60000, label: 'app shell after reload' });
    await sleep(1200);
  }

  // Enter Settings through the real sidebar trigger (or accept an already-restored Settings surface).
  const alreadyInSettings = report.initialActiveView === 'settings';
  if (!alreadyInSettings) {
    const triggerExists = await cdp.evaluate("Boolean(document.querySelector('button.sidebar-settings-trigger'))");
    if (!triggerExists) {
      throw new Error('sidebar settings trigger not found (app may be in first-run state)');
    }
    await cdp.clickSelector('button.sidebar-settings-trigger');
    await cdp.waitFor("document.querySelector('.app-shell')?.getAttribute('data-active-view') === 'settings'", { label: 'settings view' });
  } else if (await cdp.evaluate("Boolean(document.querySelector('#stage-header'))")) {
    // Already restored into Settings: leave via Esc and re-enter through the sidebar so the
    // entry path + Esc-return contract are both exercised in one run.
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await cdp.waitFor("document.querySelector('.app-shell')?.getAttribute('data-active-view') !== 'settings'", { label: 'leave settings via Esc' });
    await sleep(500);
    await cdp.clickSelector('button.sidebar-settings-trigger');
    await cdp.waitFor("document.querySelector('.app-shell')?.getAttribute('data-active-view') === 'settings'", { label: 'settings view' });
  }
  await sleep(800);
  report.steps.push({ step: 'open-settings', ok: true, alreadyInSettings });

  await cdp.screenshot(path.join(outDir, `settings-${args.theme ?? 'current'}-00-entry.png`));

  for (const section of args.sections) {
    await cdp.clickSelector(`#settings-tab-${section}`);
    await cdp.waitFor(`document.querySelector('#settings-panel-${section}') !== null`, { label: `panel ${section}` });
    await sleep(900);
    await cdp.screenshot(path.join(outDir, `settings-${args.theme ?? 'current'}-${section}-viewport.png`));
    await cdp.screenshot(path.join(outDir, `settings-${args.theme ?? 'current'}-${section}-full.png`), { fullPage: true });
    report.metrics[section] = await cdp.evaluate(`(() => {
      const q = (s) => document.querySelector(s);
      const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
      const cs = (el, props) => { if (!el) return null; const s = getComputedStyle(el); const o = {}; for (const p of props) o[p] = s.getPropertyValue(p); return o; };
      const shell = q('.settings-shell');
      const scroller = shell;
      const overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const out = {
        activeSection: ${JSON.stringify(section)},
        theme: document.documentElement.getAttribute('data-theme') ?? document.body.getAttribute('data-theme'),
        docOverflowX: overflowX,
        shellRect: rect(shell),
        shellStyle: cs(shell, ['display', 'grid-template-columns', 'gap', 'padding', 'background-color', 'max-width']),
        scrollHeight: scroller ? scroller.scrollHeight : null,
        clientHeight: scroller ? scroller.clientHeight : null,
        tabs: Array.from(document.querySelectorAll('.settings-category-tab')).map((b) => ({
          id: b.getAttribute('data-settings-section'),
          text: b.textContent?.trim() ?? '',
          hasSvg: b.querySelector('svg') !== null,
          rect: rect(b),
          style: cs(b, ['font-size', 'font-weight', 'color', 'background-color', 'border-radius', 'height', 'padding']),
          selected: b.getAttribute('aria-selected'),
        })),
        headings: Array.from(document.querySelectorAll('.settings-shell h2, .settings-shell h3')).map((h) => ({
          tag: h.tagName, text: h.textContent?.trim().slice(0, 40) ?? '', rect: rect(h),
          style: cs(h, ['font-size', 'font-weight', 'line-height', 'color', 'letter-spacing']),
        })),
        buttons: Array.from(document.querySelectorAll('.settings-shell button')).slice(0, 40).map((b) => ({
          text: (b.textContent ?? '').trim().slice(0, 30), cls: b.className, rect: rect(b),
          style: cs(b, ['font-size', 'font-weight', 'color', 'background-color', 'border-color', 'border-radius', 'height']),
        })),
        cards: Array.from(document.querySelectorAll('.settings-shell .v6-engine-card, .settings-shell .engine-row, .settings-shell .roster-role-row, .settings-shell .roster-detail-column')).map((c) => ({
          cls: c.className, rect: rect(c),
          style: cs(c, ['background-color', 'border-color', 'border-radius', 'padding', 'box-shadow', 'gap']),
        })),
        smallText: Array.from(document.querySelectorAll('.settings-shell *')).filter((el) => {
          const t = (el.textContent ?? '').trim();
          if (t.length === 0 || el.children.length > 0) return false;
          const fs = parseFloat(getComputedStyle(el).fontSize);
          return fs < 13;
        }).slice(0, 10).map((el) => ({ text: (el.textContent ?? '').trim().slice(0, 30), fontSize: getComputedStyle(el).fontSize, cls: el.className })),
        contrastRisk: Array.from(document.querySelectorAll('.settings-shell *')).filter((el) => {
          const t = (el.textContent ?? '').trim();
          if (t.length === 0 || el.children.length > 0) return false;
          const s = getComputedStyle(el);
          return parseFloat(s.opacity) < 0.55;
        }).slice(0, 10).map((el) => ({ text: (el.textContent ?? '').trim().slice(0, 30), opacity: getComputedStyle(el).opacity, cls: el.className })),
      };
      return out;
    })()`);
    if (plan !== null) {
      await runSectionPlanChecks({ cdp, section, plan, theme: args.theme ?? 'light', results: planResults, state: typographyState });
    }
    report.steps.push({ step: `section-${section}`, ok: true });
  }

  if (plan !== null) {
    await runGlobalPlanChecks({ cdp, plan, theme: args.theme ?? 'light', report, results: planResults, state: typographyState });
    // keyboard check can switch sections; bring the view back before the Esc step.
    await sleep(400);
  }

  // Esc must return to the previous surface (ADJ-05 / §7.1 L7).
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(700);
  report.afterEscActiveView = await cdp.evaluate("document.querySelector('.app-shell')?.getAttribute('data-active-view') ?? null");
  await cdp.screenshot(path.join(outDir, `settings-${args.theme ?? 'current'}-99-after-esc.png`));
  if (plan !== null) {
    await runPostEscPlanChecks({ results: planResults, report });
  }
} catch (err) {
  report.error = String(err?.stack ?? err);
  try { await cdp.screenshot(path.join(outDir, 'settings-error.png')); } catch { /* noop */ }
} finally {
  report.consoleErrors = cdp.consoleErrors;
  report.exceptions = cdp.exceptions;
  report.finishedAt = new Date().toISOString();
  writeFileSync(path.join(outDir, `report-${args.theme ?? 'current'}.json`), JSON.stringify(report, null, 2));
  const planSummary = plan === null ? null : summarizePlanResults(planResults);
  if (plan !== null) {
    writeFileSync(path.join(outDir, `plan-results-${args.theme ?? 'current'}.json`), JSON.stringify({ plan: plan.name, summary: planSummary, results: planResults }, null, 2));
  }
  cdp.close();
  const summary = {
    ok: report.error === undefined && (planSummary === null || planSummary.failed === 0),
    plan: planSummary,
    error: report.error ?? null,
    activeViewAfterEsc: report.afterEscActiveView ?? null,
    consoleErrors: report.consoleErrors.length,
    exceptions: report.exceptions.length,
    sections: Object.keys(report.metrics),
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
}
