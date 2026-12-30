import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readDaemonInfo, writeDaemonInfo } from '../config/daemon-info.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../adapters/sqlite/sqlite-store.js';
import { startDaemonRuntime } from './daemon-serve-runtime.js';

describe('AD-07: daemon-serve-runtime live-PID duplicate guard', () => {
  it('preserves a verified desktop daemon while a plan is active', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-serve-busy-'));
    const first = await startDaemonRuntime({
      stateDir,
      port: 0,
      routes: [
        {
          method: 'GET',
          path: '/api/runtime/status',
          auth: 'daemon_bearer',
          handler: (ctx) => {
            ctx.sendJson(200, {
              activeRuns: 0,
              activePlanRuns: 1,
              globalMaxParallel: 1,
              perAdapterActive: {
                'claude-code': 0,
                codex: 0,
                opencode: 0,
                pi: 0,
                antigravity: 0,
              },
              codexQuota: null,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
              latestSeqId: 0,
            });
          },
        },
      ],
    });
    try {
      const { pid, port, startedAt } = first.daemonInfo;
      await assert.rejects(
        startDaemonRuntime({
          stateDir,
          port: 0,
          env: { ...process.env, AGENT_DELEGATE_DESKTOP_ORPHAN: `${pid}:${port}:${startedAt}` },
        }),
        /仍有任务运行/,
      );
      assert.deepEqual(readDaemonInfo(first.paths), first.daemonInfo);
    } finally {
      await first.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('refuses a second startDaemonRuntime on the same active stateDir without clobbering live daemon.json', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-serve-guard-'));
    const stateDir = path.join(tmpDir, 'state');

    const first = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const infoBefore = readDaemonInfo(first.paths);
      assert.ok(infoBefore !== null);
      assert.equal(infoBefore.pid, process.pid);
      assert.equal(infoBefore.port, first.address.port);

      await assert.rejects(
        () =>
          startDaemonRuntime({
            stateDir,
            host: '127.0.0.1',
            port: 0,
          }),
        /already running/i,
      );

      const infoAfter = readDaemonInfo(first.paths);
      assert.deepEqual(infoAfter, infoBefore);
    } finally {
      await first.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('recovers and starts cleanly when existing daemon.json is stale (dead port or dead PID)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-serve-stale-'));
    const stateDir = path.join(tmpDir, 'state');

    const sock = net.createServer();
    await new Promise<void>((r) => sock.listen(0, '127.0.0.1', () => r()));
    const deadPort = (sock.address() as net.AddressInfo).port;
    await new Promise<void>((r) => sock.close(() => r()));

    const { paths } = initializeStateRoot(stateDir);
    writeDaemonInfo(paths, {
      pid: process.pid,
      host: '127.0.0.1',
      port: deadPort,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      version: '0.1.0',
    });

    const handle = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const info = readDaemonInfo(handle.paths);
      assert.ok(info !== null);
      assert.equal(info.pid, process.pid);
      assert.equal(info.port, handle.address.port);
      assert.notEqual(info.port, deadPort);
    } finally {
      await handle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('idempotently migrates legacy <stateDir>/sandboxes dirs and room_agent_sessions.sandbox_path rows to sessions on startup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-serve-legacy-sbx-'));
    const stateDir = path.join(tmpDir, 'state');

    const { paths } = initializeStateRoot(stateDir);
    const legacySandboxesDir = path.join(paths.stateDir, 'sandboxes');
    const legacySessionDir = path.join(legacySandboxesDir, 'sess_legacy_room_1');
    fs.mkdirSync(legacySessionDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(legacySessionDir, 'system-prompt.md'), '# Legacy Session\n', 'utf8');

    const seedStore = new SqliteStore({ dbPath: paths.dbPath });
    try {
      seedStore.repos.workspaces.create({
        id: 'ws_legacy_1',
        name: 'Legacy Workspace',
      });
      seedStore.repos.rosterAgents.create({
        id: 'agent_legacy_1',
        displayName: 'Legacy Agent',
        adapterId: 'codex',
      });
      seedStore.repos.channels.create({
        id: 'ch_legacy_1',
        workspaceId: 'ws_legacy_1',
        type: 'group',
        title: 'Legacy Room',
      });
      seedStore.repos.roomAgentSessions.upsert({
        channelId: 'ch_legacy_1',
        rosterAgentId: 'agent_legacy_1',
        cliSessionId: 'cli_legacy_1',
        sandboxPath: legacySessionDir,
        lastSeenMsgId: 3,
      });
    } finally {
      seedStore.close();
    }

    const handle = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const migratedDir = path.join(handle.paths.sessionsDir, 'sess_legacy_room_1');
      assert.equal(fs.existsSync(legacySandboxesDir), false);
      assert.equal(fs.existsSync(path.join(migratedDir, 'system-prompt.md')), true);
      const row = handle.store.repos.roomAgentSessions.find('ch_legacy_1', 'agent_legacy_1');
      assert.ok(row !== null);
      assert.equal(row.sandboxPath, migratedDir);
    } finally {
      await handle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
