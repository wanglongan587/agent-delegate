import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DoctorReportSchema } from '@agent-delegate/contracts';
import { isPosixPlatform } from '../config/index.js';
import { resolveWin32CommandPath } from '../config/win32-spawn.js';
import { runCli } from './main.js';
import { M5_CLI_COMMANDS } from './commands/client-commands.js';
import { api, cleanupDir, makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(THIS_DIR, '../../bin/agent-delegate.js');

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCliInMemory(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdout = '';
  let stderr = '';
  stdoutStream.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  stderrStream.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });
  const code = await runCli(argv, {
    stdout: stdoutStream,
    stderr: stderrStream,
    env,
    binPath: BIN_PATH,
    extraCommands: M5_CLI_COMMANDS,
  });
  return { code, stdout, stderr };
}

/**
 * Resolves a host binary by scanning `PATH` (the CLI/daemon children run with a stripped PATH).
 */
function resolveHostBinary(name: string): string | null {
  if (!isPosixPlatform()) {
    const resolved = resolveWin32CommandPath(name, process.env);
    if (resolved !== name && fs.existsSync(resolved)) {
      return resolved;
    }
    return null;
  }
  const pathValue = process.env['PATH'] ?? '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not executable here; keep scanning.
    }
  }
  return null;
}

/**
 * M6/E3 regression (F20-T2-01): `doctor [--refresh] [--json]` is a REPORTING command
 * (PROJECT.md § Interface Contracts, Thin CLI). When all four adapter CLIs are absent from
 * PATH the daemon successfully produces `ok: false` with `installed: false` entries — that
 * is reported state, not a command failure, so the CLI must exit 0. The defect was
 * cli/commands/doctor.ts `return report.ok ? 0 : 1;`. Genuine failures (daemon unreachable,
 * invalid flag) must keep their non-zero exits.
 */
