import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import {
  buildAllowedHosts,
  buildAllowedOrigins,
  createLoopbackSecurityPolicy,
  DEFAULT_WS_MAX_AUTH_FRAME_BYTES,
  extractAllHeaderValues,
  formatHostForUrl,
  formatHostHeader,
  isBoundLoopbackAddress,
  LoopbackSecurityError,
  normalizeLoopbackBindHost,
  parseBearerAuthorizationHeader,
  parseListenPort,
  parseSafeRequestUrl,
  parseWsFirstAuthFrame,
  parseWsUpgradeRequest,
  resolveListenConfig,
  TAURI_ALLOWED_ORIGINS,
  timingSafeTokenEqual,
  validateBindHost,
  validateConfiguredOrigin,
  validateHostHeader,
  validateOriginHeader,
  verifyBearerAuthorization,
  WS_CLOSE_POLICY_VIOLATION,
} from './index.js';

const SAMPLE_TOKEN = crypto.randomBytes(32).toString('hex');

function makeReq(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  rawHeaders?: string[];
}): Pick<IncomingMessage, 'method' | 'url' | 'headers' | 'rawHeaders'> {
  return {
    method: opts.method ?? 'GET',
    url: opts.url ?? '/ws',
    headers: opts.headers ?? {},
    rawHeaders: opts.rawHeaders ?? [],
  };
}

