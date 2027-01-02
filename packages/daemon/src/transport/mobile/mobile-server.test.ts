// M5 ⑦ 契约测试（红→绿）：移动端最小面的安全控制项。
// 对应 docs/design/2026-experience-redesign/M5-MOBILE-SECURITY-REVIEW.md §6「落地验证」逐条。
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { describe, it } from 'node:test';
import {
  MobileTokenStore,
  PairingCodeStore,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  generatePairingCode,
} from './pairing.js';
import { generateSelfSignedCert } from './self-signed-cert.js';
import { MobileActionError, startMobileServer, type MobileServices } from './mobile-server.js';

interface JsonResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly json: Record<string, unknown>;
  readonly text: string;
}

function request(
  origin: string,
  options: {
    readonly method: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
    readonly plainHttp?: boolean;
  },
): Promise<JsonResponse> {
  const url = new URL(options.path, origin);
  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method: options.method,
        headers: {
          ...(payload !== undefined
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
          ...(options.headers ?? {}),
        },
        ...(isHttps ? { ca: [] as string[], rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown>;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const services: MobileServices = {
  listPending: () => ({
    permissions: [
      {
        requestId: 'perm_1',
        toolName: 'Edit',
        category: 'edit',
        description: '修改 src/a.ts',
        targetPaths: ['src/a.ts'],
        command: null,
        createdAt: '2026-12-12T00:00:00.000Z',
      },
    ],
    plans: [
      {
        planId: 'plan_1',
        title: '归一化重构',
        summary: '把行尾归一化收敛到 parser',
        subtaskCount: 2,
        createdAt: '2026-12-12T00:00:00.000Z',
      },
    ],
  }),
  resolvePermission: () => {},
  approvePlan: () => {},
};

async function withServer(
  overrides: Partial<Parameters<typeof startMobileServer>[0]> = {},
  fn: (ctx: {
    server: Awaited<ReturnType<typeof startMobileServer>>;
    origin: string;
    code: string;
  }) => Promise<void>,
): Promise<void> {
  let currentCode = '';
  const server = await startMobileServer({
    host: '127.0.0.1',
    port: 0,
    services,
    onStarted: (info) => {
      currentCode = info.pairingCode;
    },
    ...overrides,
  });
  try {
    await fn({ server, origin: server.origin, code: currentCode });
  } finally {
    await server.close();
  }
}

async function pair(origin: string, code: string): Promise<string> {
  const res = await request(origin, {
    method: 'POST',
    path: '/m/pair',
    headers: { 'x-mobile-client': '1' },
    body: { code },
  });
  assert.equal(res.status, 200, res.text);
  return res.json['token'] as string;
}

describe('M5 ⑦ 配对码与 token 的纯逻辑', () => {
  it('配对码熵：8 位 × 32 字符集；不同时刻生成不同码', () => {
    assert.equal(PAIRING_CODE_LENGTH, 8);
    assert.equal(new Set(PAIRING_CODE_ALPHABET).size, 32);
    const codes = new Set(Array.from({ length: 50 }, () => generatePairingCode()));
    assert.equal(codes.size, 50);
    for (const code of codes) {
      assert.equal(code.length, 8);
      for (const ch of code) assert.ok(PAIRING_CODE_ALPHABET.includes(ch));
    }
  });

  it('配对码一次性 / 过期 / 5 次错误作废', () => {
    let nowMs = 1_000;
    const store = new PairingCodeStore({ ttlMs: 5 * 60_000, maxAttempts: 5, now: () => nowMs });
    const { code } = store.issue();
    assert.deepEqual(store.consume(code), { ok: true });
    assert.deepEqual(store.consume(code), { ok: false, reason: 'invalid' }, '第二次使用必须失效');

    const expired = new PairingCodeStore({ ttlMs: 1_000, now: () => nowMs });
    const issued = expired.issue();
    nowMs += 2_000;
    assert.deepEqual(expired.consume(issued.code), { ok: false, reason: 'expired' });

    const brute = new PairingCodeStore({ maxAttempts: 5, now: () => nowMs });
    const target = brute.issue().code;
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(brute.consume('WRONG123'), { ok: false, reason: 'invalid' });
    }
    assert.deepEqual(brute.consume('WRONG123'), { ok: false, reason: 'exhausted' });
    assert.deepEqual(
      brute.consume(target),
      { ok: false, reason: 'invalid' },
      '作废后即使码正确也不接受',
    );
  });

  it('token：过期 / 轮换吊销旧 token / 显式吊销 / 全量吊销', () => {
    let nowMs = 0;
    const expiring = new MobileTokenStore({ ttlMs: 60_000, now: () => nowMs });
    const first = expiring.issue();
    assert.equal(expiring.verify(first.token), true);
    nowMs += 61_000;
    assert.equal(expiring.verify(first.token), false, '过期必须失效');

    const store = new MobileTokenStore({ ttlMs: 60_000, now: () => nowMs });
    const second = store.issue();
    const rotated = store.rotate(second.token);
    assert.ok(rotated !== null);
    assert.equal(store.verify(second.token), false, '轮换后旧 token 立即吊销');
    assert.equal(store.verify(rotated.token), true);

    store.revoke(rotated.token);
    assert.equal(store.verify(rotated.token), false);

    const a = store.issue();
    const b = store.issue();
    assert.equal(store.activeCount, 2);
    store.revokeAll();
    assert.equal(store.verify(a.token), false);
    assert.equal(store.verify(b.token), false);
    assert.equal(store.activeCount, 0);
  });
});

describe('M5 ⑦ 自签证书（零原生依赖）', () => {
  it('生成可用的 X.509 v3 证书：SAN 含监听地址，TLS 握手成功且可被自身 CA 校验', async () => {
    const cert = generateSelfSignedCert({ ipAddresses: ['127.0.0.1'], dnsNames: ['localhost'] });
    assert.match(cert.certPem, /^-----BEGIN CERTIFICATE-----/);
    assert.match(cert.keyPem, /^-----BEGIN PRIVATE KEY-----/);
    assert.match(cert.fingerprintSha256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

    const server = https.createServer({ cert: cert.certPem, key: cert.keyPem }, (_req, res) => {
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const authorized = await new Promise<{ authorized: boolean; protocol: string }>(
        (resolve, reject) => {
          const socket = tls.connect(
            { host: '127.0.0.1', port, ca: [cert.certPem], servername: 'localhost' },
            () => {
              const result = {
                authorized: socket.authorized,
                protocol: socket.getProtocol() ?? '',
              };
              socket.end();
              resolve(result);
            },
          );
          socket.on('error', reject);
        },
      );
      assert.equal(authorized.authorized, true, '自签证书应可作为自身 CA 通过校验（SAN 命中）');
      assert.ok(authorized.protocol.startsWith('TLSv1.'), authorized.protocol);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('M5 ⑦ 移动端 listener 的安全控制项', () => {
  it('配对码一次性：第二次使用 → 401', async () => {
    await withServer({}, async ({ origin, code }) => {
      await pair(origin, code);
      const second = await request(origin, {
        method: 'POST',
        path: '/m/pair',
        headers: { 'x-mobile-client': '1' },
        body: { code },
      });
      assert.equal(second.status, 401);
      assert.equal(second.json['error'], 'invalid');
    });
  });

  it('错误配对码 5 次即作废（第 6 次即使正确码也 401）', async () => {
    await withServer({ maxPairAttempts: 5 }, async ({ origin, code }) => {
      for (let i = 0; i < 5; i += 1) {
        const wrong = await request(origin, {
          method: 'POST',
          path: '/m/pair',
          headers: { 'x-mobile-client': '1' },
          body: { code: 'WRONG123' },
        });
        assert.equal(wrong.status, 401);
      }
      const correct = await request(origin, {
        method: 'POST',
        path: '/m/pair',
        headers: { 'x-mobile-client': '1' },
        body: { code },
      });
      assert.equal(correct.status, 401, '作废后即使码正确也不接受');
    });
  });

  it('token 过期 → 401；轮换吊销旧 token → 401', async () => {
    let nowMs = 0;
    await withServer({ now: () => nowMs, tokenTtlMs: 1_000 }, async ({ origin, code }) => {
      const token = await pair(origin, code);
      const ok = await request(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(ok.status, 200);

      const rotated = await request(origin, {
        method: 'POST',
        path: '/m/api/token/rotate',
        headers: { authorization: `Bearer ${token}`, 'x-mobile-client': '1' },
        body: {},
      });
      assert.equal(rotated.status, 200);
      const newToken = rotated.json['token'] as string;
      assert.notEqual(newToken, token);

      const old = await request(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(old.status, 401, '轮换后旧 token 必须立即失效');

      nowMs += 2_000;
      const expired = await request(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${newToken}` },
      });
      assert.equal(expired.status, 401, '过期 token 必须失效');
    });
  });

  it('越权面：无凭据 401；主 daemon token 不被接受；白名单外路径 404；无 diff / 文件内容', async () => {
    await withServer({ daemonToken: 'master-token' }, async ({ origin, code }) => {
      const anon = await request(origin, { method: 'GET', path: '/m/api/pending' });
      assert.equal(anon.status, 401);

      const master = await request(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: 'Bearer master-token' },
      });
      assert.equal(master.status, 401, '主 daemon token 绝不能当移动端凭据');

      const token = await pair(origin, code);
      for (const forbidden of [
        '/api/plans',
        '/m/api/diff',
        '/m/api/files',
        '/m/api/terminal',
        '/m/api/settings',
        '/m/api/plans/plan_1/cancel',
        '/m/api/permissions/perm_1/resolve/extra',
      ]) {
        const res = await request(origin, {
          method: 'GET',
          path: forbidden,
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(res.status, 404, `${forbidden} 必须是 404`);
      }

      const pending = await request(origin, {
        method: 'GET',
        path: '/m/api/pending',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(pending.status, 200);
      const text = pending.text;
      for (const leak of ['unifiedDiff', 'diff', 'content', 'fileContent', 'stdout']) {
        assert.ok(!text.includes(leak), `响应体不得含 ${leak}`);
      }
    });
  });

  it('CSRF / Origin：缺自定义头 → 403；跨站 Origin → 403；cross-site → 403', async () => {
    await withServer({}, async ({ origin, code }) => {
      const token = await pair(origin, code);
      const noHeader = await request(origin, {
        method: 'POST',
        path: '/m/api/permissions/perm_1/resolve',
        headers: { authorization: `Bearer ${token}` },
        body: { decision: 'deny' },
      });
      assert.equal(noHeader.status, 403);
      assert.equal(noHeader.json['error'], 'MISSING_CLIENT_HEADER');

      const crossOrigin = await request(origin, {
        method: 'POST',
        path: '/m/api/permissions/perm_1/resolve',
        headers: {
          authorization: `Bearer ${token}`,
          'x-mobile-client': '1',
          origin: 'https://evil.example',
        },
        body: { decision: 'deny' },
      });
      assert.equal(crossOrigin.status, 403);
      assert.equal(crossOrigin.json['error'], 'CROSS_ORIGIN');

      const crossSite = await request(origin, {
        method: 'POST',
        path: '/m/api/permissions/perm_1/resolve',
        headers: {
          authorization: `Bearer ${token}`,
          'x-mobile-client': '1',
          'sec-fetch-site': 'cross-site',
        },
        body: { decision: 'deny' },
      });
      assert.equal(crossSite.status, 403);
      assert.equal(crossSite.json['error'], 'CROSS_SITE');
    });
  });

  it('合法同源 Origin（绑定 0.0.0.0、手机以 LAN/回环地址访问）→ 放行（不因绑定地址误判跨站）', async () => {
    const resolved: Array<{ id: string; decision: string }> = [];
    let bindOrigin = '';
    await withServer(
      {
        // 生产默认绑定 0.0.0.0；这里让「绑定地址」与「客户端实际访问的 Host」不同，
        // 回归到「期望 origin = 绑定地址」的旧实现时本用例必须变红。
        host: '0.0.0.0',
        services: {
          listPending: () => ({ permissions: [], plans: [] }),
          resolvePermission: (id, decision) => {
            resolved.push({ id, decision });
          },
          approvePlan: () => {},
        },
        onStarted: (info) => {
          bindOrigin = info.origin;
        },
      },
      async ({ server, code }) => {
        const clientOrigin = `https://127.0.0.1:${server.port}`;
        assert.match(bindOrigin, /^https:\/\/0\.0\.0\.0:/, '绑定地址应是 0.0.0.0');
        // 本用例自带 onStarted（为了读绑定地址），所以配对码直接从 store 取
        const pairingCode = server.pairing.state?.code ?? code;
        assert.ok(pairingCode.length === 8);
        const token = await pair(clientOrigin, pairingCode);
        const host = new URL(clientOrigin).host;
        const res = await request(clientOrigin, {
          method: 'POST',
          path: '/m/api/permissions/perm_1/resolve',
          headers: {
            authorization: `Bearer ${token}`,
            'x-mobile-client': '1',
            origin: `https://${host}`,
          },
          body: { decision: 'deny' },
        });
        assert.equal(res.status, 200, res.text);
        assert.deepEqual(resolved, [{ id: 'perm_1', decision: 'deny' }]);

        // 伪造的跨站 Origin 仍然被拒（Host 与 Origin 不一致）
        const evil = await request(clientOrigin, {
          method: 'POST',
          path: '/m/api/permissions/perm_1/resolve',
          headers: {
            authorization: `Bearer ${token}`,
            'x-mobile-client': '1',
            origin: 'https://evil.example',
          },
          body: { decision: 'deny' },
        });
        assert.equal(evil.status, 403);
      },
    );
  });

  it('批准面：只接受 allow_once / deny（不提供本会话允许）；计划只提供批准', async () => {
    const calls: string[] = [];
    await withServer(
      {
        services: {
          listPending: () => ({ permissions: [], plans: [] }),
          resolvePermission: (id, decision) => {
            calls.push(`perm:${id}:${decision}`);
          },
          approvePlan: (id) => {
            calls.push(`plan:${id}`);
          },
        },
      },
      async ({ origin, code }) => {
        const token = await pair(origin, code);
        const headers = { authorization: `Bearer ${token}`, 'x-mobile-client': '1' };

        const session = await request(origin, {
          method: 'POST',
          path: '/m/api/permissions/perm_1/resolve',
          headers,
          body: { decision: 'allow_session' },
        });
        assert.equal(session.status, 400, '本会话允许不得从移动端授予');
        assert.equal(session.json['error'], 'DECISION_NOT_ALLOWED');

        const allow = await request(origin, {
          method: 'POST',
          path: '/m/api/permissions/perm_1/resolve',
          headers,
          body: { decision: 'allow_once' },
        });
        assert.equal(allow.status, 200);

        const deny = await request(origin, {
          method: 'POST',
          path: '/m/api/permissions/perm_2/resolve',
          headers,
          body: { decision: 'deny' },
        });
        assert.equal(deny.status, 200);

        const approve = await request(origin, {
          method: 'POST',
          path: '/m/api/plans/plan_1/approve',
          headers,
          body: {},
        });
        assert.equal(approve.status, 200);

        assert.deepEqual(calls, ['perm:perm_1:allow_once', 'perm:perm_2:deny', 'plan:plan_1']);
      },
    );
  });

  it('明文 HTTP 访问被拒绝（只提供 HTTPS）', async () => {
    await withServer({}, async ({ server }) => {
      const plainOrigin = `http://127.0.0.1:${server.port}`;
      await assert.rejects(
        async () => {
          await request(plainOrigin, { method: 'GET', path: '/m' });
        },
        (err: unknown) => {
          assert.ok(err instanceof Error);
          return true;
        },
      );
    });
  });

  it('页面可取到（无凭据），根路径 / 重定向至 /m，且页面不含外部资源', async () => {
    await withServer({}, async ({ origin }) => {
      const rootRedirect = await request(origin, { method: 'GET', path: '/' });
      assert.equal(rootRedirect.status, 302);
      assert.equal(rootRedirect.headers.location, '/m');
      assert.equal(rootRedirect.headers['cache-control'], 'no-store');
      assert.equal(rootRedirect.headers['x-content-type-options'], 'nosniff');

      const page = await request(origin, { method: 'GET', path: '/m' });
      assert.equal(page.status, 200);
      assert.match(page.text, /配对码/);
      assert.match(page.text, /拒绝计划/);
      assert.match(page.text, /否决高危资产/);
      assert.ok(!page.text.includes('http://'), '页面不得引用外部资源');
      assert.ok(!page.text.includes('https://'), '页面不得引用外部资源');
    });
  });

  it('A9-M2: /m/api/pending 含 3-state counts 与脱敏 highRiskAssets；高危权限拒绝 allow_once；支持 reject 与 veto', async () => {
    const calls: string[] = [];
    await withServer(
      {
        services: {
          listPending: () => ({
            permissions: [
              {
                requestId: 'perm_ok',
                toolName: 'Bash',
                category: 'bash',
                description: '[fp:deadbeef1234] Inspect unifiedDiff and stdout content',
                targetPaths: [
                  'src/a.ts',
                  'packages/daemon/src/diff-helper.ts',
                  'src/fileContent.ts',
                  'src/stdout.ts',
                ],
                command: 'cat fileContent diff',
                createdAt: '2026-12-12T00:00:00.000Z',
              },
            ],
            plans: [
              {
                planId: 'plan_1',
                title: 'Fix diff parser stdout',
                summary: 'Update content handling',
                subtaskCount: 2,
                createdAt: '2026-12-12T00:00:00.000Z',
              },
            ],
            counts: { working: 3, done: 4, needsYou: 3 },
            highRiskAssets: [
              {
                targetId: 'perm_fuse',
                kind: 'high_risk_permission',
                title: 'high_risk_diff_fuse: .github/workflows/ci.yml',
                categories: ['ci_workflow', 'high_risk_diff_fuse'],
                targetPaths: ['.github/workflows/diff-check.yml'],
                planId: 'plan_1',
                createdAt: '2026-12-12T00:00:00.000Z',
              },
            ],
          }),
          isHighRiskPermission: (id) => id === 'perm_fuse',
          resolvePermission: (id, decision) => {
            calls.push(`perm:${id}:${decision}`);
          },
          approvePlan: () => {},
          rejectPlan: (id, reason) => {
            if (id === 'plan_missing') {
              throw new MobileActionError(404, 'PLAN_NOT_FOUND');
            }
            calls.push(`reject:${id}:${reason ?? ''}`);
          },
          vetoHighRisk: (id, reason) => {
            calls.push(`veto:${id}:${reason ?? ''}`);
          },
        },
      },
      async ({ origin, code }) => {
        const token = await pair(origin, code);
        const headers = { authorization: `Bearer ${token}`, 'x-mobile-client': '1' };

        const pending = await request(origin, {
          method: 'GET',
          path: '/m/api/pending',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(pending.status, 200);
        assert.deepEqual(pending.json['counts'], { working: 3, done: 4, needsYou: 3 });
        assert.equal((pending.json['highRiskAssets'] as unknown[]).length, 1);
        const perms = pending.json['permissions'] as Array<{ targetPaths: string[] }>;
        assert.deepEqual(perms[0]?.targetPaths, [
          'src/a.ts',
          'packages/daemon/src/patch-helper.ts',
          'src/body.ts',
          'src/output.ts',
        ]);
        for (const leak of ['unifiedDiff', 'diff', 'content', 'fileContent', 'stdout']) {
          assert.ok(!pending.text.includes(leak), `响应体不得含 ${leak}: ${pending.text}`);
        }

        const fuseAllow = await request(origin, {
          method: 'POST',
          path: '/m/api/permissions/perm_fuse/resolve',
          headers,
          body: { decision: 'allow_once' },
        });
        assert.equal(fuseAllow.status, 400);
        assert.equal(fuseAllow.json['error'], 'DECISION_NOT_ALLOWED');

        const missingReject = await request(origin, {
          method: 'POST',
          path: '/m/api/plans/plan_missing/reject',
          headers,
          body: {},
        });
        assert.equal(missingReject.status, 404);
        assert.equal(missingReject.json['error'], 'PLAN_NOT_FOUND');

        const rejectNoHeader = await request(origin, {
          method: 'POST',
          path: '/m/api/plans/plan_1/reject',
          headers: { authorization: `Bearer ${token}` },
          body: {},
        });
        assert.equal(rejectNoHeader.status, 403);

        const rejected = await request(origin, {
          method: 'POST',
          path: '/m/api/plans/plan_1/reject',
          headers,
          body: { reason: 'too risky' },
        });
        assert.equal(rejected.status, 200);

        const vetoed = await request(origin, {
          method: 'POST',
          path: '/m/api/high-risk/perm_fuse/veto',
          headers,
          body: { reason: 'block supply chain' },
        });
        assert.equal(vetoed.status, 200);

        assert.deepEqual(calls, ['reject:plan_1:too risky', 'veto:perm_fuse:block supply chain']);
      },
    );
  });

  it('A9-M2: 未提供 rejectPlan / vetoHighRisk 时返回 501 NOT_SUPPORTED', async () => {
    await withServer({}, async ({ origin, code }) => {
      const token = await pair(origin, code);
      const headers = { authorization: `Bearer ${token}`, 'x-mobile-client': '1' };
      const r1 = await request(origin, {
        method: 'POST',
        path: '/m/api/plans/plan_1/reject',
        headers,
        body: {},
      });
      assert.equal(r1.status, 501);
      assert.equal(r1.json['error'], 'NOT_SUPPORTED');

      const r2 = await request(origin, {
        method: 'POST',
        path: '/m/api/high-risk/perm_1/veto',
        headers,
        body: {},
      });
      assert.equal(r2.status, 501);
      assert.equal(r2.json['error'], 'NOT_SUPPORTED');
    });
  });
});
