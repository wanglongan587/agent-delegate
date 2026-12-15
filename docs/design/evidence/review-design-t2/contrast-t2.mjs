// Codex C 批 Step 3 · 文字/焦点对比度独立探针（真实 Chromium，双主题，WCAG 相对亮度合成）
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-design-t2');
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 't2-contrast', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { meta: { timestamp: new Date().toISOString(), method: 'computed-style sRGB composite + WCAG 2.x relative luminance; disabled/placeholder 单独标注' }, themes: {}, errors: [] };

const PROBE = () => {
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const parts = m[1].split(',').map((s) => parseFloat(s.trim()));
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const composite = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const bgOf = (el) => {
    let node = el;
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    const chain = [];
    while (node && node !== document.documentElement) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c && c.a > 0) chain.push(c);
      node = node.parentElement;
    }
    const rootBg = parse(getComputedStyle(document.documentElement).backgroundColor) || { r: 13, g: 13, b: 15, a: 1 };
    acc = rootBg.a > 0 ? rootBg : acc;
    for (let i = chain.length - 1; i >= 0; i--) acc = composite(chain[i], acc);
    return acc;
  };
  const samples = [];
  const selectors = [
    ['placeholder', '#composer-input', 'placeholder'],
    ['weak-meta', '.ui-execution-spine__metrics', 'text'],
    ['muted', '.muted', 'text'],
    ['field-label', '.perm-field-label, .field-label, label', 'text'],
    ['kbd', '.kbd', 'text'],
    ['secondary', '.text-secondary, .secondary', 'text'],
    ['diff-line-no', '.diff-line-no, .wb-source-ln', 'text'],
    ['tab-inactive', '.wb-tab:not(.is-active), .settings-category-tab:not(.is-active)', 'text'],
  ];
  for (const [name, sel, kind] of selectors) {
    const els = [...document.querySelectorAll(sel)].slice(0, 4);
    for (const el of els) {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') continue;
      const fg = parse(s.color);
      if (!fg) continue;
      const bg = bgOf(el);
      const eff = composite(fg, bg);
      const r = ratio(eff, bg);
      samples.push({ name, sel, text: (el.textContent || el.placeholder || '').trim().slice(0, 24), fontSize: s.fontSize, disabled: el.disabled || false, ratio: Math.round(r * 10000) / 10000 });
    }
  }
  // 焦点环：聚焦 composer 输入与一个按钮，测 outline/box-shadow 与背景对比
  const focusSamples = [];
  const targets = ['#composer-input', '.composer-primary-cta', '#btn-toggle-diff'];
  for (const sel of targets) {
    const el = document.querySelector(sel);
    if (!el) continue;
    el.focus();
    const s = getComputedStyle(el);
    const bg = bgOf(el);
    const ringColor = parse(s.outlineColor) || parse(s.borderColor);
    if (ringColor && ringColor.a > 0 && parseFloat(s.outlineWidth) > 0) {
      const eff = composite(ringColor, bg);
      focusSamples.push({ sel, kind: 'outline', ratio: Math.round(ratio(eff, bg) * 10000) / 10000, width: s.outlineWidth });
    } else if (s.boxShadow !== 'none') {
      const m = s.boxShadow.match(/rgba?\([^)]+\)/);
      const ring = m ? parse(m[0]) : null;
      if (ring) { const eff = composite(ring, bg); focusSamples.push({ sel, kind: 'box-shadow', ratio: Math.round(ratio(eff, bg) * 10000) / 10000 }); }
    } else {
      focusSamples.push({ sel, kind: 'none', ratio: 0 });
    }
    el.blur();
  }
  return { samples, focusSamples };
};

try {
  const repo = daemon.createGitRepo({ name: 'c-r63-contrast' });
  repo.writeFile('src/x.ts', 'export const x = 1;\n'); repo.git(['add', '.']); repo.git(['commit', '-m', 'i']);
  repo.writeFile('src/x.ts', 'export const x = 2;\n');
  const ws = (await daemon.api('POST', '/api/workspaces', { repoPath: repo.repoDir, name: 'contrast' })).json.workspace;
  const ag = (await daemon.api('POST', '/api/roster-agents', { displayName: '执行者', adapterId: 'claude-code' })).json.agent;
  const ch = (await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '对比度会话', plannerAgentId: ag.id })).json.channel;
  daemon.setScenario({ default: { scenario: 'midflight-steer', replyText: '完成。' } });
  for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => result.errors.push(e.message));
    page.on('response', (r) => { if (r.url().includes('/messages') && r.request().method() === 'POST') console.log(`[${theme}] msg-post ${r.status()}`); });
    await page.addInitScript((t) => localStorage.setItem('color-scheme', t), theme);
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
    await page.locator('button.thread-item', { hasText: '对比度会话' }).first().click();
    await page.locator('#composer-input').fill('运行以产生过程元数据');
    await page.locator('.composer-primary-cta').click();
    await page.waitForSelector('#btn-composer-run-actions', { timeout: 20000 });
    await page.waitForTimeout(600);
    const running = await page.evaluate(PROBE);
    // 打开 diff 取行号/标签样本
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-file-block', { timeout: 10000 });
    await page.waitForTimeout(400);
    const withDiff = await page.evaluate(PROBE);
    result.themes[theme] = { running, withDiff };
    await daemon.api('POST', `/api/channels/${ch.id}/abort`, {}).catch(() => {}); // 结束回合，避免下一主题发送被排队
    await page.waitForTimeout(400);
    await context.close();
  }
  fs.writeFileSync(path.join(out, 't2-contrast-probe.json'), JSON.stringify(result, null, 2) + '\n');
  // 摘要：非禁用文字样本最小值
  const summary = {};
  for (const [theme, data] of Object.entries(result.themes)) {
    const all = [...data.running.samples, ...data.withDiff.samples].filter((s) => !s.disabled && s.name !== 'placeholder');
    const placeholders = [...data.running.samples, ...data.withDiff.samples].filter((s) => s.name === 'placeholder');
    summary[theme] = {
      textMin: Math.min(...all.map((s) => s.ratio)),
      textMinSample: all.find((s) => s.ratio === Math.min(...all.map((x) => x.ratio))),
      placeholderMin: placeholders.length ? Math.min(...placeholders.map((s) => s.ratio)) : null,
      focusMin: Math.min(...[...data.running.focusSamples, ...data.withDiff.focusSamples].filter((f) => f.kind !== 'none').map((f) => f.ratio)),
      focusNone: [...data.running.focusSamples, ...data.withDiff.focusSamples].filter((f) => f.kind === 'none').map((f) => f.sel),
    };
  }
  console.log(JSON.stringify({ summary, errors: result.errors }, null, 2));
} finally { await browser.close(); await daemon.dispose(); }