describe(
  'M6 E3: doctor exits 0 when it produced an ok:false report (all CLIs absent)',
  { timeout: 120_000 },
  () => {
    it('all 4 adapter CLIs absent from PATH → ok:false report; doctor --json / --refresh / human mode all exit 0', async () => {
      const iso = makeIsolatedEnv('ad-m6w2-doctor-absent-');
      // Isolated PATH containing ONLY node + git (the daemon needs git for the doctor git probe
      // and node for the CLI child): no claude/codex/opencode/pi anywhere.
      const isolatedBinDir = path.join(iso.tmp, 'isolated-bin');
      fs.mkdirSync(isolatedBinDir, { recursive: true, mode: 0o700 });
      const gitBin = resolveHostBinary('git');
      assert.ok(gitBin, 'host git binary must exist');

      let isolatedPath: string;
      if (isPosixPlatform()) {
        fs.symlinkSync(process.execPath, path.join(isolatedBinDir, 'node'));
        fs.symlinkSync(gitBin, path.join(isolatedBinDir, 'git'));
        isolatedPath = isolatedBinDir;
      } else {
        const pathDirs: string[] = [];
        const adapterNames = ['claude', 'codex', 'opencode', 'pi'] as const;
        const dirIsClean = (dir: string): boolean =>
          adapterNames.every(
            (adapter) =>
              resolveWin32CommandPath(adapter, { ...process.env, PATH: dir }) === adapter,
          );

        const nodeDir = path.dirname(process.execPath);
        if (dirIsClean(nodeDir)) {
          pathDirs.push(nodeDir);
        } else {
          fs.copyFileSync(
            process.execPath,
            path.join(isolatedBinDir, path.basename(process.execPath)),
          );
          pathDirs.push(isolatedBinDir);
        }

        const gitDir = path.dirname(gitBin);
        assert.ok(dirIsClean(gitDir), `host git directory ${gitDir} must not contain adapter CLIs`);
        if (!pathDirs.includes(gitDir)) {
          pathDirs.push(gitDir);
        }
        isolatedPath = pathDirs.join(path.delimiter);
      }

      // No AGENT_DELEGATE_*_BIN overrides: the doctor must fall back to PATH and find nothing.
      const env: NodeJS.ProcessEnv = { ...iso.env, PATH: isolatedPath };
      if (!isPosixPlatform()) {
        env['USERPROFILE'] = iso.home;
        env['LOCALAPPDATA'] = path.join(iso.tmp, 'localappdata');
        env['APPDATA'] = path.join(iso.tmp, 'appdata');
        if (process.env['SystemRoot'] !== undefined) {
          env['SystemRoot'] = process.env['SystemRoot'];
        }
        if (process.env['PATHEXT'] !== undefined) {
          env['PATHEXT'] = process.env['PATHEXT'];
        }
        if (process.env['ComSpec'] !== undefined) {
          env['ComSpec'] = process.env['ComSpec'];
        }
      }
      for (const key of [
        'AGENT_DELEGATE_CLAUDE_BIN',
        'AGENT_DELEGATE_CODEX_BIN',
        'AGENT_DELEGATE_OPENCODE_BIN',
        'AGENT_DELEGATE_PI_BIN',
        'AGENT_DELEGATE_ANTIGRAVITY_BIN',
        'AGENT_DELEGATE_AGY_BIN',
      ]) {
        delete env[key];
      }
      const isolated = { ...iso, env };

      const handle = await startM5Daemon(isolated);
      try {
        // Ground truth from the API: the scan succeeds (200) and reports ok:false, all absent.
        const scan = await api<unknown>(handle, 'POST', '/api/doctor/scan', {
          includeQuota: false,
        });
        assert.equal(scan.status, 200);
        const scanReport = DoctorReportSchema.parse(scan.body);
        assert.equal(scanReport.ok, false);
        assert.equal(scanReport.git.installed, true);
        assert.equal(scanReport.adapters.length, 5);
        for (const entry of scanReport.adapters) {
          assert.equal(entry.installed, false, `${entry.adapterId} must be absent`);
          assert.equal(entry.executablePath, null);
          assert.equal(entry.version, null);
        }

        // CLI --json: same ok:false report, but exit 0 (reporting success, not environment health).
        const res = await runCliInMemory(
          ['doctor', '--json', '--state-dir', handle.paths.stateDir],
          env,
        );
        assert.equal(
          res.code,
          0,
          `doctor --json must exit 0 for a produced ok:false report; stderr: ${res.stderr}`,
        );
        assert.equal(res.stderr, '');
        const [line] = res.stdout.split('\n').filter((l) => l.trim().length > 0);
        const report = DoctorReportSchema.parse(JSON.parse(line ?? ''));
        assert.equal(report.ok, false);
        assert.equal(
          report.adapters.every((a) => !a.installed),
          true,
        );
        assert.equal(res.stdout.includes(handle.daemonToken), false);

        // --refresh (POST scan path) must behave identically.
        const refreshed = await runCliInMemory(
          ['doctor', '--refresh', '--json', '--state-dir', handle.paths.stateDir],
          env,
        );
        assert.equal(refreshed.code, 0, refreshed.stderr);
        const refreshReport = DoctorReportSchema.parse(
          JSON.parse(refreshed.stdout.split('\n').filter((l) => l.trim().length > 0)[0] ?? ''),
        );
        assert.equal(refreshReport.ok, false);

        // Human (non-JSON) mode also reports and exits 0.
        const human = await runCliInMemory(['doctor', '--state-dir', handle.paths.stateDir], env);
        assert.equal(human.code, 0, human.stderr);
        assert.match(human.stdout, /doctor ok=false/);
        assert.match(human.stdout, /claude-code: MISSING/);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('genuine failures keep non-zero exits: invalid flag → 2, unreachable daemon → 1', async () => {
      const iso = makeIsolatedEnv('ad-m6w2-doctor-fail-');
      try {
        const badFlag = await runCliInMemory(
          ['doctor', '--bogus', '--state-dir', iso.tmp],
          iso.env,
        );
        assert.equal(badFlag.code, 2, `invalid flag must stay exit 2, got ${badFlag.code}`);

        // No daemon.json in this state dir → daemon unreachable → exit 1, no stdout report.
        const down = await runCliInMemory(['doctor', '--json', '--state-dir', iso.tmp], iso.env);
        assert.equal(down.code, 1, `unreachable daemon must stay exit 1, got ${down.code}`);
        assert.equal(down.stdout, '');
        assert.ok(down.stderr.length > 0);
      } finally {
        await cleanupDir(iso.tmp);
      }
    });
  },
);
