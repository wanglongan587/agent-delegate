import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DriverRunDetailResponseSchema } from '@agent-delegate/contracts';
import { api, cleanupDir, makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

/**
 * M6/E1 regression (F13-T2-03): `POST /api/driver-runs` with a non-existent `skillPaths`
 * entry must be a graceful client error (400 INVALID_BODY naming the offending path), not
 * an unhandled 500 INTERNAL_ERROR. The sandbox mounter already throws a typed
 * `SandboxError('INVALID_SKILL')` (sandbox/skill-mounter.ts validateSkillInput); the defect
 * was that server/m5-routes.ts mapRunServiceError only understood `DriverRunServiceError`
 * and rethrew everything else into the 500 handler.
 */
describe(
  'M6 E1: invalid skillPaths on POST /api/driver-runs is a 400 client error',
  { timeout: 60_000 },
  () => {
    it('non-existent skillPath → 400 INVALID_BODY naming the path; daemon stays healthy; repo stays clean', async () => {
      const iso = makeIsolatedEnv('ad-m6w2-skillpaths-');
      const handle = await startM5Daemon(iso);
      try {
        const repoDir = path.join(iso.tmp, 'biz-repo');
        fs.mkdirSync(repoDir, { recursive: true });
        const missingSkill = path.join(iso.tmp, 'nonexistent-skill-dir-404');
        assert.equal(fs.existsSync(missingSkill), false, 'precondition: skill path must not exist');

        const res = await api<{ code?: string; message?: string }>(
          handle,
          'POST',
          '/api/driver-runs',
          {
            adapterId: 'claude-code',
            prompt: '[scenario:happy-chat] missing skill',
            skillPaths: [missingSkill],
            cwd: repoDir,
          },
        );
        assert.equal(
          res.status,
          400,
          `expected graceful 400 for missing skillPath, got ${res.status}: ${JSON.stringify(res.body)}`,
        );
        assert.equal(res.body.code, 'INVALID_BODY');
        assert.equal(typeof res.body.message, 'string');
        assert.ok(
          (res.body.message ?? '').includes(missingSkill),
          `400 message must name the offending skillPath ${missingSkill}: ${res.body.message}`,
        );

        // The daemon survived the rejected request and still serves /api/health.
        const health = await api<{ ok: boolean }>(handle, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);

        // Zero pollution of the business repository.
        assert.deepEqual(
          fs.readdirSync(repoDir),
          [],
          'rejected run must not write into the business cwd',
        );

        // The daemon still accepts valid runs afterwards (no wedged state).
        const okRun = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] still alive',
          cwd: repoDir,
        });
        assert.equal(okRun.status, 202);
        const deadline = Date.now() + 30_000;
        let status = '';
        while (Date.now() < deadline) {
          const detailRes = await api<unknown>(
            handle,
            'GET',
            `/api/driver-runs/${okRun.body.runId}`,
          );
          assert.equal(detailRes.status, 200);
          const detail = DriverRunDetailResponseSchema.parse(detailRes.body);
          status = detail.status;
          if (
            status === 'completed' ||
            status === 'failed' ||
            status === 'aborted' ||
            status === 'timed_out' ||
            status === 'stopped'
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(status, 'completed', 'daemon must still complete valid runs after the 400');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('genuine internal sandbox faults are NOT masked as 400 (corrupted sandbox still 500s)', async () => {
      // The mapper must only translate client skill-spec rejections. A corrupted sandbox
      // (non-symlink entry inside the managed skills mirror dir) is a server-side state fault:
      // mountSkills throws SandboxError('SANDBOX_CORRUPTED') and the route must keep reporting
      // an internal error, not a 400.
      const iso = makeIsolatedEnv('ad-m6w2-corrupt-');
      const handle = await startM5Daemon(iso);
      try {
        const sessionId = 'sess-m6-corrupt';
        const skillsMirrorDir = path.join(iso.tmp, 'state', 'sessions', sessionId, 'skills');
        fs.mkdirSync(skillsMirrorDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(skillsMirrorDir, 'stale-regular-file'), 'not a symlink', {
          mode: 0o600,
        });

        const capturedStderr: string[] = [];
        const origWrite = process.stderr.write;
        process.stderr.write = ((chunk: string | Uint8Array): boolean => {
          capturedStderr.push(
            typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
          );
          return true;
        }) as typeof process.stderr.write;
        let res: { status: number; body: { code?: string } };
        try {
          res = await api<{ code?: string }>(handle, 'POST', '/api/driver-runs', {
            adapterId: 'claude-code',
            sessionId,
            prompt: '[scenario:happy-chat] corrupt sandbox',
          });
        } finally {
          process.stderr.write = origWrite;
        }
        assert.match(capturedStderr.join(''), /SANDBOX_CORRUPTED/);
        assert.equal(
          res.status,
          500,
          `internal sandbox corruption must stay 500, got ${res.status}: ${JSON.stringify(res.body)}`,
        );
        assert.equal(res.body.code, 'INTERNAL_ERROR');

        const health = await api<{ ok: boolean }>(handle, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });
  },
);
