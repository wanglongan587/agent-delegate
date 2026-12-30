import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ADAPTER_IDS,
  EngineQuotaStatusSchema,
  QuotaGovernorDecisionSchema,
} from '@agent-delegate/contracts';
import { SLIDING_WINDOW_5H_MS } from '../../domain/runs/quota-governor-policy.js';
import {
  detectLocalAdapterAuthSignal as hasAuth,
  MultiEngineQuotaAdapter,
  parseMagpieGatewayHeaders as parseHdr,
} from './multi-engine-quota-adapter.js';

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;

describe('adapters/host-probe/multi-engine-quota-adapter', () => {
  it('parses Magpie headers and detects 5-driver auth signals', () => {
    const now = Date.parse('2026-12-30T10:00:00.000Z');
    const h1 = new Headers({
      'X-Magpie-Budget-Used-Percent': '82.5',
      'X-RateLimit-Reset-Requests': '2m30s',
    });
    const h2 = {
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-limit-requests': '100',
      'retry-after': '45',
    };
    const h3 = { 'x-ratelimit-remaining-tokens': '25', 'x-ratelimit-limit-tokens': '100' };
    const [p1, p2, p3] = [parseHdr(h1, now), parseHdr(h2, now), parseHdr(h3, now)];
    deq([p1?.usedPercent5h, p1?.blocked, p1?.resetsAt], [82.5, false, '2026-12-30T10:02:30.000Z']);
    deq([p2?.usedPercent5h, p2?.blocked, p2?.resetsAt], [100, true, '2026-12-30T10:00:45.000Z']);
    deq([p3?.usedPercent5h, parseHdr({}, now)], [75, null]);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-mq-'));
    try {
      ADAPTER_IDS.forEach((id) => eq(hasAuth(id, {}, tmp), false));
      eq(hasAuth('claude-code', { ANTHROPIC_API_KEY: 'k' }, tmp), true);
      eq(hasAuth('codex', { OPENAI_API_KEY: 'k' }, tmp), true);
      eq(hasAuth('antigravity', { GEMINI_API_KEY: 'k' }, tmp), true);
      for (const [id, seg] of [
        ['pi', '.pi/agent'],
        ['opencode', '.local/share/opencode'],
      ] as const) {
        fs.mkdirSync(path.join(tmp, seg), { recursive: true });
        fs.writeFileSync(path.join(tmp, seg, 'auth.json'), '{}');
        eq(hasAuth(id, {}, tmp), true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('combines Codex probe, Magpie headers, 5h sliding window, and rate limits into Eco decisions', async () => {
    let clk = Date.parse('2026-12-30T10:00:00.000Z');
    let blocked = false;
    const q = {
      adapterId: 'codex' as const,
      fetchedAt: new Date(clk).toISOString(),
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: null },
      secondary: {
        usedPercent: 84,
        windowDurationMins: 10080,
        resetsAt: '2026-12-31T00:00:00.000Z',
      },
      recommendedMaxParallel: 2,
      blocked: false,
      blockedReason: null,
      blockPercent: 95,
    };
    const a = new MultiEngineQuotaAdapter({
      nowMs: () => clk,
      turnBudget5h: 10,
      tokenBudget5h: 1000,
      codexQuotaClient: { fetchQuota: async () => ({ ...q, blocked }) },
    });
    const h = { 'x-magpie-budget-used-percent': '25' };
    a.recordGatewayHeaders({ adapterId: 'claude-code', headers: h });
    a.recordTurnUsage({ adapterId: 'opencode', inputTokens: 100, outputTokens: 100 });
    const sts = await a.probeAllEngines();
    eq(sts.length, 5);
    sts.forEach((s) => EngineQuotaStatusSchema.parse(s));
    const by = (id: string) => sts.find((s) => s.adapterId === id);
    deq(
      [
        by('codex')?.source,
        by('codex')?.usedPercent5h,
        by('claude-code')?.source,
        by('opencode')?.usedPercent5h,
      ],
      ['native_probe', 84, 'magpie_header', 20],
    );
    const dec = await a.evaluateDecision({
      primaryAdapters: ['codex', 'claude-code'],
      enabledAdapters: ['codex', 'claude-code', 'pi'],
      requestedMaxParallel: 4,
    });
    QuotaGovernorDecisionSchema.parse(dec);
    deq([dec.mode, dec.offloadReadOnlyReviewTo], ['eco', 'pi']);
    blocked = true;
    a.recordRateLimitSignal({ adapterId: 'codex', usedPercent5h: 82, blocked: false });
    const cx = await a.probeEngine('codex');
    deq([cx.usedPercent5h, cx.blocked], [100, true]);
    a.recordRateLimitSignal({ adapterId: 'pi' });
    eq((await a.probeEngine('pi')).blocked, true);
    clk += SLIDING_WINDOW_5H_MS + 60_000;
    const [ou, pb] = [
      (await a.probeEngine('opencode')).usedPercent5h,
      (await a.probeEngine('pi')).blocked,
    ];
    deq([ou, pb], [0, false]);
  });
});
