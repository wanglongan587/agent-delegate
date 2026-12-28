import assert from 'node:assert/strict';
import fs from 'node:fs';
import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { WebSocket } from 'ws';
import { describe, it } from 'node:test';
import type { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import {
  type CanonicalAgentEvent,
  DoctorReportSchema,
  DriverRunDetailResponseSchema,
  type EventEnvelope,
  ToolCallFullOutputResponseSchema,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { createLoopbackSecurityPolicy } from '../../security/headers.js';
import { HttpRequestError } from './http-utils.js';
import { createRunsRoutes, type RunsRouteDeps } from './runs-routes.js';
import type { DaemonRequestContext } from './types.js';
import {
  api,
  cleanupDir,
  getRun,
  isTerminal,
  listEvents,
  makeIsolatedEnv,
  rawHttpRequest,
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

interface McpRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: { tools?: Array<{ name: string }>; serverInfo?: { name: string } };
  error?: { code: number; message: string };
}

async function mcpPost(
  handle: RunningDaemonHandle,
  token: string,
  body: unknown,
): Promise<{ status: number; body: unknown; headers: IncomingHttpHeaders }> {
  const res = await rawHttpRequest(handle, {
    method: 'POST',
    path: '/mcp',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      // The MCP SDK's Accept validation runs before auth; without this, auth failures surface as 406.
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: res.text.trim().length > 0 ? JSON.parse(res.text) : null,
    headers: res.headers,
  };
}

async function collectWsFrames(
  baseUrl: string,
  token: string,
  stop: Promise<void>,
): Promise<EventEnvelope[]> {
  const ws = new WebSocket(`${baseUrl.replace('http://', 'ws://')}/ws?after_seq=0`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const frames: EventEnvelope[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const frame = WsServerFrameSchema.parse(JSON.parse(raw.toString('utf8')));
      if (frame.type === 'event') {
        frames.push(frame.event);
      }
    });
    ws.once('open', () => resolve());
  });
  await stop;
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close(1000, 'done');
    setTimeout(() => {
      if (ws.readyState !== ws.CLOSED) {
        ws.terminate();
      }
    }, 500).unref?.();
  });
  return frames;
}

