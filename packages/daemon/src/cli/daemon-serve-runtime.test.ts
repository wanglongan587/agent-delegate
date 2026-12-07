import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readDaemonInfo, writeDaemonInfo } from '../config/daemon-info.js';
import { initializeStateRoot } from '../config/index.js';
import { startDaemonRuntime } from './daemon-serve-runtime.js';

describe('AD-07: daemon-serve-runtime live-PID duplicate guard', () => {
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
});
