import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { processLiveSecrets } from '../../ports/live-secret-registry.js';
import { cleanupDir, makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';

// ---------------------------------------------------------------------------
// Wave 2 / B1 — the PRODUCTION composition root (`cli/m5-serve-config.ts`) must hand the daemon
// every live exact-value secret: daemon token + live session MCP tokens + live opencode serve
// passwords. `DaemonServer` itself never imports `drivers/**`; this is where the closure is built.
// ---------------------------------------------------------------------------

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

/** Captures every `process.stderr.write` call made while `fn` runs (restored in `finally`). */
async function captureStderr<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; raw: string; lines: string[] }> {
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => {
    writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Buffer).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  let result: T;
  try {
    result = await fn();
  } finally {
    process.stderr.write = originalWrite;
  }
  const raw = writes.join('');
  return { result, raw, lines: raw.split('\n').filter((l) => l.length > 0) };
}

const GENERIC_500_BODY =
  '{"code":"INTERNAL_ERROR","message":"An unexpected internal server error occurred.","error":"INTERNAL_ERROR"}';

describe('W2 B1: configureM5Server wires daemon token + live session tokens + live serve passwords into the 500-log secrets', () => {
  it(
    'a live session token (letter-glued carrier) and a live serve password (path-like carrier) are both absent from the route-error line',
    { timeout: 60_000 },
    async () => {
      const iso = makeIsolatedEnv('ad-w2-b1-wire-');
      const { handle, bundle } = await startBundledDaemon(iso);
      const sessionToken = crypto.randomBytes(32).toString('hex');
      const servePassword = crypto.randomBytes(18).toString('base64url');
      const unregisterPassword = processLiveSecrets.add(servePassword);
      try {
        bundle.mcpServer.registerSession({
          sessionId: 'sess_w2_wire',
          runId: 'run_w2_wire',
          adapterId: 'opencode',
          token: sessionToken,
        });
        assert.deepEqual(bundle.mcpServer.listActiveSessionTokens(), [sessionToken]);
        assert.equal(processLiveSecrets.list().includes(servePassword), true);

        handle.server.registerAuthenticatedRoute('GET', '/api/w2-b1-wire', async () => {
          throw Object.assign(
            new Error(
              `handshake E${sessionToken} failed; open /home/x/${servePassword}/auth.json EACCES`,
            ),
            { code: 'EACCES' },
          );
        });

        const port = handle.address.port;
        const { result, raw, lines } = await captureStderr(async () => {
          const res = await fetch(`http://127.0.0.1:${port}/api/w2-b1-wire`, {
            headers: { Authorization: `Bearer ${handle.daemonToken}` },
          });
          return { status: res.status, text: await res.text() };
        });

        assert.equal(result.status, 500);
        assert.equal(result.text, GENERIC_500_BODY);
        assert.equal(lines.length, 1, `expected one stderr line, got ${lines.length}:\n${raw}`);
        assert.equal(
          raw.includes(sessionToken),
          false,
          'live session MCP token leaked through the composition root',
        );
        assert.equal(
          raw.includes(servePassword),
          false,
          'live serve password leaked through the composition root',
        );
        assert.equal(raw.includes(handle.daemonToken), false, 'daemon token leaked');
        assert.equal(
          lines[0]!.includes(
            'message=handshake E[REDACTED] failed; open /home/x/[REDACTED]/auth.json EACCES',
          ),
          true,
          lines[0],
        );

        // The set is LIVE, not a snapshot taken at wiring time: revoking / unregistering shrinks it.
        assert.equal(bundle.mcpServer.revokeSession('sess_w2_wire'), true);
        unregisterPassword();
        assert.deepEqual(bundle.mcpServer.listActiveSessionTokens(), []);
        assert.equal(processLiveSecrets.list().includes(servePassword), false);
      } finally {
        unregisterPassword();
        bundle.mcpServer.close();
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    },
  );

  it(
    'AUD-P1-17: registers AGENT_DELEGATE_L2_API_KEY in setSecretSource and redacts custom non-Bearer shapes in 500 logs',
    { timeout: 60_000 },
    async () => {
      const l2Key = `sk-proj-custom-${crypto.randomBytes(10).toString('hex')}`;
      const iso = makeIsolatedEnv('ad-w2-l2-redact-');
      iso.env['AGENT_DELEGATE_L2_ENDPOINT_URL'] = 'http://127.0.0.1:45999/v1/chat/completions';
      iso.env['AGENT_DELEGATE_L2_MODEL'] = 'gpt-4o-mini';
      iso.env['AGENT_DELEGATE_L2_API_KEY'] = l2Key;

      const { handle, bundle } = await startBundledDaemon(iso);
      try {
        handle.server.registerAuthenticatedRoute('GET', '/api/w2-l2-redact', async () => {
          throw new Error(`upstream failed at /keys/${l2Key}/quota`);
        });

        const port = handle.address.port;
        const { result, raw, lines } = await captureStderr(async () => {
          const res = await fetch(`http://127.0.0.1:${port}/api/w2-l2-redact`, {
            headers: { Authorization: `Bearer ${handle.daemonToken}` },
          });
          return { status: res.status, text: await res.text() };
        });

        assert.equal(result.status, 500);
        assert.equal(result.text, GENERIC_500_BODY);
        assert.equal(lines.length, 1);
        assert.equal(raw.includes(l2Key), false, 'L2 API key leaked in stderr log');
        assert.equal(
          lines[0]!.includes('message=upstream failed at /keys/[REDACTED]/quota'),
          true,
          lines[0],
        );
      } finally {
        bundle.mcpServer.close();
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    },
  );
});
