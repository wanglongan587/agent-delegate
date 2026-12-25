import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement, memo, useCallback, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ComposerShell,
  type ComposerOverflowReport,
} from './client/components/ui/ComposerShell.js';
import {
  Badge,
  Button,
  clampSplitSize,
  CommandDialog,
  DiffStatBadge,
  Drawer,
  EllipsisText,
  ExecutionSpine,
  formatMiddleEllipsis,
  formatSpineDuration,
  MarkdownView,
  Modal,
  PillSelect,
  Popover,
  PresenceMark,
  ResizableSplit,
  SegmentedTabs,
  Surface,
} from './client/components/ui/index.js';
import { KitchenSinkPreview } from './client/components/ui/KitchenSinkPreview.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(resolve(testDir, '../src/client'))
  ? resolve(testDir, '../src/client')
  : resolve(testDir, './client');

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  key(el: EventTarget, key: string, init?: KeyboardEventInit): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(url = 'http://127.0.0.1:4123/?ui-preview=1'): Promise<DomCtx> {
  const win = new Window({ url, width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'sessionStorage',
    'localStorage',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLButtonElement: win.HTMLButtonElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  const origConsoleWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[ComposerShell] Persistent action budget')) {
      return;
    }
    origConsoleWarn(...args);
  };

  return {
    window: win,
    container,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async key(el, key, init = {}) {
      await act(async () => {
        el.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      console.warn = origConsoleWarn;
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc !== undefined) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

describe('Step 1 Token Constitution & Zero-Store Primitive Purity', () => {
  it('enforces zero store/api-client imports across all 10 new primitives and purified core primitives', () => {
    const purePrimitiveFiles = [
      'Surface.tsx',
      'ComposerShell.tsx',
      'ExecutionSpine.tsx',
      'PillSelect.tsx',
      'SegmentedTabs.tsx',
      'ResizableSplit.tsx',
      'DiffStatBadge.tsx',
      'CommandDialog.tsx',
      'Popover.tsx',
      'EllipsisText.tsx',
      'Button.tsx',
      'Badge.tsx',
      'PresenceMark.tsx',
      'Modal.tsx',
      'Drawer.tsx',
      'EmptyState.tsx',
      'MarkdownView.tsx',
      'KitchenSinkPreview.tsx',
    ];

    for (const file of purePrimitiveFiles) {
      const text = readFileSync(join(clientDir, 'components/ui', file), 'utf8');
      assert.equal(
        /from\s+['"][^'"]*stores\//.test(text),
        false,
        `${file} must not import from stores/*`,
      );
      assert.equal(
        /from\s+['"][^'"]*api-client/.test(text),
        false,
        `${file} must not import api-client`,
      );
    }
  });

  it('enforces zero hardcoded hex/rgb/named colors and 120ms-150ms transition bounds in primitives.css', () => {
    const css = readFileSync(join(clientDir, 'styles/primitives.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(css), false, 'primitives.css must not contain bare hex');
    assert.equal(/rgba?\s*\(/i.test(css), false, 'primitives.css must not contain bare rgb/rgba');

    for (const m of css.matchAll(/(\d+)ms/g)) {
      const ms = Number(m[1]);
      assert.ok(ms >= 120 && ms <= 150, `Transition duration ${ms}ms out of [120ms, 150ms] bounds`);
    }
  });

  it('enforces unrounded WCAG composited contrast (>= 4.5 text, >= 3.0 focus), 3-tier hierarchy separation, and non-suppressed focus rules across dark & light themes', () => {
    const tokensCss = readFileSync(join(clientDir, 'styles/tokens.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const primitivesCss = readFileSync(join(clientDir, 'styles/primitives.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );

    const parseBlockVars = (cssBlock: string): Record<string, string> => {
      const vars: Record<string, string> = {};
      for (const m of cssBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
        vars[m[1]!] = m[2]!.trim();
      }
      return vars;
    };

    const darkMatch = tokensCss.match(/:root,\s*:root\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/);
    const lightMatch = tokensCss.match(/:root\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/);
    const mediaLightMatch = tokensCss.match(
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root:not\(\[data-theme='dark'\]\):not\(\[data-theme='light'\]\)\s*\{([\s\S]*?)\n\s*\}\s*\}/,
    );
    assert.ok(darkMatch?.[1], 'Dark token block must exist');
    assert.ok(lightMatch?.[1], 'Light token block must exist');
    assert.ok(mediaLightMatch?.[1], 'prefers-color-scheme: light token block must exist');

    const darkVars = parseBlockVars(darkMatch[1]);
    const lightVars = { ...darkVars, ...parseBlockVars(lightMatch[1]) };
    const mediaLightVars = { ...darkVars, ...parseBlockVars(mediaLightMatch[1]) };

    // Ensure explicit light theme and prefers-color-scheme: light stay in sync on contrast/focus tokens
    for (const key of [
      '--text-primary',
      '--text-secondary',
      '--text-muted',
      '--text-disabled',
      '--icon-muted',
      '--border-focus',
      '--semantic-warn-fg',
      '--semantic-danger-fg',
      '--semantic-success-fg',
      '--tok-str',
    ]) {
      assert.equal(
        mediaLightVars[key],
        lightVars[key],
        `prefers-color-scheme: light must match [data-theme='light'] for ${key}`,
      );
    }

    type Rgba = { r: number; g: number; b: number; a: number };
    const resolveVar = (vars: Record<string, string>, name: string, depth = 0): string => {
      assert.ok(depth < 8, `Circular CSS variable reference: ${name}`);
      const raw = vars[name];
      assert.ok(raw, `Missing CSS variable ${name}`);
      const ref = /^var\((--[a-z0-9-]+)\)$/i.exec(raw);
      return ref ? resolveVar(vars, ref[1]!, depth + 1) : raw;
    };
    const parseColor = (raw: string): Rgba => {
      const hex = /^#([0-9a-f]{6})$/i.exec(raw);
      if (hex) {
        const n = Number.parseInt(hex[1]!, 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
      }
      const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(raw);
      assert.ok(rgba, `Unsupported color format: ${raw}`);
      return {
        r: Number(rgba[1]),
        g: Number(rgba[2]),
        b: Number(rgba[3]),
        a: rgba[4] === undefined ? 1 : Number(rgba[4]),
      };
    };
    const blend = (fg: Rgba, bg: Rgba): Rgba => ({
      r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
      g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
      b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
      a: 1,
    });
    const relLum = (c: Rgba): number => {
      const lin = (v: number): number => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    };
    const contrast = (fg: Rgba, bg: Rgba): number => {
      const cFg = blend(fg, bg);
      const l1 = relLum(cFg);
      const l2 = relLum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const [themeName, vars] of [
      ['dark', darkVars],
      ['light', lightVars],
    ] as const) {
      const hover = parseColor(resolveVar(vars, '--bg-intent-hover'));
      const active = parseColor(resolveVar(vars, '--bg-intent-active'));
      const baseSurfaces: Record<string, Rgba> = {
        canvas: parseColor(resolveVar(vars, '--bg-canvas')),
        sidebar: parseColor(resolveVar(vars, '--bg-sidebar')),
        surface: parseColor(resolveVar(vars, '--bg-surface')),
        overlay: parseColor(resolveVar(vars, '--bg-overlay')),
      };
      const allSurfaces: Record<string, Rgba> = {
        ...baseSurfaces,
        sidebarHover: blend(hover, baseSurfaces.sidebar!),
        sidebarActive: blend(active, baseSurfaces.sidebar!),
        overlayHover: blend(hover, baseSurfaces.overlay!),
        overlayActive: blend(active, baseSurfaces.overlay!),
      };

      const primary = parseColor(resolveVar(vars, '--text-primary'));
      const secondary = parseColor(resolveVar(vars, '--text-secondary'));
      const muted = parseColor(resolveVar(vars, '--text-muted'));
      const disabled = parseColor(resolveVar(vars, '--text-disabled'));
      const focus = parseColor(resolveVar(vars, '--border-focus'));

      // Unrounded WCAG AA >= 4.5:1 for all 3 readable text tiers & >= 3.0:1 for focus on every surface
      for (const [surfName, bg] of Object.entries(allSurfaces)) {
        const crPrimary = contrast(primary, bg);
        const crSecondary = contrast(secondary, bg);
        const crMuted = contrast(muted, bg);
        const crDisabled = contrast(disabled, bg);
        const crFocus = contrast(focus, bg);

        assert.ok(crPrimary >= 4.5, `${themeName} --text-primary on ${surfName}: ${crPrimary}`);
        assert.ok(crSecondary >= 4.5, `${themeName} --text-secondary on ${surfName}: ${crSecondary}`);
        assert.ok(crMuted >= 4.5, `${themeName} --text-muted on ${surfName}: ${crMuted}`);
        assert.ok(crFocus >= 3.0, `${themeName} --border-focus on ${surfName}: ${crFocus}`);

        // Preserve distinct 3-tier + disabled hierarchy (no grayscale flattening)
        assert.ok(
          crPrimary - crSecondary >= 2.0,
          `${themeName} primary vs secondary separation too small on ${surfName}: ${crPrimary} vs ${crSecondary}`,
        );
        assert.ok(
          crSecondary - crMuted >= 2.0,
          `${themeName} secondary vs muted separation too small on ${surfName}: ${crSecondary} vs ${crMuted}`,
        );
        assert.ok(
          crMuted > crDisabled,
          `${themeName} muted must stay more legible than disabled on ${surfName}: ${crMuted} vs ${crDisabled}`,
        );
      }

      // Semantic foregrounds on both base surfaces and their tinted semantic badges/buttons
      for (const [fgKey, bgKey] of [
        ['--semantic-warn-fg', '--semantic-warn-bg'],
        ['--semantic-danger-fg', '--semantic-danger-bg'],
        ['--semantic-success-fg', '--semantic-success-bg'],
      ] as const) {
        const fg = parseColor(resolveVar(vars, fgKey));
        const tint = parseColor(resolveVar(vars, bgKey));
        for (const [surfName, baseBg] of Object.entries(baseSurfaces)) {
          const crBase = contrast(fg, baseBg);
          const crTint = contrast(fg, blend(tint, baseBg));
          assert.ok(crBase >= 4.5, `${themeName} ${fgKey} on ${surfName}: ${crBase}`);
          assert.ok(crTint >= 4.5, `${themeName} ${fgKey} on ${bgKey}/${surfName}: ${crTint}`);
        }
      }

      // Syntax highlighting tokens including code comments (--tok-cmt) on code block (--bg-sidebar) & canvas
      for (const tokKey of ['--tok-cmt', '--tok-kw', '--tok-str', '--tok-num', '--tok-type', '--tok-fn', '--tok-attr']) {
        const fg = parseColor(resolveVar(vars, tokKey));
        for (const surfName of ['sidebar', 'canvas'] as const) {
          const crTok = contrast(fg, baseSurfaces[surfName]!);
          assert.ok(crTok >= 4.5, `${themeName} ${tokKey} on ${surfName}: ${crTok}`);
        }
      }
    }

    // Focus indicators must not silently degrade to low-contrast subtle-emphasis or outline: none
    assert.match(
      primitivesCss,
      /\.ui-composer-shell:focus-within\s*\{[^}]*border-color:\s*var\(--border-focus\)/,
    );
    assert.match(
      primitivesCss,
      /\.ui-command-input:focus-visible,\s*\.palette-input:focus-visible\s*\{[^}]*outline:\s*1\.5px\s+solid\s+var\(--border-focus\)[^}]*border-bottom-color:\s*var\(--border-focus\)/s,
    );
    assert.match(
      primitivesCss,
      /\.ui-command-item:focus-visible,\s*\.palette-item:focus-visible\s*\{[^}]*outline:\s*1\.5px\s+solid\s+var\(--border-focus\)/s,
    );
    assert.match(
      primitivesCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*transform:\s*none;/,
    );
  });
});

describe('Step 1 Ten Atomic Primitives & Purified Primitives Behavior', () => {
  it('Surface, PresenceMark, Badge, Button, EllipsisText, DiffStatBadge, and MarkdownView renderImage cover boundary & purified states', () => {
    // Dual-state PresenceMark: attend & run render, done & idle return empty null
    assert.match(renderToStaticMarkup(createElement(PresenceMark, { state: 'attend' })), /mark--attend/);
    assert.match(renderToStaticMarkup(createElement(PresenceMark, { state: 'run' })), /mark--run/);
    assert.equal(renderToStaticMarkup(createElement(PresenceMark, { state: 'done' })), '');
    assert.equal(renderToStaticMarkup(createElement(PresenceMark, { state: 'idle' })), '');

    // Badge strips decorative adapterId dot & data-adapter attribute
    const badgeHtml = renderToStaticMarkup(
      createElement(Badge, { adapterId: 'codex', variant: 'warning' }, '待批准'),
    );
    assert.doesNotMatch(badgeHtml, /badge-dot/);
    assert.doesNotMatch(badgeHtml, /data-adapter/);
    assert.match(badgeHtml, /ui-badge--warning/);

    // Button maps legacy 'default' to 'secondary' while supporting 4 canonical variants
    const btnHtml = renderToStaticMarkup(createElement(Button, { variant: 'default' }, '次级'));
    assert.match(btnHtml, /ui-btn--secondary/);

    // Surface 4 elevation levels
    for (const elevation of ['canvas', 'sidebar', 'surface', 'overlay'] as const) {
      const sHtml = renderToStaticMarkup(
        <Surface elevation={elevation} bordered radius="md">
          content
        </Surface>,
      );
      assert.match(sHtml, new RegExp(`data-elevation="${elevation}"`));
    }

    // EllipsisText middle truncation (dynamic two-span CSS + explicit maxChars) & empty boundary
    const shortened = formatMiddleEllipsis(
      'packages/web/src/client/components/workbench/DiffReviewPane.tsx',
      32,
    );
    assert.ok(shortened.includes('…'));
    assert.ok(shortened.endsWith('/DiffReviewPane.tsx'));
    const dynamicMiddleHtml = renderToStaticMarkup(
      createElement(EllipsisText, {
        text: 'packages/web/src/client/components/workbench/DiffReviewPane.tsx',
        truncate: 'middle',
        mono: true,
      }),
    );
    assert.match(dynamicMiddleHtml, /ui-ellipsis--middle/);
    assert.match(dynamicMiddleHtml, /ui-ellipsis__head/);
    assert.match(dynamicMiddleHtml, /\/DiffReviewPane\.tsx<\/span>/);
    const emptyEllipsis = renderToStaticMarkup(createElement(EllipsisText, { text: '' }));
    assert.doesNotMatch(emptyEllipsis, /title=/);

    // ExecutionSpine sanitizes fractional/NaN/negative counts & empty headline without role="status" spam
    const boundarySpineHtml = renderToStaticMarkup(
      createElement(ExecutionSpine, {
        status: 'streaming',
        headline: '   ',
        elapsedSeconds: Number.NaN,
        toolCallCount: 0.4,
        subtaskStats: { completed: -3, total: Number.NaN, running: -1, failed: Number.NaN },
      }),
    );
    assert.doesNotMatch(boundarySpineHtml, /0 次工具调用/);
    assert.doesNotMatch(boundarySpineHtml, /NaN/);
    assert.doesNotMatch(boundarySpineHtml, /role="status"/);
    assert.match(boundarySpineHtml, /visually-hidden/);
    assert.match(boundarySpineHtml, />进行中<\/span>/);

    // DiffStatBadge clamps negative inputs and renders button vs span
    const roStat = renderToStaticMarkup(
      createElement(DiffStatBadge, { additions: -4, deletions: 0, fileCount: 0 }),
    );
    assert.match(roStat, /^<span/);
    assert.match(roStat, /\+0/);
    assert.match(roStat, /-0/);

    // MarkdownView dependency-inverted renderImage callback
    const mdHtml = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: '![预览图](assets/preview.png)',
        baseFilePath: 'docs/README.md',
        renderImage: ({ filePath, alt }) =>
          createElement('span', { 'data-custom-img': filePath }, alt),
      }),
    );
    assert.match(mdHtml, /data-custom-img="docs\/assets\/preview\.png"/);
    assert.match(mdHtml, />预览图<\/span>/);
  });

  it('ExecutionSpine formats durations accurately and ComposerShell keeps <= 4 visible persistent actions without dropping overflowed items', async () => {
    assert.equal(formatSpineDuration(0), '0s');
    assert.equal(formatSpineDuration(14.9), '14s');
    assert.equal(formatSpineDuration(68), '1m 08s');
    assert.equal(formatSpineDuration(3725), '1h 02m');

    const spineHtml = renderToStaticMarkup(
      createElement(ExecutionSpine, {
        status: 'failed',
        headline: '子任务验证失败',
        elapsedSeconds: 68,
        toolCallCount: 4,
        subtaskStats: { completed: 1, total: 3, running: 0, failed: 1 },
      }),
    );
    assert.match(spineHtml, /1m 08s/);
    assert.match(spineHtml, /4 次工具调用/);
    assert.match(spineHtml, /子任务 1\/3 \(1 失败\)/);

    const dom = await createDomCtx();
    try {
      let a3Calls = 0;
      let a4Calls = 0;
      let stopCalls = 0;

      await dom.render(
        <ComposerShell
          streaming
          primaryAnchorsLeft={[
            <button key="a1" type="button">A1</button>,
            <button key="a2" type="button">A2</button>,
            <button key="a3" type="button" onClick={() => { a3Calls += 1; }}>A3</button>,
            <button key="a4" type="button" onClick={() => { a4Calls += 1; }}>A4</button>,
          ]}
          primaryAnchorsRight={
            <button key="cta" type="button" onClick={() => { stopCalls += 1; }}>
              停止
            </button>
          }
        >
          <textarea readOnly value="draft" />
        </ComposerShell>,
      );

      const shell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(shell.getAttribute('data-anchor-count'), '4');
      assert.equal(shell.getAttribute('data-streaming'), 'true');
      assert.equal(shell.getAttribute('data-overflow-count'), '2');

      const footerButtons = Array.from(
        shell.querySelectorAll<HTMLButtonElement>('.ui-composer-shell__footer button'),
      );
      assert.equal(footerButtons.length, 4, 'Footer must keep <= 4 visible persistent buttons (A1, A2, 更多, 停止)');
      assert.ok(footerButtons.some((b) => b.textContent?.trim() === '停止'), 'Stop CTA must stay visible');

      const moreBtn = shell.querySelector<HTMLButtonElement>('[data-composer-overflow-trigger="true"]');
      assert.ok(moreBtn, 'Overflow trigger button (更多) must exist when actions exceed 4');

      // Mouse open -> trigger A4 once
      await dom.click(moreBtn);
      const menuAfterMouse = globalThis.document.body.querySelector<HTMLElement>(
        '[data-composer-overflow-menu="true"]',
      );
      assert.ok(menuAfterMouse, 'Overflow Popover menu must open on click');
      const a3Btn = Array.from(menuAfterMouse.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'A3',
      );
      const a4Btn = Array.from(menuAfterMouse.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'A4',
      );
      assert.ok(a3Btn, 'A3 must be reachable inside overflow menu');
      assert.ok(a4Btn, 'A4 must be reachable inside overflow menu');
      await dom.click(a4Btn);
      assert.equal(a4Calls, 1, 'Mouse clicking A4 must invoke handler exactly once');

      // Mouse open -> trigger A3 once
      await dom.click(moreBtn);
      const menuForA3 = globalThis.document.body.querySelector<HTMLElement>(
        '[data-composer-overflow-menu="true"]',
      );
      assert.ok(menuForA3);
      const a3BtnAgain = Array.from(menuForA3.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'A3',
      )!;
      await dom.click(a3BtnAgain);
      assert.equal(a3Calls, 1, 'Mouse clicking A3 must invoke handler exactly once');

      // Keyboard open -> navigate to A4 -> Enter invokes A4 once
      moreBtn.focus();
      await dom.key(moreBtn, 'Enter');
      const menuAfterKey = globalThis.document.body.querySelector<HTMLElement>(
        '[data-composer-overflow-menu="true"]',
      );
      assert.ok(menuAfterKey, 'Overflow Popover menu must open via keyboard Enter');
      const focusedFirst = globalThis.document.activeElement as HTMLElement | null;
      assert.ok(focusedFirst && menuAfterKey.contains(focusedFirst));
      await dom.key(focusedFirst, 'ArrowDown');
      const focusedSecond = globalThis.document.activeElement as HTMLElement | null;
      assert.equal(focusedSecond?.textContent?.trim(), 'A4');
      await dom.key(focusedSecond!, 'Enter');
      assert.equal(a4Calls, 2, 'Keyboard activating A4 must invoke handler exactly once');

      // Escape returns focus to overflow trigger
      moreBtn.focus();
      await dom.key(moreBtn, 'ArrowDown');
      assert.ok(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'));
      await dom.key(globalThis.document, 'Escape');
      assert.equal(
        globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'),
        null,
      );
      assert.equal(globalThis.document.activeElement, moreBtn, 'Escape must return focus to overflow trigger');

      // Stop button remains clickable throughout
      const stopBtn = footerButtons.find((b) => b.textContent?.trim() === '停止')!;
      await dom.click(stopBtn);
      assert.equal(stopCalls, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('ComposerShell supports structured priority, explicit overflow, readonlyMeta exclusion, anti-cheat counting, Send->Stop toggle, and no CSS overflow:hidden clipping', async () => {
    // Regression guard: .ui-composer-shell__anchors-left must not clip controls/focus rings with overflow: hidden
    const cssText = readFileSync(join(clientDir, 'styles/primitives.css'), 'utf8');
    const leftSlotBlock = cssText.match(/\.ui-composer-shell__anchors-left\s*\{[^}]*\}/);
    assert.ok(leftSlotBlock, 'Expected .ui-composer-shell__anchors-left rule in primitives.css');
    assert.equal(
      /overflow\s*:\s*hidden/i.test(leftSlotBlock[0]),
      false,
      '.ui-composer-shell__anchors-left must not use overflow: hidden',
    );

    const dom = await createDomCtx();
    try {
      // 1. Priority ordering + contract overflow report + mouse & keyboard activation
      const reports: ComposerOverflowReport[] = [];
      const calls: Record<string, number> = { a1: 0, a2: 0, a3: 0, a4: 0, cta: 0 };
      let isStreaming = false;

      const renderPriorityCase = async (disabled = false): Promise<void> => {
        await dom.render(
          <ComposerShell
            streaming={isStreaming}
            disabled={disabled}
            onBudgetOverflow={(r) => reports.push(r)}
            readonlyMeta={<span data-testid="ro-branch">worktree/feature-long-branch-name</span>}
            actions={[
              {
                id: 'a1',
                label: 'A1 · 低优先级长名称操作示例',
                priority: 'low',
                onSelect: () => { calls.a1 += 1; },
              },
              {
                id: 'a2',
                label: 'A2 · 高优先级首选',
                priority: 'high',
                onSelect: () => { calls.a2 += 1; },
              },
              {
                id: 'a3',
                label: 'A3 · 普通优先级',
                priority: 'normal',
                onSelect: () => { calls.a3 += 1; },
              },
              {
                id: 'a4',
                label: 'A4 · 高优先级次选',
                priority: 'high',
                onSelect: () => { calls.a4 += 1; },
              },
            ]}
            primaryAction={
              <button
                type="button"
                className="ui-composer-shell__cta"
                onClick={() => {
                  calls.cta += 1;
                  isStreaming = !isStreaming;
                }}
              >
                {isStreaming ? '停止' : '发送'}
              </button>
            }
          >
            <textarea readOnly value="hello" />
          </ComposerShell>,
        );
      };

      await renderPriorityCase();

      const shell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(shell.getAttribute('data-anchor-count'), '4');
      assert.equal(shell.getAttribute('data-total-action-count'), '5');
      assert.equal(shell.getAttribute('data-overflow-count'), '2');
      assert.equal(shell.getAttribute('data-budget-exceeded'), 'true');
      assert.ok(shell.querySelector('[data-testid="ro-branch"]'), 'Readonly branch must stay visible');

      // Priority 'high' items (a2, a4) stay inline; 'low'/'normal' (a1, a3) overflow
      assert.ok(shell.querySelector('[data-composer-action-id="a2"]'));
      assert.ok(shell.querySelector('[data-composer-action-id="a4"]'));
      assert.equal(shell.querySelector('[data-composer-action-id="a1"]'), null);
      assert.equal(shell.querySelector('[data-composer-action-id="a3"]'), null);

      assert.equal(reports.length, 1);
      assert.deepEqual(reports[0]?.overflowedIds, ['a1', 'a3']);
      assert.equal(reports[0]?.mode, 'actions');

      // IME composition guard on More trigger must not open menu
      const moreBtn = shell.querySelector<HTMLButtonElement>('[data-composer-overflow-trigger="true"]')!;
      moreBtn.focus();
      await dom.key(moreBtn, 'Enter', { isComposing: true });
      assert.equal(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'), null);

      // Mouse open -> click a1 -> called once
      await dom.click(moreBtn);
      const a1MenuItem = globalThis.document.body.querySelector<HTMLButtonElement>(
        '[data-composer-overflow-menu="true"] [data-composer-action-id="a1"]',
      )!;
      assert.ok(a1MenuItem);
      await dom.click(a1MenuItem);
      assert.equal(calls.a1, 1);

      // Keyboard ArrowUp focuses last item (a3) -> Space triggers once & returns focus
      moreBtn.focus();
      await dom.key(moreBtn, 'ArrowUp');
      const focusedA3 = globalThis.document.activeElement as HTMLElement | null;
      assert.equal(focusedA3?.getAttribute('data-composer-action-id'), 'a3');
      await dom.key(focusedA3!, ' ');
      assert.equal(calls.a3, 1);
      assert.equal(globalThis.document.activeElement, moreBtn);

      // Send -> Stop toggle preserves anchor count & pinned CTA
      const ctaBtn = shell.querySelector<HTMLButtonElement>('.ui-composer-shell__cta')!;
      assert.equal(ctaBtn.textContent?.trim(), '发送');
      await dom.click(ctaBtn);
      await renderPriorityCase();
      assert.equal(dom.container.querySelector('.ui-composer-shell__cta')?.textContent?.trim(), '停止');
      assert.equal(dom.container.querySelector('.ui-composer-shell')?.getAttribute('data-anchor-count'), '4');

      // Disabled guard closes/blocks overflow trigger
      await renderPriorityCase(true);
      const disabledMore = dom.container.querySelector<HTMLButtonElement>('[data-composer-overflow-trigger="true"]')!;
      assert.equal(disabledMore.disabled, true);
      await dom.click(disabledMore);
      assert.equal(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'), null);

      // 2. Normal 4 actions + readonly branch (structured AND legacy) -> zero overflow
      await dom.render(
        <ComposerShell
          primaryAnchorsLeft={[
            <button key="n1" type="button">N1</button>,
            <button key="n2" type="button">N2</button>,
            <button key="n3" type="button">N3</button>,
            <span key="br" className="ks-branch-tag"><span>worktree/normal</span></span>,
          ]}
          primaryAnchorsRight={<button key="send" type="button">发送</button>}
        >
          <textarea readOnly value="normal" />
        </ComposerShell>,
      );
      const normalShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(normalShell.getAttribute('data-anchor-count'), '4');
      assert.equal(normalShell.getAttribute('data-overflow-count'), '0');
      assert.equal(normalShell.getAttribute('data-budget-exceeded'), 'false');
      assert.equal(normalShell.querySelector('[data-composer-overflow-trigger="true"]'), null);
      assert.ok(normalShell.textContent?.includes('worktree/normal'));

      // 3. Explicit overflowActions within budget -> no contract violation
      const explicitReports: ComposerOverflowReport[] = [];
      let expA4 = 0;
      await dom.render(
        <ComposerShell
          onBudgetOverflow={(r) => explicitReports.push(r)}
          actions={[
            { id: 'e1', label: 'E1' },
            { id: 'e2', label: 'E2' },
          ]}
          overflowActions={[
            { id: 'e3', label: 'E3' },
            { id: 'e4', label: 'E4', onSelect: () => { expA4 += 1; } },
          ]}
          primaryAction={<button type="button">停止</button>}
        >
          <textarea readOnly value="explicit" />
        </ComposerShell>,
      );
      const explicitShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(explicitShell.getAttribute('data-anchor-count'), '4');
      assert.equal(explicitShell.getAttribute('data-overflow-count'), '2');
      assert.equal(explicitShell.getAttribute('data-budget-exceeded'), 'false');
      assert.equal(explicitReports.length, 0);
      await dom.click(explicitShell.querySelector('[data-composer-overflow-trigger="true"]')!);
      await dom.click(
        globalThis.document.body.querySelector('[data-composer-overflow-menu="true"] [data-composer-action-id="e4"]')!,
      );
      assert.equal(expA4, 1);

      // 4. Anti-cheat: wrapping 2 buttons inside one <div> cannot bypass <= 4 action budget
      let wrappedA4 = 0;
      await dom.render(
        <ComposerShell
          primaryAnchorsLeft={[
            <button key="w1" type="button">W1</button>,
            <button key="w2" type="button">W2</button>,
            <div key="cheat">
              <button type="button">W3</button>
              <button type="button" onClick={() => { wrappedA4 += 1; }}>W4</button>
            </div>,
          ]}
          primaryAnchorsRight={<button key="stop" type="button">停止</button>}
        >
          <textarea readOnly value="anti-cheat" />
        </ComposerShell>,
      );
      const cheatShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(cheatShell.getAttribute('data-anchor-count'), '4');
      assert.equal(cheatShell.getAttribute('data-total-action-count'), '5');
      assert.equal(cheatShell.getAttribute('data-budget-exceeded'), 'true');
      assert.equal(
        cheatShell.querySelectorAll('.ui-composer-shell__footer button').length,
        4,
        'Wrapped buttons must not sneak >4 buttons into footer',
      );
      await dom.click(cheatShell.querySelector('[data-composer-overflow-trigger="true"]')!);
      const w4Btn = Array.from(
        globalThis.document.body.querySelectorAll<HTMLButtonElement>('[data-composer-overflow-menu="true"] button'),
      ).find((b) => b.textContent?.trim() === 'W4')!;
      assert.ok(w4Btn);
      await dom.click(w4Btn);
      assert.equal(wrappedA4, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('ComposerShell handles inline Popover counting, renderInline demotion, custom primaryAction pinning, nested PillSelect/Popover double-Esc, and portal/defaultPrevented isolation', async () => {
    const dom = await createDomCtx();
    try {
      // 1. Inline Popover with multiple popup buttons counts by its trigger (1), NOT its hidden popup children (2)
      await dom.render(
        <ComposerShell
          key="inline-popover-budget"
          actions={[
            {
              id: 'model',
              label: '模型',
              renderInline: () => (
                <PillSelect
                  ariaLabel="模型"
                  value="a"
                  options={[{ value: 'a', label: 'Model A' }]}
                  onChange={() => {}}
                />
              ),
            },
            {
              id: 'effort',
              label: '推理',
              renderInline: () => (
                <PillSelect
                  ariaLabel="推理"
                  value="m"
                  options={[{ value: 'm', label: '标准' }]}
                  onChange={() => {}}
                />
              ),
            },
            {
              id: 'run-ops',
              label: '运行操作',
              renderInline: () => (
                <Popover
                  open={false}
                  onOpenChange={() => {}}
                  trigger={<Button size="sm">运行操作</Button>}
                >
                  <div>
                    <Button size="sm">排队</Button>
                    <Button size="sm">插话</Button>
                  </div>
                </Popover>
              ),
            },
          ]}
          primaryAction={<Button size="sm">停止</Button>}
        >
          <textarea readOnly value="run" />
        </ComposerShell>,
      );
      const popBudgetShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(popBudgetShell.getAttribute('data-total-action-count'), '4');
      assert.equal(popBudgetShell.getAttribute('data-anchor-count'), '4');
      assert.equal(popBudgetShell.getAttribute('data-overflow-count'), '0');
      assert.equal(popBudgetShell.getAttribute('data-budget-exceeded'), 'false');

      // Anti-cheat: Popover with 2 buttons packed into its trigger MUST count as 2
      await dom.render(
        <ComposerShell
          key="popover-trigger-anticheat"
          actions={[
            { id: 'a1', label: 'A1', onSelect: () => {} },
            { id: 'a2', label: 'A2', onSelect: () => {} },
            {
              id: 'cheat-pop',
              label: '双触发',
              renderInline: () => (
                <Popover
                  open={false}
                  onOpenChange={() => {}}
                  trigger={
                    <div>
                      <button type="button">T1</button>
                      <button type="button">T2</button>
                    </div>
                  }
                >
                  <div>body</div>
                </Popover>
              ),
            },
          ]}
          primaryAction={<button type="button">停止</button>}
        >
          <textarea readOnly value="cheat" />
        </ComposerShell>,
      );
      const cheatPopShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(cheatPopShell.getAttribute('data-total-action-count'), '5');
      assert.equal(cheatPopShell.getAttribute('data-budget-exceeded'), 'true');
      assert.equal(cheatPopShell.getAttribute('data-overflow-count'), '2');

      // 2. Demoted renderInline-only action (PillSelect) remains operable inside overflow menu + double-Esc layering
      let demotedPillValue = 'low';
      let a4Count = 0;
      await dom.render(
        <ComposerShell
          key="demoted-render-inline"
          actions={[
            { id: 'a1', label: 'A1', priority: 'high', onSelect: () => {} },
            { id: 'a2', label: 'A2', priority: 'high', onSelect: () => {} },
            {
              id: 'effort',
              label: '推理强度',
              priority: 'low',
              renderInline: () => (
                <PillSelect
                  ariaLabel="溢出推理强度"
                  value={demotedPillValue}
                  options={[
                    { value: 'low', label: '推理: 低' },
                    { value: 'high', label: '推理: 深度' },
                  ]}
                  onChange={(next) => {
                    demotedPillValue = next;
                  }}
                />
              ),
            },
            {
              id: 'a4',
              label: 'A4',
              priority: 'low',
              onSelect: () => {
                a4Count += 1;
              },
            },
          ]}
          primaryAction={<button type="button">停止</button>}
        >
          <textarea readOnly value="demoted" />
        </ComposerShell>,
      );
      const moreBtn2 = dom.container.querySelector<HTMLButtonElement>('[data-composer-overflow-trigger="true"]')!;
      await dom.click(moreBtn2);
      const nestedCombo = globalThis.document.body.querySelector<HTMLButtonElement>(
        '[data-composer-overflow-menu="true"] [role="combobox"]',
      );
      assert.ok(nestedCombo, 'Demoted renderInline PillSelect must render inside overflow menu');

      // Pressing ArrowDown on PillSelect opens listbox WITHOUT stealing focus to A4
      nestedCombo.focus();
      await dom.key(nestedCombo, 'ArrowDown');
      assert.ok(
        globalThis.document.body.querySelector('.ui-pill-select__menu'),
        'ArrowDown on nested PillSelect must open its listbox',
      );
      assert.equal(
        globalThis.document.activeElement,
        nestedCombo,
        'ComposerShell overflow menu must NOT steal focus away from nested PillSelect on ArrowDown',
      );

      // First Escape closes ONLY nested PillSelect while keeping outer overflow menu open
      await dom.key(globalThis.document, 'Escape');
      assert.equal(globalThis.document.body.querySelector('.ui-pill-select__menu'), null);
      assert.ok(
        globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'),
        'First Escape must keep outer ComposerShell overflow menu open',
      );
      assert.equal(globalThis.document.activeElement, nestedCombo);

      // Mouse selecting option inside nested PillSelect updates value without closing outer overflow menu
      await dom.click(nestedCombo);
      const highOpt = Array.from(
        globalThis.document.body.querySelectorAll<HTMLButtonElement>('.ui-pill-select__option'),
      ).find((b) => b.textContent?.includes('推理: 深度'))!;
      assert.ok(highOpt);
      await dom.click(highOpt);
      assert.equal(demotedPillValue, 'high');
      assert.ok(
        globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'),
        'Selecting portaled PillSelect option must not prematurely dismiss outer overflow menu',
      );

      // Second Escape closes outer overflow menu and returns focus to trigger
      await dom.key(globalThis.document, 'Escape');
      assert.equal(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'), null);
      assert.equal(globalThis.document.activeElement, moreBtn2);
      assert.equal(a4Count, 0);

      // 3. Custom component primaryAction (no explicit onClick prop) still counts as 1 persistent action
      function CustomStopCta() {
        return <button type="button">停止</button>;
      }
      await dom.render(
        <ComposerShell
          key="custom-primary-cta"
          actions={[
            { id: 'c1', label: 'C1', onSelect: () => {} },
            { id: 'c2', label: 'C2', onSelect: () => {} },
            { id: 'c3', label: 'C3', onSelect: () => {} },
            { id: 'c4', label: 'C4', onSelect: () => {} },
          ]}
          primaryAction={<CustomStopCta />}
        >
          <textarea readOnly value="custom-cta" />
        </ComposerShell>,
      );
      const customShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(customShell.getAttribute('data-total-action-count'), '5');
      assert.equal(customShell.getAttribute('data-anchor-count'), '4');
      assert.equal(customShell.getAttribute('data-overflow-count'), '2');
      assert.equal(customShell.querySelectorAll('.ui-composer-shell__footer button').length, 4);

      // 4. Right-slot pinning & no spurious overflow when total <= budget
      await dom.render(
        <ComposerShell
          key="right-fit-budget2"
          maxPersistentActions={2}
          primaryAnchorsRight={<button type="button">辅助</button>}
          primaryAction={<button type="button">停止</button>}
        >
          <textarea readOnly value="fit-2" />
        </ComposerShell>,
      );
      const fit2Shell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(fit2Shell.getAttribute('data-overflow-count'), '0');
      assert.equal(fit2Shell.getAttribute('data-budget-exceeded'), 'false');
      assert.deepEqual(
        Array.from(fit2Shell.querySelectorAll('.ui-composer-shell__anchors-right button')).map(
          (b) => b.textContent?.trim(),
        ),
        ['辅助', '停止'],
      );

      // When overflow IS needed at budget=2, primaryAction ('停止') stays pinned and primaryAnchorsRight overflows
      await dom.render(
        <ComposerShell
          key="right-overflow-budget2"
          maxPersistentActions={2}
          actions={[{ id: 'l1', label: 'L1', onSelect: () => {} }]}
          primaryAnchorsRight={<button type="button">辅助</button>}
          primaryAction={<button type="button">停止</button>}
        >
          <textarea readOnly value="over-2" />
        </ComposerShell>,
      );
      const over2Shell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(over2Shell.getAttribute('data-anchor-count'), '2');
      assert.equal(over2Shell.getAttribute('data-overflow-count'), '2');
      assert.deepEqual(
        Array.from(over2Shell.querySelectorAll('.ui-composer-shell__anchors-right button')).map(
          (b) => b.textContent?.trim(),
        ),
        ['停止'],
      );

      // 5. Nested Popover inside legacyOverflow stays open on click, and own onKeyDown prevents double invocation
      function NestedPopoverItem() {
        const [open, setOpen] = useState(false);
        return (
          <Popover
            open={open}
            onOpenChange={setOpen}
            trigger={
              <Button size="sm" onClick={() => setOpen((v) => !v)}>
                快照
              </Button>
            }
          >
            <div id="nested-pop-panel">确认快照</div>
          </Popover>
        );
      }
      let ownKeyCalls = 0;
      await dom.render(
        <ComposerShell
          key="legacy-nested-and-key"
          primaryAnchorsLeft={[
            <button key="k1" type="button">K1</button>,
            <button key="k2" type="button">K2</button>,
            <span key="wrap-pop" onClick={() => {}}>
              <NestedPopoverItem />
            </span>,
            <button
              key="k4"
              type="button"
              onClick={() => {
                ownKeyCalls += 1;
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') {
                  ev.preventDefault();
                  ownKeyCalls += 1;
                }
              }}
            >
              K4
            </button>,
          ]}
          primaryAnchorsRight={<button type="button">停止</button>}
        >
          <textarea readOnly value="legacy-nested" />
        </ComposerShell>,
      );
      await dom.click(dom.container.querySelector('[data-composer-overflow-trigger="true"]')!);
      const snapBtn = Array.from(
        globalThis.document.body.querySelectorAll<HTMLButtonElement>('[data-composer-overflow-menu="true"] button'),
      ).find((b) => b.textContent?.trim() === '快照')!;
      assert.ok(snapBtn);
      await dom.click(snapBtn);
      assert.ok(
        globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'),
        'Clicking nested Popover trigger inside overflow must not dismiss outer overflow menu',
      );
      assert.ok(
        globalThis.document.body.querySelector('#nested-pop-panel'),
        'Nested Popover panel must remain mounted and visible',
      );
      // First Escape closes nested Popover, keeping outer overflow open
      await dom.key(globalThis.document, 'Escape');
      assert.equal(globalThis.document.body.querySelector('#nested-pop-panel'), null);
      assert.ok(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'));

      // Own onKeyDown calling preventDefault() must NOT be double-invoked by ComposerShell
      const k4Btn = Array.from(
        globalThis.document.body.querySelectorAll<HTMLButtonElement>('[data-composer-overflow-menu="true"] button'),
      ).find((b) => b.textContent?.trim() === 'K4')!;
      k4Btn.focus();
      await dom.key(k4Btn, 'Enter');
      assert.equal(ownKeyCalls, 1, 'Legacy overflow button with own Enter preventDefault must invoke once');

      // 6. Legacy role="menuitem" / role="menuitemcheckbox" activates via keyboard Enter/Space AND closes on mouse click
      let menuItemCalls = 0;
      let menuCheckboxCalls = 0;
      await dom.render(
        <ComposerShell
          key="legacy-menuitem-roles"
          primaryAnchorsLeft={[
            <button key="r1" type="button">R1</button>,
            <button key="r2" type="button">R2</button>,
            <div
              key="r3"
              role="menuitem"
              tabIndex={0}
              onClick={() => {
                menuItemCalls += 1;
              }}
            >
              R3-MenuItem
            </div>,
            <div
              key="r4"
              role="menuitemcheckbox"
              aria-checked={false}
              tabIndex={0}
              onClick={() => {
                menuCheckboxCalls += 1;
              }}
            >
              R4-MenuCheckbox
            </div>,
          ]}
          primaryAnchorsRight={<button type="button">停止</button>}
        >
          <textarea readOnly value="legacy-roles" />
        </ComposerShell>,
      );
      const roleMoreBtn = dom.container.querySelector<HTMLButtonElement>(
        '[data-composer-overflow-trigger="true"]',
      )!;
      roleMoreBtn.focus();
      await dom.key(roleMoreBtn, 'Enter');
      const r3El = globalThis.document.activeElement as HTMLElement | null;
      assert.equal(r3El?.textContent?.trim(), 'R3-MenuItem');
      await dom.key(r3El!, 'Enter');
      assert.equal(menuItemCalls, 1, 'Keyboard Enter on legacy role="menuitem" must activate once');
      assert.equal(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'), null);
      assert.equal(globalThis.document.activeElement, roleMoreBtn);

      // ArrowUp focuses role="menuitemcheckbox" -> Space activates once & closes
      await dom.key(roleMoreBtn, 'ArrowUp');
      const r4El = globalThis.document.activeElement as HTMLElement | null;
      assert.equal(r4El?.textContent?.trim(), 'R4-MenuCheckbox');
      await dom.key(r4El!, ' ');
      assert.equal(menuCheckboxCalls, 1, 'Keyboard Space on legacy role="menuitemcheckbox" must activate once');
      assert.equal(globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'), null);

      // Mouse click on legacy role="menuitem" activates once AND closes menu
      await dom.click(roleMoreBtn);
      const r3ClickEl = globalThis.document.body.querySelector<HTMLElement>(
        '[data-composer-overflow-menu="true"] [role="menuitem"]',
      )!;
      await dom.click(r3ClickEl);
      assert.equal(menuItemCalls, 2);
      assert.equal(
        globalThis.document.body.querySelector('[data-composer-overflow-menu="true"]'),
        null,
        'Mouse click on legacy role="menuitem" must close overflow menu',
      );

      // 7. Mixed budget overflow + explicit overflowActions reports only demoted count in onBudgetOverflow
      const mixedReports: ComposerOverflowReport[] = [];
      await dom.render(
        <ComposerShell
          key="mixed-demoted-and-explicit"
          onBudgetOverflow={(r) => mixedReports.push(r)}
          actions={[
            { id: 'm1', label: 'M1', priority: 'high', onSelect: () => {} },
            { id: 'm2', label: 'M2', priority: 'high', onSelect: () => {} },
            { id: 'm3', label: 'M3', priority: 'low', onSelect: () => {} },
          ]}
          overflowActions={[
            {
              id: 'o1',
              label: 'O1',
              renderOverflow: ({ close }) => (
                <div>
                  <input id="custom-overflow-input" type="text" defaultValue="abc" />
                  <button type="button" onClick={close}>关闭</button>
                </div>
              ),
            },
            { id: 'o2', label: 'O2', onSelect: () => {} },
          ]}
          primaryAction={<button type="button">停止</button>}
        >
          <textarea readOnly value="mixed" />
        </ComposerShell>,
      );
      const mixedShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(mixedShell.getAttribute('data-overflow-count'), '3');
      assert.equal(mixedShell.getAttribute('data-budget-exceeded'), 'true');
      assert.equal(mixedReports.length, 1);
      assert.deepEqual(mixedReports[0]?.overflowedIds, ['m3']);
      assert.equal(
        mixedReports[0]?.overflowedCount,
        1,
        'onBudgetOverflow.overflowedCount must match budget-demoted count, excluding explicit overflowActions',
      );

      // Custom renderOverflow exposes data-composer-action-id and does not hijack Home/End on <input>
      await dom.click(mixedShell.querySelector('[data-composer-overflow-trigger="true"]')!);
      assert.ok(
        globalThis.document.body.querySelector(
          '[data-composer-overflow-menu="true"] [data-composer-action-id="o1"]',
        ),
      );
      const customInput = globalThis.document.body.querySelector<HTMLInputElement>('#custom-overflow-input')!;
      customInput.focus();
      await dom.key(customInput, 'Home');
      assert.equal(
        globalThis.document.activeElement,
        customInput,
        'Home inside renderOverflow <input> must not jump focus away from text input',
      );
      await dom.key(globalThis.document, 'Escape');

      // 8. React.memo(Button) without explicit onClick prop still counts as 1 interactive target
      const MemoBtn = memo(Button);
      await dom.render(
        <ComposerShell
          key="memo-button-count"
          primaryAnchorsLeft={[
            <MemoBtn key="mb1" size="sm">MB1</MemoBtn>,
            <MemoBtn key="mb2" size="sm">MB2</MemoBtn>,
            <MemoBtn key="mb3" size="sm">MB3</MemoBtn>,
            <MemoBtn key="mb4" size="sm">MB4</MemoBtn>,
          ]}
          primaryAnchorsRight={<MemoBtn key="mb-stop" size="sm">停止</MemoBtn>}
        >
          <textarea readOnly value="memo-btn" />
        </ComposerShell>,
      );
      const memoShell = dom.container.querySelector('.ui-composer-shell')!;
      assert.equal(memoShell.getAttribute('data-total-action-count'), '5');
      assert.equal(memoShell.getAttribute('data-anchor-count'), '4');
      assert.equal(memoShell.getAttribute('data-overflow-count'), '2');
      assert.equal(memoShell.getAttribute('data-budget-exceeded'), 'true');
    } finally {
      await dom.cleanup();
    }
  });

  it('PillSelect, SegmentedTabs, ResizableSplit, Popover, CommandDialog, and KitchenSinkPreview support full keyboard interaction', async () => {
    const dom = await createDomCtx();
    try {
      let selectedPill = 'a';
      let activeTab: 'one' | 'two' | 'three' = 'one';
      let splitSize = 240;
      let popoverOpen = false;
      let cmdOpen = true;
      let activeCmd = 'c1';
      const executedCmds: string[] = [];

      const renderAll = async (): Promise<void> => {
        await dom.render(
          createElement(
            'div',
            null,
            createElement(PillSelect, {
              ariaLabel: '测试胶囊',
              value: selectedPill,
              options: [
                { value: 'a', label: '选项 A' },
                { value: 'b', label: '禁用 B', disabled: true },
                { value: 'c', label: '选项 C', meta: 'Fast' },
              ],
              onChange: (v) => {
                selectedPill = v;
              },
            }),
            createElement(SegmentedTabs<'one' | 'two' | 'three'>, {
              ariaLabel: '分段测试',
              value: activeTab,
              items: [
                { value: 'one', label: '一', count: 2 },
                { value: 'two', label: '二', count: 5 },
                { value: 'three', label: '三' },
              ],
              onChange: (v) => {
                activeTab = v;
              },
            }),
            createElement(ResizableSplit, {
              side: 'left',
              size: splitSize,
              minSize: 180,
              maxSize: 320,
              onResize: (n) => {
                splitSize = n;
              },
              onDoubleClickReset: () => {
                splitSize = 240;
              },
            }),
            <Popover
              open={popoverOpen}
              onOpenChange={(o) => {
                popoverOpen = o;
              }}
              trigger={
                <button
                  id="test-pop-btn"
                  type="button"
                  onClick={() => {
                    popoverOpen = !popoverOpen;
                  }}
                >
                  打开浮层
                </button>
              }
            >
              <div id="test-pop-body">浮层内容</div>
            </Popover>,
            createElement(CommandDialog, {
              open: cmdOpen,
              query: '',
              activeItemId: activeCmd,
              groups: [
                {
                  id: 'g1',
                  heading: '测试组',
                  items: [
                    { id: 'c1', label: '命令 1', shortcut: '⌘1' },
                    { id: 'c2', label: '禁用命令', disabled: true, disabledReason: '条件未满足' },
                  ],
                },
              ],
              onQueryChange: () => {},
              onActiveItemChange: (id) => {
                activeCmd = id;
              },
              onSelectItem: (id) => {
                executedCmds.push(id);
              },
              onClose: () => {
                cmdOpen = false;
              },
            }),
          ),
        );
      };

      await renderAll();

      // 1. CommandDialog eliminates .kbd closed box & respects disabled guard + Escape close
      assert.equal(dom.container.querySelector('.ui-command-dialog .kbd'), null);
      assert.ok(dom.container.querySelector('.ui-command-shortcut'));
      const cmdInput = dom.container.querySelector('#cmd-palette-input')!;
      await dom.key(cmdInput, 'ArrowDown');
      assert.equal(activeCmd, 'c2');
      await renderAll();
      await dom.key(dom.container.querySelector('#cmd-palette-input')!, 'Enter');
      assert.deepEqual(executedCmds, []);
      await dom.key(dom.container.querySelector('#cmd-palette-input')!, 'Escape');
      assert.equal(cmdOpen, false);
      await renderAll();

      // 2. PillSelect opens with keyboard, skips disabled option B, selects C, closes on Escape
      const pillTrigger = dom.container.querySelector('.ui-pill-select__trigger')!;
      await dom.key(pillTrigger, 'ArrowDown');
      assert.ok(globalThis.document.body.querySelector('.ui-pill-select__menu'));
      await dom.key(pillTrigger, 'ArrowDown');
      await dom.key(pillTrigger, 'Enter');
      assert.equal(selectedPill, 'c');
      await renderAll();

      // 3. SegmentedTabs ArrowRight / End / Home
      const firstTab = dom.container.querySelector('.ui-segmented__tab')!;
      await dom.key(firstTab, 'ArrowRight');
      assert.equal(activeTab, 'two');
      await renderAll();

      // 4. ResizableSplit keyboard clamping & reset
      assert.equal(clampSplitSize(999, 180, 320), 320);
      assert.equal(clampSplitSize(50, 180, 320), 180);
      const sep = dom.container.querySelector('[role="separator"]')!;
      await dom.key(sep, 'ArrowRight', { shiftKey: true });
      assert.equal(splitSize, 288);
      await renderAll();
      await dom.key(dom.container.querySelector('[role="separator"]')!, 'Enter');
      assert.equal(splitSize, 240);

      // 5. Popover opens and closes via Escape
      popoverOpen = true;
      await renderAll();
      assert.ok(globalThis.document.body.querySelector('#test-pop-body'));
      await dom.key(globalThis.document, 'Escape');
      assert.equal(popoverOpen, false);

      // 6. Full KitchenSinkPreview mounts, switches theme cleanly, and exposes working 5-action overflow demo
      await dom.render(createElement(KitchenSinkPreview));
      assert.ok(dom.container.querySelector('[data-testid="kitchen-sink-preview"]'));
      assert.equal(
        dom.container.querySelectorAll('[data-testid="ks-presence-null-guard"] .mark').length,
        0,
      );
      const ksNormal = dom.container.querySelector('[data-testid="ks-composer-normal"]');
      const ksOverflow = dom.container.querySelector('[data-testid="ks-composer-overflow"]');
      assert.equal(ksNormal?.getAttribute('data-anchor-count'), '4');
      assert.equal(ksNormal?.getAttribute('data-overflow-count'), '0');
      assert.equal(ksOverflow?.getAttribute('data-anchor-count'), '4');
      assert.equal(ksOverflow?.getAttribute('data-overflow-count'), '2');
      const ksMore = ksOverflow?.querySelector<HTMLButtonElement>('[data-composer-overflow-trigger="true"]');
      assert.ok(ksMore);
      await dom.click(ksMore);
      const ksA4 = globalThis.document.body.querySelector<HTMLButtonElement>(
        '[data-composer-overflow-menu="true"] [data-composer-action-id="a4"]',
      );
      assert.ok(ksA4);
      await dom.click(ksA4);
      assert.match(
        dom.container.querySelector('[data-testid="ks-overflow-readout"]')?.textContent ?? '',
        /A4:1/,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('guards IME composition keys, all-disabled PillSelect/SegmentedTabs, right-side ResizableSplit, and Popover Tab bridging', async () => {
    const dom = await createDomCtx();
    try {
      let cmdOpen = true;
      let activeCmd = 'c1';
      const executed: string[] = [];
      let popOpen = true;
      let tabVal: 't1' | 't2' | 't3' = 't1';
      let rightSize = 300;
      let pillVal = 'x';

      const renderEdge = async (): Promise<void> => {
        await dom.render(
          <div>
            <CommandDialog
              open={cmdOpen}
              query="shenpi"
              activeItemId={activeCmd}
              groups={[
                {
                  id: 'g',
                  heading: '组',
                  items: [
                    { id: 'c1', label: '动作一' },
                    { id: 'c2', label: '动作二' },
                  ],
                },
              ]}
              onQueryChange={() => {}}
              onActiveItemChange={(id) => {
                activeCmd = id;
              }}
              onSelectItem={(id) => {
                executed.push(id);
              }}
              onClose={() => {
                cmdOpen = false;
              }}
            />
            <PillSelect
              ariaLabel="全禁用胶囊"
              value={pillVal}
              maxLabelWidth={Number.NaN}
              options={[
                { value: 'x', label: '离线 X', disabled: true },
                { value: 'y', label: '离线 Y', disabled: true },
              ]}
              onChange={(v) => {
                pillVal = v;
              }}
            />
            <SegmentedTabs<'t1' | 't2' | 't3'>
              ariaLabel="含禁用分段"
              value={tabVal}
              items={[
                { value: 't1', label: '一', count: Number.NaN },
                { value: 't2', label: '二(禁用)', disabled: true },
                { value: 't3', label: '三', count: 4 },
              ]}
              onChange={(v) => {
                tabVal = v;
              }}
            />
            <ResizableSplit
              side="right"
              size={rightSize}
              minSize={220}
              maxSize={420}
              onResize={(next) => {
                rightSize = next;
              }}
            />
            <Popover
              open={popOpen}
              width={Number.NaN}
              onOpenChange={(next) => {
                popOpen = next;
              }}
              trigger={
                <button id="edge-pop-trigger" type="button">
                  触发器
                </button>
              }
            >
              <div>
                <button id="edge-pop-first" type="button">
                  取消
                </button>
                <button id="edge-pop-last" type="button">
                  确认
                </button>
              </div>
            </Popover>
          </div>,
        );
      };

      await renderEdge();

      // IME composition Enter/Escape/ArrowDown must NOT hijack CommandDialog
      const cmdInput = dom.container.querySelector('#cmd-palette-input')!;
      await dom.key(cmdInput, 'ArrowDown', { isComposing: true });
      assert.equal(activeCmd, 'c1');
      await dom.key(cmdInput, 'Enter', { isComposing: true });
      assert.deepEqual(executed, []);
      await dom.key(cmdInput, 'Escape', { isComposing: true });
      assert.equal(cmdOpen, true);

      // Backdrop click light-dismisses CommandDialog
      const backdrop = dom.container.querySelector('.ui-command-backdrop')!;
      await dom.click(backdrop);
      assert.equal(cmdOpen, false);
      await renderEdge();

      // All-disabled PillSelect handles ArrowUp/ArrowDown without negative-modulo error or mutation
      const pillBtn = dom.container.querySelector('.ui-pill-select__trigger')!;
      assert.equal(pillBtn.getAttribute('role'), 'combobox');
      await dom.key(pillBtn, 'ArrowUp');
      await dom.key(pillBtn, 'ArrowUp');
      await dom.key(pillBtn, 'Enter');
      assert.equal(pillVal, 'x');
      await dom.key(pillBtn, 'Escape');
      await renderEdge();

      // SegmentedTabs skips disabled tab t2 -> selects t3, and omits NaN count
      assert.equal(
        dom.container.querySelector('.ui-segmented')?.textContent?.includes('NaN'),
        false,
      );
      const firstSeg = dom.container.querySelector('.ui-segmented__tab')!;
      await dom.key(firstSeg, 'ArrowRight');
      assert.equal(tabVal, 't3');

      // Right-side ResizableSplit increases width when ArrowLeft moves splitter left
      const rightSep = dom.container.querySelector('[role="separator"]')!;
      await dom.key(rightSep, 'ArrowLeft');
      assert.equal(rightSize, 316);

      // Portaled Popover Tab bridging: Trigger -> Tab -> First -> Shift+Tab -> Trigger -> Tab -> First; Last -> Tab closes
      const popTrigger = dom.container.querySelector<HTMLButtonElement>('#edge-pop-trigger')!;
      const popFirst = globalThis.document.body.querySelector<HTMLButtonElement>('#edge-pop-first')!;
      const popLast = globalThis.document.body.querySelector<HTMLButtonElement>('#edge-pop-last')!;
      popTrigger.focus();
      await dom.key(popTrigger, 'Tab');
      assert.equal(globalThis.document.activeElement, popFirst);
      await dom.key(popFirst, 'Tab', { shiftKey: true });
      assert.equal(globalThis.document.activeElement, popTrigger);
      popLast.focus();
      await dom.key(popLast, 'Tab');
      assert.equal(popOpen, false);
      assert.equal(globalThis.document.activeElement, popTrigger);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('REVIEW A-01 / A-02 Overlay Focus & Layering Regressions (Host vs Shared Primitives)', () => {
  const describeEl = (el: Element | null): string => {
    if (el === null) {
      return 'null';
    }
    const id = el.id ? `#${el.id}` : '';
    const aria = el.getAttribute('aria-label') ? `[aria-label="${el.getAttribute('aria-label')}"]` : '';
    return `${el.tagName}${id}${aria}`;
  };

  it('[A-01 Host] KitchenSinkPreview: Popover -> Ctrl+K -> Esc #1 -> Enter -> Esc #2 keeps keyboard on active layer with 0 misfired commands', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(KitchenSinkPreview));
      const popBtn = globalThis.document.getElementById('ks-open-popover') as HTMLButtonElement;
      assert.ok(popBtn !== null);

      popBtn.focus();
      await dom.click(popBtn);
      assert.equal(
        globalThis.document.querySelector('[data-floating-overlay="true"]') !== null,
        true,
        'Popover must open before Ctrl+K',
      );
      assert.equal(globalThis.document.getElementById('cmd-palette-input') === null, true);

      // Ctrl+K opens CommandDialog on top
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'k', {
        ctrlKey: true,
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
      assert.ok(cmdInput !== null, 'Ctrl+K must open CommandDialog');
      assert.equal(
        describeEl(globalThis.document.activeElement),
        describeEl(cmdInput),
        'Focus must move into CommandDialog input on Ctrl+K',
      );

      // First Escape must dismiss the topmost CommandDialog (never leave CommandDialog open with focus outside)
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Escape');
      const cmdStillOpen = globalThis.document.getElementById('cmd-palette-input') !== null;
      const afterEsc1Focus = globalThis.document.activeElement as HTMLElement | null;
      assert.equal(
        cmdStillOpen,
        false,
        `First Escape must close the last-opened CommandDialog (activeElement=${describeEl(afterEsc1Focus)})`,
      );

      const popoverStillOpen =
        globalThis.document.querySelector('[data-floating-overlay="true"]') !== null;
      assert.equal(
        popoverStillOpen,
        true,
        'When coexisting, older Popover must remain open after first Escape closes CommandDialog',
      );
      assert.equal(
        describeEl(afterEsc1Focus),
        describeEl(popBtn),
        `Focus after first Escape must return to #ks-open-popover, got ${describeEl(afterEsc1Focus)}`,
      );

      // Pressing Enter after first Escape must NEVER execute cmd:approve-plan from a closed/off-focus palette
      await dom.key(afterEsc1Focus!, 'Enter');
      const subtitle = dom.container.querySelector('.ks-header__subtitle')?.textContent ?? '';
      assert.equal(
        subtitle.includes('cmd:approve-plan'),
        false,
        'Enter outside CommandDialog must NOT execute cmd:approve-plan',
      );

      // Second Escape closes Popover and restores focus to #ks-open-popover
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Escape');
      assert.equal(
        globalThis.document.querySelector('[data-floating-overlay="true"]') === null,
        true,
        'Second Escape must close the underlying Popover',
      );
      assert.equal(
        describeEl(globalThis.document.activeElement),
        describeEl(popBtn),
        'Second Escape must restore focus to #ks-open-popover',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-01 Host Internal Overlay] KitchenSinkPreview: ComposerShell overflow menu (更多) -> Ctrl+K -> Esc #1 -> Enter -> Esc #2 closes layers in open order with 0 misfires', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(KitchenSinkPreview));
      const moreBtn = dom.container.querySelector<HTMLButtonElement>(
        '[data-testid="ks-composer-overflow"] [data-composer-overflow-trigger="true"]',
      );
      assert.ok(moreBtn !== null);

      moreBtn.focus();
      await dom.click(moreBtn);
      assert.equal(
        globalThis.document.querySelector('[data-composer-overflow-menu="true"]') !== null,
        true,
        'ComposerShell overflow menu must open',
      );

      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'k', {
        ctrlKey: true,
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
      assert.ok(cmdInput !== null, 'Ctrl+K must open CommandDialog over ComposerShell overflow menu');
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(cmdInput));

      // First Escape must close CommandDialog first, keeping ComposerShell internal overflow menu open
      await dom.key(cmdInput, 'Escape');
      assert.equal(
        globalThis.document.getElementById('cmd-palette-input') !== null,
        false,
        `First Escape must close CommandDialog even when ComposerShell internal Popover is open (activeElement=${describeEl(globalThis.document.activeElement)})`,
      );
      assert.equal(
        globalThis.document.querySelector('[data-composer-overflow-menu="true"]') !== null,
        true,
        'ComposerShell overflow menu must remain open after first Escape closes CommandDialog',
      );
      assert.equal(
        describeEl(globalThis.document.activeElement),
        describeEl(moreBtn),
        'Focus after first Escape must return to the valid upper-layer overflow trigger',
      );

      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Enter');
      const subtitle = dom.container.querySelector('.ks-header__subtitle')?.textContent ?? '';
      assert.equal(
        subtitle.includes('cmd:approve-plan'),
        false,
        'Enter after Esc #1 must NOT misfire CommandDialog cmd:approve-plan',
      );

      // Second Escape closes ComposerShell overflow menu and restores trigger focus
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Escape');
      assert.equal(
        globalThis.document.querySelector('[data-composer-overflow-menu="true"]') === null,
        true,
        'Second Escape must close ComposerShell overflow menu',
      );
      assert.equal(
        describeEl(globalThis.document.activeElement),
        describeEl(moreBtn),
        'Second Escape must restore focus to ComposerShell overflow trigger',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-01 Shared Primitives — Popover + CommandDialog] Standalone Popover + CommandDialog enforce open-order Escape and block off-panel Enter', async () => {
    const dom = await createDomCtx();
    try {
      const wrongCommandCalls: string[] = [];
      let openCmdProgrammatic: (() => void) | null = null;

      function SharedPopoverA01Harness(): ReturnType<typeof createElement> {
        const [popOpen, setPopOpen] = useState(false);
        const [cmdOpen, setCmdOpen] = useState(false);
        openCmdProgrammatic = () => setCmdOpen(true);

        return (
          <div>
            <Popover
              open={popOpen}
              onOpenChange={setPopOpen}
              trigger={
                <button
                  id="shared-pop-trigger"
                  type="button"
                  onClick={() => setPopOpen((v) => !v)}
                >
                  打开 Popover
                </button>
              }
            >
              <div>
                <button id="shared-pop-inner" type="button">
                  浮层动作
                </button>
              </div>
            </Popover>
            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="shared:approve"
              groups={[
                {
                  id: 'g',
                  heading: '危险动作',
                  items: [{ id: 'shared:approve', label: '批准计划' }],
                },
              ]}
              onQueryChange={() => {}}
              onActiveItemChange={() => {}}
              onSelectItem={(id) => {
                wrongCommandCalls.push(id);
              }}
              onClose={() => setCmdOpen(false)}
            />
          </div>
        );
      }

      await dom.render(createElement(SharedPopoverA01Harness));

      const popTrigger = globalThis.document.getElementById('shared-pop-trigger') as HTMLButtonElement;
      popTrigger.focus();
      await dom.click(popTrigger);
      assert.equal(globalThis.document.getElementById('shared-pop-inner') !== null, true);

      // Open CommandDialog programmatically (matching Ctrl+K without firing an outside mousedown)
      await act(async () => {
        openCmdProgrammatic?.();
        await flushMicrotasks();
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
      assert.ok(cmdInput !== null);
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(cmdInput));

      // Esc #1 closes CommandDialog first, leaving Popover open
      await dom.key(cmdInput, 'Escape');
      assert.equal(
        globalThis.document.getElementById('cmd-palette-input') !== null,
        false,
        `Shared CommandDialog must close on first Escape when opened after Popover (activeElement=${describeEl(globalThis.document.activeElement)})`,
      );
      assert.equal(
        globalThis.document.getElementById('shared-pop-inner') !== null,
        true,
        'Older Popover must stay open after first Escape closes CommandDialog',
      );
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(popTrigger));

      // Enter outside CommandDialog must never trigger onSelectItem
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Enter');
      assert.equal(wrongCommandCalls.length, 0, 'Wrong command callback count must be 0');

      // Esc #2 closes Popover and restores focus to popTrigger
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Escape');
      assert.equal(globalThis.document.getElementById('shared-pop-inner') === null, true);
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(popTrigger));
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-01 Shared Primitives — PillSelect + CommandDialog] Standalone PillSelect + CommandDialog enforce open-order Escape and block off-panel Enter', async () => {
    const dom = await createDomCtx();
    try {
      const wrongCommandCalls: string[] = [];
      let openCmdProgrammatic: (() => void) | null = null;

      function SharedPillA01Harness(): ReturnType<typeof createElement> {
        const [cmdOpen, setCmdOpen] = useState(false);
        const [pillVal, setPillVal] = useState('opt-a');
        openCmdProgrammatic = () => setCmdOpen(true);

        return (
          <div>
            <PillSelect
              ariaLabel="共享选择器"
              value={pillVal}
              options={[
                { value: 'opt-a', label: '选项 A' },
                { value: 'opt-b', label: '选项 B' },
              ]}
              onChange={setPillVal}
            />
            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="shared:approve"
              groups={[
                {
                  id: 'g',
                  heading: '危险动作',
                  items: [{ id: 'shared:approve', label: '批准计划' }],
                },
              ]}
              onQueryChange={() => {}}
              onActiveItemChange={() => {}}
              onSelectItem={(id) => {
                wrongCommandCalls.push(id);
              }}
              onClose={() => setCmdOpen(false)}
            />
          </div>
        );
      }

      await dom.render(createElement(SharedPillA01Harness));

      const pillTrigger = dom.container.querySelector<HTMLButtonElement>('.ui-pill-select__trigger')!;
      pillTrigger.focus();
      await dom.key(pillTrigger, 'ArrowDown');
      assert.equal(globalThis.document.body.querySelector('.ui-pill-select__menu') !== null, true);

      await act(async () => {
        openCmdProgrammatic?.();
        await flushMicrotasks();
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
      assert.ok(cmdInput !== null);
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(cmdInput));

      // Esc #1 closes CommandDialog first, leaving PillSelect open
      await dom.key(cmdInput, 'Escape');
      assert.equal(
        globalThis.document.getElementById('cmd-palette-input') !== null,
        false,
        `Shared CommandDialog must close on first Escape when opened after PillSelect (activeElement=${describeEl(globalThis.document.activeElement)})`,
      );
      assert.equal(
        globalThis.document.body.querySelector('.ui-pill-select__menu') !== null,
        true,
        'Older PillSelect must remain open after first Escape closes CommandDialog',
      );
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(pillTrigger));
      assert.equal(wrongCommandCalls.length, 0);

      // Esc #2 closes PillSelect and restores focus to pillTrigger
      await dom.key(globalThis.document.activeElement ?? globalThis.document.body, 'Escape');
      assert.equal(globalThis.document.body.querySelector('.ui-pill-select__menu') === null, true);
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(pillTrigger));
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-01 Shared Primitives — Pointer Down Inside CommandDialog] Clicking inside newer CommandDialog must not silently dismiss underlying Popover', async () => {
    const dom = await createDomCtx();
    try {
      let openCmdProgrammatic: (() => void) | null = null;

      function PointerStackHarness(): ReturnType<typeof createElement> {
        const [popOpen, setPopOpen] = useState(false);
        const [cmdOpen, setCmdOpen] = useState(false);
        openCmdProgrammatic = () => setCmdOpen(true);

        return (
          <div>
            <Popover
              open={popOpen}
              onOpenChange={setPopOpen}
              trigger={
                <button id="ptr-pop-trigger" type="button" onClick={() => setPopOpen((v) => !v)}>
                  浮层
                </button>
              }
            >
              <button id="ptr-pop-inner" type="button">
                浮层内按钮
              </button>
            </Popover>
            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="c1"
              groups={[{ id: 'g', heading: '动作', items: [{ id: 'c1', label: '动作一' }] }]}
              onQueryChange={() => {}}
              onActiveItemChange={() => {}}
              onSelectItem={() => {}}
              onClose={() => setCmdOpen(false)}
            />
          </div>
        );
      }

      await dom.render(createElement(PointerStackHarness));
      const popTrigger = globalThis.document.getElementById('ptr-pop-trigger') as HTMLButtonElement;
      popTrigger.focus();
      await dom.click(popTrigger);
      assert.ok(globalThis.document.getElementById('ptr-pop-inner') !== null);

      await act(async () => {
        openCmdProgrammatic?.();
        await flushMicrotasks();
      });
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
      assert.ok(cmdInput !== null);

      // Mousedown inside the topmost CommandDialog must NOT dismiss the older Popover underneath
      await act(async () => {
        cmdInput.dispatchEvent(new globalThis.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
      assert.equal(
        globalThis.document.getElementById('ptr-pop-inner') !== null,
        true,
        'Mousedown inside newer top-layer CommandDialog must NOT dismiss underlying Popover',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-02 Host] KitchenSinkPreview: Drawer & Modal -> non-first control -> IME guard -> Ctrl+K -> visual z-index & Tab/Shift+Tab -> parent re-render -> Esc #1 -> Esc #2', async () => {
    // Visual stacking token & rule consistency: --z-command > --z-floating > --z-drawer > --z-modal
    const tokensCss = readFileSync(join(clientDir, 'styles/tokens.css'), 'utf8');
    const primitivesCss = readFileSync(join(clientDir, 'styles/primitives.css'), 'utf8');
    const readZ = (name: string): number => {
      const m = new RegExp(`${name}:\\s*(\\d+)\\s*;`).exec(tokensCss);
      assert.ok(m?.[1], `Missing ${name} in tokens.css`);
      return Number(m[1]);
    };
    const zModal = readZ('--z-modal');
    const zDrawer = readZ('--z-drawer');
    const zFloating = readZ('--z-floating');
    const zCommand = readZ('--z-command');
    assert.ok(
      zCommand > zFloating && zFloating > zDrawer && zDrawer > zModal,
      `Expected --z-command (${zCommand}) > --z-floating (${zFloating}) > --z-drawer (${zDrawer}) > --z-modal (${zModal})`,
    );
    assert.match(
      primitivesCss,
      /\.ui-command-backdrop,\s*\.palette-overlay\s*\{[^}]*z-index:\s*var\(--z-command\);/s,
      'CommandDialog backdrop must use var(--z-command) so visual order matches top-layer keyboard order',
    );

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(KitchenSinkPreview));

      // IME composition Ctrl+K must not toggle CommandDialog
      await dom.key(globalThis.document.body, 'k', { ctrlKey: true, isComposing: true });
      assert.equal(
        globalThis.document.getElementById('cmd-palette-input') === null,
        true,
        'Ctrl+K during IME composition must not open CommandDialog',
      );

      for (const kind of ['drawer', 'modal'] as const) {
        const trigger = globalThis.document.getElementById(`ks-open-${kind}`) as HTMLButtonElement;
        assert.ok(trigger !== null);
        trigger.focus();
        await dom.click(trigger);

        const dialogSelector = kind === 'drawer' ? '.drawer-slide' : '.modal-dialog';
        const dialogEl = globalThis.document.querySelector<HTMLElement>(dialogSelector);
        assert.ok(dialogEl !== null, `${kind} must mount`);

        const innerButtons = Array.from(dialogEl.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
        assert.ok(
          innerButtons.length > 1,
          `${kind} in KitchenSinkPreview must have > 1 focusable button to test non-first control focus`,
        );
        const nonFirstControl = innerButtons[innerButtons.length - 1]!;
        nonFirstControl.focus();
        assert.equal(describeEl(globalThis.document.activeElement), describeEl(nonFirstControl));

        // Open CommandDialog via Ctrl+K from inside Drawer/Modal
        await dom.key(nonFirstControl, 'k', { ctrlKey: true });
        const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
        assert.ok(cmdInput !== null, `Ctrl+K inside ${kind} must open CommandDialog`);
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `Focus must land in CommandDialog input (not stolen back by ${kind})`,
        );

        // Tab & Shift+Tab must stay trapped inside CommandDialog without penetrating to Drawer/Modal
        await dom.key(cmdInput, 'Tab');
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `Tab inside CommandDialog over ${kind} must not penetrate`,
        );
        await dom.key(cmdInput, 'Tab', { shiftKey: true });
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `Shift+Tab inside CommandDialog over ${kind} must not penetrate`,
        );

        // ArrowDown triggers a real parent re-render (setActiveCommandId) while both layers are open
        await dom.key(cmdInput, 'ArrowDown');
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `Parent re-render while CommandDialog is over ${kind} must not steal focus`,
        );

        // First Escape closes CommandDialog and returns focus to original inner control
        await dom.key(cmdInput, 'Escape');
        assert.equal(globalThis.document.getElementById('cmd-palette-input') === null, true);
        assert.equal(globalThis.document.querySelector(dialogSelector) !== null, true, `${kind} must remain open after Esc #1`);
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(nonFirstControl),
          `Esc #1 must return focus to original inner control in ${kind}`,
        );

        // Second Escape closes Drawer/Modal and returns focus to external trigger (NOT BODY)
        await dom.key(nonFirstControl, 'Escape');
        assert.equal(globalThis.document.querySelector(dialogSelector) === null, true);
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(trigger),
          `Esc #2 must restore focus to #ks-open-${kind} instead of BODY`,
        );
      }
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-02 Shared Primitives] Drawer & Modal with inline onClose survive parent re-render and stacked CommandDialog (DOM-earlier) with full Tab trap and dual-Esc focus return', async () => {
    const dom = await createDomCtx();
    try {
      for (const kind of ['drawer', 'modal'] as const) {
        let triggerRerender: (() => void) | null = null;
        let openCmdExternal: (() => void) | null = null;

        function SharedA02Harness(): ReturnType<typeof createElement> {
          const [dialogOpen, setDialogOpen] = useState(false);
          const [cmdOpen, setCmdOpen] = useState(false);
          const [tick, setTick] = useState(0);
          triggerRerender = () => setTick((t) => t + 1);
          openCmdExternal = () => setCmdOpen(true);

          return (
            <div data-tick={tick}>
              <button
                id={`shared-trigger-${kind}`}
                type="button"
                onClick={() => setDialogOpen(true)}
              >
                打开 {kind}
              </button>

              {/* Intentionally mounted BEFORE Drawer/Modal to test DOM order vs open/keyboard order */}
              <CommandDialog
                open={cmdOpen}
                query=""
                activeItemId="c1"
                groups={[{ id: 'g', heading: '动作', items: [{ id: 'c1', label: '动作一' }] }]}
                onQueryChange={() => {}}
                onActiveItemChange={() => {}}
                onSelectItem={() => setCmdOpen(false)}
                onClose={() => setCmdOpen(false)}
              />

              {kind === 'drawer' ? (
                <Drawer
                  open={dialogOpen}
                  onClose={() => setDialogOpen(false)}
                  title="共享抽屉"
                >
                  <button id="shared-inner-first" type="button">
                    抽屉按钮一
                  </button>
                  <button id="shared-inner-second" type="button">
                    抽屉按钮二
                  </button>
                </Drawer>
              ) : (
                <Modal
                  open={dialogOpen}
                  onClose={() => setDialogOpen(false)}
                  title="共享弹窗"
                >
                  <button id="shared-inner-first" type="button">
                    弹窗按钮一
                  </button>
                  <button id="shared-inner-second" type="button">
                    弹窗按钮二
                  </button>
                </Modal>
              )}
            </div>
          );
        }

        await dom.render(createElement(SharedA02Harness));
        const trigger = globalThis.document.getElementById(`shared-trigger-${kind}`) as HTMLButtonElement;
        trigger.focus();
        await dom.click(trigger);

        const secondInner = globalThis.document.getElementById('shared-inner-second') as HTMLButtonElement;
        assert.ok(secondInner !== null);
        secondInner.focus();
        assert.equal(describeEl(globalThis.document.activeElement), describeEl(secondInner));

        // Parent re-render with inline onClose MUST NOT reset focus to close button or corrupt previouslyFocused
        await act(async () => {
          triggerRerender?.();
          await flushMicrotasks();
        });
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(secondInner),
          `${kind} inline onClose re-render must NOT yank focus away from non-first inner control`,
        );

        // Open CommandDialog on top of Drawer/Modal
        await act(async () => {
          openCmdExternal?.();
          await flushMicrotasks();
        });
        const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
        assert.ok(cmdInput !== null);
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `CommandDialog opened over ${kind} must retain focus in #cmd-palette-input`,
        );

        // Tab & Shift+Tab must NOT penetrate to underlying Drawer/Modal even when CommandDialog is earlier in DOM
        await dom.key(cmdInput, 'Tab');
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `Tab in CommandDialog must not penetrate into DOM-later ${kind}`,
        );
        await dom.key(cmdInput, 'Tab', { shiftKey: true });
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(cmdInput),
          `Shift+Tab in CommandDialog must not penetrate into DOM-later ${kind}`,
        );

        // Another parent re-render while both are open
        await act(async () => {
          triggerRerender?.();
          await flushMicrotasks();
        });
        assert.equal(describeEl(globalThis.document.activeElement), describeEl(cmdInput));

        // Esc #1 closes CommandDialog and returns focus to non-first inner control
        await dom.key(cmdInput, 'Escape');
        assert.equal(globalThis.document.getElementById('cmd-palette-input') === null, true);
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(secondInner),
          `Esc #1 must restore focus to non-first inner control in ${kind}`,
        );

        // Esc #2 closes Drawer/Modal and returns focus to original external trigger
        await dom.key(secondInner, 'Escape');
        assert.equal(globalThis.document.getElementById('shared-inner-second') === null, true);
        assert.equal(
          describeEl(globalThis.document.activeElement),
          describeEl(trigger),
          `Esc #2 must restore focus to original trigger for ${kind} (not BODY)`,
        );
      }
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-02 Shared Primitives — Stable Callbacks] Even with useCallback onClose, DOM-earlier CommandDialog leaks Tab/Shift+Tab to Drawer', async () => {
    const dom = await createDomCtx();
    try {
      function StableCallbackHarness(): ReturnType<typeof createElement> {
        const [drawerOpen, setDrawerOpen] = useState(false);
        const [cmdOpen, setCmdOpen] = useState(false);
        const closeDrawer = useCallback(() => setDrawerOpen(false), []);
        const closeCmd = useCallback(() => setCmdOpen(false), []);
        const selectCmd = useCallback(() => setCmdOpen(false), []);

        return (
          <div>
            <button id="stable-open-drawer" type="button" onClick={() => setDrawerOpen(true)}>
              打开抽屉
            </button>
            <button id="stable-open-cmd" type="button" onClick={() => setCmdOpen(true)}>
              打开命令
            </button>

            <CommandDialog
              open={cmdOpen}
              query=""
              activeItemId="c-approve"
              groups={[{ id: 'g', heading: '动作', items: [{ id: 'c-approve', label: '批准' }] }]}
              onQueryChange={() => {}}
              onActiveItemChange={() => {}}
              onSelectItem={selectCmd}
              onClose={closeCmd}
            />

            <Drawer open={drawerOpen} onClose={closeDrawer} title="稳定回调抽屉">
              <button id="stable-drawer-inner" type="button">
                抽屉内部按钮
              </button>
            </Drawer>
          </div>
        );
      }

      await dom.render(createElement(StableCallbackHarness));

      const openDrawer = globalThis.document.getElementById('stable-open-drawer') as HTMLButtonElement;
      const openCmd = globalThis.document.getElementById('stable-open-cmd') as HTMLButtonElement;

      openDrawer.focus();
      await dom.click(openDrawer);
      const drawerInner = globalThis.document.getElementById('stable-drawer-inner') as HTMLButtonElement;
      drawerInner.focus();

      await dom.click(openCmd);
      const cmdInput = globalThis.document.getElementById('cmd-palette-input') as HTMLInputElement | null;
      assert.ok(cmdInput !== null);
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(cmdInput));

      // Even with stable useCallback onClose, Tab in DOM-earlier CommandDialog penetrates into DOM-later Drawer
      await dom.key(cmdInput, 'Tab');
      assert.equal(
        describeEl(globalThis.document.activeElement),
        describeEl(cmdInput),
        'Tab in CommandDialog must not penetrate to DOM-later Drawer even when onClose is memoized',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-01 Shared Primitives — Off-Panel Keyboard Guard] CommandDialog must never handle Enter or nav keys when activeElement is outside the dialog', async () => {
    const dom = await createDomCtx();
    try {
      const misfiredCommands: string[] = [];
      const misfiredNav: string[] = [];

      await dom.render(
        <div>
          <button id="outside-action-btn" type="button">
            面板外按钮
          </button>
          <CommandDialog
            open
            query=""
            activeItemId="c-approve"
            groups={[
              {
                id: 'g',
                heading: '动作',
                items: [
                  { id: 'c-approve', label: '批准' },
                  { id: 'c-next', label: '下一个' },
                ],
              },
            ]}
            onQueryChange={() => {}}
            onActiveItemChange={(id) => {
              misfiredNav.push(id);
            }}
            onSelectItem={(id) => {
              misfiredCommands.push(id);
            }}
            onClose={() => {}}
          />
        </div>,
      );

      const outsideBtn = globalThis.document.getElementById('outside-action-btn') as HTMLButtonElement;
      outsideBtn.focus();
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(outsideBtn));

      await dom.key(outsideBtn, 'ArrowDown');
      await dom.key(outsideBtn, 'Enter');
      assert.deepEqual(
        { misfiredNav, misfiredCommands },
        { misfiredNav: [], misfiredCommands: [] },
        'ArrowDown and Enter while activeElement is outside CommandDialog must NOT mutate activeItemId or execute onSelectItem',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('[A-02 Shared Primitives — Inner Popover Inside Drawer] Newer Popover inside Drawer closes first on Esc #1 before Drawer closes on Esc #2', async () => {
    const dom = await createDomCtx();
    try {
      function InnerPopoverDrawerHarness(): ReturnType<typeof createElement> {
        const [drawerOpen, setDrawerOpen] = useState(false);
        const [innerPopOpen, setInnerPopOpen] = useState(false);
        const closeDrawer = useCallback(() => setDrawerOpen(false), []);

        return (
          <div>
            <button id="outer-drawer-btn" type="button" onClick={() => setDrawerOpen(true)}>
              打开外层抽屉
            </button>
            <Drawer open={drawerOpen} onClose={closeDrawer} title="含浮层抽屉">
              <Popover
                open={innerPopOpen}
                onOpenChange={setInnerPopOpen}
                trigger={
                  <button
                    id="drawer-inner-pop-trigger"
                    type="button"
                    onClick={() => setInnerPopOpen((v) => !v)}
                  >
                    打开内部浮层
                  </button>
                }
              >
                <button id="drawer-inner-pop-action" type="button">
                  内部浮层动作
                </button>
              </Popover>
            </Drawer>
          </div>
        );
      }

      await dom.render(createElement(InnerPopoverDrawerHarness));
      const outerBtn = globalThis.document.getElementById('outer-drawer-btn') as HTMLButtonElement;
      outerBtn.focus();
      await dom.click(outerBtn);

      const innerPopTrigger = globalThis.document.getElementById('drawer-inner-pop-trigger') as HTMLButtonElement;
      assert.ok(innerPopTrigger !== null);
      innerPopTrigger.focus();
      await dom.click(innerPopTrigger);
      assert.ok(globalThis.document.getElementById('drawer-inner-pop-action') !== null);

      // Esc #1 closes ONLY the newer inner Popover, keeping Drawer open
      await dom.key(innerPopTrigger, 'Escape');
      assert.equal(globalThis.document.getElementById('drawer-inner-pop-action') === null, true);
      assert.ok(globalThis.document.querySelector('.drawer-slide') !== null, 'Drawer must stay open after inner Popover closes');
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(innerPopTrigger));

      // Esc #2 closes Drawer and restores focus to outerBtn
      await dom.key(innerPopTrigger, 'Escape');
      assert.equal(globalThis.document.querySelector('.drawer-slide') === null, true);
      assert.equal(describeEl(globalThis.document.activeElement), describeEl(outerBtn));
    } finally {
      await dom.cleanup();
    }
  });
});
