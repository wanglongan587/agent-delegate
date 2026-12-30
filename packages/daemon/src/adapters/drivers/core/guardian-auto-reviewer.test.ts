import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GuardianReviewDecisionSchema } from '@agent-delegate/contracts';
import { SqliteStore } from '../../sqlite/sqlite-store.js';
import {
  GuardianAutoReviewer as GAR,
  MAX_GUARDIAN_TIMEOUT_MS as MAX_T,
} from './guardian-auto-reviewer.js';
import { PermissionBroker, type PermissionBrokerEvent } from './permission-broker.js';

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const waitFor = async (pred: () => boolean) => {
  for (let i = 0; i < 300 && !pred(); i += 1) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error('Timed out.');
};
const sReq = (runId: string, sessionId: string, p: string, extra = {}) => ({
  runId,
  sessionId,
  adapterId: 'claude-code' as const,
  toolName: 'Read',
  category: 'read' as const,
  description: `Read ${p}`,
  cwd: '/repo',
  targetPaths: [p],
  trustMode: 'strict' as const,
  ...extra,
});

describe('adapters/drivers/core/guardian-auto-reviewer', () => {
  it('parses verdicts, clamps timeout <= 3000ms, and fails safe to uncertain', async () => {
    const tms: number[] = [];
    const base = { ...sReq('r1', 's1', 'src/a.ts'), requestId: 'p1', command: null };
    const raw = '```json\n{"verdict":"allow","reason":"Safe"}\n```';
    const inv = async (r: { timeoutMs: number }) => (
      tms.push(r.timeoutMs),
      { rawText: raw, adapterId: 'claude-code' as const, model: 'haiku' }
    );
    const ok = await new GAR({ timeoutMs: 9999, invoker: inv }).review(base);
    GuardianReviewDecisionSchema.parse(ok);
    deq([ok.verdict, tms[0]], ['allow', MAX_T]);
    eq(
      (await new GAR({ invoker: async () => ({ rawText: 'bad' }) }).review(base)).verdict,
      'uncertain',
    );
    const slow = await new GAR({ timeoutMs: 60, invoker: () => new Promise(() => {}) }).review(
      base,
    );
    deq([slow.verdict, /timed out/i.test(slow.reason)], ['uncertain', true]);
  });

  it('PermissionBroker resolves eligible strict requests allow_once and aborts on expire/dispose', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    let [invokes, verdict, hang, aborts, denyId] = [0, 'allow' as 'allow' | 'deny', false, 0, ''];
    const reviewer = new GAR({
      timeoutMs: 2000,
      invoker: (req) => {
        invokes += 1;
        req.signal.addEventListener('abort', () => (aborts += 1));
        const rawText = JSON.stringify({ verdict, reason: verdict === 'allow' ? 'Safe' : 'Human' });
        return hang ? new Promise(() => {}) : Promise.resolve({ rawText });
      },
    });
    const repo = store.repos.permissionRequests;
    const broker = new PermissionBroker({ repository: repo, guardianReviewer: reviewer });
    const req = (r: string, s: string, p: string, x = {}) =>
      broker.requestApproval(sReq(r, s, p, x));
    try {
      const o1 = await req('r1', 's1', 'src/app.ts', { toolName: 'Edit', category: 'edit' });
      deq([o1.decision, o1.fromSessionCache], ['allow_once', false]);
      eq(broker.get(o1.requestId!)?.decision, 'allow_once');
      assert.match(o1.reason ?? '', /^\[GuardianAutoReviewer\] Safe/);

      verdict = 'deny';
      const onEv = (e: PermissionBrokerEvent) => {
        if (e.type === 'permission_requested') denyId = e.requestId;
      };
      const denyP = req('r2', 's2', 'src/i.ts', { onEvent: onEv });
      await waitFor(() => invokes === 2);
      await new Promise((r) => setTimeout(r, 25));
      broker.resolve(denyId, 'deny', 'Human denied');
      eq((await denyP).decision, 'deny');

      hang = true;
      const hp1 = req('rh1', 'sh1', 'src/m.ts');
      await waitFor(() => invokes === 3);
      eq(broker.expirePendingForRun('rh1'), 1);
      eq((await hp1).expired, true);
      const hp2 = req('rh2', 'sh2', 'src/l.ts');
      await waitFor(() => invokes === 4);
      eq(broker.disposeSession('sh2'), 1);
      eq((await hp2).expired, true);
      await waitFor(() => aborts >= 2);
    } finally {
      broker.disposeAll();
      store.close();
    }
  });
});
