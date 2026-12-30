import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as C from '@agent-delegate/contracts';
import { cleanupDir, makeIsolatedEnv, rawHttpRequest } from '@agent-delegate/test-kit';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';

describe('workspace lessons & prompt telemetry HTTP routes', { timeout: 60_000 }, () => {
  it('enforces 401/400/404 and serves 200 GET/POST lessons and prompt-telemetry routes', async () => {
    const iso = makeIsolatedEnv('ad-lessons-routes-');
    const cfg = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home });
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: cfg,
    });
    try {
      const ws = handle.store.repos.workspaces.create({
        id: 'ws_hr',
        name: 'Lessons',
        kind: 'virtual',
      });
      handle.store.run(
        `INSERT INTO diff_review_marks (id,workspace_id,diff_scope,file_path,hunk_key,decision,updated_at) VALUES ('d1','ws_hr','last_turn','src/t.ts','t#1','reverted','2026-12-28T10:00:00.000Z'),('d2','ws_hr','last_turn','src/t.ts','t#2','reverted','2026-12-29T10:00:00.000Z'),('d3','ws_hr','last_turn','src/t.ts','t#3','reverted','2026-12-30T10:00:00.000Z')`,
      );
      handle.store.repos.workspaceLessons.recordSkillMount({
        workspaceId: ws.id,
        skillName: 'unused-rule',
        mountedAt: '2026-12-30T10:00:00.000Z',
      });
      const auth = {
        Authorization: `Bearer ${handle.daemonToken}`,
        'Content-Type': 'application/json',
      };
      const b = `/api/workspaces/${ws.id}`;
      const req = (method: 'GET' | 'POST', p: string, body?: unknown, headers = auth) =>
        rawHttpRequest(handle, {
          method,
          path: p,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      const ok = <T>(r: { status: number; text: string }, s: { parse: (v: unknown) => T }) => {
        assert.equal(r.status, 200);
        return s.parse(JSON.parse(r.text));
      };
      const [h, no] = [{ status: 'hardened' }, {} as typeof auth];
      const checks: Array<[number, 'GET' | 'POST', string, unknown?, typeof auth?]> = [
        [401, 'GET', `${b}/lessons`, undefined, no],
        [401, 'POST', `${b}/lessons/analyze`, {}, no],
        [401, 'POST', `${b}/lessons/les_1/status`, h, no],
        [401, 'GET', `${b}/prompt-telemetry`, undefined, no],
        [404, 'GET', '/api/workspaces/missing/lessons'],
        [404, 'POST', '/api/workspaces/missing/lessons/analyze', {}],
        [404, 'POST', `${b}/lessons/missing/status`, h],
        [404, 'GET', '/api/workspaces/missing/prompt-telemetry'],
        [400, 'GET', `${b}/lessons?status=bogus`],
        [400, 'POST', `${b}/lessons/analyze`, { nowIso: 'bad' }],
        [400, 'POST', `${b}/lessons/les_1/status`, { status: 'bad' }],
        [400, 'GET', '/api/workspaces/../bad/prompt-telemetry'],
      ];
      for (const [code, m, p, body, hdr] of checks)
        assert.equal((await req(m, p, body, hdr)).status, code);
      const a = ok(
        await req('POST', `${b}/lessons/analyze`, {}),
        C.AnalyzeWorkspaceLessonsResponseSchema,
      );
      assert.equal(a.newlyPromotionReadyIds.length, 1);
      const lst = ok(
        await req('GET', `${b}/lessons?status=promotion_ready`),
        C.ListWorkspaceLessonsResponseSchema,
      );
      assert.equal(lst.lessons.length, 1);
      const upd = ok(
        await req('POST', `/api/workspaces/${ws.id}/lessons/${a.lessons[0]!.id}/status`, h),
        C.WorkspaceLessonResponseSchema,
      );
      assert.equal(upd.lesson.status, 'hardened');
      const tel = ok(
        await req('GET', `${b}/prompt-telemetry`),
        C.WorkspacePromptTelemetryResponseSchema,
      );
      assert.deepEqual(tel.zombieSkillNames, ['unused-rule']);
    } finally {
      await handle.shutdown();
      cleanupDir(iso.tmp);
    }
  });
});
