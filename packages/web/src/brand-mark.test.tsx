import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { BrandMark } from './client/components/ui/BrandMark.js';

// Compiled to packages/web/dist/*.test.js; source files stay under packages/web/src.
const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

describe('Delegate Seal BrandMark', () => {
  it('renders the canonical two-piece arrow-A seal with no text, amber, or reserved signal colors', () => {
    const html = renderToStaticMarkup(<BrandMark size={32} />);
    assert.match(html, /data-brand-mark="canonical"/);
    assert.match(html, /aria-hidden="true"/);
    assert.match(html, /translate\(2 2\) scale\(0\.875\)/);
    assert.match(html, /var\(--brand-ink, #1B2029\)/);
    assert.match(html, /var\(--brand-rim, #68717F\)/);
    assert.match(html, /var\(--brand-paper, #F9FAFB\)/);
    assert.doesNotMatch(html, />AD</);
    assert.doesNotMatch(html, /F0A34B|9A4A06|2F6BFF|2563EB/i);
  });

  it('uses a distinct solid chevron optical master at <=24px', () => {
    const micro = renderToStaticMarkup(<BrandMark size={16} />);
    const canonical = renderToStaticMarkup(<BrandMark size={32} />);
    assert.match(micro, /data-brand-mark="micro"/);
    assert.match(micro, /M5\.2 23\.2 14\.9 7\.6/);
    assert.doesNotMatch(micro, /M5 23 14 8h4/);
    assert.notEqual(micro, canonical);
  });

  it('keeps sidebar, empty starter, and first run on the shared BrandMark with no legacy AD asset', () => {
    const files = [
      'client/components/layout/LeftSidebar.tsx',
      'client/components/stream/EmptyThreadStarter.tsx',
      'client/components/firstrun/FirstRunView.tsx',
    ];
    for (const rel of files) {
      const source = fs.readFileSync(path.join(SOURCE_ROOT, rel), 'utf8');
      assert.match(source, /<BrandMark\b/, `${rel} must render BrandMark`);
      assert.doesNotMatch(
        source,
        /brand-square|>\s*AD\s*<|M5 23 14 8h4/,
        `${rel} still carries the legacy AD or inline mark`,
      );
    }
  });
});
