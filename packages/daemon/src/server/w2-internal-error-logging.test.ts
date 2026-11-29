import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { HttpRequestError } from './http-utils.js';
import { redactSecrets, formatRouteErrorLine, writeStderrLine } from './log-redaction.js';
import { DaemonServer } from './daemon-server.js';

// ---------------------------------------------------------------------------
// Wave 2 / L3 — unhandled route errors (HTTP 500) emit exactly ONE secret-redacted stderr line.
//
// The generic 500 body is a deliberate security posture and must stay byte-identical
// (`daemon-server.ts`: "Never leak stack traces, internal error details, or secrets in 500
// responses"). The operator-facing diagnostic goes to stderr ONLY, immediately before the
// body is sent, and must never contain the daemon token, a session MCP token, a Bearer
// credential, a `token=`/`"token":"…"` pair, or anything from the query string.
// ---------------------------------------------------------------------------

/** Pre-fix body, captured byte-for-byte from `sendApiError(res, 500, 'INTERNAL_ERROR', …)`. */
const GENERIC_500_BODY =
  '{"code":"INTERNAL_ERROR","message":"An unexpected internal server error occurred.","error":"INTERNAL_ERROR"}';

const HEX_TOKEN_A = 'a'.repeat(64);
const HEX_TOKEN_B = 'b'.repeat(64);

function createFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-l3-'));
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
  });
  const cleanup = async (): Promise<void> => {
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

function sendRawHttp(port: number, rawRequest: string): Promise<{ statusCode: number; body: string }> {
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
      resolve({ statusCode, body: bodyIdx === -1 ? '' : raw.slice(bodyIdx + 4) });
    });
    socket.end(rawRequest);
  });
}

/** Captures every `process.stderr.write` call made while `fn` runs (restored in `finally`). */
async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[]; raw: string }> {
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => {
    writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Buffer).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  let result: T;
  try {
    result = await fn();
  } finally {
    process.stderr.write = originalWrite;
  }
  const raw = writes.join('');
  return { result, lines: raw.split('\n').filter((l) => l.length > 0), raw };
}

