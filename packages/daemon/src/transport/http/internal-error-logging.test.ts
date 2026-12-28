import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { LiveSecretRegistry } from '../../ports/live-secret-registry.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import { HttpRequestError } from './http-utils.js';
import { formatRouteErrorLine, redactSecrets } from '../../domain/security/log-redaction.js';
import { writeStderrLine } from '../../ports/runtime.js';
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

function createFixture(secretSource?: () => readonly (string | undefined)[]) {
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
    ...(secretSource !== undefined ? { secretSource } : {}),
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

function sendRawHttp(
  port: number,
  rawRequest: string,
): Promise<{ statusCode: number; body: string }> {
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
async function captureStderr<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; lines: string[]; raw: string }> {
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
    assert.equal(
      redactSecrets('undefined/null secrets are ignored', { secrets: [undefined, ''] }),
      'undefined/null secrets are ignored',
    );

    // 2. Bearer credentials (any scheme case).
    assert.equal(
      redactSecrets('Authorization: Bearer abc.DEF-123'),
      'Authorization: Bearer [REDACTED]',
    );
    assert.equal(redactSecrets('bearer tok,"x"'), 'Bearer [REDACTED],"x"');

    // 3. token= / "token":"…" / "mcpToken":"…" pairs.
    assert.equal(redactSecrets('?token=abcd1234&x=1'), '?token=[REDACTED]&x=1');
    assert.equal(redactSecrets('body {"token":"abcd1234"} ok'), 'body {"token":"[REDACTED]"} ok');
    assert.equal(
      redactSecrets('cfg {"mcpToken": "abcd1234"} ok'),
      'cfg {"mcpToken": "[REDACTED]"} ok',
    );
    assert.equal(redactSecrets('{"daemon_token":"abcd1234"}'), '{"daemon_token":"[REDACTED]"}');
    assert.equal(redactSecrets('password=hunter2 user=bob'), 'password=[REDACTED] user=bob');

    // 4. Long opaque values (the daemon_token / sessionMcpToken hex shape and the opencode password shape).
    assert.equal(redactSecrets(`session ${HEX_TOKEN_B} ready`), 'session [REDACTED] ready');
    assert.equal(redactSecrets('pw AvQ9s8wJx2Lm3Np4Rq7St8Uv'), 'pw [REDACTED]');
    // Short / ordinary words are NOT touched.
    assert.equal(
      redactSecrets('ENOTDIR: not a directory, lstat /home/u/x'),
      'ENOTDIR: not a directory, lstat /home/u/x',
    );
    assert.equal(redactSecrets('deadbeef cafebabe'), 'deadbeef cafebabe');
    // Home / tmp paths, mkdtemp suffixes, hyphen-joined words and UUID runIds stay readable (dispatch: home paths OK to keep).
    assert.equal(
      redactSecrets('Refusing: /tmp/ad-w2-w2-tmp/ad-m6w4-codex-home-DLme5J/home/.codex'),
      'Refusing: /tmp/ad-w2-w2-tmp/ad-m6w4-codex-home-DLme5J/home/.codex',
    );
    assert.equal(
      redactSecrets('run 3f2a9c1e-7b4d-4e8a-9c2d-1a2b3c4d5e6f stopped'),
      'run 3f2a9c1e-7b4d-4e8a-9c2d-1a2b3c4d5e6f stopped',
    );

    // 5. maxLength truncation.
    assert.equal(redactSecrets('abcdef', { maxLength: 3 }), 'abc…');
    assert.equal(redactSecrets('abc', { maxLength: 3 }), 'abc');
  });

  it('formatRouteErrorLine: method + pathname (no query), name, code, message and a 3-frame stack head on ONE line', () => {
    const err = Object.assign(new Error('boom /x'), { code: 'EIO' });
    const line = formatRouteErrorLine({ method: 'POST', pathname: '/api/x', error: err });
    assert.ok(
      line.startsWith(
        'agent-delegate-daemon route error: method=POST path=/api/x name=Error code=EIO message=boom /x stack=[',
      ),
      line,
    );
    assert.equal(line.includes('\n'), false, 'must be one line');
    const frames = /stack=\[(.*)\]$/.exec(line);
    assert.ok(frames, 'stack section present');
    const frameList = frames[1].split(' | ');
    assert.equal(frameList.length, 3, `exactly 3 frames: ${frames[1]}`);
    // Non-Error throwables.
    assert.equal(
      formatRouteErrorLine({ method: 'GET', pathname: '/p', error: 'plain string' }),
      'agent-delegate-daemon route error: method=GET path=/p name=string message=plain string',
    );
    assert.equal(
      formatRouteErrorLine({ method: 'GET', pathname: '/p', error: null }),
      'agent-delegate-daemon route error: method=GET path=/p name=object message=null',
    );
    // Message newlines are flattened; query strings are never part of the record.
    const multi = formatRouteErrorLine({
      method: 'GET',
      pathname: '/p',
      error: new Error('l1\nl2'),
    });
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
    const ended = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    ended.end();
    assert.equal(writeStderrLine(ended, 'x'), false, 'ended stream');
  });

  it(
    '(main) route throws Error carrying the daemon token → 500 body byte-identical, exactly one stderr line with method+path+message, token absent',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      try {
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-boom', async () => {
          throw new Error(`w2 distinctive failure token=${fx.daemonToken}`);
        });
        const { port } = await fx.server.start();

        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-boom?token=${HEX_TOKEN_B} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );

        // (a) HTTP body unchanged — byte-identical to the pre-fix generic payload.
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);

        // (b) exactly one line, naming method + pathname (no query) + the distinctive message.
        assert.equal(
          lines.length,
          1,
          `expected exactly one stderr line, got ${lines.length}:\n${raw}`,
        );
        assert.equal(
          lines[0].startsWith('agent-delegate-daemon route error: method=GET path=/api/w2-boom '),
          true,
          lines[0],
        );
        assert.equal(
          lines[0].includes('message=w2 distinctive failure token=[REDACTED]'),
          true,
          lines[0],
        );
        assert.equal(lines[0].includes('stack=['), true, lines[0]);

        // (c) no secret anywhere in the captured stderr.
        assert.equal(raw.includes(fx.daemonToken), false, 'daemon token leaked');
        assert.equal(raw.includes(HEX_TOKEN_B), false, 'query token leaked');
        assert.equal(raw.includes('?'), false, 'query string leaked');
        assert.equal(raw.includes('Bearer'), false, 'Authorization header leaked');
      } finally {
        await fx.cleanup();
      }
    },
  );

  it(
    '(non-Error throw) route throws a string containing a session MCP token → still one redacted line',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      try {
        const sessionToken = crypto.randomBytes(32).toString('hex');
        fx.server.registerAuthenticatedRoute('POST', '/api/w2-str', async () => {
          throw `session ${sessionToken} exploded`;
        });
        const { port } = await fx.server.start();
        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttp(
            port,
            `POST /api/w2-str HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
          ),
        );
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);
        assert.equal(lines.length, 1, raw);
        assert.equal(lines[0].includes('method=POST path=/api/w2-str'), true, lines[0]);
        assert.equal(
          lines[0].includes('name=string message=session [REDACTED] exploded'),
          true,
          lines[0],
        );
        assert.equal(raw.includes(sessionToken), false, 'session MCP token leaked');
      } finally {
        await fx.cleanup();
      }
    },
  );

  it(
    '(4xx) HttpRequestError path does NOT log; body is the specific 4xx payload, not the generic 500',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      try {
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-4xx', async () => {
          throw new HttpRequestError(409, 'ALREADY_RESOLVED', 'Permission already resolved.');
        });
        const { port } = await fx.server.start();
        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-4xx HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(res.statusCode, 409);
        assert.equal(
          res.body,
          '{"code":"ALREADY_RESOLVED","message":"Permission already resolved.","error":"ALREADY_RESOLVED"}',
        );
        assert.deepEqual(lines, [], `HttpRequestError (4xx) must not log, got:\n${raw}`);
      } finally {
        await fx.cleanup();
      }
    },
  );

  it(
    '(headersSent) handler throws after sending a response → no log, connection is closed cleanly',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      try {
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-sent', async (ctx) => {
          ctx.sendJson(200, { ok: true });
          throw new Error('after-send failure');
        });
        const { port } = await fx.server.start();
        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-sent HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(res.statusCode, 200);
        assert.deepEqual(JSON.parse(res.body), { ok: true });
        assert.deepEqual(lines, [], `headersSent branch must not log, got:\n${raw}`);
      } finally {
        await fx.cleanup();
      }
    },
  );

  it('(unit) the 500 branch can be exercised without a socket: ctx + captured stderr through the same formatter', () => {
    // Defensive: the formatter never emits a raw CR/LF (one line) and strips a bearer embedded in a stack frame.
    const err = new Error('x');
    err.stack = `Error: x\n    at f (/srv/a.js:1:1)\n    at g (Bearer abcdefghijklmnopqrstuvwxyz012345)\n    at h (/srv/c.js:3:3)`;
    const line = formatRouteErrorLine({
      method: 'GET',
      pathname: '/unit',
      error: err,
      secrets: [HEX_TOKEN_A],
    });
    assert.equal(line.includes('\n'), false);
    assert.equal(line.includes('abcdefghijklmnopqrstuvwxyz012345'), false);
    assert.equal(line.includes('Bearer [REDACTED]'), true);
  });
});

// ---------------------------------------------------------------------------
// Wave 2 / B1 — exact-value secrets must cover the LIVE session MCP tokens and the opencode
// serve password (24-char base64url), whose SHAPE rule deliberately ignores `/ \ - _` adjacency.
// The server is constructed with a registry-backed `secretSource`, i.e. the SAME seam production
// uses (`cli/m5-serve-config.ts`: `[daemonToken, ...mcpServer.listActiveSessionTokens(),
// ...liveSecrets.list()]`); `DaemonServer` itself never imports `drivers/**`.
// ---------------------------------------------------------------------------

/** Same generator shape as `OpenCodeServeClient.generatePassword()` (24-char base64url). */
function randomServePassword(): string {
  return crypto.randomBytes(18).toString('base64url');
}

const B1_CARRIERS = [
  (pw: string) => `open /home/x/.config/opencode/${pw}-suffix failed`,
  (pw: string) => `read /home/x/${pw}/auth.json EACCES`,
  (pw: string) => `open C:\\Users\\x\\${pw}\\auth.json EACCES`,
  (pw: string) => `mkdir /home/x/.config/opencode/${pw}_tmp`,
  (pw: string) => `lstat /srv/${pw}/${pw}-suffix`,
  (pw: string) => `prefix-${pw} is not a directory`,
];

describe('W2 B1: live serve passwords and live session MCP tokens are redacted by exact value', () => {
  it(
    '(B1 real server) 6 random 24-char base64url passwords in path-like carriers → each literal ABSENT, line still useful',
    { timeout: 30_000 },
    async () => {
      const liveSecrets = new LiveSecretRegistry();
      const fx = createFixture(() => [fx.daemonToken, ...liveSecrets.list()]);
      try {
        const passwords: string[] = [];
        const unregisters: (() => void)[] = [];
        for (let i = 0; i < 6; i += 1) {
          const pw = randomServePassword();
          assert.equal(pw.length, 24, 'generator shape');
          passwords.push(pw);
          unregisters.push(liveSecrets.add(pw));
        }
        assert.equal(liveSecrets.size, 6);
        assert.equal(new Set(passwords).size, 6, 'six independent passwords');

        const message = passwords.map((pw, i) => B1_CARRIERS[i]!(pw)).join('; ');
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-b1', async () => {
          throw Object.assign(new Error(message), { code: 'EACCES' });
        });
        const { port } = await fx.server.start();

        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-b1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        for (const unregister of unregisters) {
          unregister();
        }
        assert.equal(liveSecrets.size, 0);

        // Body contract unchanged.
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);

        // Exactly one line, and NOT ONE password literal survives (the pre-fix defect: all 6 leaked).
        assert.equal(
          lines.length,
          1,
          `expected exactly one stderr line, got ${lines.length}:\n${raw}`,
        );
        const line = lines[0]!;
        for (const [i, pw] of passwords.entries()) {
          assert.equal(
            raw.includes(pw),
            false,
            `password #${i} leaked (carrier: ${B1_CARRIERS[i]!('…')})`,
          );
        }
        // Positive control: the surrounding path text and name/code survive, so the line is still useful.
        assert.equal(
          line.startsWith(
            'agent-delegate-daemon route error: method=GET path=/api/w2-b1 name=Error code=EACCES message=',
          ),
          true,
          line,
        );
        assert.equal(
          line.includes('open /home/x/.config/opencode/[REDACTED]-suffix failed'),
          true,
          line,
        );
        assert.equal(line.includes('read /home/x/[REDACTED]/auth.json EACCES'), true, line);
        assert.equal(line.includes('open C:\\Users\\x\\[REDACTED]\\auth.json EACCES'), true, line);
        assert.equal(line.includes('mkdir /home/x/.config/opencode/[REDACTED]_tmp'), true, line);
        assert.equal(line.includes('lstat /srv/[REDACTED]/[REDACTED]-suffix'), true, line);
        assert.equal(line.includes('prefix-[REDACTED] is not a directory'), true, line);
        assert.equal(line.includes('stack=['), true, line);
        assert.equal(raw.includes(fx.daemonToken), false, 'daemon token leaked');
      } finally {
        await fx.cleanup();
      }
    },
  );

  it(
    '(B1 control) the SAME carrier without a registered secret is NOT redacted — proves the test exercises the secrets wiring, not a regex',
    { timeout: 30_000 },
    async () => {
      // Documents why the fix is the wiring: the 24-char shape rule must keep ignoring `/ \ - _`
      // adjacency so paths stay readable. Pre-fix, this is exactly what the real server emitted.
      const pw = randomServePassword();
      assert.equal(
        redactSecrets(`open /home/x/.config/opencode/${pw}-suffix failed`).includes(pw),
        true,
      );
      assert.equal(
        redactSecrets(`read /home/x/${pw}/auth.json EACCES`, { secrets: [pw] }),
        'read /home/x/[REDACTED]/auth.json EACCES',
      );
    },
  );

  it(
    '(live session MCP token) a registered McpPermissionServer session token inside a letter-glued carrier E<token> → literal absent',
    { timeout: 30_000 },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-b1-sess-'));
      const { paths, daemonToken } = initializeStateRoot(tmpDir);
      const store = new SqliteStore({ dbPath: paths.dbPath });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const liveSecrets = new LiveSecretRegistry();
      // The production closure shape (cli/m5-serve-config.ts), built here because the server is
      // already constructed in this fixture — production uses `setSecretSource` for the same effect.
      const server = new DaemonServer({
        daemonToken,
        eventBus,
        sqliteWal: store.sqliteWal,
        supervisorBackend: 'process_group',
        host: '127.0.0.1',
        port: 0,
        statePaths: paths,
        secretSource: () => [
          daemonToken,
          ...mcpServer.listActiveSessionTokens(),
          ...liveSecrets.list(),
        ],
      });
      const cleanup = async (): Promise<void> => {
        await server.stop().catch(() => {});
        mcpServer.close();
        broker.disposeAll();
        await eventBus.close().catch(() => {});
        try {
          store.close();
        } catch {
          // Ignore already closed.
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      };
      try {
        const sessionToken = crypto.randomBytes(32).toString('hex');
        assert.match(sessionToken, /^[0-9a-f]{64}$/);
        mcpServer.registerSession({
          sessionId: 'sess_w2_b1',
          runId: 'run_w2_b1',
          adapterId: 'opencode',
          token: sessionToken,
        });
        assert.deepEqual(mcpServer.listActiveSessionTokens(), [sessionToken]);
        assert.equal(liveSecrets.size, 0);

        server.registerAuthenticatedRoute('GET', '/api/w2-b1-sess', async () => {
          throw new Error(`mcp handshake failed for E${sessionToken} at /x`);
        });
        const { port } = await server.start();
        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-b1-sess HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );

        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);
        assert.equal(lines.length, 1, raw);
        assert.equal(raw.includes(sessionToken), false, 'live session MCP token leaked');
        assert.equal(
          lines[0]!.includes('message=mcp handshake failed for E[REDACTED] at /x'),
          true,
          lines[0],
        );

        // Accessor tracks the live set: revoked sessions are no longer listed.
        assert.equal(mcpServer.revokeSession('sess_w2_b1'), true);
        assert.deepEqual(mcpServer.listActiveSessionTokens(), []);
      } finally {
        await cleanup();
      }
    },
  );

  it(
    "(flatten) err.code = 'E\\nINJECTED' → exactly ONE stderr line; bare \\r in message → exactly ONE line",
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      try {
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-b1-code', async () => {
          throw Object.assign(new Error('boom'), { code: 'E\nINJECTED' });
        });
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-b1-cr', async () => {
          throw Object.assign(new Error('a\rb\rc'), { code: 'EIO' });
        });
        const { port } = await fx.server.start();

        const codeRes = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-b1-code HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(codeRes.result.statusCode, 500);
        assert.equal(
          codeRes.lines.length,
          1,
          `code injection produced ${codeRes.lines.length} lines:\n${codeRes.raw}`,
        );
        assert.equal(
          codeRes.lines[0]!.includes('code=E | INJECTED message=boom'),
          true,
          codeRes.lines[0],
        );
        assert.equal(codeRes.raw.includes('\r'), false, 'no raw CR in the record');

        const crRes = await captureStderr(() =>
          sendRawHttp(
            port,
            `GET /api/w2-b1-cr HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(crRes.result.statusCode, 500);
        assert.equal(crRes.lines.length, 1, crRes.raw);
        assert.equal(crRes.lines[0]!.includes('message=a | b | c'), true, crRes.lines[0]);
        assert.equal(crRes.raw.includes('\r'), false, 'bare CR must not survive');

        // Unit level: `name` is flattened too (defence in depth for hostile / subclassed Errors).
        const hostile = new Error('m');
        hostile.name = 'Err\nFORGED';
        const unit = formatRouteErrorLine({ method: 'GET', pathname: '/u', error: hostile });
        assert.equal(unit.includes('\n'), false, unit);
        assert.equal(unit.includes('\r'), false, unit);
        assert.equal(unit.includes('name=Err | FORGED'), true, unit);
      } finally {
        await fx.cleanup();
      }
    },
  );

  it('(hex rule) \\b-less LONG_HEX closes letter-glued tokens (N1) and keeps the 14-message operator readability fixture readable', () => {
    // N1 arms: a letter / underscore glued to a 64-hex run removed the old \\b anchor.
    assert.equal(redactSecrets(`E${HEX_TOKEN_A}`), 'E[REDACTED]');
    assert.equal(redactSecrets(`ERR_${HEX_TOKEN_A}`), 'ERR_[REDACTED]');
    assert.equal(redactSecrets(`0x${HEX_TOKEN_A}`), '0x[REDACTED]');
    assert.equal(redactSecrets(`x${HEX_TOKEN_A}y`), 'x[REDACTED]y');
    // (c) readability fixture — the 14 realistic operator messages from the R1 challenger run.
    const digest = HEX_TOKEN_A;
    const readable = [
      'db locked: /tmp/ad-w2-r1chal2-home/.local/share/agent-delegate/state/db.sqlite',
      'cannot open C:\\Users\\x\\AppData\\Local\\agent-delegate\\state\\db.sqlite',
      'run 3f2a9c1e-7b4d-4e8a-9c2d-1a2b3c4d5e6f stopped',
      'run_3f2a9c1e-7b4d-4e8a-9c2d-1a2b3c4d5e6f exited 1',
      'jwt rejected: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      "ENOTDIR: not a directory, stat '/tmp/ad-m6w4-codex-home-DLme5J/home/.codex'",
      'lstat /home/adbuilder/projects/agent-delegate/packages/daemon/src/x.ts',
      "EACCES: permission denied, open '/tmp/ad-r1c2-Ab3dEf/home/.config/opencode/auth.json'",
      'connect ENOENT /tmp/ad-r1c2-Ab3dEf/tmp/opencode.sock',
      'SQLITE_BUSY: database is locked pid=12345 pgid=12345',
      'spawn /usr/bin/node ENOENT (cwd=/home/adbuilder/projects/agent-delegate)',
      "Cannot read properties of undefined (reading 'runId')",
    ];
    for (const msg of readable) {
      assert.equal(redactSecrets(msg), msg, `must stay readable: ${msg}`);
    }
    // The two digest messages are the only over-redactions (already true with the \\b rule).
    assert.equal(redactSecrets(`sha256=${digest}`), 'sha256=[REDACTED]');
    assert.equal(
      redactSecrets(`expected sha ${digest} got ${HEX_TOKEN_B}`),
      'expected sha [REDACTED] got [REDACTED]',
    );
    // => 12 of 12 non-digest messages readable; 12/14 overall, identical to the previous rule.
    assert.equal(readable.length + 2, 14);
  });

  it(
    '(setSecretSource) a server built without secretSource keeps the default [daemonToken]; setSecretSource replaces it',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      const plain = `plain-secret-${crypto.randomBytes(6).toString('hex')}`; // letters+digits, no 24-char b64url run, no ≥32 hex run
      assert.equal(redactSecrets(plain), plain, 'control value has no recognizable shape');
      try {
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-b1-src', async () => {
          throw new Error(`carrier ${plain} end`);
        });
        const { port } = await fx.server.start();
        const req = () =>
          sendRawHttp(
            port,
            `GET /api/w2-b1-src HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          );

        // Default: only the daemon token is an exact secret → the unregistered value survives.
        const before = await captureStderr(req);
        assert.equal(before.lines.length, 1, before.raw);
        assert.equal(
          before.raw.includes(plain),
          true,
          'default secretSource must be exactly [daemonToken]',
        );

        // Wiring replaced at runtime (what configureM5Server does before start in production).
        fx.server.setSecretSource(() => [fx.daemonToken, plain]);
        const after = await captureStderr(req);
        assert.equal(after.lines.length, 1, after.raw);
        assert.equal(after.raw.includes(plain), false, 'setSecretSource value must be redacted');
        assert.equal(
          after.lines[0]!.includes('message=carrier [REDACTED] end'),
          true,
          after.lines[0],
        );
      } finally {
        await fx.cleanup();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Wave 2 / L3 — collectSecretsSafely contains secretSource failures without breaking the 500 path.
// ---------------------------------------------------------------------------

/**
 * Like `sendRawHttp`, but races against a short deadline so a pre-fix server that drops the 500
 * response (because `secretSource()` escaped the route `catch`) fails fast by timeout rather than
 * hanging until the test runner kills the whole file.
 */
function sendRawHttpWithDeadline(
  port: number,
  rawRequest: string,
  deadlineMs = 2_000,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`HTTP request timed out after ${deadlineMs}ms (daemon hung on 500 path)`));
    }, deadlineMs);
    socket.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const statusMatch = /^HTTP\/1\.1 (\d{3}) /.exec(raw);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      const bodyIdx = raw.indexOf('\r\n\r\n');
      resolve({ statusCode, body: bodyIdx === -1 ? '' : raw.slice(bodyIdx + 4) });
    });
    socket.end(rawRequest);
  });
}

