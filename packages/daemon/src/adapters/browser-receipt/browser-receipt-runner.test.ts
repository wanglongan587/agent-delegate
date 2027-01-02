import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, makeTempDir } from '@agent-delegate/test-kit';
import { initializeStateRoot } from '../../config/index.js';
import {
  createBrowserReceiptRunner,
  ENV_BROWSER_RECEIPT_DIFF_THRESHOLD,
  ENV_BROWSER_RECEIPT_ENABLED,
  ENV_BROWSER_RECEIPT_TIMEOUT_MS,
  ENV_BROWSER_RECEIPT_UPDATE_BASELINE,
  ENV_BROWSER_RECEIPT_URL,
  resolveBrowserReceiptConfigFromEnv,
} from './browser-receipt-runner.js';
import { resolveHostBrowserExecutable } from './cdp-client.js';
import { decodePngRgba, encodePngRgba } from './png-codec.js';

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await cleanupDir(roots.pop()!);
});
const solid = (w: number, h: number, rgba: [number, number, number, number]) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) data.set(rgba, i * 4);
  return encodePngRgba({ width: w, height: h, data });
};
const req = (worktreesDir: string, planId = 'plan_1', workspaceId = 'ws_1', route?: string) => ({
  planId,
  workspaceId,
  integrationWorktreePath: path.join(worktreesDir, 'integration', planId),
  ...(route ? { route } : {}),
});
const cap = (pngBuffer: Buffer) => ({
  pngBuffer,
  consoleErrorCount: 0,
  pageErrorCount: 0,
  httpErrorCount: 0,
  navigationError: null,
  screenshotError: null,
});

