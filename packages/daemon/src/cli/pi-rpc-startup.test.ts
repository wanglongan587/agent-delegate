import { FAKE_PI as FAKE_PI_BIN } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startDaemonRuntime } from '../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../composition/runtime-types.js';

const T = { timeout: 60_000 };

describe('T22 daemon startup reconciles and expires all persisted pending permission requests', () => {
  it(
    'expires persisted pending Pi permissions on restart; late allow_once / allow_session create no grant',
    T,
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-pi-t22-startup-'));
      const stateDir = path.join(tmpRoot, 'state');
      const fakeHome = path.join(tmpRoot, 'home');
      fs.mkdirSync(fakeHome, { recursive: true });
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        AGENT_DELEGATE_SUPERVISOR_BACKEND:
          process.platform === 'linux' ? 'subreaper' : 'process_group',
        AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
        PI_OFFLINE: '1',
      };

      try {
        // Boot 1: persist a non-terminal process_runs row + two pending permission_requests rows
        // (one linked to the process run, one unlinked — both must expire after daemon restart).
        let bundle1: M5RuntimeBundle | undefined;
        const runtime1 = await startDaemonRuntime({
          stateDir,
          host: '127.0.0.1',
          port: 0,
          env: baseEnv,
          configureServer: (ctx) => {
            const configured = m5ConfigureServer({
              env: baseEnv,
              userHomeDir: fakeHome,
              wakeupDebounceMs: 10,
            })(ctx);
            bundle1 = configured.bundle;
            return configured;
          },
        });
        try {
          runtime1.store.repos.processRuns.create({
            id: 'pr_t22_orphan',
            backend: 'process_group',
            status: 'running',
            pid: 999_999,
            pgid: 999_999,
            bootId: null,
            processStartTicks: null,
            systemdUnit: null,
            command: [FAKE_PI_BIN, '--mode', 'rpc'],
            cwd: tmpRoot,
            logPath: path.join(stateDir, 'logs', 't22.jsonl'),
            stderrPath: path.join(stateDir, 'logs', 't22.stderr.log'),
            stopRequested: false,
            exitCode: null,
            signal: null,
            startedAt: new Date().toISOString(),
            finishedAt: null,
          });
          runtime1.store.repos.permissionRequests.create({
            id: 'perm_t22_linked',
            runId: 'run_t22_old',
            sessionId: 'sess_t22_old',
            adapterId: 'pi',
            toolName: 'bash',
            category: 'bash',
            description: 'rm -rf /tmp/x',
            command: 'rm -rf /tmp/x',
            rawInput: { command: 'rm -rf /tmp/x' },
            status: 'pending',
            processRunId: 'pr_t22_orphan',
          });
          runtime1.store.repos.permissionRequests.create({
            id: 'perm_t22_unlinked',
            runId: 'run_t22_old_2',
            sessionId: 'sess_t22_old_2',
            adapterId: 'pi',
            toolName: 'write',
            category: 'edit',
            description: 'foo.txt',
            rawInput: { path: 'foo.txt' },
            status: 'pending',
            processRunId: null,
          });
          assert.ok(bundle1);
        } finally {
          await runtime1.shutdown();
        }

        // Boot 2: fresh daemon restart against the same stateDir.
        let bundle2: M5RuntimeBundle | undefined;
        const runtime2 = await startDaemonRuntime({
          stateDir,
          host: '127.0.0.1',
          port: 0,
          env: baseEnv,
          configureServer: (ctx) => {
            const configured = m5ConfigureServer({
              env: baseEnv,
              userHomeDir: fakeHome,
              wakeupDebounceMs: 10,
            })(ctx);
            bundle2 = configured.bundle;
            return configured;
          },
        });
        try {
          const b2 = bundle2;
          assert.ok(b2, 'm5 runtime bundle initialized');
          const linked = runtime2.store.repos.permissionRequests.findById('perm_t22_linked');
          const unlinked = runtime2.store.repos.permissionRequests.findById('perm_t22_unlinked');
          assert.equal(linked?.status, 'expired', 'linked pending permission expired on restart');
          assert.equal(
            unlinked?.status,
            'expired',
            'unlinked pending permission expired on restart',
          );
          assert.equal(
            runtime2.store.repos.permissionRequests.list({ status: 'pending' }).length,
            0,
            'zero persisted pending permissions survive daemon restart',
          );

          // Late user resolution attempts on expired rows return already_resolved and create NO grant.
          const r1 = b2.runs.resolvePermission('perm_t22_linked', 'allow_session');
          const r2 = b2.runs.resolvePermission('perm_t22_unlinked', 'allow_once');
          assert.equal(r1.status, 'already_resolved');
          assert.equal(r2.status, 'already_resolved');

          const ac = new AbortController();
          ac.abort();
          const probe = await b2.permissionBroker.requestApproval({
            runId: 'run_t22_new',
            sessionId: 'sess_t22_old',
            adapterId: 'pi',
            toolName: 'bash',
            category: 'bash',
            description: 'rm -rf /tmp/x',
            command: 'rm -rf /tmp/x',
            rawInput: { command: 'rm -rf /tmp/x' },
            signal: ac.signal,
          });
          assert.equal(
            probe.fromSessionCache,
            false,
            'expired pre-restart request cannot create a session grant',
          );
        } finally {
          await runtime2.shutdown();
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});