describe('W2 L3: collectSecretsSafely contains failing secretSource without breaking the 500 path', () => {
  it(
    '(throwing secretSource) returns generic 500 body, logs 1 redacted line, keeps daemon healthy, emits 0 unhandledRejections',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        fx.server.setSecretSource(() => {
          throw new Error('boom');
        });
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-throw', async () => {
          throw new Error(`route fault carrying ${fx.daemonToken}`);
        });
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-health', async (ctx) => {
          ctx.sendJson(200, { ok: true });
        });
        const { port } = await fx.server.start();

        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttpWithDeadline(
            port,
            `GET /api/w2-src-throw HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);
        assert.equal(
          lines.length,
          1,
          `expected exactly one stderr line, got ${lines.length}:\n${raw}`,
        );
        assert.equal(
          lines[0]!.startsWith(
            'agent-delegate-daemon route error: method=GET path=/api/w2-src-throw ',
          ),
          true,
          lines[0],
        );
        assert.equal(lines[0]!.includes('message=route fault carrying [REDACTED]'), true, lines[0]);
        assert.equal(raw.includes(fx.daemonToken), false, 'daemon token leaked during fallback');

        // Second request succeeds — daemon remains healthy.
        const health = await sendRawHttpWithDeadline(
          port,
          `GET /api/w2-src-health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(health.statusCode, 200);
        assert.deepEqual(JSON.parse(health.body), { ok: true });

        // Yield a tick to ensure no delayed unhandledRejection was queued.
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(unhandledRejections, [], 'must emit zero unhandledRejection events');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await fx.cleanup();
      }
    },
  );

  it(
    '(non-array secretSource) falls back to [daemonToken], emits generic 500 body and 1 redacted stderr line, keeps daemon healthy',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const badPayload: unknown = JSON.parse('{"secrets":{"not":"an-array"}}');
        // Deliberate plain cast to a concrete type to simulate a hostile runtime return value
        // without double-casting or using an untyped annotation.
        fx.server.setSecretSource(
          () => (badPayload as { readonly secrets: readonly (string | undefined)[] }).secrets,
        );
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-nonarray', async () => {
          throw new Error(`nonarray fault ${fx.daemonToken}`);
        });
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-health', async (ctx) => {
          ctx.sendJson(200, { ok: true });
        });
        const { port } = await fx.server.start();

        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttpWithDeadline(
            port,
            `GET /api/w2-src-nonarray HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);
        assert.equal(
          lines.length,
          1,
          `expected exactly one stderr line, got ${lines.length}:\n${raw}`,
        );
        assert.equal(
          lines[0]!.startsWith(
            'agent-delegate-daemon route error: method=GET path=/api/w2-src-nonarray ',
          ),
          true,
          lines[0],
        );
        assert.equal(lines[0]!.includes('message=nonarray fault [REDACTED]'), true, lines[0]);
        assert.equal(
          raw.includes(fx.daemonToken),
          false,
          'daemon token leaked on non-array fallback',
        );

        const health = await sendRawHttpWithDeadline(
          port,
          `GET /api/w2-src-health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(health.statusCode, 200);
        assert.deepEqual(JSON.parse(health.body), { ok: true });

        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(unhandledRejections, [], 'must emit zero unhandledRejection events');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await fx.cleanup();
      }
    },
  );

  it(
    '(mid-iteration throw) Proxy iterator throwing on 2nd element falls back to [daemonToken], logs 1 line, keeps daemon healthy',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const partialSecret = `partial-secret-${crypto.randomBytes(6).toString('hex')}`;
        const hostileArray = new Proxy<readonly (string | undefined)[]>(
          [partialSecret, 'unreachable'],
          {
            get(target, prop, receiver) {
              if (prop === Symbol.iterator) {
                return function* (): IterableIterator<string | undefined> {
                  yield partialSecret;
                  throw new Error('iterator failed on 2nd element');
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          },
        );
        fx.server.setSecretSource(() => hostileArray);
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-iter', async () => {
          throw new Error(`iter fault partial=${partialSecret} token=${fx.daemonToken}`);
        });
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-health', async (ctx) => {
          ctx.sendJson(200, { ok: true });
        });
        const { port } = await fx.server.start();

        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttpWithDeadline(
            port,
            `GET /api/w2-src-iter HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);
        assert.equal(
          lines.length,
          1,
          `expected exactly one stderr line, got ${lines.length}:\n${raw}`,
        );
        assert.equal(
          lines[0]!.startsWith(
            'agent-delegate-daemon route error: method=GET path=/api/w2-src-iter ',
          ),
          true,
          lines[0],
        );
        // Fallback uses [daemonToken] only (partial iteration discarded).
        assert.equal(
          raw.includes(fx.daemonToken),
          false,
          'daemon token leaked on iterator fallback',
        );
        assert.equal(
          lines[0]!.includes(`partial=${partialSecret} token=[REDACTED]`),
          true,
          lines[0],
        );

        const health = await sendRawHttpWithDeadline(
          port,
          `GET /api/w2-src-health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(health.statusCode, 200);
        assert.deepEqual(JSON.parse(health.body), { ok: true });

        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(unhandledRejections, [], 'must emit zero unhandledRejection events');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await fx.cleanup();
      }
    },
  );

  it(
    '(happy path unchanged) [token, undefined, ""] still redacts the token and tolerates undefined/empty entries',
    { timeout: 30_000 },
    async () => {
      const fx = createFixture();
      try {
        fx.server.setSecretSource(() => [fx.daemonToken, undefined, '']);
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-happy', async () => {
          throw new Error(`happy-path carrying ${fx.daemonToken} marker=ok`);
        });
        fx.server.registerAuthenticatedRoute('GET', '/api/w2-src-health', async (ctx) => {
          ctx.sendJson(200, { ok: true });
        });
        const { port } = await fx.server.start();

        const {
          result: res,
          lines,
          raw,
        } = await captureStderr(() =>
          sendRawHttpWithDeadline(
            port,
            `GET /api/w2-src-happy HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
          ),
        );
        assert.equal(res.statusCode, 500);
        assert.equal(res.body, GENERIC_500_BODY);
        assert.equal(
          lines.length,
          1,
          `expected exactly one stderr line, got ${lines.length}:\n${raw}`,
        );
        assert.equal(
          lines[0]!.startsWith(
            'agent-delegate-daemon route error: method=GET path=/api/w2-src-happy ',
          ),
          true,
          lines[0],
        );
        assert.equal(
          lines[0]!.includes('message=happy-path carrying [REDACTED] marker=ok'),
          true,
          lines[0],
        );
        assert.equal(raw.includes(fx.daemonToken), false, 'daemon token leaked');

        const health = await sendRawHttpWithDeadline(
          port,
          `GET /api/w2-src-health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${fx.daemonToken}\r\nConnection: close\r\n\r\n`,
        );
        assert.equal(health.statusCode, 200);
        assert.deepEqual(JSON.parse(health.body), { ok: true });
      } finally {
        await fx.cleanup();
      }
    },
  );
});
