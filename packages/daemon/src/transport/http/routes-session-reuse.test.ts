import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DriverRunDetailResponseSchema } from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import {
  api,
  cleanupDir,
  isTerminal,
  makeIsolatedEnv,
  rawHttpRequest,
  waitForRunStatus,
  type IsolatedEnv,
} from '@agent-delegate/test-kit';

interface McpRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: { tools?: Array<{ name: string }> };
}

async function mcpPost(
  handle: BundleDaemon['handle'],
  token: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await rawHttpRequest(handle, {
    method: 'POST',
    path: '/mcp',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.text.trim().length > 0 ? JSON.parse(res.text) : null };
}

function readSessionToken(sandboxesDir: string, sessionId: string): string {
  const configPath = path.join(sandboxesDir, sessionId, 'mcp-config.json');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    mcpServers: Record<string, { headers: Record<string, string> }>;
  };
  const token = (cfg.mcpServers['agent-delegate']?.headers['Authorization'] ?? '').replace(
    /^Bearer /,
    '',
  );
  assert.match(token, /^[0-9a-f]{64}$/);
  return token;
}

interface BundleDaemon {
  readonly handle: Awaited<ReturnType<typeof startDaemonRuntime>>;
  readonly bundle: M5RuntimeBundle;
}

async function startBundledDaemon(iso: IsolatedEnv): Promise<BundleDaemon> {
  let bundle: M5RuntimeBundle | undefined;
  const handle = await startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: (ctx) => {
      const configured = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home })(ctx);
      bundle = configured.bundle;
      return configured;
    },
  });
  if (bundle === undefined) {
    throw new Error('configureServer did not run before server.start()');
  }
  return { handle, bundle };
}

interface PendingRow {
  requestId: string;
  runId: string;
  sessionId: string;
  toolName: string;
  status: string;
}

async function pendingForRun(handle: BundleDaemon['handle'], runId: string): Promise<PendingRow[]> {
  const res = await api<{ requests: PendingRow[] }>(
    handle,
    'GET',
    '/api/permissions?status=pending',
  );
  assert.equal(res.status, 200);
  return res.body.requests.filter((r) => r.runId === runId);
}