describe('W2 L3: unhandled route errors log exactly one secret-redacted stderr line (500 body unchanged)', () => {
  it('redactSecrets: removes exact secrets, Bearer credentials, token=/JSON pairs and long opaque hex/base64url values', () => {
    // 1. Exact secret values, anywhere.
    assert.equal(redactSecrets(`x ${HEX_TOKEN_A} y`, { secrets: [HEX_TOKEN_A] }), 'x [REDACTED] y');
    assert.equal(redactSecrets('nothing here', { secrets: [HEX_TOKEN_A] }), 'nothing here');
    assert.equal(redactSecrets('undefined/null secrets are ignored', { secrets: [undefined, ''] }), 'undefined/null secrets are ignored');

    // 2. Bearer credentials (any scheme case).
    assert.equal(redactSecrets('Authorization: Bearer abc.DEF-123'), 'Authorization: Bearer [REDACTED]');
    assert.equal(redactSecrets('bearer tok,"x"'), 'Bearer [REDACTED],"x"');

    // 3. token= / "token":"…" / "mcpToken":"…" pairs.
    assert.equal(redactSecrets('?token=abcd1234&x=1'), '?token=[REDACTED]&x=1');
    assert.equal(redactSecrets('body {"token":"abcd1234"} ok'), 'body {"token":"[REDACTED]"} ok');
    assert.equal(redactSecrets('cfg {"mcpToken": "abcd1234"} ok'), 'cfg {"mcpToken": "[REDACTED]"} ok');
    assert.equal(redactSecrets('{"daemon_token":"abcd1234"}'), '{"daemon_token":"[REDACTED]"}');
    assert.equal(redactSecrets('password=hunter2 user=bob'), 'password=[REDACTED] user=bob');

    // 4. Long opaque values (the daemon_token / sessionMcpToken hex shape and the opencode password shape).
    assert.equal(redactSecrets(`session ${HEX_TOKEN_B} ready`), 'session [REDACTED] ready');
    assert.equal(redactSecrets('pw AvQ9s8wJx2Lm3Np4Rq7St8Uv'), 'pw [REDACTED]');
    // Short / ordinary words are NOT touched.
    assert.equal(redactSecrets('ENOTDIR: not a directory, lstat /home/u/x'), 'ENOTDIR: not a directory, lstat /home/u/x');
    assert.equal(redactSecrets('deadbeef cafebabe'), 'deadbeef cafebabe');
    // Home / tmp paths, mkdtemp suffixes, hyphen-joined words and UUID runIds stay readable (dispatch: home paths OK to keep).
    assert.equal(
      redactSecrets('Refusing: /tmp/ad-w2-w2-tmp/ad-m6w4-codex-home-DLme5J/home/.codex'),
      'Refusing: /tmp/ad-w2-w2-tmp/ad-m6w4-codex-home-DLme5J/home/.codex',
    );
    assert.equal(redactSecrets('run 3f2a9c1e-7b4d-4e8a-9c2d-1a2b3c4d5e6f stopped'), 'run 3f2a9c1e-7b4d-4e8a-9c2d-1a2b3c4d5e6f stopped');

    // 5. maxLength truncation.
    assert.equal(redactSecrets('abcdef', { maxLength: 3 }), 'abc…');
    assert.equal(redactSecrets('abc', { maxLength: 3 }), 'abc');
  });

  it('formatRouteErrorLine: method + pathname (no query), name, code, message and a 3-frame stack head on ONE line', () => {
    const err = Object.assign(new Error('boom /x'), { code: 'EIO' });
    const line = formatRouteErrorLine({ method: 'POST', pathname: '/api/x', error: err });
    assert.ok(line.startsWith('agent-delegate-daemon route error: method=POST path=/api/x name=Error code=EIO message=boom /x stack=['), line);
    assert.equal(line.includes('\n'), false, 'must be one line');
    const frames = /stack=\[(.*)\]$/.exec(line);
    assert.ok(frames, 'stack section present');
    const frameList = frames[1].split(' | ');
    assert.equal(frameList.length, 3, `exactly 3 frames: ${frames[1]}`);
    // Non-Error throwables.
    assert.equal(formatRouteErrorLine({ method: 'GET', pathname: '/p', error: 'plain string' }), 'agent-delegate-daemon route error: method=GET path=/p name=string message=plain string');
    assert.equal(formatRouteErrorLine({ method: 'GET', pathname: '/p', error: null }), 'agent-delegate-daemon route error: method=GET path=/p name=object message=null');
    // Message newlines are flattened; query strings are never part of the record.
    const multi = formatRouteErrorLine({ method: 'GET', pathname: '/p', error: new Error('l1\nl2') });
    assert.equal(multi.includes('message=l1 | l2'), true, multi);
  });

  it('writeStderrLine: appends a newline, returns false on destroyed/ended stream, never throws', () => {
    const chunks: string[] = [];
    const fake = new Writable({
      write(chunk: Buffer | string, _enc, cb): void {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        cb();
      },
    });
    assert.equal(writeStderrLine(fake, 'hello'), true);
    assert.deepEqual(chunks, ['hello\n']);
    fake.destroy();
    assert.equal(writeStderrLine(fake, 'x'), false, 'destroyed stream');
    const ended = new Writable({ write(_c, _e, cb) { cb(); } });
    ended.end();
    assert.equal(writeStderrLine(ended, 'x'), false, 'ended stream');
  });

  it('(main) route throws Error carrying the daemon token → 500 body byte-identical, exactly one stderr line with method+path+message, token absent', { timeout: 30_000 }, async () => {
    const fx = createFixture();
    try {
      fx.server.registerAuthenticatedRoute('GET', '/api/w2-boom', async () => {
        throw new Error(`w2 distinctive failure token=${fx.daemonToken}`);
      });
      const { port } = await fx.server.start();

      const { result: res, lines, raw } = await captureStderr(() =>
        sendRawHttp(port, `GET /api/w2-boom?token=${HEX_TOKEN_B} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`),
      );

      // (a) HTTP body unchanged — byte-identical to the pre-fix generic payload.
      assert.equal(res.statusCode, 500);
      assert.equal(res.body, GENERIC_500_BODY);

      // (b) exactly one line, naming method + pathname (no query) + the distinctive message.
      assert.equal(lines.length, 1, `expected exactly one stderr line, got ${lines.length}:\n${raw}`);
      assert.equal(lines[0].startsWith('agent-delegate-daemon route error: method=GET path=/api/w2-boom '), true, lines[0]);
      assert.equal(lines[0].includes('message=w2 distinctive failure token=[REDACTED]'), true, lines[0]);
      assert.equal(lines[0].includes('stack=['), true, lines[0]);

      // (c) no secret anywhere in the captured stderr.
      assert.equal(raw.includes(fx.daemonToken), false, 'daemon token leaked');
      assert.equal(raw.includes(HEX_TOKEN_B), false, 'query token leaked');
      assert.equal(raw.includes('?'), false, 'query string leaked');
      assert.equal(raw.includes('Bearer'), false, 'Authorization header leaked');
    } finally {
      await fx.cleanup();
    }
  });

  it('(non-Error throw) route throws a string containing a session MCP token → still one redacted line', { timeout: 30_000 }, async () => {
    const fx = createFixture();
    try {
      const sessionToken = crypto.randomBytes(32).toString('hex');
      fx.server.registerAuthenticatedRoute('POST', '/api/w2-str', async () => {
        throw `session ${sessionToken} exploded`;
      });
      const { port } = await fx.server.start();
      const { result: res, lines, raw } = await captureStderr(() =>
        sendRawHttp(port, `POST /api/w2-str HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`),
      );
      assert.equal(res.statusCode, 500);
      assert.equal(res.body, GENERIC_500_BODY);
      assert.equal(lines.length, 1, raw);
      assert.equal(lines[0].includes('method=POST path=/api/w2-str'), true, lines[0]);
      assert.equal(lines[0].includes('name=string message=session [REDACTED] exploded'), true, lines[0]);
      assert.equal(raw.includes(sessionToken), false, 'session MCP token leaked');
    } finally {
      await fx.cleanup();
    }
  });

  it('(4xx) HttpRequestError path does NOT log; body is the specific 4xx payload, not the generic 500', { timeout: 30_000 }, async () => {
    const fx = createFixture();
    try {
      fx.server.registerAuthenticatedRoute('GET', '/api/w2-4xx', async () => {
        throw new HttpRequestError(409, 'ALREADY_RESOLVED', 'Permission already resolved.');
      });
      const { port } = await fx.server.start();
      const { result: res, lines, raw } = await captureStderr(() =>
        sendRawHttp(port, `GET /api/w2-4xx HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`),
      );
      assert.equal(res.statusCode, 409);
      assert.equal(res.body, '{"code":"ALREADY_RESOLVED","message":"Permission already resolved.","error":"ALREADY_RESOLVED"}');
      assert.deepEqual(lines, [], `HttpRequestError (4xx) must not log, got:\n${raw}`);
    } finally {
      await fx.cleanup();
    }
  });

  it('(headersSent) handler throws after sending a response → no log, connection is closed cleanly', { timeout: 30_000 }, async () => {
    const fx = createFixture();
    try {
      fx.server.registerAuthenticatedRoute('GET', '/api/w2-sent', async (ctx) => {
        ctx.sendJson(200, { ok: true });
        throw new Error('after-send failure');
      });
      const { port } = await fx.server.start();
      const { result: res, lines, raw } = await captureStderr(() =>
        sendRawHttp(port, `GET /api/w2-sent HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`),
      );
      assert.equal(res.statusCode, 200);
      assert.deepEqual(JSON.parse(res.body), { ok: true });
      assert.deepEqual(lines, [], `headersSent branch must not log, got:\n${raw}`);
    } finally {
      await fx.cleanup();
    }
  });

  it('(unit) the 500 branch can be exercised without a socket: ctx + captured stderr through the same formatter', () => {
    // Defensive: the formatter never emits a raw CR/LF (one line) and strips a bearer embedded in a stack frame.
    const err = new Error('x');
    err.stack = `Error: x\n    at f (/srv/a.js:1:1)\n    at g (Bearer abcdefghijklmnopqrstuvwxyz012345)\n    at h (/srv/c.js:3:3)`;
    const line = formatRouteErrorLine({ method: 'GET', pathname: '/unit', error: err, secrets: [HEX_TOKEN_A] });
    assert.equal(line.includes('\n'), false);
    assert.equal(line.includes('abcdefghijklmnopqrstuvwxyz012345'), false);
    assert.equal(line.includes('Bearer [REDACTED]'), true);
  });
});
