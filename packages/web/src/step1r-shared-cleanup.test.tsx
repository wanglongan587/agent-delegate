import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { KitchenSinkPreview } from './client/shared/ui/KitchenSinkPreview.js';
import { MarkdownView } from './client/shared/ui/MarkdownView.js';

describe('1R Shared Layer Cleanup & Production Entry Verification', () => {
  it('keeps KitchenSinkPreview standalone preview working and MarkdownView renderImage pure', () => {
    const previewHtml = renderToStaticMarkup(createElement(KitchenSinkPreview));
    assert.match(
      previewHtml,
      /Swiss Rational Minimalism|ComposerShell|CommandDialog|ExecutionSpine/,
    );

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
