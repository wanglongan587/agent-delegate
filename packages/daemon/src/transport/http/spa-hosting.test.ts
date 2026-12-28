import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { DaemonServer, DaemonRouter, registerStaticSpaRoutes, resolveWebDistDir } from './index.js';
import { makeIsolatedEnv } from '@agent-delegate/test-kit';

function createTempDir(prefix = 'ad-m6-spa-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createServerFixture(options?: { readonly webDistDir?: string }) {
  const tmpDir = createTempDir('ad-m6-srv-');
  const { paths, daemonToken } = initializeStateRoot(tmpDir);
  const store = new SqliteStore({ dbPath: paths.dbPath });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const server = new DaemonServer({
    daemonToken,
    eventBus,
    sqliteWal: store.sqliteWal,
    supervisorBackend: 'process_group',
    host: '127.0.0.1',
    port: 0,
    statePaths: paths,
    ...(options?.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
  });

  const cleanup = async () => {
    await server.stop().catch(() => {});
    await eventBus.close().catch(() => {});
    try {
      store.close();
    } catch {
      // Ignore already closed.
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { tmpDir, paths, daemonToken, store, eventBus, server, cleanup };
}

function sendHttp(
  port: number,
  options: {
    readonly method?: string;
    readonly path: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: options.path,
        method: options.method ?? 'GET',
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: 'close',
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('W2-M6 DaemonRouter Wildcards & Static SPA Hosting Suite', () => {
  it('enforces wildcard precedence (static > :param > *) and segment-boundary excludePrefixes in DaemonRouter', () => {
    const router = new DaemonRouter();
    router.register({
      method: 'GET',
      path: '/*',
      auth: 'custom',
      excludePrefixes: ['/api', '/ws', '/mcp'],
      handler: () => {},
    });
    router.register({
      method: 'GET',
      path: '/api/:resource',
      auth: 'daemon_bearer',
      handler: () => {},
    });
    router.register({
      method: 'GET',
      path: '/api/health',
      auth: 'daemon_bearer',
      handler: () => {},
    });
    router.register({
      method: 'GET',
      path: '/workspaces/:workspaceSlug',
      auth: 'custom',
      handler: () => {},
    });

    const staticMatch = router.match('GET', '/api/health');
    assert.equal(staticMatch.kind, 'matched');
    assert.equal(staticMatch.route.path, '/api/health');

    const paramMatch = router.match('GET', '/api/workspaces');
    assert.equal(paramMatch.kind, 'matched');
    assert.equal(paramMatch.route.path, '/api/:resource');
    assert.equal(paramMatch.params['resource'], 'workspaces');

    const topParamMatch = router.match('GET', '/workspaces/workspace-alpha');
    assert.equal(topParamMatch.kind, 'matched');
    assert.equal(topParamMatch.route.path, '/workspaces/:workspaceSlug');
    assert.equal(topParamMatch.params['workspaceSlug'], 'workspace-alpha');

    const wildcardMatch = router.match('GET', '/workspaces/ws_1/plans');
    assert.equal(wildcardMatch.kind, 'matched');
    assert.equal(wildcardMatch.route.path, '/*');

    // Excluded prefixes must match on segment boundary ONLY.
    assert.equal(router.match('GET', '/api').kind, 'not_found');
    assert.equal(router.match('GET', '/api/a/b').kind, 'not_found');
    assert.equal(router.match('GET', '/ws').kind, 'not_found');
    assert.equal(router.match('GET', '/ws/stream').kind, 'not_found');
    assert.equal(router.match('GET', '/mcp').kind, 'not_found');
    assert.equal(router.match('GET', '/mcp/rpc').kind, 'not_found');

    const segmentBoundaryMatch = router.match('GET', '/api-docs/overview');
    assert.equal(segmentBoundaryMatch.kind, 'matched');
    assert.equal(segmentBoundaryMatch.route.path, '/*');

    // Reject non-trailing or partial wildcards.
    assert.throws(() =>
      router.register({ method: 'GET', path: '/*/assets', auth: 'custom', handler: () => {} }),
    );
    assert.throws(() =>
      router.register({ method: 'GET', path: '/foo*', auth: 'custom', handler: () => {} }),
    );
  });

  it('resolves webDistDir with explicit > env > monorepo precedence', () => {
    const tmp = createTempDir('ad-m6-resolve-');
    try {
      const explicitDir = path.join(tmp, 'explicit');
      const envDir = path.join(tmp, 'from-env');
      assert.equal(
        resolveWebDistDir({
          webDistDir: explicitDir,
          env: { AGENT_DELEGATE_WEB_DIST_DIR: envDir },
        }),
        path.resolve(explicitDir),
      );
      assert.equal(
        resolveWebDistDir({
          webDistDir: '   ',
          env: { AGENT_DELEGATE_WEB_DIST_DIR: envDir },
        }),
        path.resolve(envDir),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('serves index.html, hashed assets, MIME types, HEAD, SPA fallback, and enforces 401/403/400/404 security gates', async () => {
    const distDir = createTempDir('ad-m6-dist-');
    const outsideDir = createTempDir('ad-m6-outside-');
    const fx = createServerFixture({ webDistDir: distDir });
    try {
      const assetsDir = path.join(distDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const indexHtml = '<!doctype html><html><body><div id="root">SPA</div></body></html>';
      const jsBody = 'console.log("agent-delegate");\n';
      const cssBody = 'body { color: #fff; }\n';
      fs.writeFileSync(path.join(distDir, 'index.html'), indexHtml, 'utf8');
      fs.writeFileSync(path.join(assetsDir, 'main-ABC123.js'), jsBody, 'utf8');
      fs.writeFileSync(path.join(assetsDir, 'main-ABC123.css'), cssBody, 'utf8');
      fs.writeFileSync(path.join(assetsDir, 'logo.svg'), '<svg></svg>', 'utf8');
      fs.writeFileSync(path.join(assetsDir, 'meta.json'), '{"ok":true}', 'utf8');
      fs.writeFileSync(path.join(assetsDir, 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]));

      // Escaping file symlink, escaping directory symlink/junction, and dangling symlink/junction.
      const secretFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');
      const escapePaths: string[] = ['/escape-dir/secret.txt', '/escape-dir/nonexistent.txt'];
      fs.symlinkSync(
        outsideDir,
        path.join(distDir, 'escape-dir'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      fs.symlinkSync(
        path.join(outsideDir, 'missing-dir'),
        path.join(distDir, 'dangling-dir'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      escapePaths.push('/dangling-dir/secret.txt');
      try {
        fs.symlinkSync(secretFile, path.join(distDir, 'escape-file.txt'));
        escapePaths.push('/escape-file.txt');
        fs.symlinkSync(
          path.join(outsideDir, 'does-not-exist.txt'),
          path.join(distDir, 'dangling.txt'),
        );
        escapePaths.push('/dangling.txt');
      } catch (err) {
        if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') {
          throw err;
        }
      }

      const { port } = await fx.server.start();

      // 1. GET / -> 200 HTML, no-store, nosniff
      const rootRes = await sendHttp(port, { path: '/' });
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(rootRes.headers['cache-control'], 'no-store');
      assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(rootRes.body.toString('utf8'), indexHtml);

      // 2. HEAD / and HEAD /assets/main-ABC123.js -> 200 with Content-Length and 0-byte body
      const headRoot = await sendHttp(port, { method: 'HEAD', path: '/' });
      assert.equal(headRoot.status, 200);
      assert.equal(Number(headRoot.headers['content-length']), Buffer.byteLength(indexHtml));
      assert.equal(headRoot.body.byteLength, 0);

      const headAsset = await sendHttp(port, { method: 'HEAD', path: '/assets/main-ABC123.js' });
      assert.equal(headAsset.status, 200);
      assert.equal(headAsset.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.equal(Number(headAsset.headers['content-length']), Buffer.byteLength(jsBody));
      assert.equal(headAsset.body.byteLength, 0);

      // 3. Asset MIME types & immutable Cache-Control
      for (const [assetPath, expectedMime] of [
        ['/assets/main-ABC123.js', 'application/javascript; charset=utf-8'],
        ['/assets/main-ABC123.css', 'text/css; charset=utf-8'],
        ['/assets/logo.svg', 'image/svg+xml'],
        ['/assets/meta.json', 'application/json; charset=utf-8'],
        ['/assets/font.woff2', 'font/woff2'],
      ] as const) {
        const res = await sendHttp(port, { path: assetPath });
        assert.equal(res.status, 200, `Expected 200 for ${assetPath}`);
        assert.equal(res.headers['content-type'], expectedMime);
        assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
      }

      // 4. SPA client-side deep routes fall back to index.html (200, no-store)
      for (const spaPath of [
        '/workspaces/ws_1',
        '/workspaces/ws_1/plans/plan_2',
        '/channels/ch_1',
      ]) {
        const res = await sendHttp(port, { path: spaPath });
        assert.equal(res.status, 200, `Expected 200 SPA fallback for ${spaPath}`);
        assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.body.toString('utf8'), indexHtml);
      }

      // 5. Missing assets or paths with non-empty extension -> 404 (never index.html)
      for (const missingPath of [
        '/assets/missing.js',
        '/assets/missing',
        '/favicon.ico',
        '/robots.txt',
      ]) {
        const res = await sendHttp(port, { path: missingPath });
        assert.equal(res.status, 404, `Expected 404 for ${missingPath}`);
      }

      // 6. Unauthenticated /api/* unknown route STILL returns 401 (never 404 or index.html!)
      const unauthApi = await sendHttp(port, { path: '/api/does-not-exist' });
      assert.equal(unauthApi.status, 401);

      const authApi = await sendHttp(port, {
        path: '/api/does-not-exist',
        headers: { Authorization: `Bearer ${fx.daemonToken}` },
      });
      assert.equal(authApi.status, 404);

      const unauthWs = await sendHttp(port, { path: '/ws/sub' });
      assert.equal(unauthWs.status, 401);

      // 7. Spoofed Host / Origin -> 403
      const badHost = await sendHttp(port, {
        path: '/',
        headers: { Host: `evil.com:${port}` },
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await sendHttp(port, {
        path: '/',
        headers: { Origin: 'https://evil.com' },
      });
      assert.equal(badOrigin.status, 403);

      // 8. Traversal URL -> 400
      for (const badPath of ['/../daemon_token', '/%2e%2e/daemon_token']) {
        const res = await sendHttp(port, { path: badPath });
        assert.equal(res.status, 400, `Expected 400 for ${badPath}`);
      }

      // 9. Escaping symlinks -> 403
      for (const escapePath of escapePaths) {
        const res = await sendHttp(port, { path: escapePath });
        assert.equal(res.status, 403, `Expected 403 for ${escapePath}`);
      }
    } finally {
      await fx.cleanup();
      fs.rmSync(distDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('serves large assets (>= 32 MiB) cleanly without truncation', async () => {
    const distDir = createTempDir('ad-m6-large-');
    const fx = createServerFixture({ webDistDir: distDir });
    try {
      const assetsDir = path.join(distDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

      // 33 MiB payload
      const sizeBytes = 33 * 1024 * 1024;
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      const fd = fs.openSync(path.join(assetsDir, 'bundle-large.js'), 'w');
      try {
        for (let i = 0; i < 33; i += 1) {
          fs.writeSync(fd, chunk);
        }
      } finally {
        fs.closeSync(fd);
      }

      const { port } = await fx.server.start();
      const res = await sendHttp(port, { path: '/assets/bundle-large.js' });
      assert.equal(res.status, 200);
      assert.equal(res.body.byteLength, sizeBytes);
      assert.equal(Number(res.headers['content-length']), sizeBytes);
      assert.equal(
        crypto.createHash('sha256').update(res.body).digest('hex'),
        crypto.createHash('sha256').update(Buffer.alloc(sizeBytes, 0x61)).digest('hex'),
      );
    } finally {
      await fx.cleanup();
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  });

  it('returns 404 SPA_NOT_BUILT cleanly when webDistDir or index.html is missing, and wires via m5ConfigureServer', async () => {
    const missingDist = path.join(createTempDir('ad-m6-missing-'), 'does-not-exist');
    const fxMissing = createServerFixture();
    try {
      registerStaticSpaRoutes(fxMissing.server, { webDistDir: missingDist, env: {} });
      const { port } = await fxMissing.server.start();
      const res = await sendHttp(port, { path: '/' });
      assert.equal(res.status, 404);
      const parsed = JSON.parse(res.body.toString('utf8')) as { code: string };
      assert.equal(parsed.code, 'SPA_NOT_BUILT');

      const deepRes = await sendHttp(port, { path: '/workspaces/ws_1' });
      assert.equal(deepRes.status, 404);
      assert.equal(
        (JSON.parse(deepRes.body.toString('utf8')) as { code: string }).code,
        'SPA_NOT_BUILT',
      );
    } finally {
      await fxMissing.cleanup();
      fs.rmSync(path.dirname(missingDist), { recursive: true, force: true });
    }

    // Also verify missing index.html inside an existing distDir -> 404 SPA_NOT_BUILT
    const emptyDist = createTempDir('ad-m6-empty-');
    const fxEmpty = createServerFixture({ webDistDir: emptyDist });
    try {
      const { port } = await fxEmpty.server.start();
      const res = await sendHttp(port, { path: '/' });
      assert.equal(res.status, 404);
      assert.equal(
        (JSON.parse(res.body.toString('utf8')) as { code: string }).code,
        'SPA_NOT_BUILT',
      );
    } finally {
      await fxEmpty.cleanup();
      fs.rmSync(emptyDist, { recursive: true, force: true });
    }

    // Also verify full M5 runtime composition wiring via m5ConfigureServer({ webDistDir })
    const iso = makeIsolatedEnv('ad-m6-m5spa-');
    const webDist = path.join(iso.tmp, 'web-dist');
    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDist, 'index.html'), '<html><body>M5-SPA</body></html>', 'utf8');
    fs.writeFileSync(path.join(webDist, 'assets', 'app.js'), 'export const ok = 1;', 'utf8');

    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: m5ConfigureServer({
        env: iso.env,
        userHomeDir: iso.home,
        webDistDir: webDist,
      }),
    });
    try {
      const rootRes = await sendHttp(handle.address.port, { path: '/' });
      assert.equal(rootRes.status, 200);
      assert.equal(rootRes.body.toString('utf8'), '<html><body>M5-SPA</body></html>');

      const unauthApi = await sendHttp(handle.address.port, { path: '/api/does-not-exist' });
      assert.equal(unauthApi.status, 401);
    } finally {
      await handle.shutdown();
      fs.rmSync(iso.tmp, { recursive: true, force: true });
    }
  });
});
