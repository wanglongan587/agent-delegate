import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { KitchenSinkPreview } from './client/components/ui/KitchenSinkPreview.js';
import { MarkdownView } from './client/components/ui/MarkdownView.js';

describe('1R Shared Layer Cleanup & Production Entry Verification', () => {
  it('removes ?ui-preview=1 production bypass from main.tsx and retires zero-consumer legacy shims', () => {
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
    const mainSrc = readFileSync(path.join(srcDir, 'client/main.tsx'), 'utf8');
    assert.equal(mainSrc.includes('ui-preview'), false, 'main.tsx must not branch on ?ui-preview=1');
    assert.equal(mainSrc.includes('KitchenSinkPreview'), false, 'main.tsx must not bundle KitchenSinkPreview');

    assert.equal(existsSync(path.join(srcDir, 'client/components/ui/legacy-workspace-image.tsx')), false);
    assert.equal(existsSync(path.join(srcDir, 'client/components/ui/CommandPalette.tsx')), false);
    assert.equal(existsSync(path.join(srcDir, 'client/components/ui/KitchenSinkPreview.tsx')), true);

    // Every remaining file under components/ui/ must have zero business store imports
    const uiDir = path.join(srcDir, 'client/components/ui');
    for (const file of readdirSync(uiDir)) {
      if (!file.endsWith('.ts') && !file.endsWith('.tsx')) {
        continue;
      }
      const content = readFileSync(path.join(uiDir, file), 'utf8');
      assert.equal(
        content.includes('stores/'),
        false,
        `components/ui/${file} must remain free of business store imports`,
      );
    }
  });

  it('keeps KitchenSinkPreview standalone preview working and MarkdownView renderImage pure', () => {
    const previewHtml = renderToStaticMarkup(createElement(KitchenSinkPreview));
    assert.match(previewHtml, /Swiss Rational Minimalism|ComposerShell|CommandDialog|ExecutionSpine/);

    // MarkdownView uses injected renderImage for local images and pure fallback when omitted
    const injectedHtml = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: '![截图](docs/shot.png)',
        renderImage: ({ filePath, alt }) =>
          createElement('figure', { 'data-injected-img': filePath }, alt),
      }),
    );
    assert.match(injectedHtml, /data-injected-img="docs\/shot\.png"/);

    const fallbackHtml = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: '![截图](docs/shot.png)',
        workspaceId: 'ws_legacy_ignored',
      }),
    );
    assert.match(fallbackHtml, /md-image-fallback/);
  });
});
