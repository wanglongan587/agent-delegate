import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts/real-cli-smoke.mjs');

function runSmoke(args: readonly string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', SMOKE_SCRIPT, ...args],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 180_000,
      env: env ?? process.env,
    },
  );
}

describe('Phase 4 — scripts/real-cli-smoke.mjs regression suite', () => {
  it('supports --help and rejects unknown --adapter values cleanly', () => {
    const helpRes = runSmoke(['--help']);
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--self-test/);
    assert.match(helpRes.stdout, /--keep-state/);
    assert.match(helpRes.stdout, /--adapter/);

    const badRes = runSmoke(['--adapter', 'nonexistent-cli']);
    assert.equal(badRes.status, 2);
    assert.match(badRes.stderr, /Unknown adapter/);
  });

  it(
    'passes --self-test --json across persistent (claude-code) and RPC+MCP-certified (pi) adapters and cleans temp state',
    { timeout: 180_000 },
    () => {
      const res = runSmoke([
        '--self-test',
        '--adapter',
        'claude-code',
        '--adapter',
        'pi',
        '--json',
      ]);
      assert.equal(
        res.status,
        0,
        `smoke self-test failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      );

      const report = JSON.parse(res.stdout) as {
        ok: boolean;
        mode: string;
        tempRoot: string;
        statePreserved: boolean;
        doctorSummary: { readyAdapterCount: number; totalAdapterCount: number; sqliteWal: boolean };
        totals: { pass: number; fail: number; skip: number };
        adapters: Array<{
          adapterId: string;
          checks: Array<{
            name: string;
            status: string;
            detail: string;
            pid1?: number;
            pid2?: number;
            recalled?: boolean;
          }>;
        }>;
      };

      assert.equal(report.ok, true);
      assert.equal(report.mode, 'self-test (fake-cli)');
      assert.equal(report.statePreserved, false);
      assert.equal(report.doctorSummary.readyAdapterCount, 5);
      assert.equal(report.doctorSummary.totalAdapterCount, 5);
      assert.equal(report.doctorSummary.sqliteWal, true);
      assert.equal(report.totals.fail, 0);
      assert.equal(report.totals.pass, 10); // 5 for claude-code + 5 for pi (RPC approval + builtin:mcp certified)
      assert.equal(report.totals.skip, 0);

      const claude = report.adapters.find((a) => a.adapterId === 'claude-code');
      assert.ok(claude);
      assert.equal(
        claude.checks.every((c) => c.status === 'PASS'),
        true,
      );
      const poolCheck = claude.checks.find((c) => c.name === '3.persistent_pool');
      assert.ok(
        poolCheck && typeof poolCheck.pid1 === 'number' && poolCheck.pid1 === poolCheck.pid2,
      );

      const pi = report.adapters.find((a) => a.adapterId === 'pi');
      assert.ok(pi);
      const piPool = pi.checks.find((c) => c.name === '3.persistent_pool');
      const piPerm = pi.checks.find((c) => c.name === '4.sandbox_permission');
      const piPlan = pi.checks.find((c) => c.name === '5.planner_worktree');
      assert.equal(piPool?.status, 'PASS');
      assert.ok(
        piPool && typeof piPool.pid1 === 'number' && piPool.pid1 === piPool.pid2,
        'pi reuses warm OS PID',
      );
      assert.equal(piPool.recalled, true, 'pi recalls session memory across pooled turns');
      assert.equal(piPerm?.status, 'PASS');
      assert.match(piPerm?.detail ?? '', /rpc-hook/i);
      assert.equal(piPlan?.status, 'PASS');

      // Isolated temporary directory must be cleaned up automatically when --keep-state is omitted.
      assert.equal(fs.existsSync(report.tempRoot), false);
    },
  );

  it(
    'SKIPs 5.planner_worktree cleanly when Pi RPC is certified but builtin:mcp is unavailable',
    { timeout: 180_000 },
    () => {
      const res = runSmoke(['--self-test', '--adapter', 'pi', '--json'], {
        ...process.env,
        FAKE_PI_NO_BUILTIN_MCP: '1',
      });
      assert.equal(
        res.status,
        0,
        `Expected exit 0 for RPC-only Pi, got ${res.status}:\n${res.stdout}\n${res.stderr}`,
      );
      const report = JSON.parse(res.stdout) as {
        ok: boolean;
        totals: { pass: number; fail: number; skip: number };
        adapters: Array<{
          adapterId: string;
          checks: Array<{ name: string; status: string; detail: string }>;
        }>;
      };
      assert.equal(report.ok, true);
      assert.equal(report.totals.fail, 0);
      assert.equal(report.totals.pass, 4);
      assert.equal(report.totals.skip, 1);
      const piPerm = report.adapters[0]?.checks.find((c) => c.name === '4.sandbox_permission');
      const piPlan = report.adapters[0]?.checks.find((c) => c.name === '5.planner_worktree');
      assert.equal(piPerm?.status, 'PASS');
      assert.equal(piPlan?.status, 'SKIP');
      assert.match(piPlan?.detail ?? '', /by capability/i);
    },
  );

  it(
    'reports FAIL (never static SKIP) on 4.sandbox_permission when Pi RPC approval is not certified',
    { timeout: 180_000 },
    () => {
      const res = runSmoke(['--self-test', '--adapter', 'pi', '--json'], {
        ...process.env,
        FAKE_PI_RPC: '0',
      });
      assert.equal(
        res.status,
        1,
        `Expected exit 1 for uncertified Pi, got ${res.status}:\n${res.stdout}`,
      );
      const report = JSON.parse(res.stdout) as {
        ok: boolean;
        totals: { pass: number; fail: number; skip: number };
        adapters: Array<{
          adapterId: string;
          checks: Array<{ name: string; status: string; detail: string }>;
        }>;
      };
      assert.equal(report.ok, false);
      assert.equal(report.totals.fail, 1);
      const piPerm = report.adapters[0]?.checks.find((c) => c.name === '4.sandbox_permission');
      assert.equal(piPerm?.status, 'FAIL');
      assert.match(piPerm?.detail ?? '', /not certified/i);
    },
  );

  it(
    'preserves tempRoot when --keep-state is specified and cleanly SKIPs uninstalled real adapters',
    { timeout: 60_000 },
    () => {
      const emptyBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-smoke-empty-path-'));
      const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-smoke-empty-home-'));
      let preservedDir: string | null = null;
      try {
        const res = runSmoke(['--adapter', 'pi', '--keep-state', '--json'], {
          PATH: `${emptyBinDir}${path.delimiter}${path.dirname(process.execPath)}`,
          HOME: emptyHome,
          TMPDIR: os.tmpdir(),
          AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group',
        });
        assert.equal(
          res.status,
          0,
          `Expected graceful SKIP exit 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`,
        );
        const report = JSON.parse(res.stdout) as {
          ok: boolean;
          tempRoot: string;
          statePreserved: boolean;
          totals: { pass: number; fail: number; skip: number };
          adapters: Array<{
            adapterId: string;
            installed: boolean;
            checks: Array<{ status: string; detail: string }>;
          }>;
        };
        preservedDir = report.tempRoot;
        assert.equal(report.ok, true);
        assert.equal(report.statePreserved, true);
        assert.equal(fs.existsSync(report.tempRoot), true);
        assert.equal(report.totals.fail, 0);
        assert.equal(report.totals.skip, 5);
        assert.equal(report.adapters[0]?.installed, false);
        assert.match(report.adapters[0]?.checks[0]?.detail ?? '', /Not installed/i);
      } finally {
        fs.rmSync(emptyBinDir, { recursive: true, force: true });
        fs.rmSync(emptyHome, { recursive: true, force: true });
        if (preservedDir) {
          fs.rmSync(preservedDir, { recursive: true, force: true });
        }
      }
    },
  );
});
