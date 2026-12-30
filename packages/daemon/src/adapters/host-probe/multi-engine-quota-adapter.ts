import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as C from '@agent-delegate/contracts';
import * as P from '../../domain/runs/quota-governor-policy.js';
import type { CodexQuotaClientPort } from '../../ports/host-probe.js';
import type * as QG from '../../ports/quota-governor.js';
import { isExistingFile, readNonEmptyEnv } from './model-probe-parsers.js';

type Hdr = Readonly<Record<string, string | readonly string[] | undefined>> | Headers;
type Sig = { u: number; r: string | null; b: boolean; at: number; k: 'rl' | 'hdr' };
type Opts = Partial<{
  codexQuotaClient: CodexQuotaClientPort;
  env: NodeJS.ProcessEnv;
  userHomeDir: string;
  nowMs: () => number;
  turnBudget5h: number;
  tokenBudget5h: number;
}>;

function parseReset(raw: string | null, now: number): string | null {
  const t = raw?.trim();
  if (!t) return null;
  if (/^\d+(?:\.\d+)?$/.test(t)) {
    const n = Number(t);
    return n > 0
      ? new Date(n >= 1e12 ? n : n >= 1e9 ? n * 1000 : now + n * 1000).toISOString()
      : null;
  }
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i.exec(t);
  const s = ((+(m?.[1] ?? 0) * 60 + +(m?.[2] ?? 0)) * 60 + +(m?.[3] ?? 0)) * 1000;
  const d = s + +(m?.[4] ?? 0);
  const ms = d > 0 ? now + d : Date.parse(t);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function parseMagpieGatewayHeaders(h: Hdr, now = Date.now()) {
  const ents = typeof (h as Headers).get === 'function' ? null : Object.entries(h);
  const str = (k: string) => {
    const v = ents ? ents.find(([a]) => a.toLowerCase() === k)?.[1] : (h as Headers).get(k);
    const s = Array.isArray(v) ? v[0] : v;
    return typeof s === 'string' && s.trim() ? s.trim() : null;
  };
  const num = (k: string) => {
    const n = Number(str(k) ?? 'NaN');
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const pcts: number[] = [];
  let zero = false;
  const direct = num('x-magpie-budget-used-percent');
  if (direct !== null) pcts.push(Math.min(100, direct));
  for (const k of ['requests', 'tokens']) {
    const [rem, lim] = [num(`x-ratelimit-remaining-${k}`), num(`x-ratelimit-limit-${k}`)];
    if (rem !== null && lim !== null && lim > 0) {
      pcts.push(Math.min(100, Math.max(0, (1 - rem / lim) * 100)));
      if (rem === 0) zero = true;
    }
  }
  const rk = 'x-ratelimit-reset-requests|x-ratelimit-reset-tokens|x-ratelimit-reset|retry-after';
  const resetsAt = rk
    .split('|')
    .map((k) => parseReset(str(k), now))
    .find(Boolean);
  if (!pcts.length && !resetsAt) return null;
  const p = pcts.length ? Math.round(Math.min(100, Math.max(...pcts)) * 100) / 100 : 100;
  return { usedPercent5h: p, resetsAt: resetsAt ?? null, blocked: zero || p >= 95 };
}

const CC_E = 'ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN';
const OC_E = 'OPENCODE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY';
const AG_F = '.gemini/antigravity-cli/settings.json';
const AUTH: Record<C.AdapterId, [string, string, string?]> = {
  codex: ['OPENAI_API_KEY', '.codex/auth.json'],
  'claude-code': [CC_E, '.claude/.credentials.json'],
  pi: ['', '.pi/agent/auth.json|.pi/agent/models.json'],
  antigravity: ['GEMINI_API_KEY|GOOGLE_API_KEY', AG_F, '.gemini/antigravity'],
  opencode: [OC_E, '.local/share/opencode/auth.json'],
};

export function detectLocalAdapterAuthSignal(
  id: C.AdapterId,
  env: NodeJS.ProcessEnv,
  home: string,
) {
  const [envs, files, dir] = AUTH[id];
  if (envs && envs.split('|').some((k) => readNonEmptyEnv(env, k) !== undefined)) return true;
  if (files.split('|').some((f) => isExistingFile(path.join(home, ...f.split('/'))))) return true;
  return dir ? fs.existsSync(path.join(home, ...dir.split('/'))) : false;
}

export class MultiEngineQuotaAdapter implements QG.MultiEngineQuotaProbePort, QG.QuotaGovernorPort {
  private readonly samples = new Map<C.AdapterId, P.SlidingWindowTurnSample[]>();
  private readonly signals = new Map<C.AdapterId, Sig>();
  private cached: { statuses: readonly C.EngineQuotaStatus[]; at: number } | null = null;

  constructor(private readonly opts: Opts = {}) {}
  private now = () => this.opts.nowMs?.() ?? Date.now();
  invalidateCache = () => {
    this.cached = null;
  };
  private setSig = (id: C.AdapterId, s: Sig) => {
    this.signals.set(id, s);
    this.cached = null;
  };

  recordTurnUsage(i: Parameters<QG.QuotaGovernorPort['recordTurnUsage']>[0]): void {
    const now = i.timestampMs ?? this.now();
    const cut = now - P.SLIDING_WINDOW_5H_MS;
    const list = (this.samples.get(i.adapterId) ?? []).filter((s) => s.timestampMs >= cut);
    const n = (v: number) => Math.max(0, Number(v) || 0);
    list.push({ timestampMs: now, inputTokens: n(i.inputTokens), outputTokens: n(i.outputTokens) });
    if (list.length > 4096) list.splice(0, list.length - 4096);
    this.samples.set(i.adapterId, list);
    this.cached = null;
  }

  recordRateLimitSignal(i: Parameters<QG.QuotaGovernorPort['recordRateLimitSignal']>[0]): void {
    const now = i.timestampMs ?? this.now();
    const p = i.resetsAt ? Date.parse(i.resetsAt) : Number.NaN;
    const at = Number.isFinite(p) && p > now ? p : now + 300_000;
    const u = Math.min(100, Math.max(0, i.usedPercent5h ?? 100));
    const r = i.resetsAt !== undefined ? i.resetsAt : new Date(at).toISOString();
    this.setSig(i.adapterId, { u, r, b: i.blocked ?? u >= 95, at, k: 'rl' });
  }

  recordGatewayHeaders(i: Parameters<QG.QuotaGovernorPort['recordGatewayHeaders']>[0]): void {
    const now = i.timestampMs ?? this.now();
    const cur = this.signals.get(i.adapterId);
    if (cur?.k === 'rl' && cur.at > now) return;
    const p = parseMagpieGatewayHeaders(i.headers, now);
    if (!p) return;
    const { usedPercent5h: u, resetsAt: r, blocked: b } = p;
    this.setSig(i.adapterId, { u, r, b, at: now + 300_000, k: 'hdr' });
  }

  async probeEngine(
    id: C.AdapterId,
    o?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<C.EngineQuotaStatus> {
    const now = this.now();
    const env = this.opts.env ?? process.env;
    const home = this.opts.userHomeDir ?? os.homedir();
    const cut = now - P.SLIDING_WINDOW_5H_MS;
    const list = (this.samples.get(id) ?? []).filter((s) => s.timestampMs >= cut);
    if (this.samples.has(id)) this.samples.set(id, list);
    const tb = this.opts.turnBudget5h ?? P.DEFAULT_5H_TURN_BUDGET;
    const kb = this.opts.tokenBudget5h ?? P.DEFAULT_5H_TOKEN_BUDGET;
    const wOpts = { nowMs: now, turnBudget: tb, tokenBudget: kb };
    const win = list.length ? P.estimateSlidingWindowUsagePercent(list, wOpts) : 0;
    const rawSig = this.signals.get(id);
    const sig = rawSig && rawSig.at > now ? rawSig : (this.signals.delete(id), null);
    const cq = id === 'codex' ? this.opts.codexQuotaClient : undefined;
    const codex = await cq?.fetchQuota({ env, userHomeDir: home, ...o }).catch(() => null);
    let u = win;
    let source: C.EngineQuotaStatus['source'] = 'local_sliding_window';
    let resetsAt: string | null = null;
    let blocked = win >= 95;
    if (codex) {
      const p0 = codex.primary?.usedPercent ?? -1;
      const s0 = codex.secondary?.usedPercent ?? -1;
      u = Math.max(u, p0, s0, codex.blocked ? 100 : 0);
      source = 'native_probe';
      resetsAt =
        (s0 > p0 ? codex.secondary?.resetsAt : codex.primary?.resetsAt) ??
        codex.primary?.resetsAt ??
        codex.secondary?.resetsAt ??
        null;
      blocked = blocked || codex.blocked === true;
    }
    if (sig?.k === 'rl' || (sig?.k === 'hdr' && !codex)) {
      u = Math.max(u, sig.u);
      if (sig.k === 'hdr') source = 'magpie_header';
      resetsAt = resetsAt ?? sig.r;
      blocked = blocked || sig.b || u >= 95;
    }
    const usedPercent5h = Math.min(100, Math.max(0, u));
    const headroomPercent = Math.max(0, Math.round((100 - usedPercent5h) * 100) / 100);
    return { adapterId: id, usedPercent5h, source, resetsAt, headroomPercent, blocked };
  }

  probeAllEngines(o?: { timeoutMs?: number; signal?: AbortSignal }) {
    return Promise.all(C.ADAPTER_IDS.map((id) => this.probeEngine(id, o)));
  }

  async getEngineStatuses(o?: { forceRefresh?: boolean }): Promise<readonly C.EngineQuotaStatus[]> {
    if (o?.forceRefresh !== true && this.cached && this.now() - this.cached.at <= 20_000)
      return this.cached.statuses;
    return (this.cached = { statuses: await this.probeAllEngines(), at: this.now() }).statuses;
  }

  async evaluateDecision(
    i: QG.EvaluateQuotaGovernorPortInput = {},
  ): Promise<C.QuotaGovernorDecision> {
    const o = i.forceRefresh !== undefined ? { forceRefresh: i.forceRefresh } : undefined;
    const engineStatuses = await this.getEngineStatuses(o);
    const evaluatedAt = new Date(this.now()).toISOString();
    return P.evaluateQuotaGovernorDecision({ ...i, engineStatuses, evaluatedAt });
  }
}