describe('F9 & F10 Loopback Security & Auth Unit Suite', () => {
  it('strictly validates loopback bind hosts, listen ports, and env resolution precedence', () => {
    for (const validHost of ['127.0.0.1', '::1', 'localhost']) {
      assert.equal(validateBindHost(validHost), validHost);
      assert.equal(normalizeLoopbackBindHost(validHost), validHost);
    }

    for (const badHost of [
      '0.0.0.0',
      '::',
      '[::1]',
      '127.0.0.2',
      '::ffff:127.0.0.1',
      '0177.0.0.1',
      '2130706433',
      '192.168.1.5',
      '10.0.0.1',
      'example.com',
      'localhost.',
      'LOCALHOST',
      ' 127.0.0.1 ',
      '',
      '127.0.0.1\0',
    ]) {
      assert.throws(
        () => validateBindHost(badHost),
        (err: unknown) => err instanceof LoopbackSecurityError && err.code === 'INVALID_BIND_HOST',
        `Expected INVALID_BIND_HOST for ${JSON.stringify(badHost)}`,
      );
    }

    for (const [input, expected] of [
      [0, 0],
      [1, 1],
      [80, 80],
      [65535, 65535],
      ['0', 0],
      ['41234', 41234],
    ] as const) {
      assert.equal(parseListenPort(input), expected);
    }

    for (const badPort of [
      -1,
      65536,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      ' 80 ',
      '+80',
      '0x50',
      '80abc',
    ]) {
      assert.throws(
        () => parseListenPort(badPort),
        (err: unknown) =>
          err instanceof LoopbackSecurityError && err.code === 'INVALID_LISTEN_PORT',
        `Expected INVALID_LISTEN_PORT for ${String(badPort)}`,
      );
    }

    assert.deepEqual(resolveListenConfig({ env: {} }), { host: '127.0.0.1', port: 0 });
    assert.deepEqual(
      resolveListenConfig({ env: { AGENT_DELEGATE_HOST: '::1', AGENT_DELEGATE_PORT: '4123' } }),
      { host: '::1', port: 4123 },
    );
    assert.deepEqual(
      resolveListenConfig({
        host: 'localhost',
        port: 9001,
        env: { AGENT_DELEGATE_HOST: '::1', AGENT_DELEGATE_PORT: '4123' },
      }),
      { host: 'localhost', port: 9001 },
    );
    assert.throws(
      () => resolveListenConfig({ env: { AGENT_DELEGATE_HOST: '0.0.0.0' } }),
      (err: unknown) => err instanceof LoopbackSecurityError && err.code === 'INVALID_BIND_HOST',
    );
    assert.throws(
      () => resolveListenConfig({ env: { AGENT_DELEGATE_PORT: '-5' } }),
      (err: unknown) => err instanceof LoopbackSecurityError && err.code === 'INVALID_LISTEN_PORT',
    );

    assert.equal(isBoundLoopbackAddress('127.0.0.1'), true);
    assert.equal(isBoundLoopbackAddress('::1'), true);
    assert.equal(isBoundLoopbackAddress('0.0.0.0'), false);
    assert.equal(isBoundLoopbackAddress('192.168.1.2'), false);
    assert.equal(formatHostForUrl('127.0.0.1'), '127.0.0.1');
    assert.equal(formatHostForUrl('::1'), '[::1]');
    assert.equal(formatHostForUrl('[::1]'), '[::1]');
    assert.equal(formatHostHeader('::1', 4123), '[::1]:4123');
    assert.equal(formatHostHeader('127.0.0.1', 4123), '127.0.0.1:4123');
  });

  it('enforces strict Host allowlist over rawHeaders to block DNS rebinding and duplicate Host smuggling', () => {
    const allowed4123 = buildAllowedHosts(4123);
    for (const okHost of ['127.0.0.1:4123', 'localhost:4123', '[::1]:4123']) {
      const res = validateHostHeader(
        { headers: { host: okHost }, rawHeaders: ['Host', okHost] },
        allowed4123,
      );
      assert.equal(res.ok, true);
    }

    // Port-less Host allowed ONLY on boundPort === 80.
    const allowed80 = buildAllowedHosts(80);
    assert.equal(validateHostHeader({ headers: { host: '127.0.0.1' } }, allowed80).ok, true);
    assert.equal(validateHostHeader({ headers: { host: 'localhost' } }, allowed80).ok, true);
    assert.equal(validateHostHeader({ headers: { host: '[::1]' } }, allowed80).ok, true);
    assert.equal(validateHostHeader({ headers: { host: '127.0.0.1' } }, allowed4123).ok, false);

    // Duplicate Host in rawHeaders MUST be rejected even when req.headers.host has only the first value!
    const dupHost = validateHostHeader(
      {
        headers: { host: '127.0.0.1:4123' },
        rawHeaders: ['Host', '127.0.0.1:4123', 'Host', 'evil.com'],
      },
      allowed4123,
    );
    assert.equal(dupHost.ok, false);
    if (!dupHost.ok) {
      assert.equal(dupHost.statusCode, 403);
      assert.equal(dupHost.code, 'FORBIDDEN_HOST');
    }

    // Missing Host -> 403.
    const missingHost = validateHostHeader({ headers: {}, rawHeaders: [] }, allowed4123);
    assert.equal(missingHost.ok, false);
    if (!missingHost.ok) {
      assert.equal(missingHost.statusCode, 403);
    }

    for (const evilHost of [
      '127.0.0.1:9999',
      '127.0.0.1:04123',
      'evil.com:4123',
      '127.0.0.1.evil.com:4123',
      'localhost.evil.com:4123',
      'sub.localhost:4123',
      'localhost.:4123',
      'LOCALHOST:4123',
      '127.0.0.1:4123@evil.com',
      ' 127.0.0.1:4123 ',
      '127.0.0.1:4123, evil.com',
      '0.0.0.0:4123',
      '127.0.0.2:4123',
      '',
    ]) {
      const res = validateHostHeader(
        { headers: { host: evilHost }, rawHeaders: ['Host', evilHost] },
        allowed4123,
      );
      assert.equal(res.ok, false, `Expected 403 for Host=${JSON.stringify(evilHost)}`);
      if (!res.ok) {
        assert.equal(res.statusCode, 403);
        assert.equal(res.code, 'FORBIDDEN_HOST');
      }
    }
  });

  it('enforces strict Origin and legacy Sec-WebSocket-Origin allowlists and validates extra origins', () => {
    const allowed = buildAllowedOrigins(4123, ['http://localhost:5173']);

    // Origin-less CLI/Node requests pass.
    const noOrigin = validateOriginHeader({ headers: {}, rawHeaders: [] }, allowed);
    assert.deepEqual(noOrigin, { ok: true, value: null });

    for (const okOrigin of [
      'http://127.0.0.1:4123',
      'http://localhost:4123',
      'http://[::1]:4123',
      'http://localhost:5173',
      ...TAURI_ALLOWED_ORIGINS,
    ]) {
      const res = validateOriginHeader(
        { headers: { origin: okOrigin }, rawHeaders: ['Origin', okOrigin] },
        allowed,
      );
      assert.equal(res.ok, true, `Expected allowed Origin=${okOrigin}`);
    }

    for (const badOrigin of [
      'https://evil.com',
      'http://127.0.0.1:9999',
      'https://127.0.0.1:4123',
      'null',
      '',
      'http://127.0.0.1:4123/',
      'http://127.0.0.1:4123/path',
      'http://127.0.0.1:4123.evil.com',
      'http://evil.localhost',
      'http://evil.localhost:4123',
      'tauri://evil.localhost',
      ' http://127.0.0.1:4123',
      'ws://127.0.0.1:4123',
      'file://',
    ]) {
      const res = validateOriginHeader(
        { headers: { origin: badOrigin }, rawHeaders: ['Origin', badOrigin] },
        allowed,
      );
      assert.equal(res.ok, false, `Expected 403 for Origin=${JSON.stringify(badOrigin)}`);
      if (!res.ok) {
        assert.equal(res.statusCode, 403);
        assert.equal(res.code, 'FORBIDDEN_ORIGIN');
      }
    }

    // Duplicate Origin in rawHeaders -> 403.
    const dupOrigin = validateOriginHeader(
      {
        headers: { origin: 'http://127.0.0.1:4123' },
        rawHeaders: ['Origin', 'http://127.0.0.1:4123', 'Origin', 'https://evil.com'],
      },
      allowed,
    );
    assert.equal(dupOrigin.ok, false);

    // Legacy Sec-WebSocket-Origin smuggling -> 403.
    const legacyBad = validateOriginHeader(
      {
        headers: { 'sec-websocket-origin': 'https://evil.com' },
        rawHeaders: ['Sec-WebSocket-Origin', 'https://evil.com'],
      },
      allowed,
    );
    assert.equal(legacyBad.ok, false);
    if (!legacyBad.ok) {
      assert.equal(legacyBad.statusCode, 403);
      assert.equal(legacyBad.code, 'FORBIDDEN_ORIGIN');
    }

    for (const badConfigOrigin of [
      'http://localhost:5173/',
      '*',
      'null',
      'javascript:alert(1)',
      'ws://localhost:5173',
      'HTTP://localhost:5173',
      'http://localhost:80',
      'http://user:pass@localhost:5173',
      'http://localhost:5173?x=1',
    ]) {
      assert.throws(
        () => validateConfiguredOrigin(badConfigOrigin),
        (err: unknown) =>
          err instanceof LoopbackSecurityError && err.code === 'INVALID_ALLOWED_ORIGIN',
        `Expected INVALID_ALLOWED_ORIGIN for ${JSON.stringify(badConfigOrigin)}`,
      );
    }
  });

  it('verifies Bearer tokens in constant time with zero token leakage and rejects duplicate Authorization headers', () => {
    assert.equal(timingSafeTokenEqual(SAMPLE_TOKEN, SAMPLE_TOKEN), true);
    assert.equal(timingSafeTokenEqual('', SAMPLE_TOKEN), false);
    assert.equal(timingSafeTokenEqual(SAMPLE_TOKEN.slice(0, 10), SAMPLE_TOKEN), false);
    assert.equal(timingSafeTokenEqual(`${SAMPLE_TOKEN}a`, SAMPLE_TOKEN), false);
    const flipped = (SAMPLE_TOKEN[0] === 'a' ? 'b' : 'a') + SAMPLE_TOKEN.slice(1);
    assert.equal(timingSafeTokenEqual(flipped, SAMPLE_TOKEN), false);
    assert.equal(timingSafeTokenEqual('🚀'.repeat(20), SAMPLE_TOKEN), false);

    assert.equal(
      verifyBearerAuthorization(
        {
          headers: { authorization: `Bearer ${SAMPLE_TOKEN}` },
          rawHeaders: ['Authorization', `Bearer ${SAMPLE_TOKEN}`],
        },
        SAMPLE_TOKEN,
      ).ok,
      true,
    );

    // Duplicate Authorization header (even when first is valid!) MUST fail with 401.
    const dupAuth = verifyBearerAuthorization(
      {
        headers: { authorization: `Bearer ${SAMPLE_TOKEN}` },
        rawHeaders: [
          'Authorization',
          `Bearer ${SAMPLE_TOKEN}`,
          'Authorization',
          'Bearer second-token',
        ],
      },
      SAMPLE_TOKEN,
    );
    assert.equal(dupAuth.ok, false);
    if (!dupAuth.ok) {
      assert.equal(dupAuth.statusCode, 401);
      assert.equal(dupAuth.message.includes(SAMPLE_TOKEN), false);
    }

    assert.deepEqual(
      extractAllHeaderValues({ headers: {}, rawHeaders: ['X-Test', '1', 'x-test', '2'] }, 'x-test'),
      ['1', '2'],
    );

    for (const badHeader of [
      `Basic ${SAMPLE_TOKEN}`,
      `Token ${SAMPLE_TOKEN}`,
      `bearer ${SAMPLE_TOKEN}`,
      `Bearer  ${SAMPLE_TOKEN}`,
      `Bearer ${SAMPLE_TOKEN} `,
      ` Bearer ${SAMPLE_TOKEN}`,
      `Bearer\t${SAMPLE_TOKEN}`,
      `Bearer ${SAMPLE_TOKEN} extra`,
      'Bearer',
      'Bearer ',
      'Bearer wrong-secret-candidate',
    ]) {
      const res = verifyBearerAuthorization(
        { headers: { authorization: badHeader }, rawHeaders: ['Authorization', badHeader] },
        SAMPLE_TOKEN,
      );
      assert.equal(res.ok, false, `Expected 401 for Authorization=${JSON.stringify(badHeader)}`);
      if (!res.ok) {
        assert.equal(res.statusCode, 401);
        assert.equal(res.message.includes(SAMPLE_TOKEN), false);
        assert.equal(res.message.includes('wrong-secret-candidate'), false);
      }
    }

    assert.deepEqual(parseBearerAuthorizationHeader({ headers: {}, rawHeaders: [] }), {
      ok: false,
      reason: 'missing',
    });

    assert.throws(
      () => createLoopbackSecurityPolicy({ boundPort: 4123, daemonToken: '' }),
      (err: unknown) =>
        err instanceof LoopbackSecurityError && err.code === 'INVALID_DAEMON_TOKEN_CONFIG',
    );
    assert.throws(
      () => createLoopbackSecurityPolicy({ boundPort: 4123, daemonToken: 'has space' }),
      (err: unknown) =>
        err instanceof LoopbackSecurityError && err.code === 'INVALID_DAEMON_TOKEN_CONFIG',
    );
  });

  it('validates safe request URLs, pre-upgrade WS requests, and browser first-frame auth frames', () => {
    assert.equal(parseSafeRequestUrl('/api/health').ok, true);
    assert.equal(parseSafeRequestUrl('/api/events?after_seq=0&limit=10').ok, true);
    assert.equal(parseSafeRequestUrl('/api/driver-runs/run_123').ok, true);
    for (const badUrl of [
      undefined,
      '',
      'http://127.0.0.1/api/health',
      '//evil.com/api/health',
      '/api/../secret',
      '/api/%2e%2e/secret',
      '/api/%2f/secret',
      '/api/%5c/secret',
      '/api/a\\b',
      '/api/a%00b',
      '/api/health#frag',
      '/api/%ZZ',
      '/api/has space',
    ]) {
      const res = parseSafeRequestUrl(badUrl);
      assert.equal(res.ok, false, `Expected 400 for url=${String(badUrl)}`);
    }

    const policy = createLoopbackSecurityPolicy({
      boundPort: 4123,
      daemonToken: SAMPLE_TOKEN,
    });

    const baseHeaders = [
      'Host',
      '127.0.0.1:4123',
      'Upgrade',
      'websocket',
      'Sec-WebSocket-Version',
      '13',
    ];

    // 1. Bad Host -> 403
    const badHost = parseWsUpgradeRequest(
      makeReq({
        rawHeaders: [
          'Host',
          'evil.com:4123',
          'Upgrade',
          'websocket',
          'Sec-WebSocket-Version',
          '13',
        ],
      }),
      policy,
    );
    assert.equal(badHost.ok, false);
    if (!badHost.ok) assert.equal(badHost.statusCode, 403);

    // 2. Bad Origin & legacy Sec-WebSocket-Origin -> 403
    const badOrigin = parseWsUpgradeRequest(
      makeReq({ rawHeaders: [...baseHeaders, 'Origin', 'https://evil.com'] }),
      policy,
    );
    assert.equal(badOrigin.ok, false);
    if (!badOrigin.ok) assert.equal(badOrigin.statusCode, 403);

    const legacyOrigin = parseWsUpgradeRequest(
      makeReq({
        rawHeaders: [
          'Host',
          '127.0.0.1:4123',
          'Upgrade',
          'websocket',
          'Sec-WebSocket-Version',
          '8',
          'Sec-WebSocket-Origin',
          'https://evil.com',
        ],
      }),
      policy,
    );
    assert.equal(legacyOrigin.ok, false);
    if (!legacyOrigin.ok) assert.equal(legacyOrigin.statusCode, 403);

    // 3. Wrong path -> 404, protocol-relative URL -> 400
    const badPath = parseWsUpgradeRequest(
      makeReq({ url: '/ws/extra', rawHeaders: baseHeaders }),
      policy,
    );
    assert.equal(badPath.ok, false);
    if (!badPath.ok) assert.equal(badPath.statusCode, 404);

    const protoRel = parseWsUpgradeRequest(
      makeReq({ url: '//evil.com/ws', rawHeaders: baseHeaders }),
      policy,
    );
    assert.equal(protoRel.ok, false);
    if (!protoRel.ok) assert.equal(protoRel.statusCode, 400);

    // 4. Token in query string -> 400; bad/duplicate after_seq -> 400
    const queryToken = parseWsUpgradeRequest(
      makeReq({ url: `/ws?token=${SAMPLE_TOKEN}`, rawHeaders: baseHeaders }),
      policy,
    );
    assert.equal(queryToken.ok, false);
    if (!queryToken.ok) assert.equal(queryToken.statusCode, 400);

    for (const badAfterSeqUrl of [
      '/ws?after_seq=-1',
      '/ws?after_seq=1.5',
      '/ws?after_seq=abc',
      '/ws?after_seq=',
      '/ws?after_seq=9007199254740992',
      '/ws?after_seq=1&after_seq=2',
    ]) {
      const res = parseWsUpgradeRequest(
        makeReq({ url: badAfterSeqUrl, rawHeaders: baseHeaders }),
        policy,
      );
      assert.equal(res.ok, false, `Expected 400 for ${badAfterSeqUrl}`);
      if (!res.ok) assert.equal(res.statusCode, 400);
    }

    // 5. Non-GET -> 405; legacy WS version 8 -> 400
    const postUpgrade = parseWsUpgradeRequest(
      makeReq({ method: 'POST', rawHeaders: baseHeaders }),
      policy,
    );
    assert.equal(postUpgrade.ok, false);
    if (!postUpgrade.ok) assert.equal(postUpgrade.statusCode, 405);

    const oldWsVer = parseWsUpgradeRequest(
      makeReq({
        rawHeaders: [
          'Host',
          '127.0.0.1:4123',
          'Upgrade',
          'websocket',
          'Sec-WebSocket-Version',
          '8',
        ],
      }),
      policy,
    );
    assert.equal(oldWsVer.ok, false);
    if (!oldWsVer.ok) assert.equal(oldWsVer.statusCode, 400);

    // 6. Header auth invalid -> 401; valid -> header mode; absent -> first_frame mode
    const badBearer = parseWsUpgradeRequest(
      makeReq({ rawHeaders: [...baseHeaders, 'Authorization', 'Bearer wrong'] }),
      policy,
    );
    assert.equal(badBearer.ok, false);
    if (!badBearer.ok) assert.equal(badBearer.statusCode, 401);

    const okHeader = parseWsUpgradeRequest(
      makeReq({
        url: '/ws?after_seq=42',
        rawHeaders: [...baseHeaders, 'Authorization', `Bearer ${SAMPLE_TOKEN}`],
      }),
      policy,
    );
    assert.deepEqual(okHeader, { ok: true, authMode: 'header', queryAfterSeq: 42 });

    const okFirstFrame = parseWsUpgradeRequest(
      makeReq({ url: '/ws?after_seq=0', rawHeaders: baseHeaders }),
      policy,
    );
    assert.deepEqual(okFirstFrame, { ok: true, authMode: 'first_frame', queryAfterSeq: 0 });

    // First-frame auth parser tests
    assert.deepEqual(
      parseWsFirstAuthFrame(
        Buffer.from(JSON.stringify({ type: 'auth', token: SAMPLE_TOKEN }), 'utf8'),
        false,
        SAMPLE_TOKEN,
      ),
      { ok: true, afterSeq: undefined },
    );
    assert.deepEqual(
      parseWsFirstAuthFrame(
        Buffer.from(JSON.stringify({ type: 'auth', token: SAMPLE_TOKEN, after_seq: 17 }), 'utf8'),
        false,
        SAMPLE_TOKEN,
      ),
      { ok: true, afterSeq: 17 },
    );

    const badFirstFrames: Array<[Buffer, boolean, string]> = [
      [
        Buffer.from(JSON.stringify({ type: 'auth', token: 'wrong-candidate' }), 'utf8'),
        false,
        'wrong token',
      ],
      [
        Buffer.from(JSON.stringify({ type: 'auth', token: SAMPLE_TOKEN }), 'utf8'),
        true,
        'binary frame',
      ],
      [Buffer.alloc(0), false, 'empty frame'],
      [
        Buffer.from('x'.repeat(DEFAULT_WS_MAX_AUTH_FRAME_BYTES + 1), 'utf8'),
        false,
        'oversized frame',
      ],
      [Buffer.from('{not json', 'utf8'), false, 'invalid JSON'],
      [Buffer.from(JSON.stringify({ type: 'ping' }), 'utf8'), false, 'ping first frame'],
      [
        Buffer.from(JSON.stringify({ type: 'subscribe', after_seq: 0 }), 'utf8'),
        false,
        'subscribe first frame',
      ],
      [
        Buffer.from(JSON.stringify({ type: 'auth', token: SAMPLE_TOKEN, after_seq: -1 }), 'utf8'),
        false,
        'negative after_seq',
      ],
      [
        Buffer.from(JSON.stringify({ type: 'auth', token: SAMPLE_TOKEN, after_seq: 1.5 }), 'utf8'),
        false,
        'float after_seq',
      ],
      [
        Buffer.from(
          JSON.stringify({ type: 'auth', token: SAMPLE_TOKEN, after_seq: 2 ** 53 }),
          'utf8',
        ),
        false,
        'unsafe after_seq',
      ],
      [
        Buffer.from(JSON.stringify({ type: 'auth', token: '   ' }), 'utf8'),
        false,
        'whitespace token',
      ],
    ];

    for (const [payload, isBinary, label] of badFirstFrames) {
      const res = parseWsFirstAuthFrame(payload, isBinary, SAMPLE_TOKEN);
      assert.equal(res.ok, false, `Expected 1008 rejection for ${label}`);
      if (!res.ok) {
        assert.equal(res.closeCode, WS_CLOSE_POLICY_VIOLATION);
        assert.equal(res.closeReason.includes(SAMPLE_TOKEN), false);
        assert.equal(res.closeReason.includes('wrong-candidate'), false);
      }
    }
  });
});
