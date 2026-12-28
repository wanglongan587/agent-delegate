import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DriverRunDetailResponseSchema } from '@agent-delegate/contracts';
import {
  api,
  cleanupDir,
  getRun,
  isTerminal,
  listEvents,
  makeIsolatedEnv,
  type IsolatedEnv,
  waitForRunStatus,
} from '@agent-delegate/test-kit';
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
 * F20 route-level integration for the codex + opencode adapters through the REAL fake CLIs
 * (`AGENT_DELEGATE_{CODEX,OPENCODE}_BIN`), mirroring `plan-steering-routes.test.ts` (claude-code + pi).
 * Requires Linux shebang execution of the fakes → verified in WSL.
 */
describe('F20 M5 HTTP routes (codex & opencode via real fake CLIs)', { timeout: 180_000 }, () => {
  it('POST /api/driver-runs: 202 → poll → completed happy-chat for codex and opencode; sandbox MCP configs never leak the daemon token', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-cxoc-');
    const handle = await startM5Daemon(iso);
    try {
      for (const adapterId of ['codex', 'opencode'] as const) {
        const created = await api<{
          runId: string;
          sessionId: string;
          adapterId: string;
          status: string;
        }>(handle, 'POST', '/api/driver-runs', {
          adapterId,
          prompt: `[scenario:happy-chat] hello from ${adapterId}`,
        });
        assert.equal(created.status, 202, JSON.stringify(created.body));
        assert.equal(created.body.adapterId, adapterId);
        assert.equal(created.body.status, 'starting');

        const detail = await waitForRunStatus(
          handle,
          created.body.runId,
          (s) => isTerminal(s),
          90_000,
        );
        assert.equal(detail.status, 'completed', detail.error ?? '');
        assert.equal(detail.adapterId, adapterId);
        assert.ok(detail.nativeSessionId !== null, `${adapterId} must report a native session id`);
        assert.equal(detail.error, null);
        assert.ok(detail.finishedAt !== null);
        assert.ok(detail.events.some((e) => e.type === 'turn_started'));
        assert.ok(detail.events.some((e) => e.type === 'text_delta'));
        assert.ok(detail.events.some((e) => e.type === 'turn_completed'));
        DriverRunDetailResponseSchema.parse(detail);

        // Bus mirrored the run lifecycle with the matching run id.
        const busTypes = (await listEvents(handle))
          .filter((e) => e.run_id === created.body.runId && e.event_type.startsWith('run.'))
          .map((e) => e.event_type);
        assert.ok(busTypes.includes('run.starting'));
        assert.ok(busTypes.includes('run.completed'));

        // The session sandbox exists and its adapter MCP config points at /mcp with ONLY the
        // session token (never the master daemon token).
        const sandboxDir = path.join(handle.paths.sessionsDir, created.body.sessionId);
        assert.equal(fs.existsSync(sandboxDir), true);
        const mcpConfigRaw = fs.readFileSync(path.join(sandboxDir, 'mcp-config.json'), 'utf8');
        const mcpConfig = JSON.parse(mcpConfigRaw) as {
          mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
        };
        assert.equal(mcpConfig.mcpServers['agent-delegate']?.url, `${handle.address.baseUrl}/mcp`);
        assert.equal(mcpConfigRaw.includes(handle.daemonToken), false);
        const adapterConfigPath =
          adapterId === 'codex'
            ? path.join(sandboxDir, 'codex-home', 'config.toml')
            : path.join(sandboxDir, 'opencode-config', 'opencode.json');
        assert.equal(
          fs.existsSync(adapterConfigPath),
          true,
          `${adapterId} adapter config must be mounted`,
        );
        assert.equal(
          fs.readFileSync(adapterConfigPath, 'utf8').includes(handle.daemonToken),
          false,
        );
      }
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('abort: hang → {aborted:true,status:"aborted"} then {aborted:false} for codex and opencode; run.aborted on the bus', async () => {
    const iso = makeIsolatedEnv('ad-m5routes-cxoc-abort-');
    const handle = await startM5Daemon(iso);
    try {
      for (const adapterId of ['codex', 'opencode'] as const) {
        const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId,
          prompt: '[scenario:hang] wait forever',
        });
        assert.equal(created.status, 202, JSON.stringify(created.body));
        await waitForRunStatus(handle, created.body.runId, (s) => s === 'running', 60_000);

        const first = await api<{ runId: string; aborted: boolean; status: string }>(
          handle,
          'POST',
          `/api/driver-runs/${created.body.runId}/abort`,
        );
        assert.equal(first.status, 200);
        assert.deepEqual(first.body, {
          runId: created.body.runId,
          aborted: true,
          status: 'aborted',
        });

        const second = await api<{ runId: string; aborted: boolean; status: string }>(
          handle,
          'POST',
          `/api/driver-runs/${created.body.runId}/abort`,
        );
        assert.equal(second.status, 200);
        assert.deepEqual(second.body, {
          runId: created.body.runId,
          aborted: false,
          status: 'aborted',
        });

        const detail = DriverRunDetailResponseSchema.parse(
          await getRun(handle, created.body.runId),
        );
        assert.equal(detail.status, 'aborted');
        assert.ok(
          (await listEvents(handle)).some(
            (e) => e.event_type === 'run.aborted' && e.run_id === created.body.runId,
          ),
          `${adapterId} abort must publish run.aborted`,
        );
      }
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