describe(
  'F20 session reuse: allow_session persists across two turns via the API (keepCompletedSessions)',
  { timeout: 180_000 },
  () => {
    it('turn 1 allow_session → completed keeps token + grants; turn 2 same sessionId completes without a new approval; disposeSession revokes', async () => {
      const iso = makeIsolatedEnv('ad-m5sess-reuse-');
      const { handle, bundle } = await startBundledDaemon(iso);
      try {
        const sessionId = 'sess_reuse_api';

        // Turn 1: strict trust mode makes the fake-claude Bash tool_use require interactive approval.
        const first = await api<{ runId: string; sessionId: string }>(
          handle,
          'POST',
          '/api/driver-runs',
          {
            adapterId: 'claude-code',
            sessionId,
            prompt: '[scenario:permission-hang] push changes',
            trustMode: 'strict',
          },
        );
        assert.equal(first.status, 202, JSON.stringify(first.body));
        assert.equal(first.body.sessionId, sessionId);
        await waitForRunStatus(
          handle,
          first.body.runId,
          (s) => s === 'awaiting_permission',
          60_000,
        );

        const rows1 = await pendingForRun(handle, first.body.runId);
        assert.equal(rows1.length, 1);
        assert.equal(rows1[0]?.toolName, 'Bash');
        const token1 = readSessionToken(handle.paths.sessionsDir, sessionId);

        const resolved = await api<{ requestId: string; decision: string; status: string }>(
          handle,
          'POST',
          `/api/permissions/${rows1[0]!.requestId}/resolve`,
          { decision: 'allow_session', reason: 'grant for the whole session' },
        );
        assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
        assert.equal(resolved.body.decision, 'allow_session');

        const detail1 = await waitForRunStatus(
          handle,
          first.body.runId,
          (s) => isTerminal(s),
          60_000,
        );
        assert.equal(detail1.status, 'completed', detail1.error ?? '');
        DriverRunDetailResponseSchema.parse(detail1);

        // Completed turn kept the MCP session registered with the SAME token (no revoke).
        assert.equal(
          bundle.mcpServer.hasSession(sessionId),
          true,
          'completed turn must keep the MCP session',
        );
        assert.equal(bundle.mcpServer.getSession(sessionId)?.runId, first.body.runId);
        const alive = await mcpPost(handle, token1, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        });
        assert.equal(alive.status, 200, 'session token must stay valid after a completed turn');
        assert.deepEqual(
          ((alive.body as McpRpcResponse).result?.tools ?? []).map((t) => t.name),
          ['approve_tool'],
        );

        // Turn 2: same sessionId, identical tool request → broker session-grant cache hit,
        // NO new pending permission row, and the run completes without any resolve call.
        const second = await api<{ runId: string; sessionId: string }>(
          handle,
          'POST',
          '/api/driver-runs',
          {
            adapterId: 'claude-code',
            sessionId,
            prompt: '[scenario:permission-hang] push changes',
            trustMode: 'strict',
          },
        );
        assert.equal(second.status, 202, JSON.stringify(second.body));
        assert.notEqual(second.body.runId, first.body.runId);

        const detail2 = await waitForRunStatus(
          handle,
          second.body.runId,
          (s) => isTerminal(s),
          60_000,
        );
        assert.equal(detail2.status, 'completed', detail2.error ?? '');
        assert.equal(
          detail2.events.some((e) => e.type === 'permission_requested'),
          false,
          'allow_session cache hit must not create a new permission request',
        );
        assert.deepEqual(await pendingForRun(handle, second.body.runId), []);
        const allRows = await api<{ requests: PendingRow[] }>(
          handle,
          'GET',
          `/api/permissions?sessionId=${sessionId}`,
        );
        assert.equal(allRows.status, 200);
        assert.equal(
          allRows.body.requests.length,
          1,
          'only turn 1 ever persisted a permission row',
        );
        assert.equal(allRows.body.requests[0]?.runId, first.body.runId);

        // The remounted sandbox reused the SAME session token, and the MCP registration retargeted.
        const token2 = readSessionToken(handle.paths.sessionsDir, sessionId);
        assert.equal(token2, token1, 'session MCP token must be stable across completed turns');
        assert.equal(bundle.mcpServer.getSession(sessionId)?.runId, second.body.runId);

        // Explicit session disposal revokes the token AND clears allow_session grants.
        await bundle.runs.disposeSession(sessionId);
        assert.equal(bundle.mcpServer.hasSession(sessionId), false);
        const revoked = await mcpPost(handle, token1, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        });
        assert.equal(revoked.status, 401, 'disposed session token must be rejected');

        // Turn 3: same sessionId after disposal → fresh token, approval required again.
        const third = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          sessionId,
          prompt: '[scenario:permission-hang] push changes',
          trustMode: 'strict',
        });
        assert.equal(third.status, 202);
        await waitForRunStatus(
          handle,
          third.body.runId,
          (s) => s === 'awaiting_permission',
          60_000,
        );
        const rows3 = await pendingForRun(handle, third.body.runId);
        assert.equal(rows3.length, 1, 'grants cleared by disposal → new approval required');
        const token3 = readSessionToken(handle.paths.sessionsDir, sessionId);
        assert.notEqual(token3, token1, 'disposed session must get a fresh MCP token');
        const denied = await api(
          handle,
          'POST',
          `/api/permissions/${rows3[0]!.requestId}/resolve`,
          { decision: 'deny' },
        );
        assert.equal(denied.status, 200);
        const detail3 = await waitForRunStatus(
          handle,
          third.body.runId,
          (s) => isTerminal(s),
          60_000,
        );
        assert.equal(detail3.status, 'failed');
        // Failed turn always revokes, even with keepCompletedSessions on.
        assert.equal(bundle.mcpServer.hasSession(sessionId), false);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('abort on a retained session revokes the token; daemon shutdown dispose clears everything', async () => {
      const iso = makeIsolatedEnv('ad-m5sess-abort-');
      const { handle, bundle } = await startBundledDaemon(iso);
      try {
        const sessionId = 'sess_reuse_abort';
        // Complete one happy turn to establish a retained session.
        const first = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          sessionId,
          prompt: '[scenario:happy-chat] hello',
        });
        assert.equal(first.status, 202);
        const detail1 = await waitForRunStatus(
          handle,
          first.body.runId,
          (s) => isTerminal(s),
          60_000,
        );
        assert.equal(detail1.status, 'completed', detail1.error ?? '');
        assert.equal(bundle.mcpServer.hasSession(sessionId), true);
        const token = readSessionToken(handle.paths.sessionsDir, sessionId);

        // A hanging second turn on the SAME session, then abort → session revoked (non-completed terminal).
        const second = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          sessionId,
          prompt: '[scenario:hang] wait forever',
        });
        assert.equal(second.status, 202);
        await waitForRunStatus(handle, second.body.runId, (s) => s === 'running', 30_000);
        const aborted = await api<{ runId: string; aborted: boolean; status: string }>(
          handle,
          'POST',
          `/api/driver-runs/${second.body.runId}/abort`,
        );
        assert.equal(aborted.status, 200);
        // Parent-approved correction: the frozen AbortDriverRunResponseSchema (shared/api/driver-runs.ts)
        // REQUIRES runId (PROJECT.md documents { runId, aborted, status }); the previous expectation
        // omitted it. This matches the wire contract exactly, like every other abort deepEqual.
        assert.deepEqual(aborted.body, {
          runId: second.body.runId,
          aborted: true,
          status: 'aborted',
        });
        assert.equal(
          bundle.mcpServer.hasSession(sessionId),
          false,
          'aborted turn must revoke the retained session',
        );
        const res = await rawHttpRequest(handle, {
          method: 'POST',
          path: '/mcp',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        assert.equal(res.status, 401);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
      // Shutdown ran the configureServer dispose hook → all MCP sessions revoked.
      assert.equal(bundle.mcpServer.hasSession('sess_reuse_abort'), false);
    });
  },
);
