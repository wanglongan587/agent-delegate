import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ListRosterAgentsResponseSchema } from '@agent-delegate/contracts';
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

function childAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitReaped(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!childAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return !childAlive(pid);
}

function readPidLog(pidLog: string): number[] {
  if (!fs.existsSync(pidLog)) {
    return [];
  }
  return fs
    .readFileSync(pidLog, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map((line) => Number(line));
}

function writeSlowPiStub(stubPath: string, delayMs: number): void {
  fs.writeFileSync(
    stubPath,
    [
      '#!/usr/bin/env node',
      'const arg = process.argv[2] ?? "";',
      'if (arg === "--version") {',
      '  process.stdout.write("pi 1.8.0\\n");',
      '  process.exit(0);',
      '}',
      'if (arg === "--list-models") {',
      `  setTimeout(() => { process.stdout.write("openai/gpt-5.2-codex\\n"); process.exit(0); }, ${delayMs});`,
      '} else {',
      '  process.exit(0);',
      '}',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  fs.chmodSync(stubPath, 0o755);
}

function writeHungProbeStub(
  stubPath: string,
  pidLog: string,
  mode: 'version' | 'pi_list_models',
): void {
  const body =
    mode === 'pi_list_models'
      ? [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          'const arg = process.argv[2] ?? "";',
          'if (arg === "--version") { process.stdout.write("pi 1.8.0\\n"); process.exit(0); }',
          'process.stdin.resume();',
          `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
          'setInterval(() => {}, 1000);',
        ]
      : [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          'process.stdin.resume();',
          `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
          'setInterval(() => {}, 1000);',
        ];
  fs.writeFileSync(stubPath, `${body.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(stubPath, 0o755);
}

describe(
  'M1 Gate 2 regressions: cold-boot preset race & doctor probe shutdown cleanup',
  { timeout: 60_000 },
  () => {
    it('returns 7 builtin RosterAgents immediately on cold boot even when CLI probing takes > 2s', async () => {
      const iso = makeIsolatedEnv('ad-m1-cold-boot-race-');
      const slowPiPath = path.join(iso.tmp, 'slow-pi');
      writeSlowPiStub(slowPiPath, 3500);

      const handle = await startM5Daemon({
        ...iso,
        env: { ...iso.env, AGENT_DELEGATE_PI_BIN: slowPiPath },
      });
      try {
        // Simulate immediate desktop/browser boot requests right after DaemonListeningBanner
        // without waiting for doctor.startStartupScan() (~3.5s) to finish.
        const rosterRes = await api<unknown>(handle, 'GET', '/api/roster-agents');

        assert.equal(rosterRes.status, 200);
        const agents = ListRosterAgentsResponseSchema.parse(rosterRes.body).agents;
        assert.equal(
          agents.length,
          7,
          `Expected 7 builtin RosterAgents on cold boot even while slow CLI probe is running, got ${agents.length}`,
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('aborts and reaps in-flight codex, opencode, and pi --list-models probe children promptly on daemon shutdown', async () => {
      const iso = makeIsolatedEnv('ad-m1-probe-shutdown-');
      const pidLog = path.join(iso.tmp, 'probe-pids.log');
      const hungCodex = path.join(iso.tmp, 'hung-codex');
      const hungOpenCode = path.join(iso.tmp, 'hung-opencode');
      const hungPi = path.join(iso.tmp, 'hung-pi');

      writeHungProbeStub(hungCodex, pidLog, 'version');
      writeHungProbeStub(hungOpenCode, pidLog, 'version');
      writeHungProbeStub(hungPi, pidLog, 'pi_list_models');

      try {
        const handle = await startM5Daemon({
          ...iso,
          env: {
            ...iso.env,
            AGENT_DELEGATE_CODEX_BIN: hungCodex,
            AGENT_DELEGATE_OPENCODE_BIN: hungOpenCode,
            AGENT_DELEGATE_PI_BIN: hungPi,
          },
        });

        try {
          // Wait until all 3 hung probe subprocesses have spawned during startup doctor scan.
          const spawnDeadline = Date.now() + 5000;
          while (readPidLog(pidLog).length < 3 && Date.now() < spawnDeadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          const pids = readPidLog(pidLog);
          assert.equal(
            pids.length,
            3,
            `Expected 3 in-flight probe PIDs, got ${JSON.stringify(pids)}`,
          );
        } finally {
          await handle.shutdown();
        }

        // After daemon shutdown, all in-flight probe children (codex, opencode, pi --list-models)
        // must be aborted and reaped promptly rather than leaking until the 10s probe timeout.
        const pids = readPidLog(pidLog);
        for (const pid of pids) {
          assert.equal(
            await waitReaped(pid, 2000),
            true,
            `In-flight doctor probe child PID ${pid} survived daemon shutdown (orphan leak)`,
          );
        }
      } finally {
        for (const pid of readPidLog(pidLog)) {
          if (childAlive(pid)) {
            process.kill(pid, 'SIGKILL');
          }
        }
        await cleanupDir(iso.tmp);
      }
    });
  },
);
