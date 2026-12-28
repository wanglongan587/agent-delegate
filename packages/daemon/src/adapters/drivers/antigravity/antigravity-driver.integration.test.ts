import { FAKE_AGY } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  encodeHunkId,
  parsePlanDiffToScopedDiff,
} from '@agent-delegate/contracts';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { ProcessSupervisor } from '../../supervisor/process-supervisor.js';
import { startDaemonRuntime } from '../../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../../composition/create-daemon-runtime.js';
import { PermissionBroker } from '../core/permission-broker.js';
import {
  buildAntigravityChildEnv,
  HOST_ANTIGRAVITY_ENV_KEYS,
  resolveAntigravityBinary,
} from './antigravity-config-injector.js';
import { AntigravityDriver } from './antigravity-driver.js';
import {
  isAntigravityMcpSchemaReadPath,
  unwrapAntigravityMcpToolCall,
} from './antigravity-event-mapper.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeEnv(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    FAKE_CLI_STATE_DIR: path.join(root, 'fake-state'),
    AGENT_DELEGATE_ANTIGRAVITY_BIN: FAKE_AGY,
    AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group',
    ...extra,
  };
}

async function collectEvents(
  iter: AsyncIterable<CanonicalAgentEvent>,
): Promise<CanonicalAgentEvent[]> {
  const out: CanonicalAgentEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
  }
  return out;
}

describe('AntigravityDriver helpers', () => {
  it('resolves binary with documented precedence including ~/.gemini/bin fallback', () => {
    const root = makeTempDir('agy-bin-');
    const home = path.join(root, 'home');
    const binDir = path.join(home, '.gemini', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const installedName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const installedPath = path.join(binDir, installedName);
    fs.writeFileSync(installedPath, '', 'utf8');

    assert.equal(
      resolveAntigravityBinary({ binaryPath: '/custom/agy', env: {}, userHomeDir: home }),
      '/custom/agy',
    );
    assert.equal(
      resolveAntigravityBinary({
        env: {
          AGENT_DELEGATE_ANTIGRAVITY_BIN: '/env/primary-agy',
          AGENT_DELEGATE_AGY_BIN: '/env/alias-agy',
        },
        userHomeDir: home,
      }),
      '/env/primary-agy',
    );
    assert.equal(
      resolveAntigravityBinary({
        env: { AGENT_DELEGATE_AGY_BIN: '/env/alias-agy' },
        userHomeDir: home,
      }),
      '/env/alias-agy',
    );
    assert.equal(
      resolveAntigravityBinary({
        env: { PATH: '' },
        userHomeDir: home,
      }),
      installedPath,
    );
  });

  it('strips host Antigravity env vars, applies system proxy, and preserves loopback NO_PROXY', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/bin',
      NO_PROXY: 'internal.corp',
    };
    for (const key of HOST_ANTIGRAVITY_ENV_KEYS) {
      base[key] = 'should-be-stripped';
    }
    const sanitized = buildAntigravityChildEnv(base, {
      platform: 'win32',
      detectSystemProxy: () => 'http://127.0.0.1:7897',
    });
    for (const key of HOST_ANTIGRAVITY_ENV_KEYS) {
      assert.equal(sanitized[key], undefined, `expected ${key} to be stripped`);
    }
    assert.equal(sanitized['HTTP_PROXY'], 'http://127.0.0.1:7897');
    assert.equal(sanitized['HTTPS_PROXY'], 'http://127.0.0.1:7897');
    assert.match(sanitized['NO_PROXY'] ?? '', /internal\.corp/);
    assert.match(sanitized['NO_PROXY'] ?? '', /127\.0\.0\.1/);
    assert.match(sanitized['NO_PROXY'] ?? '', /localhost/);
    assert.match(sanitized['NO_PROXY'] ?? '', /::1/);
  });

  it('unwraps call_mcp_tool and recognizes MCP schema cache read paths', () => {
    const unwrapped = unwrapAntigravityMcpToolCall('call_mcp_tool', {
      ServerName: 'agent-delegate',
      ToolName: 'propose_plan',
      Arguments: { title: 'Demo' },
    });
    assert.equal(unwrapped.unwrapped, true);
    assert.equal(unwrapped.effectiveToolName, 'mcp__agent-delegate__propose_plan');
    assert.deepEqual(unwrapped.effectiveInput, { title: 'Demo' });

    const home = path.join(os.tmpdir(), 'fake-home');
    assert.equal(
      isAntigravityMcpSchemaReadPath(
        path.join(home, '.gemini', 'antigravity-cli', 'mcp', 'agent-delegate', 'propose_plan.json'),
        home,
      ),
      true,
    );
    assert.equal(isAntigravityMcpSchemaReadPath(path.join(home, '.ssh', 'id_rsa'), home), false);
  });
});

