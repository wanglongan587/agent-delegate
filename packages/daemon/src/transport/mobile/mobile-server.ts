// M5 ⑦（07 §9「移动端：本轮只留『只读 + 批准』最小面（本地 HTTPS + 一次性配对码）」）：
// 独立的 HTTPS listener + 路由白名单。安全评审见
// docs/design/mobile-security.md。
//
// 铁律：
//  - 主 daemon token 在这里**不被接受**；移动端 token 在主 listener **不被接受**（两个独立 listener）。
//  - 无 Cookie；token 只走 Authorization 头；写操作要求自定义头 + 同源 Origin。
//  - 只做「看 + 批准/拒绝」：无 diff、无文件内容、无终端、无设置、无取消/中止。
import crypto from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  computeMobileGlobalCounts,
  type MobileGlobalCounts,
  redactMobileSafeText,
} from '../../domain/mobile/mobile-triage-policy.js';
import { MobileTokenStore, PairingCodeStore } from './pairing.js';
import { generateSelfSignedCert, type SelfSignedCert } from './self-signed-cert.js';

const MOBILE_MAX_BODY_BYTES = 16 * 1024;

export class MobileActionError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'MobileActionError';
  }
}

export interface MobileHighRiskAsset {
  readonly targetId: string;
  readonly kind: 'high_risk_permission' | 'high_risk_plan';
  readonly title: string;
  readonly categories: readonly string[];
  readonly targetPaths: readonly string[];
  readonly planId: string | null;
  readonly createdAt: string;
}

interface MobilePendingPermission {
  readonly requestId: string;
  readonly toolName: string;
  readonly category: string;
  readonly description: string;
  readonly targetPaths: readonly string[];
  readonly command: string | null;
  readonly createdAt: string;
}

interface MobilePendingPlan {
  readonly planId: string;
  readonly title: string;
  readonly summary: string;
  readonly subtaskCount: number;
  readonly createdAt: string;
}

interface MobilePendingSnapshot {
  readonly permissions: readonly MobilePendingPermission[];
  readonly plans: readonly MobilePendingPlan[];
  readonly counts?: MobileGlobalCounts;
  readonly highRiskAssets?: readonly MobileHighRiskAsset[];
}

/** 移动端唯一能调用的业务动作（与桌面同一 service，不复制语义）。 */
export interface MobileServices {
  listPending(): Promise<MobilePendingSnapshot> | MobilePendingSnapshot;
  resolvePermission(requestId: string, decision: 'allow_once' | 'deny'): Promise<void> | void;
  approvePlan(planId: string): Promise<void> | void;
  isHighRiskPermission?(requestId: string): Promise<boolean> | boolean;
  rejectPlan?(planId: string, reason?: string): Promise<void> | void;
  vetoHighRisk?(targetId: string, reason?: string): Promise<void> | void;
}

interface MobileServerOptions {
  readonly host: string;
  readonly port?: number;
  readonly services: MobileServices;
  /** 主 daemon token：出现在这里时必须被拒绝（防止误用主凭据）。 */
  readonly daemonToken?: string;
  readonly now?: () => number;
  readonly pairingTtlMs?: number;
  readonly tokenTtlMs?: number;
  readonly maxPairAttempts?: number;
  readonly cert?: SelfSignedCert;
  readonly onStarted?: (info: {
    readonly origin: string;
    readonly pairingCode: string;
    readonly pairingExpiresAtMs: number;
    readonly fingerprintSha256: string;
  }) => void;
}

