import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DaemonInfoSchema,
  EventsPageResponseSchema,
  HealthResponseSchema,
  type WsServerFrame,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';
import { WebSocket } from 'ws';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot, readDaemonInfo, writeDaemonInfo } from '../../config/index.js';
import { isPosixPlatform, StateRootSecurityError } from '../../config/fs-security.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { LoopbackSecurityError } from '../../security/errors.js';
import { timingSafeTokenEqual } from '../../security/auth.js';
import { DaemonServer, HttpRequestError } from './index.js';

function createFixture(options?: {
  port?: number;
  allowedOrigins?: string[];
  wsAuthTimeoutMs?: number;
  wsMaxAuthFrameBytes?: number;
  wsCloseGraceMs?: number;
  onShutdownRequested?: () => void | Promise<void>;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m3-server-'));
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
    port: options?.port ?? 0,
    statePaths: paths,
    allowedOrigins: options?.allowedOrigins,
    wsAuthTimeoutMs: options?.wsAuthTimeoutMs,
    wsMaxAuthFrameBytes: options?.wsMaxAuthFrameBytes,
    wsCloseGraceMs: options?.wsCloseGraceMs,
    onShutdownRequested: options?.onShutdownRequested,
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

function sendRawHttp(
  port: number,
  rawRequest: string,
): Promise<{ statusCode: number; raw: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    socket.on('error', reject);
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const statusMatch = /^HTTP\/1\.1 (\d{3}) /.exec(raw);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      const bodyIdx = raw.indexOf('\r\n\r\n');
      const body = bodyIdx === -1 ? '' : raw.slice(bodyIdx + 4);
      resolve({ statusCode, raw, body });
    });
    socket.end(rawRequest);
  });
}

function buildMaskedClientTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8');
  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 1) {
    masked[i] = data[i]! ^ maskKey[i % 4]!;
  }
  if (data.length < 126) {
    return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), maskKey, masked]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 0x80 | 126;
  header.writeUInt16BE(data.length, 2);
  return Buffer.concat([header, maskKey, masked]);
}

function parseServerTextFrames(buf: Buffer): WsServerFrame[] {
  const frames: WsServerFrame[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset]! & 0x0f;
    let payloadLen = buf[offset + 1]! & 0x7f;
    offset += 2;
    if (payloadLen === 126) {
      if (offset + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (offset + 8 > buf.length) break;
      payloadLen = Number(buf.readBigUInt64BE(offset));
      offset += 8;
    }
    if (offset + payloadLen > buf.length) break;
    const body = buf.subarray(offset, offset + payloadLen);
    offset += payloadLen;
    if (opcode === 0x01) {
      frames.push(WsServerFrameSchema.parse(JSON.parse(body.toString('utf8'))));
    }
  }
  return frames;
}

