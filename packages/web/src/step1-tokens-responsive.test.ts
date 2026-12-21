import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';

const stylesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'client',
  'styles',
);

function loadBundledWorkbenchCss(): string {
  const workbenchRaw = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8');
  return workbenchRaw.replace(
    /^@import\s+['"]\.\/([^'"]+)['"]\s*;\s*$/gm,
    (_match, rel: string) => readFileSync(path.join(stylesDir, rel), 'utf8'),
  );
}

function loadFullClientCssCascade(): string {
  const ordered = [
    loadBundledWorkbenchCss(),
    ...[
      'primitives.css',
      'presence-shell.css',
      'presence-inbox-layout.css',
      'presence-inbox-detail.css',
      'presence-output.css',
      'presence-surfaces.css',
      'fix-navigation.css',
      'fix-thread.css',
      'fix-composer.css',
      'fix-evidence.css',
      'fix-overlays.css',
    ].map((file) => readFileSync(path.join(stylesDir, file), 'utf8')),
  ];
  return ordered.join('\n');
}

interface RootRule {
  readonly selectorList: readonly string[];
  readonly maxWidth: number | null;
  readonly declarations: Record<string, string>;
  readonly order: number;
}

/**
 * Minimal CSS parser for :root rules (top-level and @media (max-width: Npx))
 * using W3C Selectors Level 4 specificity (max across matching comma-separated selectors).
 * Needed in addition to happy-dom because happy-dom under-computes specificity for
 * `:root, :root[data-theme='dark']` when the first selector matches.
 */
function parseRootRules(rawCss: string): RootRule[] {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: RootRule[] = [];
  let order = 0;

  function parseDecls(body: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      out[m[1]!] = m[2]!.trim();
    }
    return out;
  }

  function scanBlock(src: string, maxWidth: number | null): void {
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i]!)) i += 1;
      if (i >= src.length) break;

      const open = src.indexOf('{', i);
      if (open === -1) break;
      const header = src.slice(i, open).trim();

      let depth = 1;
      let j = open + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') depth -= 1;
        j += 1;
      }
      const body = src.slice(open + 1, j - 1);
      i = j;

      if (header.startsWith('@media')) {
        const mw = /max-width:\s*(\d+)px/i.exec(header);
        if (mw) {
          scanBlock(body, Number(mw[1]));
        }
        // Skip prefers-color-scheme / prefers-reduced-motion media blocks for layout dimensions
        continue;
      }
      if (header.startsWith('@')) continue;

      const selectors = header
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (selectors.some((s) => s.startsWith(':root'))) {
        const declarations = parseDecls(body);
        if (Object.keys(declarations).length > 0) {
          rules.push({ selectorList: selectors, maxWidth, declarations, order: order++ });
        }
      }
    }
  }

  scanBlock(css, null);
  return rules;
}

