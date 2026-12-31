import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_BROWSER_CHANNEL_TOLERANCE as TOL,
  DEFAULT_BROWSER_SCREENSHOT_DIFF_THRESHOLD as THRESH,
  diffRgbaPixels,
  evaluateBrowserReceiptOutcome,
  parseBrowserReceiptTargetUrl,
  sanitizeBrowserRouteSlug,
} from './browser-receipt-policy.js';

const mk = (w: number, h: number, rgba: [number, number, number, number]) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) data.set(rgba, i * 4);
  return { width: w, height: h, data };
};

describe('domain/verification/browser-receipt-policy', () => {
  it('parses http/https target URLs with relative routes and rejects unsafe inputs', () => {
    const okCases: [string, string | undefined, string, string][] = [
      [
        'http://127.0.0.1:4123',
        '/inbox?tab=now',
        'http://127.0.0.1:4123/inbox?tab=now',
        '/inbox?tab=now',
      ],
      ['https://localhost:8443/app#top', undefined, 'https://localhost:8443/app#top', '/app#top'],
      ['http://127.0.0.1:4123/old', 'settings', 'http://127.0.0.1:4123/settings', '/settings'],
      ['http://127.0.0.1:4123/a', '  ', 'http://127.0.0.1:4123/a', '/a'],
    ];
    for (const [u, r, targetUrl, route] of okCases)
      assert.deepEqual(parseBrowserReceiptTargetUrl(u, r), { ok: true, targetUrl, route });
    for (const bad of [
      '',
      '  ',
      'file:///etc/passwd',
      'javascript:x',
      'http://127.0.0.1/a b',
      'http://127.0.0.1/\0b',
      'http://u:p@127.0.0.1/',
      'bad',
    ])
      assert.equal(parseBrowserReceiptTargetUrl(bad).ok, false, bad);
    for (const r of ['https://evil.test/', '/bad route', '/bad\0route', '//evil.test/x'])
      assert.equal(parseBrowserReceiptTargetUrl('http://127.0.0.1:4123', r).ok, false, r);
  });

  it('sanitizes route slugs deterministically without traversal characters', () => {
    for (const [inp, exp] of [
      ['/', 'root'],
      ['', 'root'],
      [null, 'root'],
      ['///...///', 'root'],
      ['/Inbox/Sub?tab=1#a', 'inbox-sub-tab-1-a'],
      ['/../../etc/passwd', 'etc-passwd'],
    ] as const)
      assert.equal(sanitizeBrowserRouteSlug(inp), exp);
    assert.equal(sanitizeBrowserRouteSlug(`/${'a'.repeat(80)}`).length, 48);
  });

  it('computes RGBA diffs with tolerance, backfill, highlights, and length/dim checks', () => {
    const a = mk(2, 2, [100, 100, 100, 255]);
    assert.deepEqual(
      [
        diffRgbaPixels(a, mk(2, 2, [100, 100, 100, 255]), 0).diffPixels,
        diffRgbaPixels(a, mk(2, 2, [100 + TOL, 100, 100, 255])).diffPixels,
        diffRgbaPixels(a, mk(2, 2, [100 + TOL + 1, 100, 100, 255])).diffPixels,
      ],
      [0, 0, 4],
    );
    const b = mk(2, 2, [100, 100, 100, 255]);
    b.data[0] = 200;
    const one = diffRgbaPixels(a, b, 0);
    assert.deepEqual(
      [one.diffPixels, one.mismatchRatio, [...one.diffRgba!.slice(0, 8)]],
      [1, 0.25, [255, 0, 102, 255, 100, 100, 100, 64]],
    );
    const [bb, ba] = [mk(2, 1, [80, 90, 100, 200]), mk(2, 1, [80, 90, 100, 200])];
    ba.data[4] = 250;
    assert.deepEqual([...diffRgbaPixels(bb, ba, 0).diffRgba!], [80, 90, 100, 50, 255, 0, 102, 255]);
    assert.throws(
      () => diffRgbaPixels({ width: 2, height: 1, data: new Uint8Array(4) }, ba, 0),
      /buffer length/i,
    );
    assert.throws(
      () => diffRgbaPixels(bb, { width: 2, height: 1, data: new Uint8Array(4) }, 0),
      /buffer length/i,
    );
    const dim = diffRgbaPixels(a, mk(3, 2, [100, 100, 100, 255]), 0);
    assert.deepEqual([dim.dimensionMismatch, dim.mismatchRatio, dim.diffRgba], [true, 1, null]);
    for (const ch of [1, 2, 3]) {
      const [m, ref] = [mk(1, 1, [10, 10, 10, 255]), mk(1, 1, [10, 10, 10, 255])];
      m.data[ch] = ref.data[ch]! - 5;
      assert.equal(diffRgbaPixels(ref, m, 4).diffPixels, 1);
      m.data[ch] = ref.data[ch]! - 4;
      assert.equal(diffRgbaPixels(ref, m, 4).diffPixels, 0);
    }
    assert.equal(
      diffRgbaPixels(
        { width: 0, height: 0, data: new Uint8Array(0) },
        { width: 0, height: 0, data: new Uint8Array(0) },
        0,
      ).mismatchRatio,
      0,
    );
  });

  it('evaluates disabled, missing URL, unavailable browser, error, diff, and pass states honestly', () => {
    const chk = (
      over: Partial<Parameters<typeof evaluateBrowserReceiptOutcome>[0]>,
      status: string,
      re: RegExp,
    ) => {
      const out = evaluateBrowserReceiptOutcome({
        enabled: true,
        targetUrl: 'http://127.0.0.1:4123/',
        browserAvailable: true,
        threshold: THRESH,
        ...over,
      });
      assert.equal(out.status, status);
      assert.match(out.reason, re);
    };
    chk({ enabled: false }, 'not_run', /disabled/i);
    chk({ targetUrl: null }, 'not_run', /target URL/i);
    chk({ browserAvailable: false }, 'skipped', /headless/i);
    chk(
      { browserAvailable: false, unavailableReason: 'Edge missing' },
      'skipped',
      /^Edge missing$/,
    );
    chk({ navigationError: 'ERR_CONN' }, 'failed', /Navigation failed: ERR_CONN/);
    chk(
      { consoleErrorCount: 2, pageErrorCount: 1, httpErrorCount: 3, screenshotError: 'bad png' },
      'failed',
      /2 console error\(s\); 1 pageerror\(s\); 3 HTTP >= 400 response\(s\); Screenshot error: bad png/,
    );
    chk(
      { hasBaseline: true, dimensionMismatch: true, mismatchRatio: 1 },
      'failed',
      /dimensions changed/i,
    );
    chk({ hasBaseline: true, mismatchRatio: 0.01 }, 'passed', /1\.00% <= 1\.00%/);
    chk({ hasBaseline: true, mismatchRatio: 0.0101 }, 'failed', /1\.01% exceeds threshold 1\.00%/);
    chk({}, 'passed', /no baseline screenshot/i);
    chk(
      { hasBaseline: true, mismatchRatio: 0.5, threshold: null },
      'passed',
      /no baseline comparison threshold/i,
    );
  });
});