export interface RunningMobileServer {
  readonly origin: string;
  readonly port: number;
  readonly cert: SelfSignedCert;
  readonly pairing: PairingCodeStore;
  readonly tokens: MobileTokenStore;
  issuePairingCode(): { code: string; expiresAtMs: number };
  close(): Promise<void>;
}

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(
  req: import('node:http').IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MOBILE_MAX_BODY_BYTES) {
      throw new Error('BODY_TOO_LARGE');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('INVALID_BODY');
  }
  return parsed as Record<string, unknown>;
}

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需要你 · 移动端最小面</title>
<style>
:root { color-scheme: light dark; --bg:#FAFAFB; --ink:#0F172A; --line:#E3E6EC; --attend:#C2610C; --card:#FFFFFF; }
@media (prefers-color-scheme: dark) { :root { --bg:#0C0D10; --ink:#F3F5F8; --line:#262A33; --attend:#F0A34B; --card:#131418; } }
* { box-sizing: border-box; }
body { margin:0; padding:16px; background:var(--bg); color:var(--ink); font:15px/1.7 system-ui, -apple-system, "Segoe UI", sans-serif; }
h1 { font-size:17px; margin:0 0 12px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; margin-bottom:12px; }
.why { border-left:3px solid var(--attend); padding-left:10px; margin:8px 0; font-size:14px; }
button { font:inherit; min-height:40px; padding:8px 14px; border-radius:10px; border:1px solid var(--line); background:var(--card); color:var(--ink); margin-right:8px; }
button.primary { background:var(--ink); color:var(--bg); border-color:var(--ink); }
.counts { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; }
.pill { border:1px solid var(--line); border-radius:999px; padding:4px 10px; font-size:13px; background:var(--card); }
input { font:inherit; padding:8px 10px; border:1px solid var(--line); border-radius:10px; width:100%; }
.muted { opacity:.7; font-size:13px; }
code { font-size:13px; word-break:break-all; }
</style>
</head>
<body>
<h1>需要你</h1>
<div id="pair" class="card">
  <div class="muted">在电脑上的终端里输入一次性配对码。</div>
  <input id="code" autocomplete="off" autocapitalize="characters" placeholder="配对码">
  <div style="margin-top:8px"><button class="primary" id="btn-pair">配对</button></div>
  <div id="pair-error" class="why" hidden></div>
</div>
<div id="app" hidden>
  <div id="counts" class="counts"></div>
  <div id="list"></div>
  <div class="card"><button id="btn-rotate">轮换凭据</button><button id="btn-revoke">退出</button></div>
  <div id="app-error" class="why" hidden></div>
</div>
<script>
var token = null;
function h(tag, attrs, children) {
  var el = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
  (children || []).forEach(function (c) { el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
  return el;
}
function show(el, text) { el.textContent = text; el.hidden = false; }
function hide(el) { el.hidden = true; }
async function api(method, path, body) {
  var headers = { 'x-mobile-client': '1' };
  if (token) headers['authorization'] = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  var res = await fetch(path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) });
  var json = await res.json().catch(function () { return {}; });
  if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
  return json;
}
async function refresh() {
  var snap = await api('GET', '/m/api/pending');
  var countsEl = document.getElementById('counts');
  countsEl.textContent = '';
  var c = snap.counts || { working: 0, done: 0, needsYou: 0 };
  countsEl.appendChild(h('span', { class: 'pill' }, ['进行中 (Working): ' + c.working]));
  countsEl.appendChild(h('span', { class: 'pill' }, ['已完成 (Done): ' + c.done]));
  countsEl.appendChild(h('span', { class: 'pill' }, ['需要你 (Needs You): ' + c.needsYou]));
  var list = document.getElementById('list');
  list.textContent = '';
  var highRisk = snap.highRiskAssets || [];
  if (snap.permissions.length === 0 && snap.plans.length === 0 && highRisk.length === 0) {
    list.appendChild(h('div', { class: 'card muted' }, ['现在没有需要你的事。']));
    return;
  }
  highRisk.forEach(function (a) {
    var card = h('div', { class: 'card' }, [
      h('div', {}, ['高危资产待否决 · ' + a.title]),
      h('div', { class: 'why' }, ['命中类别：' + ((a.categories || []).join('、') || 'high_risk')]),
      h('div', { class: 'muted' }, [(a.targetPaths || []).join('、') || '没有目标路径']),
    ]);
    var veto = h('button', {}, ['否决高危资产']);
    veto.onclick = function () { act('/m/api/high-risk/' + encodeURIComponent(a.targetId) + '/veto', {}); };
    card.appendChild(veto);
    list.appendChild(card);
  });
  snap.permissions.forEach(function (p) {
    var card = h('div', { class: 'card' }, [
      h('div', {}, ['权限请求 · ' + p.toolName]),
      h('div', { class: 'why' }, [p.description]),
      h('div', { class: 'muted' }, [p.targetPaths.join('、') || '没有目标路径']),
      p.command ? h('div', {}, [h('code', {}, [p.command])]) : h('span', {}, []),
    ]);
    var allow = h('button', { class: 'primary' }, ['仅允许本次']);
    var deny = h('button', {}, ['拒绝']);
    allow.onclick = function () { act('/m/api/permissions/' + encodeURIComponent(p.requestId) + '/resolve', { decision: 'allow_once' }); };
    deny.onclick = function () { act('/m/api/permissions/' + encodeURIComponent(p.requestId) + '/resolve', { decision: 'deny' }); };
    card.appendChild(allow); card.appendChild(deny);
    list.appendChild(card);
  });
  snap.plans.forEach(function (p) {
    var card = h('div', { class: 'card' }, [
      h('div', {}, ['待批准计划 · ' + p.title]),
      h('div', { class: 'why' }, [p.summary]),
      h('div', { class: 'muted' }, [p.subtaskCount + ' 个子任务']),
    ]);
    var approve = h('button', { class: 'primary' }, ['批准执行']);
    var reject = h('button', {}, ['拒绝计划']);
    approve.onclick = function () { act('/m/api/plans/' + encodeURIComponent(p.planId) + '/approve', {}); };
    reject.onclick = function () { act('/m/api/plans/' + encodeURIComponent(p.planId) + '/reject', {}); };
    card.appendChild(approve); card.appendChild(reject);
    list.appendChild(card);
  });
}
async function act(path, body) {
  hide(document.getElementById('app-error'));
  try { await api('POST', path, body); await refresh(); }
  catch (err) { show(document.getElementById('app-error'), '没有成功：' + err.message); }
}
document.getElementById('btn-pair').onclick = async function () {
  hide(document.getElementById('pair-error'));
  try {
    var code = document.getElementById('code').value;
    var res = await api('POST', '/m/pair', { code: code });
    token = res.token;
    document.getElementById('pair').hidden = true;
    document.getElementById('app').hidden = false;
    await refresh();
  } catch (err) { show(document.getElementById('pair-error'), '配对失败：' + err.message); }
};
document.getElementById('btn-rotate').onclick = async function () {
  try { var res = await api('POST', '/m/api/token/rotate', {}); token = res.token; await refresh(); }
  catch (err) { show(document.getElementById('app-error'), '轮换失败：' + err.message); }
};
document.getElementById('btn-revoke').onclick = async function () {
  try { await api('POST', '/m/api/token/revoke', {}); } catch (err) {}
  token = null;
  document.getElementById('app').hidden = true;
  document.getElementById('pair').hidden = false;
};
</script>
</body>
</html>
`;

export async function startMobileServer(
  options: MobileServerOptions,
): Promise<RunningMobileServer> {
  const cert = options.cert ?? generateSelfSignedCert({ ipAddresses: [options.host] });
  const pairing = new PairingCodeStore({
    ...(options.pairingTtlMs !== undefined ? { ttlMs: options.pairingTtlMs } : {}),
    ...(options.maxPairAttempts !== undefined ? { maxAttempts: options.maxPairAttempts } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const tokens = new MobileTokenStore({
    ...(options.tokenTtlMs !== undefined ? { ttlMs: options.tokenTtlMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const requireToken = (req: import('node:http').IncomingMessage): string | null => {
    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const presented = header.slice('Bearer '.length).trim();
    if (presented.length === 0) return null;
    // 主 daemon token 绝不被接受（越权面）。
    if (
      options.daemonToken !== undefined &&
      constantTimeEqualsSafe(presented, options.daemonToken)
    ) {
      return null;
    }
    return tokens.verify(presented) ? presented : null;
  };

  const guardWrite = (req: import('node:http').IncomingMessage): string | null => {
    if (req.headers['x-mobile-client'] !== '1') return 'MISSING_CLIENT_HEADER';
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite === 'cross-site') return 'CROSS_SITE';
    const reqOrigin = req.headers['origin'];
    if (typeof reqOrigin === 'string') {
      // 期望 origin 由**本次请求的 Host 头**推导（手机用 LAN IP 访问时 Host 就是那个 IP），
      // 不能用绑定地址（0.0.0.0）——否则所有真实手机请求都会被判成跨站。
      // 跨站请求的 Host 由浏览器固定为攻击目标，因此仍然会被拒。
      const host = typeof req.headers['host'] === 'string' ? req.headers['host'] : '';
      if (host.length === 0 || reqOrigin !== `https://${host}`) return 'CROSS_ORIGIN';
    }
    return null;
  };

  const server = https.createServer(
    { cert: cert.certPem, key: cert.keyPem, minVersion: 'TLSv1.2' },
    (req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'https://localhost');
        const path = url.pathname;
        const method = req.method ?? 'GET';

        // ── 根路径重定向到 /m（UX-02：访问日志打印的根地址直接进入移动端配对页）──
        if (method === 'GET' && path === '/') {
          res.writeHead(302, {
            location: '/m',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
          });
          res.end();
          return;
        }

        // ── 页面（无凭据）──
        if (method === 'GET' && path === '/m') {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
          });
          res.end(PAGE_HTML);
          return;
        }

        // ── 配对（无凭据；一次性配对码）──
        if (method === 'POST' && path === '/m/pair') {
          const guard = guardWrite(req);
          if (guard !== null) {
            sendJson(res, 403, { error: guard });
            return;
          }
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch {
            sendJson(res, 400, { error: 'INVALID_BODY' });
            return;
          }
          const code = typeof body['code'] === 'string' ? body['code'] : '';
          const result = pairing.consume(code);
          if (!result.ok) {
            sendJson(res, 401, { error: result.reason });
            return;
          }
          const issued = tokens.issue();
          sendJson(res, 200, { token: issued.token, expiresAtMs: issued.expiresAtMs });
          return;
        }

        // ── 白名单外一律 404（不泄露路由存在性）──
        const isKnownApi =
          path === '/m/api/pending' ||
          path === '/m/api/token/rotate' ||
          path === '/m/api/token/revoke' ||
          /^\/m\/api\/permissions\/[^/]+\/resolve$/.test(path) ||
          /^\/m\/api\/plans\/[^/]+\/(?:approve|reject)$/.test(path) ||
          /^\/m\/api\/high-risk\/[^/]+\/veto$/.test(path);
        if (!isKnownApi) {
          sendJson(res, 404, { error: 'NOT_FOUND' });
          return;
        }

        const token = requireToken(req);
        if (token === null) {
          sendJson(res, 401, { error: 'UNAUTHORIZED' });
          return;
        }

        if (method === 'GET' && path === '/m/api/pending') {
          try {
            const raw = await options.services.listPending();
            const permissions = raw.permissions.map((p) => ({
              ...p,
              toolName: redactMobileSafeText(p.toolName),
              description: redactMobileSafeText(p.description),
              targetPaths: p.targetPaths.map(redactMobileSafeText),
              command: p.command !== null ? redactMobileSafeText(p.command) : null,
            }));
            const plans = raw.plans.map((p) => ({
              ...p,
              title: redactMobileSafeText(p.title),
              summary: redactMobileSafeText(p.summary),
            }));
            const highRiskAssets = (raw.highRiskAssets ?? []).map((a) => ({
              ...a,
              title: redactMobileSafeText(a.title),
              categories: a.categories.map((c) => redactMobileSafeText(c)),
              targetPaths: a.targetPaths.map((tp) => redactMobileSafeText(tp)),
            }));
            const counts =
              raw.counts ??
              computeMobileGlobalCounts({
                activeRunCount: 0,
                pendingPermissionsCount: permissions.length,
                awaitingApprovalPlansCount: plans.length,
                highRiskAssetCount: highRiskAssets.length,
                mergedPlansCount: 0,
              });
            sendJson(res, 200, { permissions, plans, counts, highRiskAssets });
          } catch {
            sendJson(res, 500, { error: 'PENDING_UNAVAILABLE' });
          }
          return;
        }

        if (method !== 'POST') {
          sendJson(res, 404, { error: 'NOT_FOUND' });
          return;
        }

        const guard = guardWrite(req);
        if (guard !== null) {
          sendJson(res, 403, { error: guard });
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'INVALID_BODY' });
          return;
        }

        try {
          if (path === '/m/api/token/rotate') {
            const rotated = tokens.rotate(token);
            if (rotated === null) {
              sendJson(res, 401, { error: 'UNAUTHORIZED' });
              return;
            }
            sendJson(res, 200, { token: rotated.token, expiresAtMs: rotated.expiresAtMs });
            return;
          }
          if (path === '/m/api/token/revoke') {
            tokens.revoke(token);
            sendJson(res, 200, { revoked: true });
            return;
          }
          const permMatch = /^\/m\/api\/permissions\/([^/]+)\/resolve$/.exec(path);
          if (permMatch !== null) {
            const requestId = decodeURIComponent(permMatch[1]!);
            const decision = body['decision'];
            // 只接受 allow_once / deny（不提供本会话允许：缩小授权面）。
            if (decision !== 'allow_once' && decision !== 'deny') {
              sendJson(res, 400, { error: 'DECISION_NOT_ALLOWED' });
              return;
            }
            if (
              decision === 'allow_once' &&
              (await options.services.isHighRiskPermission?.(requestId)) === true
            ) {
              sendJson(res, 400, { error: 'DECISION_NOT_ALLOWED' });
              return;
            }
            await options.services.resolvePermission(requestId, decision);
            sendJson(res, 200, { ok: true });
            return;
          }
          const planMatch = /^\/m\/api\/plans\/([^/]+)\/approve$/.exec(path);
          if (planMatch !== null) {
            await options.services.approvePlan(decodeURIComponent(planMatch[1]!));
            sendJson(res, 200, { ok: true });
            return;
          }
          const planRejectMatch = /^\/m\/api\/plans\/([^/]+)\/reject$/.exec(path);
          if (planRejectMatch !== null) {
            if (options.services.rejectPlan === undefined) {
              sendJson(res, 501, { error: 'NOT_SUPPORTED' });
              return;
            }
            const reason = typeof body['reason'] === 'string' ? body['reason'].trim() : undefined;
            await options.services.rejectPlan(
              decodeURIComponent(planRejectMatch[1]!),
              reason && reason.length > 0 ? reason : undefined,
            );
            sendJson(res, 200, { ok: true });
            return;
          }
          const vetoMatch = /^\/m\/api\/high-risk\/([^/]+)\/veto$/.exec(path);
          if (vetoMatch !== null) {
            if (options.services.vetoHighRisk === undefined) {
              sendJson(res, 501, { error: 'NOT_SUPPORTED' });
              return;
            }
            const reason = typeof body['reason'] === 'string' ? body['reason'].trim() : undefined;
            await options.services.vetoHighRisk(
              decodeURIComponent(vetoMatch[1]!),
              reason && reason.length > 0 ? reason : undefined,
            );
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 404, { error: 'NOT_FOUND' });
        } catch (err) {
          if (err instanceof MobileActionError) {
            sendJson(res, err.statusCode, { error: err.code });
            return;
          }
          sendJson(res, 409, { error: err instanceof Error ? err.message : 'ACTION_FAILED' });
        }
      })().catch(() => {
        try {
          sendJson(res, 500, { error: 'INTERNAL' });
        } catch {
          res.end();
        }
      });
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const origin = `https://${options.host}:${address.port}`;
  const issued = pairing.issue();
  options.onStarted?.({
    origin,
    pairingCode: issued.code,
    pairingExpiresAtMs: issued.expiresAtMs,
    fingerprintSha256: cert.fingerprintSha256,
  });

  return {
    origin,
    port: address.port,
    cert,
    pairing,
    tokens,
    issuePairingCode: () => pairing.issue(),
    async close() {
      tokens.revokeAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function constantTimeEqualsSafe(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}