function selectorMatchesRoot(selector: string, theme: 'dark' | 'light' | null): number | null {
  if (!selector.startsWith(':root')) return null;
  const rest = selector.slice(':root'.length).trim();
  if (rest === '') return 10; // (0,1,0)
  const attr = /^\[data-theme=['"](dark|light)['"]\]$/.exec(rest);
  if (attr) {
    return theme === attr[1] ? 20 : null; // (0,2,0)
  }
  return null;
}

function resolveCascadeVar(
  rules: readonly RootRule[],
  varName: string,
  theme: 'dark' | 'light' | null,
  viewportWidth: number,
): string | undefined {
  let winner: { specificity: number; order: number; value: string } | null = null;
  for (const rule of rules) {
    if (rule.maxWidth !== null && viewportWidth > rule.maxWidth) continue;
    const val = rule.declarations[varName];
    if (val === undefined) continue;
    let bestSpec = -1;
    for (const sel of rule.selectorList) {
      const spec = selectorMatchesRoot(sel, theme);
      if (spec !== null && spec > bestSpec) bestSpec = spec;
    }
    if (bestSpec < 0) continue;
    if (
      winner === null ||
      bestSpec > winner.specificity ||
      (bestSpec === winner.specificity && rule.order > winner.order)
    ) {
      winner = { specificity: bestSpec, order: rule.order, value: val };
    }
  }
  return winner?.value;
}

describe('Step 1B-2 C-01 regression: responsive layout tokens under dark & light themes', () => {
  it('resolves W3C CSS cascade specificity so @media (max-width: 1319px) wins in dark, light, and unset themes', () => {
    const css = loadBundledWorkbenchCss();
    const rules = parseRootRules(css);

    for (const theme of ['dark', 'light', null] as const) {
      for (const width of [1024, 1060, 1100, 1280, 1319]) {
        assert.equal(
          resolveCascadeVar(rules, '--sidebar-w', theme, width),
          '232px',
          `W3C cascade: theme=${String(theme)} width=${width}px must resolve --sidebar-w to 232px`,
        );
        assert.equal(
          resolveCascadeVar(rules, '--diffpane-w', theme, width),
          '390px',
          `W3C cascade: theme=${String(theme)} width=${width}px must resolve --diffpane-w to 390px`,
        );
      }
      for (const width of [1320, 1440]) {
        assert.equal(
          resolveCascadeVar(rules, '--sidebar-w', theme, width),
          '260px',
          `W3C cascade: theme=${String(theme)} width=${width}px must resolve --sidebar-w to 260px`,
        );
        assert.equal(
          resolveCascadeVar(rules, '--diffpane-w', theme, width),
          '460px',
          `W3C cascade: theme=${String(theme)} width=${width}px must resolve --diffpane-w to 460px`,
        );
      }
    }
  });

  it('computes responsive --sidebar-w and --diffpane-w in DOM getComputedStyle while preserving dark/light palette tokens', async () => {
    const css = loadBundledWorkbenchCss();

    const cases: ReadonlyArray<{
      readonly width: number;
      readonly height: number;
      readonly expectedSidebar: string;
      readonly expectedDiffpane: string;
    }> = [
      { width: 1024, height: 768, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1060, height: 768, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1100, height: 768, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1280, height: 768, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1319, height: 768, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1320, height: 900, expectedSidebar: '260px', expectedDiffpane: '460px' },
      { width: 1440, height: 900, expectedSidebar: '260px', expectedDiffpane: '460px' },
    ];

    for (const theme of ['dark', 'light', null] as const) {
      for (const tc of cases) {
        const win = new Window({
          url: 'http://127.0.0.1:4123/',
          width: tc.width,
          height: tc.height,
        });
        try {
          if (theme !== null) {
            win.document.documentElement.setAttribute('data-theme', theme);
          }
          const style = win.document.createElement('style');
          style.textContent = css;
          win.document.head.appendChild(style);

          const computed = win.getComputedStyle(win.document.documentElement);
          const sidebarW = computed.getPropertyValue('--sidebar-w').trim();
          const diffpaneW = computed.getPropertyValue('--diffpane-w').trim();
          const topbarH = computed.getPropertyValue('--topbar-h').trim();
          const bgCanvas = computed.getPropertyValue('--bg-canvas').trim().toUpperCase();

          assert.equal(
            sidebarW,
            tc.expectedSidebar,
            `theme=${String(theme)} width=${tc.width}px expected --sidebar-w=${tc.expectedSidebar}, got ${sidebarW}`,
          );
          assert.equal(
            diffpaneW,
            tc.expectedDiffpane,
            `theme=${String(theme)} width=${tc.width}px expected --diffpane-w=${tc.expectedDiffpane}, got ${diffpaneW}`,
          );
          assert.equal(topbarH, '44px', `theme=${String(theme)} width=${tc.width}px --topbar-h must stay 44px`);
          if (theme === 'dark') {
            assert.equal(bgCanvas, '#0B0C0E', `dark theme --bg-canvas must remain #0B0C0E at ${tc.width}px`);
          } else if (theme === 'light') {
            assert.equal(bgCanvas, '#FAFAFB', `light theme --bg-canvas must remain #FAFAFB at ${tc.width}px`);
          }
        } finally {
          await win.happyDOM.close();
        }
      }
    }
  });

  it('declares layout dimension tokens in bare :root (specificity 0,1,0) rather than [data-theme=...] blocks', () => {
    const tokensCss = readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );

    const themeQualifiedBlocks = [
      ...tokensCss.matchAll(/([^{}]*\[data-theme[^\]]*\][^{}]*)\{([\s\S]*?)\n\}/g),
    ];
    assert.ok(themeQualifiedBlocks.length >= 2, 'Expected dark & light theme-qualified blocks in tokens.css');

    const layoutVars = ['--sidebar-w', '--diffpane-w', '--topbar-h', '--stream-max-w'];
    for (const match of themeQualifiedBlocks) {
      const selector = (match[1] ?? '').trim();
      const body = match[2] ?? '';
      for (const varName of layoutVars) {
        assert.equal(
          new RegExp(`${varName}\\s*:`).test(body),
          false,
          `${varName} must not be declared inside theme-qualified selector "${selector}" (specificity 0,2,0 breaks @media :root overrides)`,
        );
      }
    }
  });

  it('verifies full main.tsx CSS cascade across D3-A breakpoints (720/1023/1024/1319/1320/1440/1659/1660)', async () => {
    const css = loadFullClientCssCascade();
    const rules = parseRootRules(css);

    for (const theme of ['dark', 'light', null] as const) {
      for (const width of [720, 1023, 1024, 1319]) {
        assert.equal(
          resolveCascadeVar(rules, '--sidebar-w', theme, width),
          '232px',
          `Full cascade: theme=${String(theme)} width=${width}px --sidebar-w must be 232px`,
        );
        assert.equal(
          resolveCascadeVar(rules, '--diffpane-w', theme, width),
          '390px',
          `Full cascade: theme=${String(theme)} width=${width}px --diffpane-w must be 390px`,
        );
      }
      for (const width of [1320, 1440, 1659, 1660]) {
        assert.equal(
          resolveCascadeVar(rules, '--sidebar-w', theme, width),
          '260px',
          `Full cascade: theme=${String(theme)} width=${width}px --sidebar-w must be 260px`,
        );
        assert.equal(
          resolveCascadeVar(rules, '--diffpane-w', theme, width),
          '460px',
          `Full cascade: theme=${String(theme)} width=${width}px --diffpane-w must be 460px`,
        );
      }
    }

    const domCases = [
      { width: 720, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1023, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1024, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1319, expectedSidebar: '232px', expectedDiffpane: '390px' },
      { width: 1320, expectedSidebar: '260px', expectedDiffpane: '460px' },
      { width: 1659, expectedSidebar: '260px', expectedDiffpane: '460px' },
      { width: 1660, expectedSidebar: '260px', expectedDiffpane: '460px' },
    ] as const;

    for (const theme of ['dark', 'light'] as const) {
      for (const tc of domCases) {
        const win = new Window({ url: 'http://127.0.0.1:4123/', width: tc.width, height: 800 });
        try {
          win.document.documentElement.setAttribute('data-theme', theme);
          const style = win.document.createElement('style');
          style.textContent = css;
          win.document.head.appendChild(style);
          const computed = win.getComputedStyle(win.document.documentElement);
          assert.equal(computed.getPropertyValue('--sidebar-w').trim(), tc.expectedSidebar);
          assert.equal(computed.getPropertyValue('--diffpane-w').trim(), tc.expectedDiffpane);
          assert.equal(computed.getPropertyValue('--topbar-h').trim(), '44px');
        } finally {
          await win.happyDOM.close();
        }
      }
    }
  });
});
