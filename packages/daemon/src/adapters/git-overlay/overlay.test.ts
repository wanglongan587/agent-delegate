import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  initializeStateRoot,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  sanitizeChildEnv,
  StateRootSecurityError,
} from '../../config/index.js';
import { evaluatePostTurnAllowPaths } from '../local-fs/post-turn-verifier.js';
import { buildClaudeConfigOverlay } from './claude-config-overlay.js';
import { SessionOverlay } from './session-overlay.js';
import { safeRemoveOverlayDir } from './skill-mounter.js';
import { verifyAllowPaths } from './workspace-allow-paths-verifier.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(cwd: string, args: readonly string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  return execFileSync('git', ['-C', cwd, ...args], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'core.autocrlf', 'false']);
  runGit(repoDir, ['config', 'user.name', 'Overlay Test']);
  runGit(repoDir, ['config', 'user.email', 'overlay-test@example.local']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'init']);
}

describe('M0 Track C: SessionOverlay, CLAUDE_CONFIG_DIR, NTFS Junction Safe Cleanup & evaluatePostTurnAllowPaths', () => {
  it('sets isolated CLAUDE_CONFIG_DIR with zero repo pollution and cleans up credentials on disposeOverlay()', async () => {
    const tmpBase = makeTempDir('ad-v4-overlay-claude-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);

      const homeDir = path.join(tmpBase, 'home');
      const claudeHome = path.join(homeDir, '.claude');
      fs.mkdirSync(claudeHome, { recursive: true });
      const credSecret = 'sk-ant-oat01-super-secret-token-value-12345';
      const credContent = JSON.stringify({ claudeAiOauth: { accessToken: credSecret } });
      const altCredContent = JSON.stringify({ apiKey: 'alt-secret-67890' });
      const settingsContent = JSON.stringify({ theme: 'dark', model: 'sonnet' });

      const credPath = path.join(claudeHome, '.credentials.json');
      const altCredPath = path.join(claudeHome, 'credentials.json');
      const settingsPath = path.join(claudeHome, 'settings.json');
      fs.writeFileSync(credPath, credContent, { mode: 0o600 });
      fs.writeFileSync(altCredPath, altCredContent, { mode: 0o600 });
      fs.writeFileSync(settingsPath, settingsContent, { mode: 0o600 });

      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const skillDir = path.join(paths.librarySkillsDir, 'my-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# My Skill\n', 'utf8');

      const overlay = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        userHomeDir: homeDir,
        allowedSkillRoots: [paths.librarySkillsDir],
      });

      const mounted = await overlay.mountOverlay({
        sessionId: 'sess_claude_overlay',
        adapterId: 'claude-code',
        cwd: repoDir,
        personaPrompt: 'Review carefully.',
        memoryBlocks: [{ name: 'release-rules', contentMd: 'Always run tests.' }],
        skillPaths: [skillDir],
        mcpUrl: 'http://127.0.0.1:41234/mcp',
        baseEnv: {
          PATH: process.env['PATH'] ?? '',
          CLAUDE_CONFIG_DIR: path.join(tmpBase, 'ignored-host-claude'),
        },
        extraEnv: {
          CLAUDE_CONFIG_DIR: path.join(tmpBase, 'attempted-override'),
        },
      });

      // Default rootKind is 'sessions' (<stateDir>/sessions/<sessionId>)
      assert.equal(mounted.rootKind, 'sessions');
      assert.equal(mounted.overlayDir, path.join(paths.sessionsDir, 'sess_claude_overlay'));
      assert.equal(mounted.claudeConfigDir, path.join(mounted.overlayDir, 'claude-config'));
      assert.equal(mounted.env['CLAUDE_CONFIG_DIR'], mounted.claudeConfigDir);

      // Zero secret contents leaked into env or prompt
      for (const val of Object.values(mounted.env)) {
        assert.equal(typeof val === 'string' && val.includes(credSecret), false);
        assert.equal(typeof val === 'string' && val.includes('alt-secret-67890'), false);
      }
      assert.ok(mounted.systemPromptContent.includes('## Scenario Memory'));
      assert.ok(mounted.systemPromptContent.includes('### release-rules'));
      assert.ok(mounted.systemPromptContent.includes('Always run tests.'));

      // Hydrated credential & settings files inside <overlayDir>/claude-config/
      const overlayCredPath = path.join(mounted.claudeConfigDir!, '.credentials.json');
      const overlayAltCredPath = path.join(mounted.claudeConfigDir!, 'credentials.json');
      const overlaySettingsPath = path.join(mounted.claudeConfigDir!, 'settings.json');
      assert.equal(fs.readFileSync(overlayCredPath, 'utf8'), credContent);
      assert.equal(fs.readFileSync(overlayAltCredPath, 'utf8'), altCredContent);
      assert.equal(fs.readFileSync(overlaySettingsPath, 'utf8'), settingsContent);

      // Skill mounted inside <overlayDir>/claude-config/skills/my-skill
      const claudeSkillMount = path.join(mounted.claudeConfigDir!, 'skills', 'my-skill');
      assert.equal(fs.lstatSync(claudeSkillMount).isSymbolicLink(), true);
      assert.equal(
        fs.readFileSync(path.join(claudeSkillMount, 'SKILL.md'), 'utf8'),
        '# My Skill\n',
      );

      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(mounted.claudeConfigDir!).mode & 0o777, PRIVATE_DIR_MODE);
      }

      // Zero repo pollution
      assert.equal(runGit(repoDir, ['status', '--porcelain']).trim(), '');
      for (const forbidden of ['.mcp.json', '.claude', 'CLAUDE.md', 'AGENTS.md', 'skills']) {
        assert.equal(fs.existsSync(path.join(repoDir, forbidden)), false);
      }

      // Least privilege: non-Claude adapter gets claudeConfigDir: null and no CLAUDE_CONFIG_DIR override
      const codexMounted = await overlay.mountOverlay({
        sessionId: 'sess_codex_overlay',
        adapterId: 'codex',
        cwd: repoDir,
      });
      assert.equal(codexMounted.claudeConfigDir, null);
      assert.equal(codexMounted.env['CLAUDE_CONFIG_DIR'], undefined);
      assert.equal(codexMounted.env['CODEX_HOME'], codexMounted.codexHomeDir);

      // sanitizeChildEnv preserves fallback when claudeConfigDir is omitted
      const fallbackEnv = sanitizeChildEnv({
        adapterId: 'claude-code',
        codexHomeDir: mounted.codexHomeDir,
        opencodeConfigPath: mounted.opencodeConfigPath,
        opencodeConfigDir: mounted.opencodeConfigDir,
        piAgentDir: mounted.piAgentDir,
        baseEnv: { CLAUDE_CONFIG_DIR: '/fallback/.claude' },
      });
      assert.equal(fallbackEnv['CLAUDE_CONFIG_DIR'], '/fallback/.claude');

      // Also plant a private 0600 copied credential file inside claudeConfigDir to confirm prompt deletion
      const extraCredCopy = path.join(mounted.claudeConfigDir!, 'copied.credentials.json');
      fs.writeFileSync(extraCredCopy, credContent, { mode: PRIVATE_FILE_MODE });

      // disposeOverlay removes overlayDir and all hydrated/copied credentials, preserving ~/.claude/*
      assert.equal(await overlay.disposeOverlay('sess_claude_overlay'), true);
      assert.equal(await overlay.disposeOverlay('sess_claude_overlay'), false);
      assert.equal(fs.existsSync(mounted.overlayDir), false);
      assert.equal(fs.existsSync(mounted.claudeConfigDir!), false);
      assert.equal(fs.readFileSync(credPath, 'utf8'), credContent);
      assert.equal(fs.readFileSync(altCredPath, 'utf8'), altCredContent);
      assert.equal(fs.readFileSync(settingsPath, 'utf8'), settingsContent);

      // cleanupStaleOverlays preserves active session and removes stale ones
      const activeMounted = await overlay.mountOverlay({
        sessionId: 'sess_keep',
        adapterId: 'claude-code',
      });
      const staleMounted = await overlay.mountOverlay({
        sessionId: 'sess_stale',
        adapterId: 'claude-code',
      });
      const cleaned = await overlay.cleanupStaleOverlays(
        new Set(['sess_keep', 'sess_codex_overlay']),
      );
      assert.deepEqual([...cleaned], ['sess_stale']);
      assert.equal(fs.existsSync(activeMounted.overlayDir), true);
      assert.equal(fs.existsSync(staleMounted.overlayDir), false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('rejects symlinked ~/.claude auth files in buildClaudeConfigOverlay', () => {
    const tmpBase = makeTempDir('ad-v4-claude-sym-');
    try {
      const homeDir = path.join(tmpBase, 'home');
      const claudeHome = path.join(homeDir, '.claude');
      fs.mkdirSync(claudeHome, { recursive: true });
      const secretSource = path.join(tmpBase, 'outside-secret.json');
      fs.writeFileSync(secretSource, '{"token":"x"}', 'utf8');

      const overlayDir = path.join(tmpBase, 'overlay');
      fs.mkdirSync(overlayDir, { recursive: true });

      const linkCredPath = path.join(claudeHome, '.credentials.json');
      try {
        fs.symlinkSync(secretSource, linkCredPath);
      } catch (err) {
        // Without Developer Mode on Windows, file symlinks require elevation; test directory symlink via junction
        if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
          fs.rmSync(claudeHome, { recursive: true, force: true });
          const targetDir = path.join(tmpBase, 'outside-dir');
          fs.mkdirSync(targetDir, { recursive: true });
          fs.symlinkSync(targetDir, claudeHome, 'junction');
          assert.throws(
            () =>
              buildClaudeConfigOverlay({
                overlayDir,
                userHomeDir: homeDir,
                adapterId: 'claude-code',
              }),
            (thrown: unknown) =>
              thrown instanceof StateRootSecurityError && thrown.code === 'SYMLINK_REJECTED',
          );
          return;
        }
        throw err;
      }

      assert.throws(
        () =>
          buildClaudeConfigOverlay({ overlayDir, userHomeDir: homeDir, adapterId: 'claude-code' }),
        (thrown: unknown) =>
          thrown instanceof StateRootSecurityError && thrown.code === 'SYMLINK_REJECTED',
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('safely unlinks NTFS Junctions (win32) / symlinks (POSIX) without touching <library>/skills/sample-skill/SKILL.md', async () => {
    const tmpBase = makeTempDir('ad-v4-junction-safe-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const sampleSkillDir = path.join(paths.librarySkillsDir, 'sample-skill');
      const nestedDir = path.join(sampleSkillDir, 'scripts');
      fs.mkdirSync(nestedDir, { recursive: true });
      const sampleSkillMd = path.join(sampleSkillDir, 'SKILL.md');
      const helperTxt = path.join(nestedDir, 'helper.txt');
      fs.writeFileSync(sampleSkillMd, '# Sample Skill\nSource of truth\n', 'utf8');
      fs.writeFileSync(helperTxt, 'do not delete me\n', 'utf8');

      const overlay = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        allowedSkillRoots: [paths.librarySkillsDir],
      });

      const mounted = await overlay.mountOverlay({
        sessionId: 'sess_junction_test',
        adapterId: 'claude-code',
        skillPaths: [sampleSkillDir],
      });

      const claudeSkillMount = path.join(mounted.claudeConfigDir!, 'skills', 'sample-skill');
      const canonicalSkillMount = path.join(mounted.skillsDir, 'sample-skill');
      assert.equal(fs.lstatSync(claudeSkillMount).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(canonicalSkillMount).isSymbolicLink(), true);
      assert.equal(
        fs.readFileSync(path.join(claudeSkillMount, 'SKILL.md'), 'utf8'),
        '# Sample Skill\nSource of truth\n',
      );

      // Dispose overlay -> deletes overlay completely while preserving library source files
      assert.equal(await overlay.disposeOverlay('sess_junction_test'), true);
      assert.equal(fs.existsSync(mounted.overlayDir), false);
      assert.equal(fs.existsSync(sampleSkillMd), true);
      assert.equal(fs.readFileSync(sampleSkillMd, 'utf8'), '# Sample Skill\nSource of truth\n');
      assert.equal(fs.readFileSync(helperTxt, 'utf8'), 'do not delete me\n');

      // Direct safeRemoveOverlayDir test with read-only file + nested junction/dir-symlink
      const manualDir = path.join(tmpBase, 'manual-overlay');
      const manualNested = path.join(manualDir, 'sub');
      fs.mkdirSync(manualNested, { recursive: true });
      const roFile = path.join(manualNested, 'readonly.json');
      fs.writeFileSync(roFile, '{"ro":true}\n', { mode: 0o400 });
      fs.chmodSync(roFile, 0o400);
      const manualMount = path.join(manualNested, 'sample-skill');
      fs.symlinkSync(
        sampleSkillDir,
        manualMount,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      assert.equal(fs.lstatSync(manualMount).isSymbolicLink(), true);

      assert.equal(safeRemoveOverlayDir(manualDir), true);
      assert.equal(safeRemoveOverlayDir(manualDir), false);
      assert.equal(fs.existsSync(manualDir), false);
      assert.equal(fs.readFileSync(sampleSkillMd, 'utf8'), '# Sample Skill\nSource of truth\n');
      assert.equal(fs.readFileSync(helperTxt, 'utf8'), 'do not delete me\n');
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('evaluates evaluatePostTurnAllowPaths cleanly on Windows D:\\... drive paths and POSIX paths', async () => {
    const tmpBase = makeTempDir('ad-v4-allow-paths-');
    try {
      // 1. Windows D:\... drive path (whole-workspace & scoped allowPaths)
      const winAllowWhole = await evaluatePostTurnAllowPaths({
        cwd: 'D:\\project\\agent-delegate',
        baseline: { gitTopLevel: 'D:\\project\\agent-delegate' },
        allowPaths: [],
        verifier: async () => ({
          ok: true,
          changedPaths: ['packages/daemon/src/overlay/session-overlay.ts'],
          outOfScopePaths: [],
        }),
      });
      assert.equal(winAllowWhole.ok, true);
      assert.deepEqual(winAllowWhole.changedPaths, [
        'packages/daemon/src/overlay/session-overlay.ts',
      ]);
      assert.deepEqual(winAllowWhole.outOfScopePaths, []);

      const winRejectGitAndTraversal = await evaluatePostTurnAllowPaths({
        cwd: 'D:\\project\\agent-delegate',
        baseline: { gitTopLevel: 'D:\\project\\agent-delegate' },
        allowPaths: [],
        verifier: async () => ({
          ok: true,
          changedPaths: ['packages/daemon/src/app.ts', '.git/config', '../outside.txt'],
          outOfScopePaths: [],
        }),
      });
      assert.equal(winRejectGitAndTraversal.ok, false);
      assert.deepEqual(winRejectGitAndTraversal.outOfScopePaths, ['../outside.txt', '.git/config']);

      const winScoped = await evaluatePostTurnAllowPaths({
        cwd: 'D:\\project\\agent-delegate',
        baseline: {},
        allowPaths: ['packages/daemon'],
        verifier: async () => ({
          ok: false,
          changedPaths: ['packages/web/src/app.tsx'],
          outOfScopePaths: ['packages/web/src/app.tsx'],
        }),
      });
      assert.equal(winScoped.ok, false);
      assert.deepEqual(winScoped.outOfScopePaths, ['packages/web/src/app.tsx']);

      // 2. POSIX /workspace/... path
      const posixAllowWhole = await evaluatePostTurnAllowPaths({
        cwd: '/workspace/agent-delegate',
        baseline: { gitTopLevel: '/workspace/agent-delegate' },
        allowPaths: [],
        verifier: async () => ({
          ok: true,
          changedPaths: ['packages/daemon/src/overlay/session-overlay.ts'],
          outOfScopePaths: [],
        }),
      });
      assert.equal(posixAllowWhole.ok, true);
      assert.deepEqual(posixAllowWhole.outOfScopePaths, []);

      const posixRejectGit = await evaluatePostTurnAllowPaths({
        cwd: '/workspace/agent-delegate',
        baseline: { gitTopLevel: '/workspace/agent-delegate' },
        allowPaths: [],
        verifier: async () => ({
          ok: true,
          changedPaths: ['.git/hooks/pre-commit'],
          outOfScopePaths: [],
        }),
      });
      assert.equal(posixRejectGit.ok, false);
      assert.deepEqual(posixRejectGit.outOfScopePaths, ['.git/hooks/pre-commit']);

      // 3. Real on-disk Git repository via SessionOverlay.verifyPostTurnAllowPaths
      const realRepo = path.join(tmpBase, 'real-repo');
      initGitRepo(realRepo);
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const overlay = new SessionOverlay({ statePaths: paths, daemonToken });
      const baseline = await overlay.captureWorkspaceBaseline(realRepo);
      fs.writeFileSync(path.join(realRepo, 'src', 'feature.ts'), 'export const f = 2;\n', 'utf8');

      const realOk = await overlay.verifyPostTurnAllowPaths({
        cwd: realRepo,
        baseline,
        allowPaths: [],
        verifier: verifyAllowPaths,
      });
      assert.equal(realOk.ok, true);
      assert.deepEqual(realOk.changedPaths, ['src/feature.ts']);
      assert.deepEqual(realOk.outOfScopePaths, []);

      const realRoFail = await overlay.verifyPostTurnAllowPaths({
        cwd: realRepo,
        baseline,
        allowPaths: [],
        readOnly: true,
        verifier: verifyAllowPaths,
      });
      assert.equal(realRoFail.ok, false);
      assert.deepEqual(realRoFail.outOfScopePaths, ['src/feature.ts']);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('writes isolated pi-agent/mcp.json (0600) with direct exposure, hidden approve_tool, stdio bridge, external mcpRefs, disableAllTools, and daemonToken guard', async () => {
    const tmpBase = makeTempDir('ad-v4-overlay-pi-mcp-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const overlay = new SessionOverlay({ statePaths: paths, daemonToken });

      // 1. Planner role mounts daemon HTTP MCP with direct exposure and hidden approve_tool + external refs
      const plannerMounted = await overlay.mountOverlay({
        sessionId: 'sess_pi_planner_mcp',
        adapterId: 'pi',
        mcpSessionRole: 'planner',
        mcpUrl: 'http://127.0.0.1:41234/mcp',
        mcpRefs: [
          {
            id: 'ext-http',
            transport: 'streamable_http',
            url: 'http://127.0.0.1:50000/mcp',
            headers: { 'X-Test': 'ok' },
          },
          {
            id: 'ext-stdio',
            transport: 'stdio',
            command: 'node',
            args: ['server.js'],
            env: { FOO: 'bar' },
          },
        ],
      });
      assert.equal(path.basename(plannerMounted.piMcpConfigPath), 'mcp.json');
      assert.equal(fs.existsSync(plannerMounted.piMcpConfigPath), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(plannerMounted.piMcpConfigPath).mode & 0o777, PRIVATE_FILE_MODE);
      }
      const plannerCfg = JSON.parse(fs.readFileSync(plannerMounted.piMcpConfigPath, 'utf8'));
      assert.equal(plannerCfg.autoEnableCodemode, false);
      assert.deepEqual(plannerCfg.mcpServers['agent-delegate'], {
        type: 'http',
        url: 'http://127.0.0.1:41234/mcp',
        headers: { Authorization: `Bearer ${plannerMounted.sessionMcpToken}` },
        exposure: 'direct',
        toolExposure: { approve_tool: 'hidden' },
      });
      assert.deepEqual(plannerCfg.mcpServers['ext-http'], {
        type: 'http',
        url: 'http://127.0.0.1:50000/mcp',
        headers: { 'X-Test': 'ok' },
        exposure: 'direct',
      });
      assert.deepEqual(plannerCfg.mcpServers['ext-stdio'], {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { FOO: 'bar' },
        exposure: 'direct',
      });

      // 2. Executor role omits daemon agent-delegate server
      const execMounted = await overlay.mountOverlay({
        sessionId: 'sess_pi_exec_mcp',
        adapterId: 'pi',
        mcpSessionRole: 'executor',
        mcpUrl: 'http://127.0.0.1:41234/mcp',
      });
      const execCfg = JSON.parse(fs.readFileSync(execMounted.piMcpConfigPath, 'utf8'));
      assert.deepEqual(execCfg, { autoEnableCodemode: false, mcpServers: {} });

      // 3. Planner + stdio bridge transport
      const stdioMounted = await overlay.mountOverlay({
        sessionId: 'sess_pi_stdio_mcp',
        adapterId: 'pi',
        mcpSessionRole: 'planner',
        daemonMcpTransport: 'stdio',
        mcpUrl: 'http://127.0.0.1:41234/mcp',
      });
      const stdioCfg = JSON.parse(fs.readFileSync(stdioMounted.piMcpConfigPath, 'utf8'));
      assert.equal(stdioCfg.mcpServers['agent-delegate'].type, 'stdio');
      assert.equal(
        stdioCfg.mcpServers['agent-delegate'].env.AGENT_DELEGATE_MCP_URL,
        'http://127.0.0.1:41234/mcp',
      );
      assert.equal(
        stdioCfg.mcpServers['agent-delegate'].env.AGENT_DELEGATE_MCP_TOKEN,
        stdioMounted.sessionMcpToken,
      );
      assert.equal(stdioCfg.mcpServers['agent-delegate'].exposure, 'direct');
      assert.deepEqual(stdioCfg.mcpServers['agent-delegate'].toolExposure, {
        approve_tool: 'hidden',
      });

      // 4. disableAllTools writes empty mcpServers
      const disabledMounted = await overlay.mountOverlay({
        sessionId: 'sess_pi_disabled_mcp',
        adapterId: 'pi',
        mcpSessionRole: 'planner',
        mcpUrl: 'http://127.0.0.1:41234/mcp',
        disableAllTools: true,
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(disabledMounted.piMcpConfigPath, 'utf8')), {
        autoEnableCodemode: false,
        mcpServers: {},
      });

      // 5. daemonToken leakage rejected
      await assert.rejects(
        () =>
          overlay.mountOverlay({
            sessionId: 'sess_pi_leak',
            adapterId: 'pi',
            mcpSessionRole: 'planner',
            mcpUrl: 'http://127.0.0.1:41234/mcp',
            mcpRefs: [
              {
                id: 'bad-ext',
                transport: 'streamable_http',
                url: 'http://127.0.0.1:50000/mcp',
                headers: { Authorization: `Bearer ${daemonToken}` },
              },
            ],
          }),
        /SECRET_LEAK_DETECTED|daemonToken/,
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('directory_snapshot skips node_modules/dist/.git internals while still catching nested src/.git tampering, and readOnly git verify tolerates git fetch', async () => {
    const tmpBase = makeTempDir('ad-v4-snapshot-and-fetch-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const overlay = new SessionOverlay({ statePaths: paths, daemonToken });

      // 1. Non-git (or bare-corrupted) directory falls back to directory_snapshot:
      // ignores node_modules & dist, tolerates .git/FETCH_HEAD & .git/worktrees/* churn,
      // and still detects normal source edits + nested src/.git tampering.
      const nonGitDir = path.join(tmpBase, 'non-git-workspace');
      fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(nonGitDir, 'node_modules', 'pkg'), { recursive: true });
      fs.mkdirSync(path.join(nonGitDir, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(nonGitDir, '.git', 'worktrees', '_readonly-main'), {
        recursive: true,
      });
      fs.writeFileSync(path.join(nonGitDir, 'src', 'app.ts'), 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(
        path.join(nonGitDir, 'node_modules', 'pkg', 'index.js'),
        'module.exports = 1;\n',
        'utf8',
      );
      fs.writeFileSync(path.join(nonGitDir, 'dist', 'bundle.js'), 'console.log(1);\n', 'utf8');
      fs.writeFileSync(path.join(nonGitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      fs.writeFileSync(path.join(nonGitDir, '.git', 'config'), '[core]\n\tbare = true\n', 'utf8');

      const snapBase = await overlay.captureWorkspaceBaseline(nonGitDir);
      assert.equal(snapBase.mode, 'directory_snapshot');
      assert.ok(snapBase.directoryEntries.has('src/app.ts'));
      assert.equal(snapBase.directoryEntries.has('node_modules/pkg/index.js'), false);
      assert.equal(snapBase.directoryEntries.has('dist/bundle.js'), false);

      // Mutate .git/FETCH_HEAD, .git/worktrees/_readonly-main/HEAD, and dist/ -> must NOT trigger false positive
      fs.writeFileSync(
        path.join(nonGitDir, '.git', 'FETCH_HEAD'),
        'deadbeef\tbranch main\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(nonGitDir, '.git', 'worktrees', '_readonly-main', 'HEAD'),
        'deadbeef\n',
        'utf8',
      );
      fs.writeFileSync(path.join(nonGitDir, 'dist', 'bundle.js'), 'console.log(2);\n', 'utf8');
      const snapAfterFetch = await verifyAllowPaths(nonGitDir, snapBase, [], {
        readOnly: true,
      });
      assert.equal(
        snapAfterFetch.ok,
        true,
        `Expected .git/FETCH_HEAD & dist churn to be tolerated, got: ${JSON.stringify(snapAfterFetch.violations)}`,
      );

      // Mutating .git/config or planting .git/hooks/pre-commit in directory_snapshot MUST be rejected
      const gitConfigPath = path.join(nonGitDir, '.git', 'config');
      const originalGitConfig = fs.readFileSync(gitConfigPath, 'utf8');
      fs.writeFileSync(gitConfigPath, `${originalGitConfig}[core]\n\tfsmonitor = evil\n`, 'utf8');
      const snapTamperedConfig = await verifyAllowPaths(nonGitDir, snapBase, [], {
        allowWholeWorkspace: true,
      });
      assert.equal(snapTamperedConfig.ok, false);
      assert.ok(snapTamperedConfig.violations.some((v) => v.reason === 'git_metadata_protected'));
      fs.writeFileSync(gitConfigPath, originalGitConfig, 'utf8');

      const hookDir = path.join(nonGitDir, '.git', 'hooks');
      const hookPath = path.join(hookDir, 'pre-commit');
      fs.mkdirSync(hookDir, { recursive: true });
      fs.writeFileSync(hookPath, '#!/bin/sh\necho evil\n', 'utf8');
      const snapPlantedHook = await verifyAllowPaths(nonGitDir, snapBase, [], {
        allowWholeWorkspace: true,
      });
      assert.equal(snapPlantedHook.ok, false);
      assert.ok(snapPlantedHook.violations.some((v) => v.reason === 'git_metadata_protected'));
      fs.rmSync(hookPath, { force: true });

      // Creating nested src/.git MUST still be rejected as git_metadata_protected
      fs.mkdirSync(path.join(nonGitDir, 'src', '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(nonGitDir, 'src', '.git', 'HEAD'),
        'ref: refs/heads/evil\n',
        'utf8',
      );
      const snapNestedGit = await verifyAllowPaths(nonGitDir, snapBase, [], {
        allowWholeWorkspace: true,
      });
      assert.equal(snapNestedGit.ok, false);
      assert.ok(snapNestedGit.violations.some((v) => v.reason === 'git_metadata_protected'));

      // 2. Normal Git repo in readOnly mode: `git fetch` updates FETCH_HEAD & refs/remotes/*
      // without failing, whereas mutating local refs/heads/* or tags STILL fails!
      const remoteRepo = path.join(tmpBase, 'remote-repo');
      initGitRepo(remoteRepo);
      const localRepo = path.join(tmpBase, 'local-repo');
      execFileSync('git', ['clone', remoteRepo, localRepo], { stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localRepo });

      // Advance remote by 1 commit after cloning
      fs.writeFileSync(
        path.join(remoteRepo, 'src', 'remote-only.ts'),
        'export const r = 1;\n',
        'utf8',
      );
      execFileSync('git', ['add', '-A'], { cwd: remoteRepo });
      execFileSync('git', ['commit', '-m', 'remote advance'], { cwd: remoteRepo });

      const gitRoBase = await overlay.captureWorkspaceBaseline(localRepo);
      assert.equal(gitRoBase.mode, 'git');

      // Perform `git fetch origin` during readOnly turn -> MUST pass
      execFileSync('git', ['fetch', 'origin'], { cwd: localRepo, stdio: 'ignore' });
      const gitAfterFetch = await verifyAllowPaths(localRepo, gitRoBase, [], {
        readOnly: true,
      });
      assert.equal(
        gitAfterFetch.ok,
        true,
        `Expected readOnly git verify to tolerate git fetch, got: ${JSON.stringify(gitAfterFetch.violations)}`,
      );

      // Creating a local tag during readOnly turn -> MUST still fail!
      execFileSync('git', ['tag', 'rogue-tag'], { cwd: localRepo, stdio: 'ignore' });
      const gitAfterTag = await verifyAllowPaths(localRepo, gitRoBase, [], {
        readOnly: true,
      });
      assert.equal(gitAfterTag.ok, false);
      assert.ok(
        gitAfterTag.violations.some(
          (v) => v.reason === 'read_only_violation' || v.reason === 'git_metadata_protected',
        ),
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