describe('adapters/browser-receipt', () => {
  it('defaults to disabled opt-in config and never spawns a browser', async () => {
    const cfg = resolveBrowserReceiptConfigFromEnv({});
    assert.deepEqual([cfg.enabled, cfg.targetUrl, cfg.diffThreshold], [false, null, 0.01]);
    const parsed = resolveBrowserReceiptConfigFromEnv({
      [ENV_BROWSER_RECEIPT_ENABLED]: 'true',
      [ENV_BROWSER_RECEIPT_URL]: 'http://127.0.0.1:4123',
      [ENV_BROWSER_RECEIPT_DIFF_THRESHOLD]: '0.05',
      [ENV_BROWSER_RECEIPT_TIMEOUT_MS]: '10000',
      [ENV_BROWSER_RECEIPT_UPDATE_BASELINE]: '1',
    });
    assert.deepEqual(
      [parsed.enabled, parsed.diffThreshold, parsed.timeoutMs, parsed.updateBaseline],
      [true, 0.05, 10_000, true],
    );
    const root = makeTempDir('br-off-');
    roots.push(root);
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    let spawned = false;
    const out = await createBrowserReceiptRunner({
      statePaths: paths,
      config: cfg,
      capturePage: async () => ((spawned = true), cap(solid(1, 1, [0, 0, 0, 255]))),
    }).runBrowserReceipt(req(paths.worktreesDir));
    assert.deepEqual([out.status, spawned], ['not_run', false]);
  });

  it('handles missing/invalid URL, unavailable browser, and baseline/diff lifecycle', async () => {
    const root = makeTempDir('br-flow-');
    roots.push(root);
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const cfg = resolveBrowserReceiptConfigFromEnv({
      [ENV_BROWSER_RECEIPT_ENABLED]: '1',
      [ENV_BROWSER_RECEIPT_URL]: 'http://127.0.0.1:4123',
    });
    assert.equal(
      (
        await createBrowserReceiptRunner({
          statePaths: paths,
          config: { ...cfg, targetUrl: null },
        }).runBrowserReceipt(req(paths.worktreesDir))
      ).status,
      'not_run',
    );
    assert.equal(
      (
        await createBrowserReceiptRunner({
          statePaths: paths,
          config: { ...cfg, targetUrl: 'file:///etc/passwd' },
        }).runBrowserReceipt(req(paths.worktreesDir))
      ).status,
      'failed',
    );
    assert.equal(
      (
        await createBrowserReceiptRunner({
          statePaths: paths,
          config: cfg,
          resolveExecutable: () => null,
        }).runBrowserReceipt(req(paths.worktreesDir))
      ).status,
      'skipped',
    );
    let png = solid(4, 4, [0, 180, 90, 255]);
    const run = (updateBaseline = false) =>
      createBrowserReceiptRunner({
        statePaths: paths,
        config: { ...cfg, updateBaseline },
        resolveExecutable: () => 'mock',
        capturePage: async () => cap(png),
      }).runBrowserReceipt(req(paths.worktreesDir));
    const first = await run();
    assert.deepEqual(
      [first.status, first.screenshot?.baselinePath, first.screenshot?.mismatchRatio],
      ['passed', null, null],
    );
    assert.ok(first.screenshot?.actualPath?.startsWith('browser-receipts/ws_1/plan_1/'));
    assert.ok(fs.existsSync(path.join(paths.stateDir, first.screenshot!.actualPath!)));
    const seeded = await run(true);
    assert.ok(seeded.screenshot?.baselinePath?.endsWith('baseline-root.png'));
    const matched = await run();
    assert.deepEqual(
      [matched.status, matched.screenshot?.mismatchRatio, matched.screenshot?.diffPath],
      ['passed', 0, null],
    );
    png = solid(4, 4, [200, 0, 20, 255]);
    const failed = await run();
    assert.deepEqual([failed.status, failed.screenshot?.mismatchRatio], ['failed', 1]);
    const diffImg = decodePngRgba(
      fs.readFileSync(path.join(paths.stateDir, failed.screenshot!.diffPath!)),
    );
    assert.deepEqual([diffImg.width, diffImg.height], [4, 4]);
  });

  it('rejects traversal IDs, symlinked dirs, and malformed PNGs', async () => {
    assert.throws(() => decodePngRgba(Buffer.from('not-a-png')), /signature/i);
    const root = makeTempDir('br-sec-');
    roots.push(root);
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const cfg = resolveBrowserReceiptConfigFromEnv({
      [ENV_BROWSER_RECEIPT_ENABLED]: '1',
      [ENV_BROWSER_RECEIPT_URL]: 'http://127.0.0.1:4123',
    });
    const runner = createBrowserReceiptRunner({
      statePaths: paths,
      config: cfg,
      resolveExecutable: () => 'mock',
      capturePage: async () => cap(solid(2, 2, [10, 20, 30, 255])),
    });
    assert.equal(
      (await runner.runBrowserReceipt(req(paths.worktreesDir, '../escape', 'ws_sec'))).status,
      'failed',
    );
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(
      outside,
      path.join(paths.stateDir, 'browser-receipts'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const sym = await runner.runBrowserReceipt(req(paths.worktreesDir, 'plan_sym', 'ws_sec'));
    assert.equal(sym.status, 'failed');
    assert.match(sym.reason, /symlink/i);
  });

  it('captures live headless browser receipts and catches console/page/HTTP>=400 errors', async (t) => {
    if (!resolveHostBrowserExecutable())
      return t.skip('No host headless Chromium/Edge executable.');
    const root = makeTempDir('br-live-');
    roots.push(root);
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const srv = http.createServer((rq, res) => {
      if (rq.url === '/ok' || rq.url === '/bad') {
        const body =
          rq.url === '/ok'
            ? '<body style="background:#10b981"><h1>OK</h1></body>'
            : '<body><script>console.error("boom");fetch("/missing");setTimeout(()=>{throw new Error("uncaught");},0);</script></body>';
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(`<!doctype html><head><link rel="icon" href="data:,"></head>${body}`);
      } else res.writeHead(404).end('missing');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const cfg = resolveBrowserReceiptConfigFromEnv({
        [ENV_BROWSER_RECEIPT_ENABLED]: '1',
        [ENV_BROWSER_RECEIPT_URL]: baseUrl,
        AGENT_DELEGATE_BROWSER_RECEIPT_EXECUTABLE:
          process.env['AGENT_DELEGATE_BROWSER_RECEIPT_EXECUTABLE'],
      });
      const ok = await createBrowserReceiptRunner({
        statePaths: paths,
        config: { ...cfg, updateBaseline: true },
      }).runBrowserReceipt(req(paths.worktreesDir, 'plan_ok', 'ws_live', '/ok'));
      assert.deepEqual(
        [ok.status, ok.consoleErrorCount, ok.pageErrorCount, ok.httpErrorCount],
        ['passed', 0, 0, 0],
      );
      assert.ok((ok.screenshot?.bytes ?? 0) > 100);
      const bad = await createBrowserReceiptRunner({
        statePaths: paths,
        config: cfg,
      }).runBrowserReceipt(req(paths.worktreesDir, 'plan_bad', 'ws_live', '/bad'));
      assert.equal(bad.status, 'failed');
      assert.ok(bad.consoleErrorCount >= 1 && bad.httpErrorCount >= 1 && bad.pageErrorCount >= 1);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