describe('F9 & F10 DaemonServer HTTP Security, Endpoints, M5 Hooks & WebSocket Suite', () => {
  it('binds loopback ephemeral port, manages 0600 daemon.json safely, rejects 0.0.0.0/::, and rolls back on symlink daemon.json', async () => {
    const fx = createFixture();
    try {
      // Reject non-loopback hosts upfront before binding sockets.
      for (const badHost of ['0.0.0.0', '::', '192.168.1.5']) {
        assert.throws(
          () =>
            new DaemonServer({
              daemonToken: fx.daemonToken,
              eventBus: fx.eventBus,
              sqliteWal: true,
              supervisorBackend: 'process_group',
              host: badHost,
              port: 0,
            }),
          (err: unknown) =>
            err instanceof LoopbackSecurityError && err.code === 'INVALID_BIND_HOST',
        );
      }

      const addr = await fx.server.start();
      assert.equal(addr.host, '127.0.0.1');
      assert.ok(addr.port > 0 && addr.port <= 65535);

      if (isPosixPlatform()) {
        const stat = fs.lstatSync(fx.paths.daemonInfoPath);
        assert.equal(stat.mode & 0o777, 0o600);
      }
      const persisted = DaemonInfoSchema.parse(readDaemonInfo(fx.paths));
      assert.equal(persisted.pid, process.pid);
      assert.equal(persisted.port, addr.port);

      // Overwrite daemon.json as a newer daemon instance -> stopping old server MUST NOT clobber it!
      writeDaemonInfo(fx.paths, {
        pid: process.pid + 12345,
        host: '127.0.0.1',
        port: addr.port === 65535 ? 65534 : addr.port + 1,
        startedAt: new Date(Date.now() + 1000).toISOString(),
        version: '0.1.0',
      });

      await fx.server.stop();
      const stillPresent = readDaemonInfo(fx.paths);
      assert.notEqual(stillPresent, null);
      assert.equal(stillPresent?.pid, process.pid + 12345);

      // Clean remove on normal stop when matching.
      const fx2 = createFixture();
      try {
        await fx2.server.start();
        assert.notEqual(readDaemonInfo(fx2.paths), null);
        await fx2.server.stop();
        assert.equal(readDaemonInfo(fx2.paths), null);
      } finally {
        await fx2.cleanup();
      }

      // Symlink daemon.json -> start() rejects AND closes socket cleanly (zero leak).
      const fxSym = createFixture();
      try {
        if (isPosixPlatform()) {
          const target = path.join(fxSym.tmpDir, 'victim.txt');
          fs.writeFileSync(target, 'keep');
          fs.symlinkSync(target, fxSym.paths.daemonInfoPath);
        } else {
          const targetDir = path.join(fxSym.tmpDir, 'victim-dir');
          fs.mkdirSync(targetDir, { recursive: true });
          fs.symlinkSync(targetDir, fxSym.paths.daemonInfoPath, 'junction');
        }
        await assert.rejects(
          () => fxSym.server.start(),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.equal(fxSym.server.isListening, false);
      } finally {
        await fxSym.cleanup();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces rawHeaders Host/Origin 403 and Bearer 401 over real TCP sockets, plus core /api/health, /api/events, /api/daemon/shutdown', async () => {
    let shutdownCalls = 0;
    const fx = createFixture({
      allowedOrigins: ['http://localhost:5173'],
      onShutdownRequested: async () => {
        shutdownCalls += 1;
        await fx.server.stop();
      },
    });
    try {
      const { port } = await fx.server.start();

      // 1. Raw TCP Host smuggling (duplicate Host -> 403 BEFORE auth!)
      const dupHostRes = await sendRawHttp(
        port,
        `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.com\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(dupHostRes.statusCode, 403);

      // Evil Host & wrong-port Host -> 403 even without Authorization header.
      const evilHostRes = await sendRawHttp(
        port,
        `GET /api/health HTTP/1.1\r\nHost: evil.com:${port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(evilHostRes.statusCode, 403);

      // Evil Origin, Origin: null, duplicate Origin -> 403 even with valid Bearer!
      for (const originLines of [
        'Origin: https://evil.com\r\n',
        'Origin: null\r\n',
        `Origin: http://127.0.0.1:${port}\r\nOrigin: https://evil.com\r\n`,
      ]) {
        const res = await sendRawHttp(
          port,
          `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${originLines}Authorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(res.statusCode, 403);
      }

      // Duplicate Authorization header (valid + invalid) -> 401!
      const dupAuthRes = await sendRawHttp(
        port,
        `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nAuthorization: Bearer invalid\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(dupAuthRes.statusCode, 401);
      assert.equal(dupAuthRes.body.includes(fx.daemonToken), false);

      // Unauthenticated unknown route -> 401 (no route discovery!).
      const unauthUnknown = await sendRawHttp(
        port,
        `GET /api/does-not-exist HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(unauthUnknown.statusCode, 401);

      // Malformed / traversal URLs -> 400.
      for (const badPath of ['//evil.com/api/health', '/api/../api/health', '/api/%2e%2e/health']) {
        const res = await sendRawHttp(
          port,
          `GET ${badPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(res.statusCode, 400, `Expected 400 for ${badPath}`);
      }

      // Origin-less valid Bearer + allowed loopback Origin + allowed dev Origin + Tauri WebView2 Origins -> 200.
      for (const originHeader of [
        '',
        `Origin: http://127.0.0.1:${port}\r\n`,
        'Origin: http://localhost:5173\r\n',
        'Origin: http://tauri.localhost\r\n',
        'Origin: https://tauri.localhost\r\n',
        'Origin: tauri://localhost\r\n',
      ]) {
        const res = await sendRawHttp(
          port,
          `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${originHeader}Authorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(res.statusCode, 200);
        const parsed = HealthResponseSchema.parse(JSON.parse(res.body));
        assert.equal(parsed.ok, true);
        assert.equal(parsed.sqliteWal, true);
        assert.equal(parsed.pid, process.pid);
        assert.equal(parsed.latestSeqId, 0);
        assert.equal(parsed.daemonInstanceId, fx.server.instanceId);
        assert.ok(
          typeof parsed.daemonInstanceId === 'string' && parsed.daemonInstanceId.length > 0,
        );
        if (originHeader.length > 0) {
          const expectedOrigin = originHeader.slice('Origin: '.length).trim();
          assert.match(
            res.raw,
            new RegExp(
              `\\r\\nAccess-Control-Allow-Origin: ${expectedOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r\\n`,
              'i',
            ),
          );
          assert.match(res.raw, /\r\nVary: Origin\r\n/i);
        }
      }

      // Trusted Tauri CORS preflight OPTIONS /api/health without Bearer -> 204 + CORS headers.
      const tauriPreflight = await sendRawHttp(
        port,
        `OPTIONS /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://tauri.localhost\r\nAccess-Control-Request-Method: GET\r\nAccess-Control-Request-Headers: Authorization, Content-Type\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(tauriPreflight.statusCode, 204);
      assert.match(
        tauriPreflight.raw,
        /\r\nAccess-Control-Allow-Origin: http:\/\/tauri\.localhost\r\n/i,
      );
      assert.match(
        tauriPreflight.raw,
        /\r\nAccess-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS\r\n/i,
      );
      assert.match(
        tauriPreflight.raw,
        /\r\nAccess-Control-Allow-Headers: Authorization, Content-Type\r\n/i,
      );
      assert.match(tauriPreflight.raw, /\r\nAccess-Control-Max-Age: 600\r\n/i);
      assert.match(tauriPreflight.raw, /\r\nVary: Origin\r\n/i);

      // Origin-less OPTIONS /api/health without Bearer keeps existing 401 behavior; evil Origin -> 403.
      const originlessOptions = await sendRawHttp(
        port,
        `OPTIONS /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(originlessOptions.statusCode, 401);

      const evilOptions = await sendRawHttp(
        port,
        `OPTIONS /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.com\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(evilOptions.statusCode, 403);

      // Authenticated 404 & 405 with Allow header.
      const notFoundRes = await sendRawHttp(
        port,
        `GET /api/missing HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(notFoundRes.statusCode, 404);

      const methodNotAllowed = await sendRawHttp(
        port,
        `POST /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(methodNotAllowed.statusCode, 405);
      assert.match(methodNotAllowed.raw, /Allow: GET/i);

      // GET /api/events pagination & strict query validation.
      for (let i = 1; i <= 5; i += 1) {
        fx.eventBus.publish({ event_type: 'test.ev', payload: { idx: i } });
      }
      const eventsOk = await sendRawHttp(
        port,
        `GET /api/events?after_seq=2&limit=2 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(eventsOk.statusCode, 200);
      const eventsPage = EventsPageResponseSchema.parse(JSON.parse(eventsOk.body));
      assert.deepEqual(
        eventsPage.events.map((e) => e.seq_id),
        [3, 4],
      );
      assert.equal(eventsPage.latestSeqId, 5);

      for (const badQuery of [
        '?after_seq=-1',
        '?after_seq=abc',
        '?after_seq=1.5',
        '?after_seq=9007199254740992',
        '?after_seq=0&after_seq=1',
        '?limit=0',
        '?limit=5001',
        '?limit=1&limit=2',
      ]) {
        const res = await sendRawHttp(
          port,
          `GET /api/events${badQuery} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(res.statusCode, 400, `Expected 400 for /api/events${badQuery}`);
      }

      // POST /api/daemon/shutdown flushes 200 completely before server closes & calls hook once.
      const shutdownRes = await sendRawHttp(
        port,
        `POST /api/daemon/shutdown HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      assert.equal(shutdownRes.statusCode, 200);
      assert.deepEqual(JSON.parse(shutdownRes.body), {
        ok: true,
        shuttingDown: true,
        pid: process.pid,
      });

      // Wait briefly for scheduled shutdown to complete.
      const deadline = Date.now() + 2000;
      while (fx.server.isListening && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(fx.server.isListening, false);
      assert.equal(shutdownCalls, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it('supports M5 authenticated :param routes and custom-auth /mcp routes with error isolation', async () => {
    const fx = createFixture();
    try {
      const sessionMcpToken = crypto.randomBytes(24).toString('hex');

      fx.server.registerAuthenticatedRoute('GET', '/api/driver-runs/:runId', (ctx) => {
        ctx.sendJson(200, { runId: ctx.params['runId'] });
      });

      fx.server.registerAuthenticatedRoute('GET', '/api/boom', async () => {
        throw new Error(`secret crash ${fx.daemonToken}`);
      });

      fx.server.registerAuthenticatedRoute('POST', '/api/custom-err', async () => {
        throw new HttpRequestError(409, 'ALREADY_RESOLVED', 'Permission already resolved.');
      });

      // M5 /mcp custom auth: Host + Origin enforced by M3, master daemon_token REJECTED by handler!
      fx.server.registerCustomAuthRoute(['POST', 'GET', 'DELETE'], '/mcp', async (ctx) => {
        const authHeader = ctx.req.headers.authorization;
        if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
          ctx.sendError(401, 'MCP_UNAUTHORIZED', 'Missing session MCP token.');
          return;
        }
        const candidate = authHeader.slice('Bearer '.length);
        if (timingSafeTokenEqual(candidate, fx.daemonToken)) {
          ctx.sendError(
            403,
            'MASTER_TOKEN_FORBIDDEN',
            'Master daemon token is not allowed on /mcp.',
          );
          return;
        }
        if (!timingSafeTokenEqual(candidate, sessionMcpToken)) {
          ctx.sendError(401, 'MCP_UNAUTHORIZED', 'Invalid session MCP token.');
          return;
        }
        const body = await ctx.readJsonBody<Record<string, unknown>>({ allowEmpty: true });
        ctx.sendJson(200, { ok: true, method: ctx.method, body: body ?? null });
      });

      // Duplicate & mixed-auth registration must throw immediately.
      assert.throws(() =>
        fx.server.registerAuthenticatedRoute('GET', '/api/driver-runs/:otherId', () => {}),
      );
      assert.throws(() => fx.server.registerAuthenticatedRoute('PUT', '/mcp', () => {}));

      const { port } = await fx.server.start();

      // Authenticated :param route works & decodes URL segment.
      const runRes = await sendRawHttp(
        port,
        `GET /api/driver-runs/run%2042 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(runRes.statusCode, 200);
      assert.deepEqual(JSON.parse(runRes.body), { runId: 'run 42' });

      // /mcp rejects evil Origin with 403 via M3 guard BEFORE custom handler runs!
      const mcpEvilOrigin = await sendRawHttp(
        port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.com\r\nAuthorization: Bearer ${sessionMcpToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      assert.equal(mcpEvilOrigin.statusCode, 403);

      // /mcp rejects master daemon_token (403) and accepts sessionMcpToken (200)!
      const mcpMasterToken = await sendRawHttp(
        port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      assert.equal(mcpMasterToken.statusCode, 403);

      const mcpSessionOk = await sendRawHttp(
        port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${sessionMcpToken}\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{"a":true}`,
      );
      assert.equal(mcpSessionOk.statusCode, 200);
      assert.deepEqual(JSON.parse(mcpSessionOk.body), {
        ok: true,
        method: 'POST',
        body: { a: true },
      });

      // Unexpected handler throw returns sanitized 500 with ZERO stack/token leakage.
      const boomStderr: string[] = [];
      const origWrite = process.stderr.write;
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        boomStderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      let boomRes;
      try {
        boomRes = await sendRawHttp(
          port,
          `GET /api/boom HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
      } finally {
        process.stderr.write = origWrite;
      }
      assert.equal(boomRes.statusCode, 500);
      assert.equal(boomRes.body.includes(fx.daemonToken), false);
      assert.equal(boomRes.body.includes('secret crash'), false);
      assert.match(
        boomStderr.join(''),
        /agent-delegate-daemon route error: method=GET path=\/api\/boom/,
      );

      // HttpRequestError maps cleanly to 409.
      const conflictRes = await sendRawHttp(
        port,
        `POST /api/custom-err HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(conflictRes.statusCode, 409);
    } finally {
      await fx.cleanup();
    }
  });

  it('enforces WebSocket pre-upgrade security, header auth, browser first-frame auth (1008 + timeout + coalesced packets), and clean stop()', async () => {
    const fx = createFixture({ wsAuthTimeoutMs: 120, wsMaxAuthFrameBytes: 256 });
    try {
      fx.eventBus.publish({ event_type: 'seed.one', payload: { n: 1 } });
      fx.eventBus.publish({ event_type: 'seed.two', payload: { n: 2 } });

      const { port } = await fx.server.start();
      const wsKey = crypto.randomBytes(16).toString('base64');

      // 1. Pre-upgrade raw rejections: bad Host (403), bad Origin (403), legacy Sec-WebSocket-Origin (403),
      //    wrong path (404), ?token= (400), bad after_seq (400), version 8 (400), bad Bearer (401).
      const preUpgradeCases: Array<[string, string[], number, string]> = [
        ['/ws', ['Host: evil.com:' + port], 403, 'bad Host'],
        ['/ws', [`Host: 127.0.0.1:${port}`, 'Origin: https://evil.com'], 403, 'bad Origin'],
        ['/ws', [`Host: 127.0.0.1:${port}`, 'Origin: null'], 403, 'null Origin'],
        [
          '/ws',
          [`Host: 127.0.0.1:${port}`, 'Sec-WebSocket-Origin: https://evil.com'],
          403,
          'legacy Sec-WebSocket-Origin',
        ],
        ['/other', [`Host: 127.0.0.1:${port}`], 404, 'wrong path'],
        [`/ws?token=${fx.daemonToken}`, [`Host: 127.0.0.1:${port}`], 400, 'token in query'],
        ['/ws?after_seq=-1', [`Host: 127.0.0.1:${port}`], 400, 'negative after_seq'],
        ['/ws?after_seq=1&after_seq=2', [`Host: 127.0.0.1:${port}`], 400, 'duplicate after_seq'],
        [
          '/ws',
          [`Host: 127.0.0.1:${port}`, 'Authorization: Bearer wrong-token'],
          401,
          'invalid Bearer header',
        ],
      ];

      for (const [reqPath, hdrs, expectedCode, label] of preUpgradeCases) {
        const res = await sendRawHttp(
          port,
          `GET ${reqPath} HTTP/1.1\r\n${hdrs.join('\r\n')}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
        assert.equal(res.statusCode, expectedCode, `Expected ${expectedCode} for ${label}`);
      }

      // Legacy Sec-WebSocket-Version: 8 without evil origin -> 400.
      const v8Res = await sendRawHttp(
        port,
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 8\r\n\r\n`,
      );
      assert.equal(v8Res.statusCode, 400);

      // 2. Header Auth (`/ws?after_seq=0`): immediately authenticates, replays 1..2, answers ping, streams live 3.
      const headerWs = new WebSocket(`ws://127.0.0.1:${port}/ws?after_seq=0`, {
        headers: { Authorization: `Bearer ${fx.daemonToken}` },
      });
      const headerFrames: WsServerFrame[] = [];
      await new Promise<void>((resolve, reject) => {
        headerWs.on('error', reject);
        headerWs.on('message', (raw) => {
          const frame = WsServerFrameSchema.parse(JSON.parse(raw.toString('utf8')));
          headerFrames.push(frame);
          if (frame.type === 'replay_complete') {
            headerWs.send(JSON.stringify({ type: 'ping' }));
          } else if (frame.type === 'pong') {
            fx.eventBus.publish({ event_type: 'live.three', payload: { n: 3 } });
          } else if (frame.type === 'event' && frame.event.seq_id === 3) {
            resolve();
          }
        });
      });
      assert.deepEqual(headerFrames[0], {
        type: 'authenticated',
        latest_seq_id: 2,
        daemonInstanceId: fx.server.instanceId,
      });
      assert.deepEqual(
        headerFrames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        [1, 2, 3],
      );
      headerWs.close(1000);
      await new Promise<void>((r) => headerWs.once('close', () => r()));

      // 3. Browser First-Frame Auth (with allowed Origin, NO Authorization header):
      //    Verify auth.after_seq overrides query ?after_seq=0!
      const browserWs = new WebSocket(`ws://127.0.0.1:${port}/ws?after_seq=0`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      const browserFrames: WsServerFrame[] = [];
      await new Promise<void>((resolve, reject) => {
        browserWs.on('error', reject);
        browserWs.on('open', () => {
          browserWs.send(JSON.stringify({ type: 'auth', token: fx.daemonToken, after_seq: 2 }));
        });
        browserWs.on('message', (raw) => {
          const frame = WsServerFrameSchema.parse(JSON.parse(raw.toString('utf8')));
          browserFrames.push(frame);
          if (frame.type === 'replay_complete') {
            resolve();
          }
        });
      });
      assert.deepEqual(browserFrames[0], {
        type: 'authenticated',
        latest_seq_id: 3,
        daemonInstanceId: fx.server.instanceId,
      });
      // Because auth.after_seq=2 overrode query after_seq=0, ONLY seq 3 was replayed!
      assert.deepEqual(
        browserFrames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        [3],
      );
      browserWs.close(1000);
      await new Promise<void>((r) => browserWs.once('close', () => r()));

      // 4. First-Frame Auth rejections MUST all close with 1008 and emit ZERO frames!
      const firstFrameRejectCases: Array<[string, (ws: WebSocket) => void]> = [
        ['invalid token', (ws) => ws.send(JSON.stringify({ type: 'auth', token: 'wrong-secret' }))],
        ['ping first frame', (ws) => ws.send(JSON.stringify({ type: 'ping' }))],
        [
          'subscribe first frame',
          (ws) => ws.send(JSON.stringify({ type: 'subscribe', after_seq: 0 })),
        ],
        ['invalid JSON', (ws) => ws.send('{bad json')],
        ['binary first frame', (ws) => ws.send(Buffer.from('{"type":"auth"}'), { binary: true })],
        [
          'oversized auth frame (> 256 bytes)',
          (ws) => ws.send(JSON.stringify({ type: 'auth', token: 'a'.repeat(300) })),
        ],
        [
          'auth timeout with concurrent event published (zero leakage!)',
          () => {
            fx.eventBus.publish({ event_type: 'secret.during.unauth', payload: { leaked: false } });
          },
        ],
      ];

      for (const [label, trigger] of firstFrameRejectCases) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Origin: `http://127.0.0.1:${port}` },
        });
        const leakedFrames: string[] = [];
        const closeCode = await new Promise<number>((resolve, reject) => {
          ws.on('error', reject);
          ws.on('message', (data) => leakedFrames.push(data.toString('utf8')));
          ws.on('open', () => trigger(ws));
          ws.on('close', (code) => resolve(code));
        });
        assert.equal(closeCode, 1008, `Expected close code 1008 for ${label}`);
        assert.deepEqual(leakedFrames, [], `Expected ZERO frames before close for ${label}`);
      }

      // 5. Coalesced TCP packet [bad-auth, valid-auth] -> MUST close 1008 and NEVER authenticate!
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port });
        const key = crypto.randomBytes(16).toString('base64');
        let upgraded = false;
        let receivedAfterUpgrade = Buffer.alloc(0);
        sock.on('error', reject);
        sock.on('data', (chunk) => {
          if (!upgraded) {
            const idx = chunk.indexOf('\r\n\r\n');
            if (idx !== -1) {
              upgraded = true;
              receivedAfterUpgrade = Buffer.concat([receivedAfterUpgrade, chunk.subarray(idx + 4)]);
              const badFrame = buildMaskedClientTextFrame(
                JSON.stringify({ type: 'auth', token: 'bad-first' }),
              );
              const goodFrame = buildMaskedClientTextFrame(
                JSON.stringify({ type: 'auth', token: fx.daemonToken }),
              );
              sock.write(Buffer.concat([badFrame, goodFrame]));
            }
          } else {
            receivedAfterUpgrade = Buffer.concat([receivedAfterUpgrade, chunk]);
          }
        });
        sock.on('end', () => {
          const textFrames = parseServerTextFrames(receivedAfterUpgrade);
          assert.deepEqual(
            textFrames,
            [],
            'Coalesced [bad-auth, valid-auth] must emit ZERO text frames',
          );
          // Verify close frame carries code 1008 (0x03 0xF0)
          assert.equal(receivedAfterUpgrade[0], 0x88);
          assert.equal(receivedAfterUpgrade.readUInt16BE(2), 1008);
          resolve();
        });
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });

      // 6. Coalesced TCP packet [valid-auth, ping] -> receives `authenticated` then `pong` cleanly!
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port });
        const key = crypto.randomBytes(16).toString('base64');
        let upgraded = false;
        let receivedAfterUpgrade = Buffer.alloc(0);
        sock.on('error', reject);
        sock.on('data', (chunk) => {
          if (!upgraded) {
            const idx = chunk.indexOf('\r\n\r\n');
            if (idx !== -1) {
              upgraded = true;
              receivedAfterUpgrade = Buffer.concat([receivedAfterUpgrade, chunk.subarray(idx + 4)]);
              const goodFrame = buildMaskedClientTextFrame(
                JSON.stringify({ type: 'auth', token: fx.daemonToken }),
              );
              const pingFrame = buildMaskedClientTextFrame(JSON.stringify({ type: 'ping' }));
              sock.write(Buffer.concat([goodFrame, pingFrame]));
            }
          } else {
            receivedAfterUpgrade = Buffer.concat([receivedAfterUpgrade, chunk]);
            const frames = parseServerTextFrames(receivedAfterUpgrade);
            if (frames.length >= 2) {
              assert.equal(frames[0]?.type, 'authenticated');
              assert.deepEqual(frames[1], { type: 'pong' });
              sock.end();
              resolve();
            }
          }
        });
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });

      // 7. Server stop() with active pending-auth WS + authenticated WS + keep-alive HTTP resolves promptly with 1001!
      const pendingWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const authedWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Authorization: `Bearer ${fx.daemonToken}` },
      });
      await Promise.all([
        new Promise<void>((r) => pendingWs.once('open', () => r())),
        new Promise<void>((r) => authedWs.once('message', () => r())),
      ]);
      const keepAliveSock = net.connect({ host: '127.0.0.1', port });
      await new Promise<void>((r) => keepAliveSock.once('connect', () => r()));
      keepAliveSock.write(
        `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: keep-alive\r\n\r\n`,
      );
      await new Promise<void>((r) => keepAliveSock.once('data', () => r()));

      const pendingCloseP = new Promise<number>((r) => pendingWs.once('close', (c) => r(c)));
      const authedCloseP = new Promise<number>((r) => authedWs.once('close', (c) => r(c)));

      const stopStart = performance.now();
      await fx.server.stop();
      const stopElapsed = performance.now() - stopStart;
      assert.ok(stopElapsed < 1500, `Expected fast server.stop(), took ${stopElapsed}ms`);
      assert.equal(await pendingCloseP, 1001);
      assert.equal(await authedCloseP, 1001);
      keepAliveSock.destroy();
    } finally {
      await fx.cleanup();
    }
  });

  it('returns 403 FORBIDDEN_HOST JSON on HTTP/1.1 missing Host, closes TCP sockets with Connection: close on slow-drip 413, and aggregates 405 Allow across overlapping static/param routes', async () => {
    const fx = createFixture();
    try {
      fx.server.registerAuthenticatedRoute('GET', '/api/items/special', (ctx) => {
        ctx.sendJson(200, { kind: 'static' });
      });
      fx.server.registerAuthenticatedRoute('POST', '/api/items/:id', (ctx) => {
        ctx.sendJson(200, { kind: 'param', id: ctx.params['id'] });
      });
      fx.server.registerCustomAuthRoute('GET', '/custom/special', (ctx) => {
        ctx.sendJson(200, { kind: 'custom-static' });
      });
      fx.server.registerAuthenticatedRoute('POST', '/custom/:id', (ctx) => {
        ctx.sendJson(200, { kind: 'bearer-param', id: ctx.params['id'] });
      });
      fx.server.registerAuthenticatedRoute('POST', '/api/small-body', async (ctx) => {
        await ctx.readJsonBody({ maxBytes: 32 });
        ctx.sendJson(200, { ok: true });
      });

      const { port } = await fx.server.start();

      // Defect 1 regression: HTTP/1.1 missing Host returns JSON 403 FORBIDDEN_HOST (not Node default 400).
      for (const authLine of ['', `Authorization: Bearer ${fx.daemonToken}\r\n`]) {
        const missingHost = await sendRawHttp(
          port,
          `GET /api/health HTTP/1.1\r\n${authLine}Connection: close\r\n\r\n`,
        );
        assert.equal(missingHost.statusCode, 403);
        const parsed = JSON.parse(missingHost.body) as { code: string };
        assert.equal(parsed.code, 'FORBIDDEN_HOST');
      }

      // Defect 4 regression (Content-Length slow-drip): client sends only 10/1000000 bytes without ending socket;
      // server MUST emit 413 with Connection: close and close the TCP socket itself!
      const slowDripContentLength = await new Promise<{ raw: string; closedByServer: boolean }>(
        (resolve, reject) => {
          const sock = net.connect({ host: '127.0.0.1', port });
          const chunks: Buffer[] = [];
          let closedByServer = false;
          const timer = setTimeout(() => {
            sock.destroy();
            resolve({ raw: Buffer.concat(chunks).toString('utf8'), closedByServer });
          }, 1500);
          sock.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          sock.on('data', (c) => chunks.push(c));
          sock.on('end', () => {
            closedByServer = true;
            clearTimeout(timer);
            sock.destroy();
            resolve({ raw: Buffer.concat(chunks).toString('utf8'), closedByServer });
          });
          sock.write(
            `POST /api/daemon/shutdown HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nContent-Length: 1000000\r\nConnection: keep-alive\r\n\r\n0123456789`,
          );
        },
      );
      assert.match(slowDripContentLength.raw, /^HTTP\/1\.1 413 /);
      assert.match(slowDripContentLength.raw, /\r\nConnection: close\r\n/i);
      assert.equal(
        slowDripContentLength.closedByServer,
        true,
        'Server must close TCP socket on 413 Content-Length slow-drip',
      );

      // Defect 4 regression (chunked streaming slow-drip exceeding maxBytes=32 without final 0-chunk).
      const slowDripChunked = await new Promise<{ raw: string; closedByServer: boolean }>(
        (resolve, reject) => {
          const sock = net.connect({ host: '127.0.0.1', port });
          const chunks: Buffer[] = [];
          let closedByServer = false;
          const timer = setTimeout(() => {
            sock.destroy();
            resolve({ raw: Buffer.concat(chunks).toString('utf8'), closedByServer });
          }, 1500);
          sock.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          sock.on('data', (c) => chunks.push(c));
          sock.on('end', () => {
            closedByServer = true;
            clearTimeout(timer);
            sock.destroy();
            resolve({ raw: Buffer.concat(chunks).toString('utf8'), closedByServer });
          });
          const payload = 'x'.repeat(64);
          sock.write(
            `POST /api/small-body HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n${payload.length.toString(16)}\r\n${payload}\r\n`,
          );
        },
      );
      assert.match(slowDripChunked.raw, /^HTTP\/1\.1 413 /);
      assert.match(slowDripChunked.raw, /\r\nConnection: close\r\n/i);
      assert.equal(
        slowDripChunked.closedByServer,
        true,
        'Server must close TCP socket on 413 streaming slow-drip',
      );

      // Defect 5 regression: overlapping static + param routes aggregate all allowed methods in 405 Allow.
      const staticGet = await sendRawHttp(
        port,
        `GET /api/items/special HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(staticGet.statusCode, 200);
      assert.deepEqual(JSON.parse(staticGet.body), { kind: 'static' });

      const paramPost = await sendRawHttp(
        port,
        `POST /api/items/special HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(paramPost.statusCode, 200);
      assert.deepEqual(JSON.parse(paramPost.body), { kind: 'param', id: 'special' });

      const overlap405 = await sendRawHttp(
        port,
        `DELETE /api/items/special HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(overlap405.statusCode, 405);
      assert.match(overlap405.raw, /\r\nAllow: GET, POST\r\n/i);

      // Mixed-auth overlap conservatively requires daemon_bearer on 405 (unauthenticated -> 401).
      const mixedUnauth = await sendRawHttp(
        port,
        `DELETE /custom/special HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(mixedUnauth.statusCode, 401);

      const mixedAuth = await sendRawHttp(
        port,
        `DELETE /custom/special HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(mixedAuth.statusCode, 405);
      assert.match(mixedAuth.raw, /\r\nAllow: GET, POST\r\n/i);
    } finally {
      await fx.cleanup();
    }
  });

  it('clears WsController terminateTimer on 1008 auth rejection close and server.stop(), and aborts cleanly on stop() during start()', async () => {
    // Defect 2 regression: verify ZERO leaked terminateTimers after rejected first-frame auth closures
    // (use distinctive 27_123ms grace so it never collides with ws internal 30_000ms closeTimeout).
    const LONG_GRACE_MS = 27_123;
    const fxTimer = createFixture({ wsCloseGraceMs: LONG_GRACE_MS });
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const liveLongTimers = new Set<ReturnType<typeof setTimeout>>();
    let createdLongTimers = 0;

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetTimeout(
        (...cbArgs: unknown[]) => {
          liveLongTimers.delete(handle);
          fn(...cbArgs);
        },
        delay,
        ...args,
      );
      if (delay === LONG_GRACE_MS) {
        createdLongTimers += 1;
        liveLongTimers.add(handle);
      }
      return handle;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        liveLongTimers.delete(id);
      }
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const { port } = await fxTimer.server.start();

      // Open 10 unauthenticated WS sockets, reject all 10 with 1008, await clean close on all 10.
      await Promise.all(
        Array.from(
          { length: 10 },
          () =>
            new Promise<void>((resolve, reject) => {
              const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
                headers: { Origin: `http://127.0.0.1:${port}` },
              });
              ws.on('error', reject);
              ws.on('open', () => {
                ws.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }));
              });
              ws.on('close', (code) => {
                assert.equal(code, 1008);
                resolve();
              });
            }),
        ),
      );
      await new Promise((r) => origSetTimeout(r, 30));
      assert.equal(
        createdLongTimers,
        10,
        `Expected 10 terminateTimers to be scheduled, saw ${createdLongTimers}`,
      );
      assert.equal(
        liveLongTimers.size,
        0,
        `Expected 0 leaked terminateTimers after 1008 closures, found ${liveLongTimers.size}`,
      );

      // Also verify server.stop() -> closeAll() clears an armed terminateTimer on a wedged peer
      // that ignores the 1008 close frame without sending its close ack until teardown.
      const wedgedSock = net.connect({ host: '127.0.0.1', port });
      try {
        await new Promise<void>((resolve, reject) => {
          const key = crypto.randomBytes(16).toString('base64');
          let upgraded = false;
          wedgedSock.on('error', reject);
          wedgedSock.on('data', (chunk) => {
            if (!upgraded) {
              const idx = chunk.indexOf('\r\n\r\n');
              if (idx !== -1) {
                upgraded = true;
                wedgedSock.write(
                  buildMaskedClientTextFrame(JSON.stringify({ type: 'auth', token: 'wrong' })),
                );
              }
            } else {
              // Received 1008 close frame from server; deliberately do NOT close socket yet!
              resolve();
            }
          });
          wedgedSock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        assert.equal(
          liveLongTimers.size,
          1,
          'Expected 1 armed terminateTimer for wedged 1008 peer',
        );

        const stopP = fxTimer.server.stop();
        // Close wedged client socket shortly after stop() starts so closeAll finishes immediately.
        origSetTimeout(() => wedgedSock.destroy(), 20);
        await stopP;
        assert.equal(
          liveLongTimers.size,
          0,
          `Expected 0 leaked timers after server.stop(), found ${liveLongTimers.size}`,
        );
      } finally {
        wedgedSock.destroy();
      }
    } finally {
      for (const h of liveLongTimers) {
        origClearTimeout(h);
      }
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      await fxTimer.cleanup();
    }

    // Defect 3 regression: stop() invoked synchronously while start() is in 'starting' state
    // MUST abort start(), release the bound port immediately, and leave zero daemon.json behind.
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const reservedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    const fxRace = createFixture({ port: reservedPort });
    try {
      const startP = fxRace.server.start();
      const stopP = fxRace.server.stop();
      const [startResult, stopResult] = await Promise.allSettled([startP, stopP]);
      assert.equal(
        startResult.status,
        'rejected',
        'start() must reject when aborted by concurrent stop()',
      );
      assert.equal(stopResult.status, 'fulfilled', 'stop() must resolve cleanly');
      assert.equal(fxRace.server.isListening, false);
      assert.equal(fxRace.server.address, null);
      assert.equal(readDaemonInfo(fxRace.paths), null);

      // Calling stop() a second time remains cleanly stopped.
      await fxRace.server.stop();
      assert.equal(fxRace.server.isListening, false);

      // Prove port was actually released by immediately re-binding reservedPort!
      const rebind = net.createServer();
      await new Promise<void>((resolve, reject) => {
        rebind.once('error', reject);
        rebind.listen(reservedPort, '127.0.0.1', () => resolve());
      });
      await new Promise<void>((r) => rebind.close(() => r()));
    } finally {
      await fxRace.cleanup();
    }
  });

  it('AD-04 & AD-18: generates distinct daemonInstanceId across DaemonServer restarts and allows Tauri WebView2 POST/PUT + CORS preflight', async () => {
    const fx1 = createFixture();
    const fx2 = createFixture();
    try {
      assert.notEqual(fx1.server.instanceId, fx2.server.instanceId);

      fx1.server.registerAuthenticatedRoute(
        ['POST', 'PUT'],
        '/api/workspaces/:workspaceId/diff/decision',
        async (ctx) => {
          const body = await ctx.readJsonBody<{ decision?: string }>();
          ctx.sendJson(200, { ok: true, decision: body.decision ?? null });
        },
      );

      const { port: port1 } = await fx1.server.start();
      const { port: port2 } = await fx2.server.start();

      // Verify /api/health returns distinct daemonInstanceId across separate server instances.
      const h1 = await sendRawHttp(
        port1,
        `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port1}\r\nAuthorization: Bearer ${fx1.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      const h2 = await sendRawHttp(
        port2,
        `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port2}\r\nAuthorization: Bearer ${fx2.daemonToken}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(h1.statusCode, 200);
      assert.equal(h2.statusCode, 200);
      const parsed1 = HealthResponseSchema.parse(JSON.parse(h1.body));
      const parsed2 = HealthResponseSchema.parse(JSON.parse(h2.body));
      assert.equal(parsed1.daemonInstanceId, fx1.server.instanceId);
      assert.equal(parsed2.daemonInstanceId, fx2.server.instanceId);
      assert.notEqual(parsed1.daemonInstanceId, parsed2.daemonInstanceId);

      // Verify Tauri WebView2 Origins (http://tauri.localhost, https://tauri.localhost, tauri://localhost)
      // pass CORS preflight and authenticated POST/PUT mutations cleanly (AD-18).
      for (const origin of [
        'http://tauri.localhost',
        'https://tauri.localhost',
        'tauri://localhost',
      ]) {
        const preflight = await sendRawHttp(
          port1,
          `OPTIONS /api/workspaces/ws_1/diff/decision HTTP/1.1\r\nHost: 127.0.0.1:${port1}\r\nOrigin: ${origin}\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: Authorization, Content-Type\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(preflight.statusCode, 204);
        assert.match(
          preflight.raw,
          new RegExp(
            `\\r\\nAccess-Control-Allow-Origin: ${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r\\n`,
            'i',
          ),
        );

        const payload = JSON.stringify({ decision: 'keep' });
        const postRes = await sendRawHttp(
          port1,
          `POST /api/workspaces/ws_1/diff/decision HTTP/1.1\r\nHost: 127.0.0.1:${port1}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${fx1.daemonToken}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
        );
        assert.equal(postRes.statusCode, 200);
        assert.deepEqual(JSON.parse(postRes.body), { ok: true, decision: 'keep' });
        assert.match(
          postRes.raw,
          new RegExp(
            `\\r\\nAccess-Control-Allow-Origin: ${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r\\n`,
            'i',
          ),
        );
      }
    } finally {
      await fx1.cleanup();
      await fx2.cleanup();
    }
  });
});
