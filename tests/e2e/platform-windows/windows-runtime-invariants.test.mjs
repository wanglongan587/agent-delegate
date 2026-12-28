import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createSkillFixture,
  createTempGitRepo,
  createTestWorld,
  eventually,
  isProcessAlive,
  startDaemon,
  writeCustomCliStub,
} from '../harness/index.mjs';

describe('platform-windows runtime invariants (Windows E2E)', () => {
  it('reaps spawned child and grandchild process trees on daemon run abort', async () => {
    const world = createTestWorld({ label: 'win-proc-tree' });
    const pidFile = path.join(world.rootDir, 'grandchild.pid');
    const fakeClaude = writeCustomCliStub(
      world.rootDir,
      'claude-tree-stub',
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('2.0.0 (Claude Code)\\n');
  process.exit(0);
}
const child = spawn(
  process.execPath,
  ['-e', 'setInterval(() => {}, 1000);'],
  { stdio: 'ignore', windowsHide: true },
);
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: child.pid, selfPid: process.pid }), 'utf8');
setInterval(() => {}, 1000);
`,
    );
    const repo = createTempGitRepo(world.tracker, { label: 'win-proc-repo' });
    let daemon = null;
    try {
      daemon = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
        binOverrides: { claude: fakeClaude },
      });
      const wsRes = await daemon.http.request('POST', '/api/workspaces', {
        body: {
          name: 'win-proc-ws',
          kind: 'git',
          repoPath: repo.repoDir,
        },
      });
      assert.equal(wsRes.status, 201, JSON.stringify(wsRes.json));
      const runRes = await daemon.http.startDriverRun({
        adapterId: 'claude-code',
        workspaceId: wsRes.json.workspace.id,
        cwd: repo.repoDir,
        prompt: 'hold process tree',
      });
      assert.equal(runRes.status, 202, JSON.stringify(runRes.json));
      const runId = runRes.json.runId;

      await eventually(() => fs.existsSync(pidFile), { timeoutMs: 10_000 });
      const { childPid, selfPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(Number.isInteger(childPid) && childPid > 0, 'expected grandchild PID');
      assert.ok(isProcessAlive(childPid), 'expected grandchild process to be alive before abort');

      const abortRes = await daemon.http.abortDriverRun(runId, {});
      assert.equal(abortRes.status, 200, JSON.stringify(abortRes.json));

      await eventually(() => !isProcessAlive(selfPid) && !isProcessAlive(childPid), {
        timeoutMs: 10_000,
        intervalMs: 150,
      });
      assert.equal(isProcessAlive(childPid), false, 'grandchild process must be reaped');
      assert.equal(isProcessAlive(selfPid), false, 'direct child process must be reaped');
    } finally {
      if (daemon) {
        await daemon.stop().catch(() => {});
      }
      await world.cleanup();
    }
  });

  it('mounts central skills safely via junction/link without deleting source files on session teardown', async () => {
    const world = createTestWorld({ label: 'win-junction-skill' });
    const skillRoot = path.join(world.rootDir, 'central-skills');
    const skillFixture = createSkillFixture(
      skillRoot,
      'win-junction-check',
      '---\nname: win-junction-check\ndescription: Windows junction safety check\n---\n# Keep me intact\n',
    );
    const beforeSkillMd = fs.readFileSync(skillFixture.skillMdPath, 'utf8');
    const beforeTemplate = fs.readFileSync(skillFixture.templatePath, 'utf8');
    const repo = createTempGitRepo(world.tracker, { label: 'win-junction-repo' });
    let daemon = null;
    try {
      daemon = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
      });
      const wsRes = await daemon.http.request('POST', '/api/workspaces', {
        body: {
          name: 'win-junction-ws',
          kind: 'git',
          repoPath: repo.repoDir,
        },
      });
      assert.equal(wsRes.status, 201, JSON.stringify(wsRes.json));

      const runRes = await daemon.http.startDriverRun({
        adapterId: 'claude-code',
        workspaceId: wsRes.json.workspace.id,
        cwd: repo.repoDir,
        skillPaths: [skillFixture.skillDir],
        prompt: 'verify mounted skill survival',
      });
      assert.equal(runRes.status, 202, JSON.stringify(runRes.json));
      const runId = runRes.json.runId;

      await eventually(
        async () => {
          const detail = await daemon.http.getDriverRun(runId);
          return ['completed', 'failed', 'aborted', 'stopped', 'timed_out'].includes(
            detail.json?.status,
          );
        },
        { timeoutMs: 15_000, intervalMs: 200 },
      );

      await daemon.stop();
      daemon = null;

      assert.equal(fs.existsSync(skillFixture.skillMdPath), true, 'central SKILL.md must remain');
      assert.equal(fs.readFileSync(skillFixture.skillMdPath, 'utf8'), beforeSkillMd);
      assert.equal(
        fs.existsSync(skillFixture.templatePath),
        true,
        'central template.md must remain',
      );
      assert.equal(fs.readFileSync(skillFixture.templatePath, 'utf8'), beforeTemplate);
    } finally {
      if (daemon) {
        await daemon.stop().catch(() => {});
      }
      await world.cleanup();
    }
  });

  it('executes git probe and scoped diff cleanly under polluted MSYSTEM, bogus GIT_DIR, and token env vars', async () => {
    const world = createTestWorld({ label: 'win-msystem-scrub' });
    const repo = createTempGitRepo(world.tracker, {
      label: 'win-msystem-repo',
      files: {
        'README.md': '# MSYSTEM scrub test\n',
        'src/index.ts': 'export const ok = true;\n',
      },
    });
    fs.writeFileSync(path.join(repo.repoDir, 'src/index.ts'), 'export const ok = false;\n', 'utf8');
    let daemon = null;
    try {
      daemon = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
        env: {
          MSYSTEM: 'MINGW64',
          GIT_DIR: path.join(world.rootDir, 'invalid-hijack.git'),
          GIT_WORK_TREE: path.join(world.rootDir, 'invalid-worktree'),
          DAEMON_TOKEN: 'leaked-daemon-token',
          SESSION_MCP_TOKEN: 'leaked-mcp-token',
          AGENT_DELEGATE_EXTRA_SECRET: 'leaked-extra',
        },
      });
      const wsRes = await daemon.http.request('POST', '/api/workspaces', {
        body: {
          name: 'win-msystem-ws',
          kind: 'git',
          repoPath: repo.repoDir,
        },
      });
      assert.equal(wsRes.status, 201, JSON.stringify(wsRes.json));
      assert.equal(wsRes.json.workspace.kind, 'git');
      assert.equal(wsRes.json.workspace.gitHeadState, 'branch');

      const diffRes = await daemon.http.request(
        'GET',
        `/api/workspaces/${wsRes.json.workspace.id}/diff?scope=working_tree`,
      );
      assert.equal(diffRes.status, 200, JSON.stringify(diffRes.json));
      assert.ok(Array.isArray(diffRes.json.files), 'expected diff files array');
      assert.ok(
        diffRes.json.files.some((f) => f.filePath === 'src/index.ts'),
        'expected src/index.ts dirty change in diff response',
      );
    } finally {
      if (daemon) {
        await daemon.stop().catch(() => {});
      }
      await world.cleanup();
    }
  });
});
