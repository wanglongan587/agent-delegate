import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as C from '@agent-delegate/contracts';
import { cleanupDir, makeIsolatedEnv, rawHttpRequest } from '@agent-delegate/test-kit';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';

describe('plan trace & deliberate decisions HTTP routes (2xx & 4xx)', { timeout: 60_000 }, () => {
  it('enforces 401/400/404 and serves 200 GET /api/plans/:id/trace, GET/POST /api/workspaces/:workspaceId/decisions', async () => {
    const iso = makeIsolatedEnv('ad-plan-trace-routes-');
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
    });
    try {
      const r = handle.store.repos;
      const ws = r.workspaces.create({ id: 'ws_t', name: 'Trace', kind: 'virtual' });
      const ag = r.rosterAgents.create({ id: 'ag_t', displayName: 'P', adapterId: 'codex' });
      const base = { workspaceId: ws.id, plannerAgentId: ag.id, title: 'P' };
      const ch = r.channels.create({ id: 'ch_p', type: 'planner', ...base });
      const plan = r.executionPlans.create({
        id: 'plan_t',
        plannerChannelId: ch.id,
        summary: 'S',
        status: 'running',
        ...base,
      });
      const auth = {
        Authorization: `Bearer ${handle.daemonToken}`,
        'Content-Type': 'application/json',
      };
      const hit = (method: 'GET' | 'POST', p: string, body?: unknown, headers = auth) =>
        rawHttpRequest(handle, {
          method,
          path: p,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      const ok = <T>(res: { status: number; text: string }, s: { parse: (v: unknown) => T }) => {
        assert.equal(res.status, 200);
        return s.parse(JSON.parse(res.text));
      };
      for (const [m, p, st, hdr, body] of [
        ['GET', `/api/plans/${plan.id}/trace`, 401, {} as typeof auth],
        ['GET', `/api/workspaces/${ws.id}/decisions`, 401, {} as typeof auth],
        ['POST', `/api/workspaces/${ws.id}/decisions`, 401, {} as typeof auth],
        ['GET', '/api/plans/missing/trace', 404, auth],
        ['GET', '/api/workspaces/missing/decisions', 404, auth],
        ['GET', `/api/workspaces/${ws.id}/decisions?status=invalid`, 400, auth],
        ['POST', `/api/workspaces/${ws.id}/decisions`, 400, auth, { title: 'Missing key' }],
      ] as const)
        assert.equal((await hit(m, p, body, hdr)).status, st);

      const decRes = await hit('POST', `/api/workspaces/${ws.id}/decisions`, {
        decisionKey: 'pure',
        title: 'Keep pure',
        planId: plan.id,
      });
      assert.equal(
        ok(decRes, C.UpsertDeliberateDecisionResponseSchema).decision.decisionKey,
        'pure',
      );
      const listRes = await hit('GET', `/api/workspaces/${ws.id}/decisions?status=active`);
      assert.equal(ok(listRes, C.ListDeliberateDecisionsResponseSchema).decisions.length, 1);
      const trace = ok(await hit('GET', `/api/plans/${plan.id}/trace`), C.PlanTraceResponseSchema);
      assert.equal(trace.planId, plan.id);
      assert.equal(trace.deliberateDecisions.length, 1);
    } finally {
      await handle.shutdown();
      cleanupDir(iso.tmp);
    }
  });
});
