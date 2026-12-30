import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_DRIVER_CAPABILITIES } from '@agent-delegate/contracts';
import { cleanupDir, makeIsolatedEnv } from '@agent-delegate/test-kit';
import type { AgentDriver } from '../../adapters/drivers/core/types.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';

describe('application/plans/quota-governor integration', () => {
  it('wires EventBus telemetry -> Eco throttling, DoctorReport, and GuardianAutoReviewer', async () => {
    const iso = makeIsolatedEnv('ad-qg-int-');
    let bundle: M5RuntimeBundle | undefined;
    const cfg = { env: iso.env, userHomeDir: iso.home, globalMaxParallel: 4, wakeupDebounceMs: 10 };
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const r = m5ConfigureServer(cfg)(ctx);
        bundle = r.bundle;
        return r;
      },
    });
    try {
      assert.ok(bundle);
      await bundle.presets.whenIdle();
      let sawToolless = false;
      const nop = async () => {};
      const empty = async function* () {};
      const base = {
        nativeSessionId: null,
        processRunId: null,
        logPath: null,
        stderrPath: null,
        durationMs: 1,
        exitCode: 0,
        status: 'completed' as const,
        text: '{"verdict":"allow","reason":"Safe"}',
      };
      const driver: AgentDriver = {
        adapterId: 'claude-code',
        capabilities: DEFAULT_DRIVER_CAPABILITIES['claude-code'],
        probe: nop as never,
        resolvePermission: nop,
        disposeSession: nop,
        startTurn: (p) => {
          sawToolless = Boolean(p.readOnly && p.workspaceBound === false && p.disableAllTools);
          const r = {
            ...base,
            runId: p.runId,
            sessionId: p.sessionId,
            adapterId: 'claude-code' as const,
          };
          return {
            runId: p.runId,
            sessionId: p.sessionId,
            adapterId: 'claude-code',
            abort: nop,
            events: empty(),
            result: Promise.resolve(r),
          };
        },
      };
      bundle.registry.register(driver, { replace: true });
      const pub = (t: string, r: string, p: unknown) =>
        handle.eventBus.publish({ event_type: t, run_id: r, payload: p });
      pub('run.running', 'r1', { runId: 'r1', adapterId: 'claude-code', status: 'running' });
      pub('agent.usage_updated', 'r1', { runId: 'r1', inputTokens: 7e5, outputTokens: 15e4 });
      pub('run.failed', 'r2', { runId: 'r2', adapterId: 'codex', status: 'failed', error: '429' });

      const [dec, doc] = await Promise.all([
        bundle.orchestrator.getQuotaGovernorDecision(),
        bundle.doctor.scan({ includeQuota: true }),
      ]);
      assert.deepEqual([dec?.mode, dec?.maxParallel, dec?.allowMultiVoteReview], ['eco', 2, false]);
      const cc = doc.adapters.find((a) => a.adapterId === 'claude-code');
      assert.equal(cc?.quota?.primary?.usedPercent, 85);

      const perm = await bundle.permissionBroker.requestApproval({
        runId: 'rg',
        sessionId: 'sg',
        adapterId: 'codex',
        toolName: 'Read',
        category: 'read',
        description: 'Read src/app.ts',
        cwd: iso.tmp,
        targetPaths: ['src/app.ts'],
        trustMode: 'strict',
      });
      assert.deepEqual([perm.decision, sawToolless], ['allow_once', true]);
      assert.match(perm.reason ?? '', /^\[GuardianAutoReviewer\] Safe/);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