describe('AntigravityDriver integration with fake-agy', () => {
  function setupDriver(extraEnv: NodeJS.ProcessEnv = {}) {
    const root = makeTempDir('agy-drv-');
    const stateDir = path.join(root, 'state');
    const workspaceDir = path.join(root, 'ws');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const { paths, daemonToken } = initializeStateRoot(stateDir);
    const db = new SqliteStore({ dbPath: ':memory:' });
    const env = makeFakeEnv(root, extraEnv);
    const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'auth.json'), JSON.stringify({ token: 'fake-agy' }), 'utf8');
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: db.repos.processRuns,
      env,
    });
    const broker = new PermissionBroker({ repository: db.repos.permissionRequests });
    const mounter = new SessionOverlay({
      statePaths: paths,
      daemonToken,
      userHomeDir: homeDir,
    });
    const driver = new AntigravityDriver({
      supervisor,
      mounter,
      broker,
      env,
      userHomeDir: homeDir,
      persistentSessionPool: true,
    });
    return {
      root,
      stateDir,
      workspaceDir,
      homeDir,
      db,
      supervisor,
      broker,
      driver,
      env,
      async cleanup() {
        await driver.disposeAll();
        await supervisor.shutdownAll();
        db.close();
      },
    };
  }

  it('probes installed/authenticated, unauthenticated, and missing states', async () => {
    const ctx = setupDriver();
    try {
      const ok = await ctx.driver.probe({ env: ctx.env, userHomeDir: ctx.homeDir });
      assert.equal(ok.installed, true);
      assert.equal(ok.authStatus, 'authenticated');
      assert.equal(ok.version, '1.5.22-fake');
      assert.ok(ok.availableModels.includes('gemini-4-neon-xhigh'));

      const unauth = await ctx.driver.probe({
        env: { ...ctx.env, FAKE_AGY_UNAUTHENTICATED: '1' },
        userHomeDir: ctx.homeDir,
      });
      assert.equal(unauth.installed, true);
      assert.equal(unauth.authStatus, 'unauthenticated');

      const missing = await ctx.driver.probe({
        env: { ...ctx.env, AGENT_DELEGATE_ANTIGRAVITY_BIN: path.join(ctx.root, 'no-such-agy') },
        userHomeDir: ctx.homeDir,
      });
      assert.equal(missing.installed, false);
    } finally {
      await ctx.cleanup();
    }
  });

  it('streams thinking, text, usage, and turn_completed and reuses warm PID across turns', async () => {
    const ctx = setupDriver();
    try {
      const h1 = ctx.driver.startTurn({
        runId: 'run_agy_1',
        sessionId: 'sess_agy_pool',
        cwd: ctx.workspaceDir,
        prompt: '[scenario:resume-memory] REMEMBER_AGY_991',
        trustMode: 'full_trust',
        readOnly: true,
      });
      const [ev1, res1] = await Promise.all([collectEvents(h1.events), h1.result]);
      assert.equal(res1.status, 'completed');
      assert.ok(ev1.some((e) => e.type === 'turn_started'));
      assert.ok(ev1.some((e) => e.type === 'thinking_delta'));
      assert.ok(ev1.some((e) => e.type === 'usage_updated'));
      assert.ok(ev1.some((e) => e.type === 'turn_completed'));

      const h2 = ctx.driver.startTurn({
        runId: 'run_agy_2',
        sessionId: 'sess_agy_pool',
        cwd: ctx.workspaceDir,
        prompt: '[scenario:resume-memory] recall token',
        trustMode: 'full_trust',
        readOnly: true,
      });
      const [, res2] = await Promise.all([collectEvents(h2.events), h2.result]);
      assert.equal(res2.status, 'completed');
      assert.equal(res2.processRunId, res1.processRunId);
      assert.notEqual(res2.logPath, res1.logPath);
      assert.match(res2.text, /REMEMBER_AGY_991/);

      await ctx.driver.disposeSession('sess_agy_pool');
    } finally {
      await ctx.cleanup();
    }
  });

  it('gates strict permission requests through PermissionBroker (allow and deny)', async () => {
    const ctx = setupDriver();
    try {
      const hAllow = ctx.driver.startTurn({
        runId: 'run_agy_perm_allow',
        sessionId: 'sess_agy_perm_allow',
        cwd: ctx.workspaceDir,
        prompt: '[scenario:permission-hang] guarded command',
        trustMode: 'strict',
      });
      const eventsAllowPromise = collectEvents(hAllow.events);
      const pendingAllow = await waitForPending(ctx.broker, 'run_agy_perm_allow');
      ctx.broker.resolve(pendingAllow.id, 'allow_once', 'approved by test');
      const [eventsAllow, resAllow] = await Promise.all([eventsAllowPromise, hAllow.result]);
      assert.equal(resAllow.status, 'completed');
      assert.ok(eventsAllow.some((e) => e.type === 'permission_requested'));
      assert.ok(eventsAllow.some((e) => e.type === 'permission_resolved'));

      const hDeny = ctx.driver.startTurn({
        runId: 'run_agy_perm_deny',
        sessionId: 'sess_agy_perm_deny',
        cwd: ctx.workspaceDir,
        prompt: '[scenario:permission-hang] guarded command',
        trustMode: 'strict',
      });
      const eventsDenyPromise = collectEvents(hDeny.events);
      const pendingDeny = await waitForPending(ctx.broker, 'run_agy_perm_deny');
      ctx.broker.resolve(pendingDeny.id, 'deny', 'denied by test');
      const [, resDeny] = await Promise.all([eventsDenyPromise, hDeny.result]);
      assert.equal(resDeny.status, 'failed');
    } finally {
      await ctx.cleanup();
    }
  });

  it('fails turn on out-of-scope allowPaths modification and supports abort', async () => {
    const ctx = setupDriver();
    try {
      const hOos = ctx.driver.startTurn({
        runId: 'run_agy_oos',
        sessionId: 'sess_agy_oos',
        cwd: ctx.workspaceDir,
        prompt: '[scenario:allow-paths-violation] [violation:forbidden.txt]',
        trustMode: 'full_trust',
        allowPaths: ['allowed.txt'],
      });
      const [, resOos] = await Promise.all([collectEvents(hOos.events), hOos.result]);
      assert.equal(resOos.status, 'failed');
      assert.ok(resOos.outOfScopePaths?.includes('forbidden.txt'));

      const hSlow = ctx.driver.startTurn({
        runId: 'run_agy_slow',
        sessionId: 'sess_agy_slow',
        cwd: ctx.workspaceDir,
        prompt: '[scenario:slow]',
        trustMode: 'full_trust',
        readOnly: true,
      });
      const slowEvents = collectEvents(hSlow.events);
      await new Promise((r) => setTimeout(r, 150));
      await hSlow.abort();
      const [, resSlow] = await Promise.all([slowEvents, hSlow.result]);
      assert.equal(resSlow.status, 'aborted');
    } finally {
      await ctx.cleanup();
    }
  });

  it('executes full Main Planner MCP -> Worktree -> Review -> Merge loop via daemon', async () => {
    const root = makeTempDir('agy-planner-e2e-');
    const homeDir = path.join(root, 'home');
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# AGY Planner Test\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const init = 1;\n', 'utf8');
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const scenarioFile = path.join(root, 'scenario.json');
    fs.writeFileSync(scenarioFile, '{}', 'utf8');
    const env = makeFakeEnv(root, { FAKE_CLI_SCENARIO_FILE: scenarioFile });

    const handle = await startDaemonRuntime({
      stateDir: path.join(root, 'state'),
      host: '127.0.0.1',
      port: 0,
      env,
      configureServer: m5ConfigureServer({ env, userHomeDir: homeDir, wakeupDebounceMs: 40 }),
    });
    const api = async (method: string, urlPath: string, body?: unknown) => {
      const res = await fetch(`${handle.address.baseUrl}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${handle.daemonToken}`,
          'Content-Type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    try {
      const ws = await api('POST', '/api/workspaces', {
        name: 'AGY Planner Repo',
        repoPath: repoDir,
        defaultTrustMode: 'full_trust',
      });
      assert.equal(ws.status, 201);
      const workspaceId = ws.json['workspace'].id as string;

      const ag = await api('POST', '/api/roster-agents', {
        displayName: 'Antigravity Planner',
        adapterId: 'antigravity',
        canDelegate: true,
        defaultTrustMode: 'full_trust',
        personaPrompt: 'Main planner test.',
      });
      assert.equal(ag.status, 201);
      const agentId = ag.json['agent'].id as string;

      const ch = await api('POST', `/api/workspaces/${workspaceId}/channels`, {
        type: 'planner',
        title: '# AGY Main Planner',
        plannerAgentId: agentId,
      });
      assert.equal(ch.status, 201);
      const channelId = ch.json['channel'].id as string;

      fs.writeFileSync(
        scenarioFile,
        JSON.stringify({
          antigravity: {
            scenario: 'planner-mcp',
            proposePlan: {
              title: 'Antigravity Plan',
              summary: 'Verify Antigravity Main Planner MCP loop',
              subtasks: [
                {
                  id: 'st_agy_1',
                  title: 'Write agy output',
                  prompt: '[scenario:worktree-edit] [edit:src/agy.ts] Write output',
                  assigneeRosterId: agentId,
                  allowPaths: ['src/agy.ts'],
                  verifyCommand: 'node -e "process.exit(0)"',
                },
              ],
            },
          },
        }),
        'utf8',
      );

      const postMsg = await api('POST', `/api/channels/${channelId}/messages`, {
        content: 'Propose plan for Antigravity Main Planner',
      });
      assert.equal(postMsg.status, 201);

      const plan = await waitFor(async () => {
        const res = await api('GET', `/api/workspaces/${workspaceId}/plans`);
        return (
          (res.json['plans'] as any[] | undefined)?.find((p) => p.status === 'awaiting_approval') ??
          null
        );
      }, 20_000);
      assert.ok(plan);

      const approve = await api('POST', `/api/plans/${plan.id}/approve`, {
        baselineMode: 'clean_head',
      });
      assert.equal(approve.status, 200);

      await waitFor(async () => {
        const res = await api('GET', `/api/plans/${plan.id}`);
        return res.json['plan']?.status === 'ready_to_merge' ? res.json : null;
      }, 25_000);

      const diffRes = await api('GET', `/api/plans/${plan.id}/diff`);
      for (const f of parsePlanDiffToScopedDiff(workspaceId, 'git', 'all_plan', diffRes.json as any)
        .files) {
        for (const h of f.hunks)
          await api('POST', `/api/plans/${plan.id}/hunks/${encodeHunkId(h.hunkKey)}/decision`, {
            decision: 'accepted',
          });
      }
      const rev = await api('GET', `/api/plans/${plan.id}/review`);
      const merge = await api('POST', `/api/plans/${plan.id}/merge`, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
        expectedIntegrationHeadSha: rev.json['mergeReadiness'].integrationHeadSha,
        expectedTargetHeadSha: rev.json['mergeReadiness'].targetHeadSha,
      });
      assert.equal(merge.status, 200);
      assert.equal(merge.json['plan'].status, 'merged');
      assert.ok(fs.existsSync(path.join(repoDir, 'src', 'agy.ts')));
    } finally {
      await handle.shutdown();
    }
  });
});

async function waitForPending(broker: PermissionBroker, runId: string) {
  return waitFor(() => {
    const list = broker.list({ status: 'pending', runId });
    return list[0] ?? null;
  }, 10_000);
}

async function waitFor<T>(fn: () => T | null | Promise<T | null>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}