describe(
  'F20 M5 HTTP routes + /mcp + WS (claude-code & pi via real fake CLIs)',
  { timeout: 180_000 },
  () => {
    it('enforces auth on M5 routes (401 without bearer, 403 bad Host) and doctor GET/POST behaviour', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-auth-');
      const handle = await startM5Daemon(iso);
      try {
        // 401 on every M5 authenticated route without a token; /mcp uses its own auth (401 too).
        for (const [method, p] of [
          ['GET', '/api/doctor'],
          ['POST', '/api/doctor/scan'],
          ['POST', '/api/driver-runs'],
          ['GET', '/api/driver-runs/x'],
          ['GET', '/api/driver-runs/x/tool-calls/tc_1/output'],
          ['POST', '/api/driver-runs/x/abort'],
          ['GET', '/api/permissions'],
          ['POST', '/api/permissions/x/resolve'],
          ['POST', '/mcp'],
        ] as const) {
          const res = await rawHttpRequest(handle, { method, path: p });
          assert.equal(res.status, 401, `${method} ${p} must require auth`);
        }
        // Bad Host → 403 even with a valid token. Raw node:http is REQUIRED here: fetch/undici
        // strips the forbidden Host header, so the daemon would never see the evil Host.
        const badHost = await rawHttpRequest(handle, {
          method: 'GET',
          path: '/api/doctor',
          headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
        });
        assert.equal(badHost.status, 403);

        // GET /api/doctor with no cached report (startup scan may still be running) → 200 DoctorReport
        // (joins the in-flight scan; never 503).
        const doctor = await api<unknown>(handle, 'GET', '/api/doctor');
        assert.equal(doctor.status, 200);
        const report = DoctorReportSchema.parse(doctor.body);
        assert.equal(report.adapters.length, 5);
        assert.equal(
          report.adapters.every((a) => a.installed && !a.error),
          true,
        );
        assert.equal(report.readyAdapterCount, 0);
        assert.equal(report.ok, false);
        assert.equal(report.stateDir, handle.paths.stateDir);
        assert.equal(report.sqliteWal, true);

        // POST /api/doctor/scan {} → 200; {timeoutMs:0} → 400; invalid JSON → 400; array body → 400.
        const scan = await api<unknown>(handle, 'POST', '/api/doctor/scan', {});
        assert.equal(scan.status, 200);
        assert.equal(DoctorReportSchema.parse(scan.body).ok, false);
        const badTimeout = await api<unknown>(handle, 'POST', '/api/doctor/scan', { timeoutMs: 0 });
        assert.equal(badTimeout.status, 400);
        const invalidJson = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/api/doctor/scan',
          headers: {
            Authorization: `Bearer ${handle.daemonToken}`,
            'Content-Type': 'application/json',
          },
          body: '{not json',
        });
        assert.equal(invalidJson.status, 400);
        assert.equal((JSON.parse(invalidJson.text) as { code: string }).code, 'INVALID_JSON');
        const arrayBody = await api<unknown>(handle, 'POST', '/api/doctor/scan', [1, 2]);
        assert.equal(arrayBody.status, 400);
        assert.equal((arrayBody.body as { code: string }).code, 'INVALID_BODY');
        const emptyBody = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/api/doctor/scan',
          headers: { Authorization: `Bearer ${handle.daemonToken}` },
        });
        assert.equal(emptyBody.status, 200, 'empty body is allowed');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('POST /api/driver-runs: 202 → poll → completed for claude-code (happy-chat) and pi (happy-tools); WS frames + bus events', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-happy-');
      const handle = await startM5Daemon(iso);
      try {
        // Open the WS first so we capture every frame of the run.
        let stopWs!: () => void;
        const wsStopped = new Promise<void>((r) => {
          stopWs = r;
        });
        const framesPromise = collectWsFrames(
          handle.address.baseUrl,
          handle.daemonToken,
          wsStopped,
        );

        for (const adapterId of ['claude-code', 'pi'] as const) {
          const marker =
            adapterId === 'claude-code' ? '[scenario:happy-chat]' : '[scenario:happy-tools]';
          const created = await api<{
            runId: string;
            sessionId: string;
            adapterId: string;
            status: string;
          }>(handle, 'POST', '/api/driver-runs', {
            adapterId,
            prompt: `${marker} hello from ${adapterId}`,
          });
          assert.equal(created.status, 202, JSON.stringify(created.body));
          assert.equal(created.body.adapterId, adapterId);
          assert.equal(created.body.status, 'starting');
          assert.match(created.body.runId, /^[0-9a-f-]{36}$/);
          assert.match(created.body.sessionId, /^sess_[0-9a-f-]{36}$/);

          const detail = await waitForRunStatus(
            handle,
            created.body.runId,
            (s) => isTerminal(s),
            60_000,
          );
          assert.equal(detail.status, 'completed', detail.error ?? '');
          assert.equal(detail.adapterId, adapterId);
          assert.ok(
            detail.nativeSessionId !== null,
            `${adapterId} must report a native session id`,
          );
          assert.equal(detail.error, null);
          assert.ok(detail.finishedAt !== null);
          assert.ok(detail.events.some((e) => e.type === 'turn_started'));
          assert.ok(detail.events.some((e) => e.type === 'text_delta'));
          assert.ok(detail.events.some((e) => e.type === 'turn_completed'));
          DriverRunDetailResponseSchema.parse(detail);

          // Sandbox was created under <stateDir>/sandboxes/<sessionId> and the MCP config points at /mcp.
          const sandboxDir = path.join(handle.paths.sessionsDir, created.body.sessionId);
          assert.equal(fs.existsSync(sandboxDir), true);
          const mcpConfig = JSON.parse(
            fs.readFileSync(path.join(sandboxDir, 'mcp-config.json'), 'utf8'),
          ) as {
            mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
          };
          assert.equal(
            mcpConfig.mcpServers['agent-delegate']?.url,
            `${handle.address.baseUrl}/mcp`,
          );
          assert.equal(
            fs
              .readFileSync(path.join(sandboxDir, 'mcp-config.json'), 'utf8')
              .includes(handle.daemonToken),
            false,
          );
        }

        stopWs();
        const frames = await framesPromise;
        const types = frames.map((f) => f.event_type);
        for (const expected of [
          'run.starting',
          'agent.turn_started',
          'agent.text_delta',
          'run.completed',
        ]) {
          assert.ok(
            types.includes(expected),
            `WS frames must include ${expected}; got ${types.join(',')}`,
          );
        }
        assert.equal(types.includes('agent.turn_completed'), true);
        for (const f of frames) {
          if (f.event_type.startsWith('run.') || f.event_type.startsWith('agent.')) {
            assert.ok(
              typeof f.run_id === 'string' && f.run_id.length > 0,
              `${f.event_type} must carry run_id`,
            );
          }
        }
        // REST /api/events mirrors the WS frames.
        const rest = await listEvents(handle);
        assert.ok(rest.some((e) => e.event_type === 'run.completed'));
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('POST /api/driver-runs: 400 invalid body, 404 unknown run, 503 for an adapter without a registered driver', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-errors-');
      const handle = await startM5Daemon(iso);
      try {
        const headers = {
          Authorization: `Bearer ${handle.daemonToken}`,
          'Content-Type': 'application/json',
        };

        const missingPrompt = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/api/driver-runs',
          headers,
          body: JSON.stringify({ adapterId: 'codex' }),
        });
        assert.equal(missingPrompt.status, 400);
        assert.equal((JSON.parse(missingPrompt.text) as { code: string }).code, 'INVALID_BODY');
        const badAdapter = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/api/driver-runs',
          headers,
          body: JSON.stringify({ adapterId: 'nope', prompt: 'x' }),
        });
        assert.equal(badAdapter.status, 400);
        const notObject = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/api/driver-runs',
          headers,
          body: '"str"',
        });
        assert.equal(notObject.status, 400);

        const unknownRun = await api(handle, 'GET', '/api/driver-runs/run_unknown');
        assert.equal(unknownRun.status, 404);
        assert.equal((unknownRun.body as { code: string }).code, 'RUN_NOT_FOUND');
        const unknownAbort = await api(handle, 'POST', '/api/driver-runs/run_unknown/abort');
        assert.equal(unknownAbort.status, 404);
        assert.equal((unknownAbort.body as { code: string }).code, 'RUN_NOT_FOUND');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }

      // 503 case: unregister the pi driver at runtime through the M5 bundle's registry.
      const iso2 = makeIsolatedEnv('ad-m5routes-503-');
      const { startDaemonRuntime } = await import('../../composition/daemon-serve-runtime.js');
      const { m5ConfigureServer } = await import('../../composition/create-daemon-runtime.js');
      let registry: DriverRegistry | null = null;
      const handle2 = await startDaemonRuntime({
        stateDir: path.join(iso2.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: iso2.env,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({ env: iso2.env, userHomeDir: iso2.home })(ctx);
          registry = configured.bundle.registry;
          return configured;
        },
      });
      try {
        assert.notEqual(registry, null);
        assert.equal(registry!.unregister('pi'), true);
        const res = await api<{ code: string }>(handle2, 'POST', '/api/driver-runs', {
          adapterId: 'pi',
          prompt: 'x',
        });
        assert.equal(res.status, 503);
        assert.equal(res.body.code, 'ADAPTER_UNAVAILABLE');
        // Other adapters still work.
        const ok = await api<{ runId: string }>(handle2, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] hi',
        });
        assert.equal(ok.status, 202);
        const detail = await waitForRunStatus(handle2, ok.body.runId, (s) => isTerminal(s), 60_000);
        assert.equal(detail.status, 'completed');
      } finally {
        await handle2.shutdown();
        await cleanupDir(iso2.tmp);
      }
    });

    it('abort: hang → aborted:true; second abort → aborted:false', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-abort-');
      const handle = await startM5Daemon(iso);
      try {
        const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:hang] wait forever',
        });
        assert.equal(created.status, 202);
        await waitForRunStatus(handle, created.body.runId, (s) => s === 'running', 30_000);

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
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('timeoutMs → timed_out with error message', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-timeout-');
      const handle = await startM5Daemon(iso);
      try {
        const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:hang] wait forever',
          timeoutMs: 1500,
        });
        assert.equal(created.status, 202);
        const detail = await waitForRunStatus(
          handle,
          created.body.runId,
          (s) => isTerminal(s),
          30_000,
        );
        assert.equal(detail.status, 'timed_out');
        assert.match(detail.error ?? '', /timed out/i);
        assert.ok((await listEvents(handle)).some((e) => e.event_type === 'run.timed_out'));
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('permissions: permission-hang → pending row → awaiting_permission → resolve allow_once → 200 approved → completed; 409 again; 404; 400', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-perm-');
      const handle = await startM5Daemon(iso);
      try {
        const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] try bash',
          trustMode: 'strict',
        });
        assert.equal(created.status, 202);
        const awaiting = await waitForRunStatus(
          handle,
          created.body.runId,
          (s) => s === 'awaiting_permission',
          60_000,
        );
        assert.equal(awaiting.status, 'awaiting_permission');

        // GET /api/permissions?status=pending lists the row; invalid query → 400.
        const pending = await api<{
          requests: Array<{ requestId: string; runId: string; toolName: string; status: string }>;
        }>(handle, 'GET', '/api/permissions?status=pending');
        assert.equal(pending.status, 200);
        const row = pending.body.requests.find((r) => r.runId === created.body.runId);
        assert.ok(row !== undefined, 'pending permission row must be listed');
        assert.equal(row.status, 'pending');
        assert.equal(row.toolName, 'Bash');
        const all = await api<{ requests: unknown[] }>(handle, 'GET', '/api/permissions');
        assert.equal(all.status, 200);
        const badQuery = await api(handle, 'GET', '/api/permissions?status=bogus');
        assert.equal(badQuery.status, 400);
        assert.equal((badQuery.body as { code: string }).code, 'INVALID_QUERY');

        // Invalid body → 400.
        const badDecision = await api(handle, 'POST', `/api/permissions/${row.requestId}/resolve`, {
          decision: 'maybe',
        });
        assert.equal(badDecision.status, 400);
        assert.equal((badDecision.body as { code: string }).code, 'INVALID_BODY');
        const missingBody = await rawHttpRequest(handle, {
          method: 'POST',
          path: `/api/permissions/${row.requestId}/resolve`,
          headers: { Authorization: `Bearer ${handle.daemonToken}` },
        });
        assert.equal(missingBody.status, 400);

        // Unknown → 404.
        const unknown = await api(handle, 'POST', '/api/permissions/perm_unknown/resolve', {
          decision: 'deny',
        });
        assert.equal(unknown.status, 404);
        assert.equal((unknown.body as { code: string }).code, 'PERMISSION_NOT_FOUND');

        // Resolve allow_once → 200 {requestId, decision, status:'approved'}.
        const resolved = await api<{ requestId: string; decision: string; status: string }>(
          handle,
          'POST',
          `/api/permissions/${row.requestId}/resolve`,
          { decision: 'allow_once', reason: 'ok' },
        );
        assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
        assert.deepEqual(resolved.body, {
          requestId: row.requestId,
          decision: 'allow_once',
          status: 'approved',
        });

        // Run resumes and completes (fake-claude proceeds after approval).
        const detail = await waitForRunStatus(
          handle,
          created.body.runId,
          (s) => isTerminal(s),
          60_000,
        );
        assert.equal(detail.status, 'completed', detail.error ?? '');
        assert.ok(detail.events.some((e) => e.type === 'permission_requested'));
        assert.ok(detail.events.some((e) => e.type === 'permission_resolved'));

        // Resolve again → 409 ALREADY_RESOLVED.
        const again = await api(handle, 'POST', `/api/permissions/${row.requestId}/resolve`, {
          decision: 'deny',
        });
        assert.equal(again.status, 409);
        assert.equal((again.body as { code: string }).code, 'ALREADY_RESOLVED');

        // Status history on the bus.
        const statuses = (await listEvents(handle))
          .filter((e) => e.event_type.startsWith('run.') && e.run_id === created.body.runId)
          .map((e) => e.event_type);
        assert.deepEqual(statuses, [
          'run.starting',
          'run.running',
          'run.awaiting_permission',
          'run.running',
          'run.completed',
        ]);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('/mcp: master token → 403; unknown token → 401; session token → initialize 200 + tools/list has approve_tool; GET 405; DELETE 200', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-mcp-');
      const handle = await startM5Daemon(iso);
      try {
        const master = await mcpPost(handle, handle.daemonToken, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {},
        });
        assert.equal(master.status, 403);
        const unknown = await mcpPost(handle, 'not-a-real-token', {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {},
        });
        assert.equal(unknown.status, 401);
        const missing = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/mcp',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(missing.status, 401);

        // Start a hanging run so a session stays registered; read the session token from the sandbox config.
        const created = await api<{ runId: string; sessionId: string }>(
          handle,
          'POST',
          '/api/driver-runs',
          {
            adapterId: 'claude-code',
            prompt: '[scenario:hang] wait',
          },
        );
        assert.equal(created.status, 202);
        const configPath = path.join(
          handle.paths.sessionsDir,
          created.body.sessionId,
          'mcp-config.json',
        );
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(configPath) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
          mcpServers: Record<string, { headers: Record<string, string> }>;
        };
        const sessionToken = (
          cfg.mcpServers['agent-delegate']?.headers['Authorization'] ?? ''
        ).replace(/^Bearer /, '');
        assert.match(sessionToken, /^[0-9a-f]{64}$/);
        assert.notEqual(sessionToken, handle.daemonToken);

        const init = await mcpPost(handle, sessionToken, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0' },
          },
        });
        assert.equal(init.status, 200);
        const initBody = init.body as McpRpcResponse;
        assert.equal(initBody.jsonrpc, '2.0');
        assert.equal(initBody.id, 1);
        assert.ok(initBody.result?.serverInfo?.name);
        const tools = await mcpPost(handle, sessionToken, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        });
        assert.equal(tools.status, 200);
        const toolNames = ((tools.body as McpRpcResponse).result?.tools ?? []).map((t) => t.name);
        assert.deepEqual(toolNames, ['approve_tool']);

        const get = await rawHttpRequest(handle, {
          method: 'GET',
          path: '/mcp',
          headers: { Authorization: `Bearer ${sessionToken}` },
        });
        assert.equal(get.status, 405);
        assert.equal(get.headers['allow'], 'POST, DELETE');
        const del = await rawHttpRequest(handle, {
          method: 'DELETE',
          path: '/mcp',
          headers: { Authorization: `Bearer ${sessionToken}` },
        });
        assert.equal(del.status, 200);
        assert.deepEqual(JSON.parse(del.text), { ok: true });

        // Host allowlist still enforced on the custom-auth route (raw transport keeps the evil Host).
        const badHost = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/mcp',
          headers: { Authorization: `Bearer ${sessionToken}`, Host: 'evil.example.com' },
          body: '{}',
        });
        assert.equal(badHost.status, 403);

        // After the run terminates, the session token is revoked → 401.
        const aborted = await api(handle, 'POST', `/api/driver-runs/${created.body.runId}/abort`);
        assert.equal(aborted.status, 200);
        const revoked = await mcpPost(handle, sessionToken, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/list',
          params: {},
        });
        assert.equal(revoked.status, 401);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('POST /api/doctor/scan {includeQuota:true} attaches the codex quota snapshot (rate-limit scenario → blocked)', async () => {
      const iso = makeIsolatedEnv('ad-m5routes-quota-', {
        FAKE_CLI_SCENARIO: JSON.stringify({ codex: { scenario: 'rate-limit' } }),
      });
      // Place an isolated ~/.codex/auth.json so the quota client talks to fake-codex.
      fs.mkdirSync(path.join(iso.home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(iso.home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"test"}\n');
      const handle = await startM5Daemon(iso);
      try {
        const scan = await api<unknown>(handle, 'POST', '/api/doctor/scan', { includeQuota: true });
        assert.equal(scan.status, 200);
        const report = DoctorReportSchema.parse(scan.body);
        const codex = report.adapters.find((a) => a.adapterId === 'codex');
        assert.equal(codex?.quota?.blocked, true);
        assert.equal(codex?.quota?.primary?.usedPercent, 100);
        assert.equal(codex?.quota?.recommendedMaxParallel, 0);
        assert.equal(
          report.adapters
            .filter((a) => a.adapterId !== 'codex')
            .every((a) => a.quota === undefined),
          true,
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('GET /api/driver-runs/:runId/tool-calls/:toolCallId/output enforces bounds, 512 KiB overlap redaction, messageId validation/fallback, and 410 OUTPUT_EVICTED', async () => {
      const store = new SqliteStore({ dbPath: ':memory:' });
      try {
        const invokeOutputRoute = async (
          depsOverride: Partial<RunsRouteDeps>,
          runId: string,
          toolCallId: string,
          search = '',
        ): Promise<{ statusCode: number; body: unknown }> => {
          const stubDoctor: RunsRouteDeps['doctor'] = {
            getCachedReport: () => null,
            getOrScan: async () => {
              throw new Error('unused');
            },
            scan: async () => {
              throw new Error('unused');
            },
          };
          const stubMcp: RunsRouteDeps['mcpServer'] = {
            handleNodeRequest: () => {
              throw new Error('unused');
            },
          };
          const stubRuns: RunsRouteDeps['runs'] = depsOverride.runs ?? {
            abort: async () => {
              throw new Error('unused');
            },
            create: async () => {
              throw new Error('unused');
            },
            get: () => null,
            listPermissions: () => [],
            resolvePermission: () => ({ status: 'not_found', outcome: 'not_found', request: null }),
          };
          const routes = createRunsRoutes({
            doctor: stubDoctor,
            runs: stubRuns,
            mcpServer: stubMcp,
            ...depsOverride,
          });
          const route = routes.find(
            (r) =>
              r.method === 'GET' &&
              r.path === '/api/driver-runs/:runId/tool-calls/:toolCallId/output',
          );
          assert.ok(route !== undefined);
          assert.equal(route.auth, 'daemon_bearer');

          const req = new IncomingMessage(new net.Socket());
          req.method = 'GET';
          req.url = `/api/driver-runs/${runId}/tool-calls/${toolCallId}/output${search}`;
          const res = new ServerResponse(req);
          let statusCode = 0;
          let body: unknown = null;
          const ctx: DaemonRequestContext = {
            req,
            res,
            method: 'GET',
            pathname: `/api/driver-runs/${runId}/tool-calls/${toolCallId}/output`,
            searchParams: new URLSearchParams(search),
            params: { runId, toolCallId },
            securityPolicy: createLoopbackSecurityPolicy({ boundPort: 1, daemonToken: 'tok_m5' }),
            readJsonBody: async <T = unknown>() => undefined as T,
            sendJson: (sc: number, b: unknown) => {
              statusCode = sc;
              body = b;
            },
            sendError: () => {
              assert.fail('sendError must not be called');
            },
          };
          await route.handler(ctx);
          return { statusCode, body };
        };

        // 1. Duplicate & invalid messageId rejected with 400 INVALID_QUERY
        await assert.rejects(
          () => invokeOutputRoute({}, 'run_1', 'tc_1', '?messageId=1&messageId=2'),
          (err: unknown) =>
            err instanceof HttpRequestError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_QUERY',
        );
        await assert.rejects(
          () => invokeOutputRoute({}, 'run_1', 'tc_1', '?messageId=0'),
          (err: unknown) =>
            err instanceof HttpRequestError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_QUERY',
        );
        await assert.rejects(
          () => invokeOutputRoute({}, 'run_1', 'tc_1', '?messageId=abc'),
          (err: unknown) =>
            err instanceof HttpRequestError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_QUERY',
        );

        // 2. Memory branch (> 4096 chars e.g. 64 KiB) is NOT truncated at 4096 chars by redactSecrets
        const secretToken = 'exact_secret_value_xyz';
        const mem64k = `${'X'.repeat(60_000)}\nAuthorization: Bearer top-bearer-999\ntoken=${secretToken}\n${'Y'.repeat(4000)}`;
        const memRes = await invokeOutputRoute(
          {
            secretSource: () => [secretToken],
            runs: {
              abort: async () => {
                throw new Error('unused');
              },
              create: async () => {
                throw new Error('unused');
              },
              get: () => {
                throw new Error('runs.get must not be called when getEventsForRun is used');
              },
              getEventsForRun: (rid) =>
                rid === 'run_mem'
                  ? ([
                      {
                        runId: 'run_mem',
                        sessionId: 'sess_mem',
                        timestamp: '2026-01-01T00:00:00.000Z',
                        type: 'tool_call_started',
                        toolCallId: 'tc_mem',
                        toolName: 'Bash',
                        category: 'bash',
                        input: { command: 'cat big.txt' },
                        rawPointer: { filePath: '/tmp/l', byteOffset: 0, byteLength: 1 },
                      },
                      {
                        runId: 'run_mem',
                        sessionId: 'sess_mem',
                        timestamp: '2026-01-01T00:00:01.000Z',
                        type: 'tool_call_finished',
                        toolCallId: 'tc_mem',
                        toolName: 'Bash',
                        category: 'bash',
                        output: { exitCode: 0, aggregatedOutput: mem64k },
                        isError: false,
                        rawPointer: { filePath: '/tmp/l', byteOffset: 1, byteLength: 1 },
                      },
                    ] as readonly CanonicalAgentEvent[])
                  : null,
              listPermissions: () => [],
              resolvePermission: () => ({
                status: 'not_found',
                outcome: 'not_found',
                request: null,
              }),
            },
          },
          'run_mem',
          'tc_mem',
        );
        assert.equal(memRes.statusCode, 200);
        const parsedMem = ToolCallFullOutputResponseSchema.parse(memRes.body);
        assert.equal(parsedMem.truncated, false);
        assert.equal(parsedMem.command, 'cat big.txt');
        assert.ok(parsedMem.output.length > 60_000);
        assert.equal(parsedMem.output.endsWith('…'), false);
        assert.equal(parsedMem.output.includes('top-bearer-999'), false);
        assert.equal(parsedMem.output.includes(secretToken), false);
        assert.ok(parsedMem.output.includes('[REDACTED]'));

        // 3. > 512 KiB output with 64-char hex token across head cut & 24-char base64url token across tail cut
        const markerBytes = Buffer.byteLength('\n… [已截断中间输出] …\n', 'utf8');
        const headCutOffset = 384 * 1024 - markerBytes;
        const hex64 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const b64_24 = 'AbCdEfGhIjKlMnOpQrSt1234';
        const totalTarget = 600 * 1024;
        const tailCutOffset = totalTarget - 128 * 1024;

        const buf = Buffer.alloc(totalTarget, 0x41); // 'A'
        // Place hex64 straddling headCutOffset (32 bytes before, 32 bytes after)
        Buffer.from(hex64, 'utf8').copy(buf, headCutOffset - 32);
        // Place space-delimited b64_24 straddling tailCutOffset (12 bytes before, 12 bytes after)
        Buffer.from(` ${b64_24} `, 'utf8').copy(buf, tailCutOffset - 13);
        const giantRaw = buf.toString('utf8');

        store.repos.eventsLog.append({
          event_type: 'agent.tool_call_finished',
          run_id: 'run_512k',
          payload: {
            runId: 'run_512k',
            sessionId: 'sess_512k',
            timestamp: '2026-01-01T00:00:00.000Z',
            type: 'tool_call_finished',
            toolCallId: 'tc_512k',
            toolName: 'Bash',
            category: 'bash',
            output: giantRaw,
            isError: false,
            rawPointer: { filePath: '/tmp/l', byteOffset: 0, byteLength: 1 },
          },
        });

        const bigRes = await invokeOutputRoute(
          {
            eventsLogRepo: store.repos.eventsLog,
            runs: {
              abort: async () => {
                throw new Error('unused');
              },
              create: async () => {
                throw new Error('unused');
              },
              get: () => null,
              // Force > 5_000 events fallthrough to eventsLogRepo
              getEventsForRun: () =>
                Array.from({ length: 5_001 }, () => ({
                  runId: 'run_512k',
                  sessionId: 'sess_512k',
                  timestamp: '2026-01-01T00:00:00.000Z',
                  type: 'text_delta' as const,
                  delta: 'x',
                })),
              listPermissions: () => [],
              resolvePermission: () => ({
                status: 'not_found',
                outcome: 'not_found',
                request: null,
              }),
            },
          },
          'run_512k',
          'tc_512k',
        );
        assert.equal(bigRes.statusCode, 200);
        const parsedBig = ToolCallFullOutputResponseSchema.parse(bigRes.body);
        assert.equal(parsedBig.truncated, true);
        assert.ok(parsedBig.outputBytes <= 512 * 1024);
        assert.equal(Buffer.byteLength(parsedBig.output, 'utf8'), parsedBig.outputBytes);
        assert.equal(parsedBig.output.includes('\uFFFD'), false);
        assert.ok(parsedBig.output.includes('… [已截断中间输出] …'));
        // Zero >= 8-char prefix or substring of either cross-cut secret leaks
        assert.equal(parsedBig.output.includes(hex64.slice(0, 8)), false);
        assert.equal(parsedBig.output.includes(hex64.slice(-8)), false);
        assert.equal(parsedBig.output.includes(b64_24.slice(0, 8)), false);
        assert.equal(parsedBig.output.includes(b64_24.slice(-8)), false);

        // 4. Eviction -> messageId inline fallback vs 410 OUTPUT_EVICTED vs 404 RUN_NOT_FOUND
        const ws = store.repos.workspaces.create({ id: 'ws_ev', name: 'Evict WS' });
        const ag = store.repos.rosterAgents.create({
          id: 'ag_ev',
          displayName: 'Codex',
          adapterId: 'codex',
        });
        const ch = store.repos.channels.create({
          id: 'ch_ev',
          workspaceId: ws.id,
          type: 'planner',
          title: 'Evict',
        });
        const msgInline = store.repos.messages.create({
          channelId: ch.id,
          senderType: 'agent',
          senderAgentId: ag.id,
          content: 'done',
          metadata: {
            runId: 'run_evicted_appsrv_parent',
            timeline: [
              {
                kind: 'tool_call',
                toolCallId: 'tc_inline_ok',
                toolName: 'Bash',
                category: 'bash',
                summary: 'echo ok',
                command: 'echo ok',
                outputPreview: 'inline full preview',
                isError: false,
              },
              {
                kind: 'tool_call',
                toolCallId: 'tc_truncated_gone',
                toolName: 'Bash',
                category: 'bash',
                summary: 'cat huge',
                outputPreview: 'partial',
                outputTruncated: true,
                isError: false,
              },
            ],
          },
        });
        store.repos.processRuns.create({
          id: 'run_pr_only_appsrv',
          backend: 'process_group',
          command: ['codex'],
          cwd: process.cwd(),
          logPath: '/tmp/ev.log',
          stderrPath: '/tmp/ev.err',
        });

        const inlineRes = await invokeOutputRoute(
          {
            eventsLogRepo: store.repos.eventsLog,
            messagesRepo: store.repos.messages,
            processRunsRepo: store.repos.processRuns,
          },
          'run_evicted_appsrv_parent',
          'tc_inline_ok',
          `?messageId=${msgInline.id}`,
        );
        assert.equal(inlineRes.statusCode, 200);
        assert.equal(
          ToolCallFullOutputResponseSchema.parse(inlineRes.body).output,
          'inline full preview',
        );

        // Truncated timeline item with evicted events_log -> 410 OUTPUT_EVICTED
        await assert.rejects(
          () =>
            invokeOutputRoute(
              {
                eventsLogRepo: store.repos.eventsLog,
                messagesRepo: store.repos.messages,
                processRunsRepo: store.repos.processRuns,
              },
              'run_evicted_appsrv_parent',
              'tc_truncated_gone',
              `?messageId=${msgInline.id}`,
            ),
          (err: unknown) =>
            err instanceof HttpRequestError &&
            err.statusCode === 410 &&
            err.code === 'OUTPUT_EVICTED',
        );

        // ProcessRuns _appsrv match -> 410 OUTPUT_EVICTED
        await assert.rejects(
          () =>
            invokeOutputRoute(
              {
                eventsLogRepo: store.repos.eventsLog,
                messagesRepo: store.repos.messages,
                processRunsRepo: store.repos.processRuns,
              },
              'run_pr_only',
              'tc_missing',
            ),
          (err: unknown) =>
            err instanceof HttpRequestError &&
            err.statusCode === 410 &&
            err.code === 'OUTPUT_EVICTED',
        );

        // Completely unknown run -> 404 RUN_NOT_FOUND
        await assert.rejects(
          () =>
            invokeOutputRoute(
              {
                eventsLogRepo: store.repos.eventsLog,
                messagesRepo: store.repos.messages,
                processRunsRepo: store.repos.processRuns,
              },
              'run_never_existed',
              'tc_missing',
            ),
          (err: unknown) =>
            err instanceof HttpRequestError &&
            err.statusCode === 404 &&
            err.code === 'RUN_NOT_FOUND',
        );

        // 5. DEFECT 1A regression: 512 KiB + 1 B output with secret shrinkage in head must NEVER duplicate canary across marker
        const exact512kPlus1 = 512 * 1024 + 1;
        const headCut1A = 384 * 1024 - markerBytes;
        const canary1A = 'DUP_20_BYTES_CANARY!';
        const buf1A = Buffer.alloc(exact512kPlus1, 0x42); // 'B'
        Buffer.from(` ${hex64} `, 'utf8').copy(buf1A, 100);
        // Place canary right after headCut1A (inside tailBase >= 524_289 - 131_072 = 393_217)
        Buffer.from(canary1A, 'utf8').copy(buf1A, headCut1A + 40);
        const res1A = await invokeOutputRoute(
          {
            runs: {
              abort: async () => {
                throw new Error('unused');
              },
              create: async () => {
                throw new Error('unused');
              },
              get: () => null,
              getEventsForRun: () =>
                [
                  {
                    runId: 'run_1a',
                    sessionId: 'sess_1a',
                    timestamp: '2026-01-01T00:00:00.000Z',
                    type: 'tool_call_finished',
                    toolCallId: 'tc_1a',
                    toolName: 'Bash',
                    category: 'bash',
                    output: buf1A.toString('utf8'),
                    isError: false,
                    rawPointer: { filePath: '/tmp/l', byteOffset: 0, byteLength: 1 },
                  },
                ] as readonly CanonicalAgentEvent[],
              listPermissions: () => [],
              resolvePermission: () => ({
                status: 'not_found',
                outcome: 'not_found',
                request: null,
              }),
            },
          },
          'run_1a',
          'tc_1a',
        );
        const parsed1A = ToolCallFullOutputResponseSchema.parse(res1A.body);
        assert.equal(parsed1A.truncated, true);
        assert.ok(parsed1A.outputBytes <= 512 * 1024);
        const occurrences1A = parsed1A.output.split(canary1A).length - 1;
        assert.equal(occurrences1A, 1, `expected canary once, got ${occurrences1A}`);

        // 6. DEFECT 1B regression: > 4 KiB secret shrinkage in head & tail must NEVER pull outer overlap edge secrets
        const total1B = 600 * 1024;
        const headCut1B = 384 * 1024 - markerBytes;
        const tailCut1B = total1B - 128 * 1024;
        const edgeSecretHead = 'deadbeefcafebabe1234567890abcdef11112222333344445555666677778888';
        const edgeSecretTail = 'abcdef0123456789fedcba987654321099998888777766665555444433332222';
        const buf1B = Buffer.alloc(total1B, 0x43); // 'C'
        // 100 copies of hex64 in head (5400 bytes shrinkage > 4096 overlap)
        for (let i = 0; i < 100; i += 1) {
          Buffer.from(` ${hex64} `, 'utf8').copy(buf1B, 100 + i * 70);
        }
        // 100 copies of hex64 in tail (5400 bytes shrinkage > 4096 overlap)
        for (let i = 0; i < 100; i += 1) {
          Buffer.from(` ${hex64} `, 'utf8').copy(buf1B, tailCut1B + 100 + i * 70);
        }
        // Edge secrets straddling the outer 4 KiB sample boundaries
        Buffer.from(edgeSecretHead, 'utf8').copy(buf1B, headCut1B + 4096 - 30);
        Buffer.from(edgeSecretTail, 'utf8').copy(buf1B, tailCut1B - 4096 - 30);
        const res1B = await invokeOutputRoute(
          {
            runs: {
              abort: async () => {
                throw new Error('unused');
              },
              create: async () => {
                throw new Error('unused');
              },
              get: () => null,
              getEventsForRun: () =>
                [
                  {
                    runId: 'run_1b',
                    sessionId: 'sess_1b',
                    timestamp: '2026-01-01T00:00:00.000Z',
                    type: 'tool_call_finished',
                    toolCallId: 'tc_1b',
                    toolName: 'Bash',
                    category: 'bash',
                    output: buf1B.toString('utf8'),
                    isError: false,
                    rawPointer: { filePath: '/tmp/l', byteOffset: 0, byteLength: 1 },
                  },
                ] as readonly CanonicalAgentEvent[],
              listPermissions: () => [],
              resolvePermission: () => ({
                status: 'not_found',
                outcome: 'not_found',
                request: null,
              }),
            },
          },
          'run_1b',
          'tc_1b',
        );
        const parsed1B = ToolCallFullOutputResponseSchema.parse(res1B.body);
        assert.equal(parsed1B.truncated, true);
        assert.ok(parsed1B.outputBytes <= 512 * 1024);
        assert.equal(parsed1B.output.includes('\uFFFD'), false);
        assert.equal(parsed1B.output.includes(edgeSecretHead.slice(0, 8)), false);
        assert.equal(parsed1B.output.includes(edgeSecretHead.slice(-8)), false);
        assert.equal(parsed1B.output.includes(edgeSecretTail.slice(0, 8)), false);
        assert.equal(parsed1B.output.includes(edgeSecretTail.slice(-8)), false);
      } finally {
        store.close();
      }
    });
  },
);
