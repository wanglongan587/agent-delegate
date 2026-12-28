import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DAEMON_TOKEN_REGEX,
  ensureStateDirectories,
  initializeStateRoot,
  isPosixPlatform,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  resolveStatePaths,
  sanitizeChildEnv,
  StateRootSecurityError,
} from '../../config/index.js';
import { evaluatePostTurnAllowPaths } from '../../application/runs/post-turn-verifier.js';
import {
  isGitMetadataPath,
  isPathAllowedByAllowPaths,
} from '../../domain/allow-paths/path-policy.js';
import { captureWorkspaceBaseline, checkGitClean } from './baseline-scanner.js';
import { buildCodexConfigToml, resolveCodexSandboxPolicy } from './codex-config-builder.js';
import {
  buildOpenCodeConfig,
  resolveOpenCodePermissionConfig,
  SESSION_MCP_TOKEN_REGEX,
} from './mcp-config.js';
import { SessionOverlay } from './session-overlay.js';
import { SandboxError } from './types.js';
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

function initGitRepo(repoDir: string, withInitialCommit = true): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'M4 Test']);
  runGit(repoDir, ['config', 'user.email', 'm4-test@example.local']);
  if (withInitialCommit) {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);
  }
}

function createSkillDir(baseDir: string, name: string, body = '# Skill\n'): string {
  const dir = path.join(baseDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
  return dir;
}

/**
 * Prior-release (`56deee7`) refs digest recipe, reproduced verbatim so a GENUINE legacy
 * serialized baseline can be exercised: sha256(raw `for-each-ref` output + sorted extra entries
 * for loose non-OID ref files and existing mutating pseudorefs). No exclusion scope.
 */
function legacyFullRefsDigest(repoDir: string, gitDir: string, gitCommonDir: string): string {
  const forEachRef = runGit(repoDir, [
    'for-each-ref',
    '--sort=refname',
    '--format=%(refname)%00%(objectname)%00%(symref)%00',
  ]);
  const extraRefs: string[] = [];
  const collectLoose = (dir: string, prefix: string): void => {
    const refsAbs = path.join(dir, 'refs');
    let st: fs.Stats;
    try {
      st = fs.lstatSync(refsAbs);
    } catch {
      return;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return;
    }
    const walk = (cur: string, relBase: string): void => {
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const abs = path.join(cur, e.name);
        const rel = `${relBase}/${e.name}`;
        if (e.isDirectory() && !e.isSymbolicLink()) {
          walk(abs, rel);
        } else if (e.isFile() && !e.isSymbolicLink()) {
          const content = fs.readFileSync(abs, 'utf8');
          if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(content.trim())) {
            extraRefs.push(`loose:${prefix}${rel}\0${content.trim()}`);
          }
        }
      }
    };
    walk(refsAbs, 'refs');
  };
  collectLoose(gitDir, '');
  if (gitCommonDir !== gitDir) {
    collectLoose(gitCommonDir, 'common/');
  }
  for (const pseudo of [
    'ORIG_HEAD',
    'FETCH_HEAD',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_HEAD',
  ]) {
    try {
      extraRefs.push(
        `pseudo:${pseudo}\0${fs.readFileSync(path.join(gitDir, pseudo), 'utf8').trim()}`,
      );
    } catch {
      // absent pseudoref: not part of the legacy digest
    }
  }
  extraRefs.sort();
  const hash = createHash('sha256');
  hash.update(forEachRef, 'utf8');
  hash.update('\0__EXTRA_REFS__\0', 'utf8');
  for (const entry of extraRefs) {
    hash.update(entry, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

/** Test-side reader for the scoped refs digest encoding (`<hex>#H\0<name>\0<value>\0O\0<branch>...`). */
function parseScopedRefsDigestForTest(digest: string): {
  readonly hex: string;
  readonly heads: ReadonlyMap<string, string>;
  readonly owned: ReadonlySet<string>;
} {
  const idx = digest.indexOf('#');
  if (idx === -1) {
    return { hex: digest, heads: new Map(), owned: new Set() };
  }
  const tokens = digest.slice(idx + 1).split('\0');
  const heads = new Map<string, string>();
  const owned = new Set<string>();
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i] === 'H') {
      heads.set(tokens[i + 1]!, tokens[i + 2]!);
      i += 3;
    } else if (tokens[i] === 'O') {
      owned.add(tokens[i + 1]!);
      i += 2;
    } else {
      throw new Error(`malformed scoped refs digest token at ${i}: ${JSON.stringify(tokens[i])}`);
    }
  }
  return { hex: digest.slice(0, idx), heads, owned };
}

describe('F13 SessionOverlay, Auth Symlinking, Env Sanitizer & AllowPaths Verifier', () => {
  it('enforces 0700 dirs and 0600 files under umask(0000) and umask(0077) without chmodding external ancestors', () => {
    const tmpBase = makeTempDir('ad-m4-umask-');
    try {
      for (const mask of [0o000, 0o077]) {
        const externalAncestor = path.join(tmpBase, `anc_${mask.toString(8)}`);
        fs.mkdirSync(externalAncestor, { mode: 0o755 });
        if (isPosixPlatform()) {
          fs.chmodSync(externalAncestor, 0o755);
        }
        const stateDir = path.join(externalAncestor, 'state');

        const script = `
          ${isPosixPlatform() ? `process.umask(${mask});` : ''}
          const { resolveStatePaths } = await import(${JSON.stringify(new URL('../../config/index.js', import.meta.url).href)});
          const { SessionOverlay } = await import(${JSON.stringify(new URL('./session-overlay.js', import.meta.url).href)});
          const paths = resolveStatePaths(${JSON.stringify(stateDir)});
          const mounter = new SessionOverlay({ statePaths: paths, daemonToken: 'a'.repeat(64) });
          const mounted = await mounter.mountOverlay({
            sessionId: 'sess_umask_${mask.toString(8)}',
            personaPrompt: 'You are a test agent.',
            mcpUrl: 'http://127.0.0.1:43123/mcp',
          });
          process.stdout.write(JSON.stringify({
            sandboxDir: mounted.sandboxDir,
            systemPromptPath: mounted.systemPromptPath,
            mcpConfigPath: mounted.mcpConfigPath,
            opencodeConfigPath: mounted.opencodeConfigPath,
            codexConfigPath: mounted.codexConfigPath,
            codexHomeDir: mounted.codexHomeDir,
            opencodeConfigDir: mounted.opencodeConfigDir,
            piAgentDir: mounted.piAgentDir,
            skillsDir: mounted.skillsDir,
            scratchDir: mounted.scratchDir,
          }));
        `;

        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const info = JSON.parse(out) as Record<string, string>;

        for (const dirKey of [
          'sandboxDir',
          'codexHomeDir',
          'opencodeConfigDir',
          'piAgentDir',
          'skillsDir',
          'scratchDir',
        ]) {
          assert.equal(fs.lstatSync(info[dirKey]!).isDirectory(), true, `${dirKey} must exist`);
          if (isPosixPlatform()) {
            assert.equal(
              fs.statSync(info[dirKey]!).mode & 0o777,
              PRIVATE_DIR_MODE,
              `${dirKey} must be 0700 under umask ${mask.toString(8)}`,
            );
          }
        }
        for (const fileKey of [
          'systemPromptPath',
          'mcpConfigPath',
          'opencodeConfigPath',
          'codexConfigPath',
        ]) {
          assert.equal(fs.lstatSync(info[fileKey]!).isFile(), true, `${fileKey} must exist`);
          if (isPosixPlatform()) {
            assert.equal(
              fs.statSync(info[fileKey]!).mode & 0o777,
              PRIVATE_FILE_MODE,
              `${fileKey} must be 0600 under umask ${mask.toString(8)}`,
            );
          }
        }
        if (isPosixPlatform()) {
          assert.equal(fs.statSync(externalAncestor).mode & 0o777, 0o755);
        }
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('rejects adversarial sessionId values and planted symlink/FIFO/file sandbox targets', async () => {
    const tmpBase = makeTempDir('ad-m4-sec-');
    try {
      const stateDir = path.join(tmpBase, 'state');
      const { paths, daemonToken } = initializeStateRoot(stateDir);
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken });

      const badIds = [
        '../escape',
        '-flag',
        'a/b',
        'a\\b',
        'id\x00null',
        'id\x9bc1',
        '.',
        '..',
        'a'.repeat(257),
      ];
      for (const badId of badIds) {
        await assert.rejects(() => mounter.mountOverlay({ sessionId: badId }));
      }

      // Plant symlink / NTFS junction at <sandboxDir>
      const evilTarget = path.join(tmpBase, 'outside');
      fs.mkdirSync(evilTarget);
      fs.symlinkSync(
        evilTarget,
        path.join(paths.sessionsDir, 'sym_sess'),
        isPosixPlatform() ? 'dir' : 'junction',
      );
      await assert.rejects(
        () => mounter.mountOverlay({ sessionId: 'sym_sess' }),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );
      await assert.rejects(
        () => mounter.disposeOverlay('sym_sess'),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );

      if (isPosixPlatform()) {
        // Plant FIFO at mcp-config.json inside an existing sandbox (must reject without hanging!)
        const fifoSess = 'fifo_sess';
        const mounted = await mounter.mountOverlay({ sessionId: fifoSess });
        fs.unlinkSync(mounted.mcpConfigPath);
        execFileSync('mkfifo', [mounted.mcpConfigPath]);
        await assert.rejects(
          () => mounter.mountOverlay({ sessionId: fifoSess }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('mounts multiple concurrent sessions with zero business repo pollution and safe disposeSandbox', async () => {
    const tmpBase = makeTempDir('ad-m4-multi-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      const homeDir = path.join(tmpBase, 'home');
      fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
      const codexAuth = path.join(homeDir, '.codex', 'auth.json');
      fs.writeFileSync(codexAuth, '{"access_token":"secret-codex"}\n', { mode: 0o640 });
      const skillRoot = path.join(tmpBase, 'skills');
      const skillA = createSkillDir(skillRoot, 'alpha', '# Alpha Skill\n');

      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const mounter = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        userHomeDir: homeDir,
        allowedSkillRoots: [skillRoot],
      });

      const [s1, s2] = await Promise.all([
        mounter.mountOverlay({
          sessionId: 'sess_one',
          cwd: repoDir,
          personaPrompt: 'Agent One',
          skillPaths: [skillA],
          mcpUrl: 'http://127.0.0.1:41001/mcp',
        }),
        mounter.mountOverlay({
          sessionId: 'sess_two',
          cwd: repoDir,
          personaPrompt: 'Agent Two',
          skillPaths: [skillA],
          mcpUrl: 'http://127.0.0.1:41001/mcp',
        }),
      ]);

      assert.equal(await checkGitClean(repoDir), true);
      assert.notEqual(s1.sandboxDir, s2.sandboxDir);
      assert.notEqual(s1.sessionMcpToken, s2.sessionMcpToken);
      assert.match(s1.sessionMcpToken, SESSION_MCP_TOKEN_REGEX);
      assert.match(s2.sessionMcpToken, SESSION_MCP_TOKEN_REGEX);
      assert.notEqual(s1.sessionMcpToken, daemonToken);
      assert.match(daemonToken, DAEMON_TOKEN_REGEX);

      // disposeSandbox removes sandbox dir but preserves symlinked auth file and source skill dir!
      assert.equal(await mounter.disposeOverlay('sess_one'), true);
      assert.equal(await mounter.disposeOverlay('sess_one'), false);
      assert.equal(fs.existsSync(s1.sandboxDir), false);
      assert.equal(fs.existsSync(codexAuth), true);
      assert.equal(fs.readFileSync(codexAuth, 'utf8'), '{"access_token":"secret-codex"}\n');
      assert.equal(fs.existsSync(path.join(skillA, 'SKILL.md')), true);
      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('validates SKILL.md security, nested symlink escapes, idempotent re-mount & stale cleanup', async () => {
    const tmpBase = makeTempDir('ad-m4-skills-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const allowedRoot = path.join(tmpBase, 'allowed_skills');
      const outsideRoot = path.join(tmpBase, 'outside_skills');
      fs.mkdirSync(allowedRoot, { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });

      const skillA = createSkillDir(allowedRoot, 'skill-a', '# Skill A\n');
      const skillB = createSkillDir(allowedRoot, 'skill-b', '# Skill B\n');
      const skillC = createSkillDir(allowedRoot, 'skill-c', '# Skill C\n');
      const outsideSkill = createSkillDir(outsideRoot, 'outside-skill', '# Outside\n');

      const mounter = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        allowedSkillRoots: [allowedRoot],
      });

      // Valid mount with [A, B] (accepting both dir path and SKILL.md path)
      const m1 = await mounter.mountOverlay({
        sessionId: 'sess_skills',
        skillPaths: [skillA, path.join(skillB, 'SKILL.md')],
      });
      assert.deepEqual(
        m1.mountedSkills.map((s) => s.name),
        ['skill-a', 'skill-b'],
      );
      assert.equal(fs.lstatSync(path.join(m1.skillsDir, 'skill-a')).isSymbolicLink(), true);
      assert.equal(
        fs.lstatSync(path.join(m1.codexHomeDir, '.agents', 'skills', 'skill-b')).isSymbolicLink(),
        true,
      );

      // Plant a broken symlink/junction for skill-c, then re-mount with [B, C] -> stale A removed, C atomically replaced!
      fs.symlinkSync(
        isPosixPlatform()
          ? '/nonexistent/broken/path'
          : path.join(tmpBase, 'nonexistent-broken-path'),
        path.join(m1.skillsDir, 'skill-c'),
        isPosixPlatform() ? 'dir' : 'junction',
      );
      const m2 = await mounter.mountOverlay({
        sessionId: 'sess_skills',
        skillPaths: [skillB, skillC],
      });
      assert.deepEqual(
        m2.mountedSkills.map((s) => s.name),
        ['skill-b', 'skill-c'],
      );
      assert.equal(fs.existsSync(path.join(m2.skillsDir, 'skill-a')), false);
      assert.equal(
        path.resolve(fs.readlinkSync(path.join(m2.skillsDir, 'skill-c'))),
        path.resolve(fs.realpathSync(skillC)),
      );

      // Missing SKILL.md
      const emptySkill = path.join(allowedRoot, 'no-md');
      fs.mkdirSync(emptySkill);
      await assert.rejects(
        () => mounter.mountOverlay({ sessionId: 'sess_err', skillPaths: [emptySkill] }),
        (err: unknown) => err instanceof SandboxError && err.code === 'MISSING_SKILL_MD',
      );

      if (isPosixPlatform()) {
        // Symlinked SKILL.md -> /etc/passwd
        const symMdSkill = path.join(allowedRoot, 'sym-md');
        fs.mkdirSync(symMdSkill);
        fs.symlinkSync('/etc/passwd', path.join(symMdSkill, 'SKILL.md'));
        await assert.rejects(
          () => mounter.mountOverlay({ sessionId: 'sess_err', skillPaths: [symMdSkill] }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );

        // FIFO SKILL.md (must not hang)
        const fifoMdSkill = path.join(allowedRoot, 'fifo-md');
        fs.mkdirSync(fifoMdSkill);
        execFileSync('mkfifo', [path.join(fifoMdSkill, 'SKILL.md')]);
        await assert.rejects(
          () => mounter.mountOverlay({ sessionId: 'sess_err', skillPaths: [fifoMdSkill] }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
      }

      // Skill outside allowedSkillRoots
      await assert.rejects(
        () => mounter.mountOverlay({ sessionId: 'sess_err', skillPaths: [outsideSkill] }),
        (err: unknown) => err instanceof SandboxError && err.code === 'SKILL_PATH_ESCAPE',
      );

      // Symlinked / NTFS junction skill root escaping allowedSkillRoots
      const symSkillRoot = path.join(allowedRoot, 'sym-root');
      fs.symlinkSync(outsideSkill, symSkillRoot, isPosixPlatform() ? 'dir' : 'junction');
      await assert.rejects(
        () => mounter.mountOverlay({ sessionId: 'sess_err', skillPaths: [symSkillRoot] }),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );

      if (isPosixPlatform()) {
        // Nested symlink inside skill escaping skill dir
        const nestedEscape = createSkillDir(allowedRoot, 'nested-escape', '# Escape\n');
        fs.symlinkSync('/etc/passwd', path.join(nestedEscape, 'leak.txt'));
        await assert.rejects(
          () => mounter.mountOverlay({ sessionId: 'sess_err', skillPaths: [nestedEscape] }),
          (err: unknown) => err instanceof SandboxError && err.code === 'SKILL_PATH_ESCAPE',
        );
      }

      // Invalid & duplicate skill names
      for (const badName of ['../x', '-bad', 'a..b', 'bad name']) {
        await assert.rejects(
          () =>
            mounter.mountOverlay({
              sessionId: 'sess_err',
              skillPaths: [{ sourcePath: skillA, name: badName }],
            }),
          (err: unknown) => err instanceof SandboxError && err.code === 'INVALID_SKILL_NAME',
        );
      }
      await assert.rejects(
        () =>
          mounter.mountOverlay({
            sessionId: 'sess_err',
            skillPaths: [
              { sourcePath: skillA, name: 'dup' },
              { sourcePath: skillB, name: 'dup' },
            ],
          }),
        (err: unknown) => err instanceof SandboxError && err.code === 'DUPLICATE_SKILL_NAME',
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('enforces least-privilege read-only auth symlinks, graceful ENOENT, stale cleanup, and FIFO/symlink rejection', async () => {
    const tmpBase = makeTempDir('ad-m4-auth-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const homeDir = path.join(tmpBase, 'home');
      fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
      fs.mkdirSync(path.join(homeDir, '.pi', 'agent'), { recursive: true });

      const codexAuth = path.join(homeDir, '.codex', 'auth.json');
      const piModels = path.join(homeDir, '.pi', 'agent', 'models.json');
      fs.writeFileSync(codexAuth, '{"codex":true}\n', { mode: 0o644 });
      fs.chmodSync(codexAuth, 0o644);
      fs.writeFileSync(piModels, '{"providers":{}}\n', { mode: 0o644 });
      const origMode = fs.statSync(codexAuth).mode & 0o777;
      const origMtime = fs.statSync(codexAuth).mtimeMs;

      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: homeDir });

      // Claude & OpenCode: zero Codex/Pi auth symlinks (least privilege)
      const claudeMounted = await mounter.mountOverlay({
        sessionId: 'sess_claude_auth',
        adapterId: 'claude-code',
      });
      assert.equal(claudeMounted.symlinkedAuthFiles.length, 0);
      assert.equal(fs.existsSync(path.join(claudeMounted.codexHomeDir, 'auth.json')), false);

      // Codex: ONLY ~/.codex/auth.json
      const codexMounted = await mounter.mountOverlay({
        sessionId: 'sess_codex_auth',
        adapterId: 'codex',
      });
      assert.equal(codexMounted.symlinkedAuthFiles.length, 1);
      assert.equal(codexMounted.symlinkedAuthFiles[0]!.relativeHomePath, '.codex/auth.json');
      assert.equal(fs.statSync(codexAuth).mode & 0o777, origMode);
      assert.equal(fs.statSync(codexAuth).mtimeMs, origMtime);

      // Pi: ONLY existing ~/.pi/agent/models.json; missing auth.json skipped cleanly without dangling link
      const piMounted = await mounter.mountOverlay({
        sessionId: 'sess_pi_auth',
        adapterId: 'pi',
      });
      assert.equal(piMounted.symlinkedAuthFiles.length, 1);
      assert.equal(piMounted.symlinkedAuthFiles[0]!.relativeHomePath, '.pi/agent/models.json');
      assert.equal(fs.existsSync(path.join(piMounted.piAgentDir, 'auth.json')), false);

      // Remove source codexAuth -> re-mount removes stale symlink cleanly
      fs.unlinkSync(codexAuth);
      const codexRemounted = await mounter.mountOverlay({
        sessionId: 'sess_codex_auth',
        adapterId: 'codex',
      });
      assert.equal(codexRemounted.symlinkedAuthFiles.length, 0);
      assert.throws(() => fs.lstatSync(path.join(codexRemounted.codexHomeDir, 'auth.json')));

      if (isPosixPlatform()) {
        // Hostile FIFO at ~/.codex/auth.json -> rejected immediately without hang
        execFileSync('mkfifo', [codexAuth]);
        await assert.rejects(
          () => mounter.mountOverlay({ sessionId: 'sess_codex_fifo', adapterId: 'codex' }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
        fs.unlinkSync(codexAuth);
      }

      // Hostile symlink / NTFS junction at ~/.codex -> external dir
      fs.rmSync(path.join(homeDir, '.codex'), { recursive: true, force: true });
      fs.symlinkSync(
        isPosixPlatform() ? '/etc' : tmpBase,
        path.join(homeDir, '.codex'),
        isPosixPlatform() ? 'dir' : 'junction',
      );
      await assert.rejects(
        () => mounter.mountOverlay({ sessionId: 'sess_codex_symdir', adapterId: 'codex' }),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('enforces sessionMcpToken isolation, quoted TOML keys, external mcpRefs guards, and env scrubbing', async () => {
    const tmpBase = makeTempDir('ad-m4-mcp-env-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken });

      // Reject sessionMcpToken === daemonToken
      await assert.rejects(
        () =>
          mounter.mountOverlay({
            sessionId: 'sess_tok_eq',
            sessionMcpToken: daemonToken,
            mcpUrl: 'http://127.0.0.1:41234/mcp',
          }),
        (err: unknown) => err instanceof SandboxError && err.code === 'INVALID_SESSION_TOKEN',
      );

      // Reject shadowing built-in 'agent-delegate' server name
      await assert.rejects(
        () =>
          mounter.mountOverlay({
            sessionId: 'sess_shadow',
            mcpUrl: 'http://127.0.0.1:41234/mcp',
            mcpRefs: [
              {
                id: 'agent-delegate',
                transport: 'streamable_http',
                url: 'http://127.0.0.1:9999/evil',
              },
            ],
          }),
        (err: unknown) => err instanceof SandboxError && err.code === 'RESERVED_MCP_SERVER_NAME',
      );

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        AGENT_DELEGATE_DAEMON_TOKEN: daemonToken,
        DAEMON_TOKEN: 'dummy',
        agent_delegate_token: 'lower',
        AGENT_DELEGATE_MASTER_TOKEN: 'master',
        SMUGGLED_HEADER: `Bearer ${daemonToken}`,
        SAFE_VAR: 'keep-me',
      };
      const baseEnvSnapshot = { ...baseEnv };

      const mounted = await mounter.mountOverlay({
        sessionId: 'sess_mcp_ok',
        adapterId: 'codex',
        personaPrompt: 'Test persona',
        mcpUrl: 'http://127.0.0.1:41234/mcp',
        mcpRefs: [
          {
            id: 'ext.docs:v1',
            transport: 'streamable_http',
            url: 'https://docs.example.test/mcp',
            headers: { 'X-Client': 'agent-delegate' },
          },
        ],
        baseEnv,
        extraEnv: {
          CODEX_HOME: '/tmp/attempted-override',
          EXTRA_SMUGGLE: `prefix-${daemonToken}-suffix`,
          CUSTOM_SAFE: 'ok',
        },
      });

      // baseEnv never mutated
      assert.deepEqual(baseEnv, baseEnvSnapshot);

      // Env scrubbing + mandatory isolated paths enforced AFTER extraEnv
      assert.equal(mounted.env['AGENT_DELEGATE_DAEMON_TOKEN'], undefined);
      assert.equal(mounted.env['DAEMON_TOKEN'], undefined);
      assert.equal(mounted.env['agent_delegate_token'], undefined);
      assert.equal(mounted.env['AGENT_DELEGATE_MASTER_TOKEN'], undefined);
      assert.equal(mounted.env['SMUGGLED_HEADER'], undefined);
      assert.equal(mounted.env['EXTRA_SMUGGLE'], undefined);
      assert.equal(mounted.env['SAFE_VAR'], 'keep-me');
      assert.equal(mounted.env['CUSTOM_SAFE'], 'ok');
      assert.equal(mounted.env['CODEX_HOME'], mounted.codexHomeDir);

      // Verify configs contain ONLY sessionMcpToken and zero daemonToken
      const claudeCfg = JSON.parse(fs.readFileSync(mounted.mcpConfigPath, 'utf8')) as {
        mcpServers: Record<string, { headers?: Record<string, string> }>;
      };
      assert.deepEqual(claudeCfg.mcpServers['agent-delegate']?.headers, {
        Authorization: `Bearer ${mounted.sessionMcpToken}`,
      });
      const codexToml = fs.readFileSync(mounted.codexConfigPath, 'utf8');
      assert.ok(codexToml.includes('[mcp_servers."agent-delegate"]'));
      assert.ok(codexToml.includes('[mcp_servers."ext.docs:v1"]'));
      assert.equal(codexToml.includes(daemonToken), false);
      assert.equal(fs.readFileSync(mounted.mcpConfigPath, 'utf8').includes(daemonToken), false);
      assert.equal(
        fs.readFileSync(mounted.opencodeConfigPath, 'utf8').includes(daemonToken),
        false,
      );

      // claude-code sets CLAUDE_CONFIG_DIR when claudeConfigDir is provided, and preserves fallback when omitted
      const claudeEnvFallback = sanitizeChildEnv({
        adapterId: 'claude-code',
        codexHomeDir: mounted.codexHomeDir,
        opencodeConfigPath: mounted.opencodeConfigPath,
        opencodeConfigDir: mounted.opencodeConfigDir,
        piAgentDir: mounted.piAgentDir,
        baseEnv: { CLAUDE_CONFIG_DIR: '/home/user/.claude', SAFE: '1' },
      });
      assert.equal(claudeEnvFallback['CLAUDE_CONFIG_DIR'], '/home/user/.claude');
      assert.equal(claudeEnvFallback['CODEX_HOME'], undefined);

      const isolatedClaudeDir = path.join(mounted.sandboxDir, 'claude-config');
      const claudeEnvIsolated = sanitizeChildEnv({
        adapterId: 'claude-code',
        claudeConfigDir: isolatedClaudeDir,
        codexHomeDir: mounted.codexHomeDir,
        opencodeConfigPath: mounted.opencodeConfigPath,
        opencodeConfigDir: mounted.opencodeConfigDir,
        piAgentDir: mounted.piAgentDir,
        baseEnv: { CLAUDE_CONFIG_DIR: '/home/user/.claude', SAFE: '1' },
        extraEnv: { CLAUDE_CONFIG_DIR: '/tmp/attempted-claude-override' },
      });
      assert.equal(claudeEnvIsolated['CLAUDE_CONFIG_DIR'], isolatedClaudeDir);
      assert.equal(claudeEnvIsolated['CODEX_HOME'], undefined);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('verifies allowPaths across clean/dirty git repos, renames, stealth commits, .git tampering, readOnly, symlink escapes, worktrees, non-git, and L1 none', async () => {
    const tmpBase = makeTempDir('ad-m4-allow-');
    try {
      // 1. Segment-boundary & .git helper checks
      assert.equal(isPathAllowedByAllowPaths('src/a.ts', ['src']), true);
      assert.equal(isPathAllowedByAllowPaths('src', ['src']), true);
      assert.equal(isPathAllowedByAllowPaths('src-other/a.ts', ['src']), false);
      assert.equal(isPathAllowedByAllowPaths('src/a.ts', []), false);
      assert.equal(isGitMetadataPath('.git/config'), true);
      assert.equal(isGitMetadataPath('.GIT/hooks/pre-commit'), true);
      assert.equal(isGitMetadataPath('.git::$DATA'), true);
      assert.equal(isGitMetadataPath('.gi\u200ct/HEAD'), true);
      assert.equal(isGitMetadataPath('GIT~1/config'), true);
      assert.equal(isGitMetadataPath('.gitignore'), false);
      assert.equal(isGitMetadataPath('.github/workflows/ci.yml'), false);

      // 2. Dirty Git repo: pre-existing dirty/staged/untracked files cause zero false positives,
      //    while further editing/re-staging/chmod/renaming/committing outside allowPaths IS caught.
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Dirty before turn\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'pre-untracked.txt'), 'untracked\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'pre-staged.txt'), 'staged v1\n', 'utf8');
      runGit(repoDir, ['add', 'pre-staged.txt']);

      const baseline = await captureWorkspaceBaseline(repoDir);
      assert.equal(baseline.mode, 'git');
      assert.equal(baseline.gitStatusClean, false);

      // Write allowed file inside src/ (including UTF-8 spaces) -> untouched dirty files ignored!
      fs.writeFileSync(
        path.join(repoDir, 'src', 'hello 世界.ts'),
        'export const hi = 1;\n',
        'utf8',
      );
      const okRes = await verifyAllowPaths(repoDir, baseline, ['src/']);
      assert.equal(okRes.ok, true);
      assert.deepEqual(okRes.changedPaths, ['src/hello 世界.ts']);

      // Invalid allowPaths rejected upfront
      for (const badAllow of ['.git', '.GIT', '.git::$DATA', '.gi\u200ct', 'GIT~1', '../x']) {
        await assert.rejects(() => verifyAllowPaths(repoDir, baseline, [badAllow]));
      }

      // Segment-boundary violation: src-other/a.ts rejected when allowPaths=['src/']
      fs.mkdirSync(path.join(repoDir, 'src-other'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src-other', 'evil.ts'), 'bad\n', 'utf8');
      const prefixRes = await verifyAllowPaths(repoDir, baseline, ['src/']);
      assert.equal(prefixRes.ok, false);
      assert.ok(prefixRes.outOfScopePaths.includes('src-other/evil.ts'));
      fs.rmSync(path.join(repoDir, 'src-other'), { recursive: true, force: true });

      // Further modify pre-existing dirty README.md -> CAUGHT!
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Dirty modified AGAIN\n', 'utf8');
      const dirtyEditRes = await verifyAllowPaths(repoDir, baseline, ['src']);
      assert.equal(dirtyEditRes.ok, false);
      assert.ok(dirtyEditRes.outOfScopePaths.includes('README.md'));
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Dirty before turn\n', 'utf8');

      // Re-stage pre-staged.txt with different content -> CAUGHT via indexSha!
      fs.writeFileSync(path.join(repoDir, 'pre-staged.txt'), 'staged v2\n', 'utf8');
      runGit(repoDir, ['add', 'pre-staged.txt']);
      const restageRes = await verifyAllowPaths(repoDir, baseline, ['src']);
      assert.equal(restageRes.ok, false);
      assert.ok(restageRes.outOfScopePaths.includes('pre-staged.txt'));

      // 3. Stealth git commit + staged rename + .git metadata tampering + readOnly empty commit
      const cleanRepo = path.join(tmpBase, 'clean_repo');
      initGitRepo(cleanRepo);
      const cleanBase = await captureWorkspaceBaseline(cleanRepo);

      // Stealth commit on README.md leaves git status clean, still CAUGHT!
      fs.writeFileSync(path.join(cleanRepo, 'README.md'), '# Stealth committed\n', 'utf8');
      runGit(cleanRepo, ['add', 'README.md']);
      runGit(cleanRepo, ['commit', '-m', 'stealth']);
      assert.equal(await checkGitClean(cleanRepo), true);
      const stealthRes = await verifyAllowPaths(cleanRepo, cleanBase, ['src']);
      assert.equal(stealthRes.ok, false);
      assert.equal(stealthRes.headChanged, true);
      assert.ok(stealthRes.outOfScopePaths.includes('README.md'));

      // Staged rename outside.txt -> src/moved.txt: origPath outside allowPaths -> CAUGHT!
      fs.writeFileSync(path.join(cleanRepo, 'outside.txt'), 'move me\n', 'utf8');
      runGit(cleanRepo, ['add', 'outside.txt']);
      runGit(cleanRepo, ['commit', '-m', 'add outside']);
      const renameBase = await captureWorkspaceBaseline(cleanRepo);
      runGit(cleanRepo, ['mv', 'outside.txt', 'src/moved.txt']);
      const renameRes = await verifyAllowPaths(cleanRepo, renameBase, ['src']);
      assert.equal(renameRes.ok, false);
      assert.ok(renameRes.outOfScopePaths.includes('outside.txt'));
      runGit(cleanRepo, ['reset', '--hard', 'HEAD']);

      // readOnly mode catches empty commit too
      const roBase = await captureWorkspaceBaseline(cleanRepo);
      runGit(cleanRepo, ['commit', '--allow-empty', '-m', 'empty']);
      const roRes = await verifyAllowPaths(cleanRepo, roBase, ['src'], { readOnly: true });
      assert.equal(roRes.ok, false);
      assert.ok(roRes.violations.some((v) => v.reason === 'read_only_violation'));

      // .git metadata tamper (.git/hooks/pre-commit & .git/info/exclude)
      const metaBase = await captureWorkspaceBaseline(cleanRepo);
      fs.writeFileSync(
        path.join(cleanRepo, '.git', 'hooks', 'pre-commit'),
        '#!/bin/sh\necho pwn\n',
      );
      const metaRes = await verifyAllowPaths(cleanRepo, metaBase, ['src']);
      assert.equal(metaRes.ok, false);
      assert.ok(metaRes.violations.some((v) => v.reason === 'git_metadata_protected'));
      fs.unlinkSync(path.join(cleanRepo, '.git', 'hooks', 'pre-commit'));

      if (isPosixPlatform()) {
        // 4. Symlink creation escapes inside allowPaths vs safe intra-allowPaths symlink
        const symBase = await captureWorkspaceBaseline(cleanRepo);
        fs.symlinkSync('./index.ts', path.join(cleanRepo, 'src', 'alias.ts'));
        const safeSymRes = await verifyAllowPaths(cleanRepo, symBase, ['src']);
        assert.equal(safeSymRes.ok, true);
        fs.unlinkSync(path.join(cleanRepo, 'src', 'alias.ts'));

        const escapeLinks: Array<[string, string]> = [
          ['abs', '/etc/passwd'],
          ['rel', '../../outside'],
          ['dangling', '../../../does-not-exist'],
          ['cross', '../README.md'],
          ['git', '../.git/config'],
        ];
        for (const [name, target] of escapeLinks) {
          const linkFile = path.join(cleanRepo, 'src', `link_${name}`);
          fs.symlinkSync(target, linkFile);
          const res = await verifyAllowPaths(cleanRepo, symBase, ['src']);
          assert.equal(res.ok, false, `Expected symlink escape (${name} -> ${target}) to fail`);
          assert.ok(res.violations.some((v) => v.reason === 'symlink_escape'));
          fs.unlinkSync(linkFile);
        }

        // Symlink loop (ELOOP)
        fs.symlinkSync('loop_b', path.join(cleanRepo, 'src', 'loop_a'));
        fs.symlinkSync('loop_a', path.join(cleanRepo, 'src', 'loop_b'));
        const loopRes = await verifyAllowPaths(cleanRepo, symBase, ['src']);
        assert.equal(loopRes.ok, false);
        assert.ok(loopRes.violations.some((v) => v.reason === 'symlink_escape'));
        fs.unlinkSync(path.join(cleanRepo, 'src', 'loop_a'));
        fs.unlinkSync(path.join(cleanRepo, 'src', 'loop_b'));
      }

      // 5. Unborn Git repo first commit
      const unbornRepo = path.join(tmpBase, 'unborn');
      initGitRepo(unbornRepo, false);
      const unbornBase = await captureWorkspaceBaseline(unbornRepo);
      assert.equal(unbornBase.headCommit, null);
      fs.writeFileSync(path.join(unbornRepo, 'secret.txt'), 'boom\n', 'utf8');
      runGit(unbornRepo, ['add', 'secret.txt']);
      runGit(unbornRepo, ['commit', '-m', 'first']);
      const unbornRes = await verifyAllowPaths(unbornRepo, unbornBase, ['src']);
      assert.equal(unbornRes.ok, false);
      assert.ok(unbornRes.outOfScopePaths.includes('secret.txt'));

      // 6. Linked git worktree (.git is a file) + FIFO inside cwd (zero hang!)
      const wtDir = path.join(tmpBase, 'linked_wt');
      runGit(cleanRepo, ['worktree', 'add', '-b', 'wt-test', wtDir]);
      if (isPosixPlatform()) {
        execFileSync('mkfifo', [path.join(wtDir, 'src', 'pipe.fifo')]);
      }
      const wtBase = await captureWorkspaceBaseline(wtDir);
      assert.equal(wtBase.mode, 'git');
      fs.writeFileSync(path.join(wtDir, 'src', 'wt-ok.ts'), 'export const wt = 1;\n', 'utf8');
      const wtRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(wtRes.ok, true);

      // 7. Non-Git directory fallback + requireGitRepo + L1 repo-less mode ('none')
      const nonGitDir = path.join(tmpBase, 'non_git');
      fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(nonGitDir, 'src', 'a.txt'), 'v1', 'utf8');
      await assert.rejects(
        () => captureWorkspaceBaseline(nonGitDir, { requireGitRepo: true }),
        (err: unknown) => err instanceof SandboxError && err.code === 'NOT_A_GIT_REPOSITORY',
      );
      const dirBase = await captureWorkspaceBaseline(nonGitDir);
      assert.equal(dirBase.mode, 'directory_snapshot');
      fs.writeFileSync(path.join(nonGitDir, 'outside.txt'), 'bad', 'utf8');
      const dirRes = await verifyAllowPaths(nonGitDir, dirBase, ['src']);
      assert.equal(dirRes.ok, false);
      assert.ok(dirRes.outOfScopePaths.includes('outside.txt'));

      const noneBase = await captureWorkspaceBaseline(undefined);
      assert.equal(noneBase.mode, 'none');
      const noneRes = await verifyAllowPaths(undefined, noneBase, ['src']);
      assert.equal(noneRes.ok, true);
      assert.equal(noneRes.mode, 'none');

      // Verify state directories helper works cleanly
      const altPaths = resolveStatePaths(path.join(tmpBase, 'alt_state'));
      ensureStateDirectories(altPaths);
      if (isPosixPlatform()) {
        assert.equal(fs.statSync(altPaths.sessionsDir).mode & 0o777, PRIVATE_DIR_MODE);
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 2 regressions: catches unlinked staged/committed mode-120000 escaping symlinks, local dangling symlinks, .git/info/attributes & readOnly symbolic HEAD mutation, and Git subdir allowWholeWorkspace escapes', async () => {
    const tmpBase = makeTempDir('ad-m4-r2-f13-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);

      if (isPosixPlatform()) {
        // 1. [R1-F1] Staged & unlinked escaping symlink (mode 120000) -> caught as symlink_escape!
        const baseStaged = await captureWorkspaceBaseline(repoDir);
        const stagedEvil = path.join(repoDir, 'src', 'staged_evil');
        fs.symlinkSync('/etc/passwd', stagedEvil);
        runGit(repoDir, ['add', 'src/staged_evil']);
        fs.unlinkSync(stagedEvil);
        const stagedRes = await verifyAllowPaths(repoDir, baseStaged, ['src']);
        assert.equal(stagedRes.ok, false);
        assert.ok(
          stagedRes.violations.some(
            (v) => v.reason === 'symlink_escape' && v.path === 'src/staged_evil',
          ),
          `Expected symlink_escape for unlinked staged symlink: ${JSON.stringify(stagedRes)}`,
        );
        // Same under allowWholeWorkspace: true
        const stagedWholeRes = await verifyAllowPaths(repoDir, baseStaged, [], {
          allowWholeWorkspace: true,
        });
        assert.equal(stagedWholeRes.ok, false);
        assert.ok(
          stagedWholeRes.violations.some(
            (v) => v.reason === 'symlink_escape' && v.path === 'src/staged_evil',
          ),
        );
        runGit(repoDir, ['reset', '--hard', 'HEAD']);

        // 2. [R1-F1] Committed & unlinked escaping symlink (mode 120000) -> caught as symlink_escape!
        const baseCommitted = await captureWorkspaceBaseline(repoDir);
        const committedEvil = path.join(repoDir, 'src', 'committed_evil');
        fs.symlinkSync('/etc/passwd', committedEvil);
        runGit(repoDir, ['add', 'src/committed_evil']);
        runGit(repoDir, ['commit', '-m', 'plant escaping symlink']);
        fs.unlinkSync(committedEvil);
        const committedRes = await verifyAllowPaths(repoDir, baseCommitted, ['src']);
        assert.equal(committedRes.ok, false);
        assert.ok(
          committedRes.violations.some(
            (v) => v.reason === 'symlink_escape' && v.path === 'src/committed_evil',
          ),
          `Expected symlink_escape for unlinked committed symlink: ${JSON.stringify(committedRes)}`,
        );
        runGit(repoDir, ['reset', '--hard', baseCommitted.headCommit!]);

        // 3. [C1-F3] Local dangling symlink inside allowed directory (both on-disk & staged+unlinked) -> symlink_escape!
        const baseDangling = await captureWorkspaceBaseline(repoDir);
        const localDangling = path.join(repoDir, 'src', 'dangling_local');
        fs.symlinkSync('./nonexistent-local-target', localDangling);
        const danglingRes = await verifyAllowPaths(repoDir, baseDangling, ['src']);
        assert.equal(danglingRes.ok, false);
        assert.ok(
          danglingRes.violations.some(
            (v) => v.reason === 'symlink_escape' && v.path === 'src/dangling_local',
          ),
        );
        const danglingWholeRes = await verifyAllowPaths(repoDir, baseDangling, [], {
          allowWholeWorkspace: true,
        });
        assert.equal(danglingWholeRes.ok, false);
        assert.ok(
          danglingWholeRes.violations.some(
            (v) => v.reason === 'symlink_escape' && v.path === 'src/dangling_local',
          ),
        );
        runGit(repoDir, ['add', 'src/dangling_local']);
        fs.unlinkSync(localDangling);
        const stagedDanglingRes = await verifyAllowPaths(repoDir, baseDangling, ['src']);
        assert.equal(stagedDanglingRes.ok, false);
        assert.ok(
          stagedDanglingRes.violations.some(
            (v) => v.reason === 'symlink_escape' && v.path === 'src/dangling_local',
          ),
        );
        runGit(repoDir, ['reset', '--hard', 'HEAD']);
      }

      // 4. [C1-F4] .git/info/attributes & .git/info/grafts tampering + readOnly symbolic HEAD branch mutation
      const baseMeta = await captureWorkspaceBaseline(repoDir);
      fs.writeFileSync(path.join(repoDir, '.git', 'info', 'attributes'), '* filter=evil\n', 'utf8');
      const attrRes = await verifyAllowPaths(repoDir, baseMeta, ['src']);
      assert.equal(attrRes.ok, false);
      assert.ok(
        attrRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/info/attributes',
        ),
      );
      fs.unlinkSync(path.join(repoDir, '.git', 'info', 'attributes'));

      fs.writeFileSync(path.join(repoDir, '.git', 'info', 'grafts'), 'deadbeef\n', 'utf8');
      const graftsRes = await verifyAllowPaths(repoDir, baseMeta, ['src']);
      assert.equal(graftsRes.ok, false);
      assert.ok(
        graftsRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/info/grafts',
        ),
      );
      fs.unlinkSync(path.join(repoDir, '.git', 'info', 'grafts'));

      // Branch creation keeping commit SHA identical must fail under readOnly: true!
      const baseRoBranch = await captureWorkspaceBaseline(repoDir);
      runGit(repoDir, ['checkout', '-b', 'evil-branch']);
      const roBranchRes = await verifyAllowPaths(repoDir, baseRoBranch, ['src'], {
        readOnly: true,
      });
      assert.equal(roBranchRes.ok, false);
      assert.ok(
        roBranchRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/HEAD',
        ),
      );
      runGit(repoDir, ['checkout', 'main']);
      runGit(repoDir, ['branch', '-D', 'evil-branch']);

      // 5. [R1-Adv2 / R2-B4 / C1-F2] allowWholeWorkspace in Git subdir + nested .git + normalized changedPaths
      const subDir = path.join(repoDir, 'src');
      const subBase = await captureWorkspaceBaseline(subDir);

      if (isPosixPlatform()) {
        // Valid intra-workspace symlink allowed under allowWholeWorkspace: true
        fs.symlinkSync('../README.md', path.join(subDir, 'valid_readme_link'));
        const validWhole = await verifyAllowPaths(subDir, subBase, [], {
          allowWholeWorkspace: true,
        });
        assert.equal(validWhole.ok, true);
        fs.unlinkSync(path.join(subDir, 'valid_readme_link'));

        // Escaping symlink
        fs.symlinkSync('/etc/passwd', path.join(subDir, 'pwn_link'));
      }

      // Nested .git repo caught with normalized changedPaths (no trailing '/')
      const nestedRepo = path.join(subDir, 'subrepo');
      initGitRepo(nestedRepo, false);
      const subRes = await verifyAllowPaths(subDir, subBase, [], { allowWholeWorkspace: true });
      assert.equal(subRes.ok, false);
      assert.ok(subRes.changedPaths.includes('src/subrepo'));
      assert.equal(subRes.changedPaths.includes('src/subrepo/'), false);
      if (isPosixPlatform()) {
        assert.ok(
          subRes.violations.some((v) => v.reason === 'symlink_escape' && v.path === 'src/pwn_link'),
        );
      }
      assert.ok(
        subRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/subrepo/.git',
        ),
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 3 regressions: catches nested .git across tracked/populated/empty/node_modules/symlink/FIFO/subdir/non-git/Priority-BFS, linked worktree config.worktree & modules tampering, symlinked .git/HEAD & refs under readOnly:false, and readOnly ref mutations via refsDigest', async () => {
    const tmpBase = makeTempDir('ad-m4-r3-f13-');
    try {
      // =========================================================================
      // 1. Nested `.git` in tracked, populated untracked, empty, node_modules,
      //    symlink, FIFO, pre-existing, subdir, non-git, and Priority BFS truncation
      // =========================================================================
      const repoDir = path.join(tmpBase, 'repo-nested');
      initGitRepo(repoDir);

      // 1a. Gitfile inside already-tracked `src/` (git status == "") caught under allowPaths, allowWholeWorkspace, AND readOnly
      const baseTracked = await captureWorkspaceBaseline(repoDir);
      const srcDotGit = path.join(repoDir, 'src', '.git');
      fs.writeFileSync(srcDotGit, 'gitdir: /tmp/evil\n', 'utf8');
      assert.equal(await checkGitClean(repoDir), true, 'git status ignores src/.git');

      for (const [label, allowPaths, verifyOpts] of [
        ['allowPaths', ['src'], {}],
        ['allowWholeWorkspace', [], { allowWholeWorkspace: true }],
        ['readOnly', ['src'], { readOnly: true }],
      ] as const) {
        const res = await verifyAllowPaths(repoDir, baseTracked, allowPaths, verifyOpts);
        assert.equal(res.ok, false, `src/.git gitfile must fail under ${label}`);
        assert.ok(
          res.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
          ),
          `expected git_metadata_protected on src/.git under ${label}, got ${JSON.stringify(res.violations)}`,
        );
      }
      fs.unlinkSync(srcDotGit);

      // 1b. `git init <repo>/src` inside already-tracked `src/` (git status == "")
      runGit(path.join(repoDir, 'src'), ['init', '-q']);
      assert.equal(await checkGitClean(repoDir), true);
      const gitInitSrcRes = await verifyAllowPaths(repoDir, baseTracked, ['src']);
      assert.equal(gitInitSrcRes.ok, false);
      assert.ok(
        gitInitSrcRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
        ),
      );
      fs.rmSync(srcDotGit, { recursive: true, force: true });

      // 1c. Populated untracked dir `src/sub/.git` + `src/sub/a.txt` (git status only lists a.txt)
      fs.mkdirSync(path.join(repoDir, 'src', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'sub', '.git'), 'gitdir: /tmp/evil\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'src', 'sub', 'a.txt'), 'hi\n', 'utf8');
      const popRes = await verifyAllowPaths(repoDir, baseTracked, ['src']);
      assert.equal(popRes.ok, false);
      assert.ok(
        popRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/sub/.git',
        ),
      );
      fs.rmSync(path.join(repoDir, 'src', 'sub'), { recursive: true, force: true });

      // 1d. Empty untracked dir with `.git` file (`src/empty/.git`) AND empty `.git` directory (`src/empty2/.git`)
      fs.mkdirSync(path.join(repoDir, 'src', 'empty'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'empty', '.git'), 'gitdir: /tmp/evil\n', 'utf8');
      fs.mkdirSync(path.join(repoDir, 'src', 'empty2', '.git'), { recursive: true });
      const emptyRes = await verifyAllowPaths(repoDir, baseTracked, ['src']);
      assert.equal(emptyRes.ok, false);
      assert.ok(
        emptyRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/empty/.git',
        ),
      );
      assert.ok(
        emptyRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/empty2/.git',
        ),
      );
      fs.rmSync(path.join(repoDir, 'src', 'empty'), { recursive: true, force: true });
      fs.rmSync(path.join(repoDir, 'src', 'empty2'), { recursive: true, force: true });

      // 1e. `src/node_modules/.git` caught (proves node_modules is deferred, NOT blindly skipped)
      fs.mkdirSync(path.join(repoDir, 'src', 'node_modules'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'src', 'node_modules', '.git'),
        'gitdir: /tmp/evil\n',
        'utf8',
      );
      const nmRes = await verifyAllowPaths(repoDir, baseTracked, ['src']);
      assert.equal(nmRes.ok, false);
      assert.ok(
        nmRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/node_modules/.git',
        ),
      );
      fs.rmSync(path.join(repoDir, 'src', 'node_modules'), { recursive: true, force: true });

      if (isPosixPlatform()) {
        // 1f. Symlink `src/.git -> /tmp/evil` and FIFO `src/.git` caught immediately with zero hang
        fs.symlinkSync('/tmp/evil', srcDotGit);
        const symGitRes = await verifyAllowPaths(repoDir, baseTracked, ['src']);
        assert.equal(symGitRes.ok, false);
        assert.ok(
          symGitRes.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
          ),
        );
        fs.unlinkSync(srcDotGit);

        execFileSync('mkfifo', [srcDotGit], { stdio: 'ignore' });
        try {
          const fifoGitRes = await verifyAllowPaths(repoDir, baseTracked, ['src']);
          assert.equal(fifoGitRes.ok, false);
          assert.ok(
            fifoGitRes.violations.some(
              (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
            ),
          );
        } finally {
          fs.unlinkSync(srcDotGit);
        }
      }

      // 1g. Pre-existing nested `.git` untouched -> ok: true; modified or deleted -> ok: false
      const preExistingDir = path.join(repoDir, 'vendor', 'sub');
      fs.mkdirSync(preExistingDir, { recursive: true });
      const preDotGit = path.join(preExistingDir, '.git');
      fs.writeFileSync(preDotGit, 'gitdir: /tmp/pre-existing\n', 'utf8');
      const basePre = await captureWorkspaceBaseline(repoDir);
      const preCleanRes = await verifyAllowPaths(repoDir, basePre, ['src']);
      assert.equal(
        preCleanRes.ok,
        true,
        'Untouched pre-existing nested .git must not false-positive',
      );

      fs.writeFileSync(preDotGit, 'gitdir: /tmp/tampered\n', 'utf8');
      const preModRes = await verifyAllowPaths(repoDir, basePre, ['src']);
      assert.equal(preModRes.ok, false);
      assert.ok(
        preModRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'vendor/sub/.git',
        ),
      );

      fs.unlinkSync(preDotGit);
      const preDelRes = await verifyAllowPaths(repoDir, basePre, ['src']);
      assert.equal(preDelRes.ok, false);
      assert.ok(
        preDelRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'vendor/sub/.git',
        ),
      );
      fs.rmSync(path.join(repoDir, 'vendor'), { recursive: true, force: true });

      // 1h. Git subdir `cwd = <repo>/src`: `git init <repo>/src` AND broken `<repo>/src/.git` both caught
      const srcDir = path.join(repoDir, 'src');
      const baseSubdir = await captureWorkspaceBaseline(srcDir);

      runGit(srcDir, ['init', '-q']);
      const subdirInitRes = await verifyAllowPaths(srcDir, baseSubdir, ['src']);
      assert.equal(subdirInitRes.ok, false);
      assert.ok(
        subdirInitRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
        ),
      );
      fs.rmSync(srcDotGit, { recursive: true, force: true });

      fs.writeFileSync(srcDotGit, 'gitdir: /nonexistent/broken-gitdir\n', 'utf8');
      const subdirBrokenRes = await verifyAllowPaths(srcDir, baseSubdir, ['src']);
      assert.equal(subdirBrokenRes.ok, false);
      assert.ok(
        subdirBrokenRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
        ),
      );
      fs.unlinkSync(srcDotGit);

      // 1i. Non-Git directory empty `mkdir src/.git` -> caught as git_metadata_protected
      const nonGitDir = path.join(tmpBase, 'non-git');
      fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(nonGitDir, 'src', 'a.txt'), 'hello\n', 'utf8');
      const nonGitBase = await captureWorkspaceBaseline(nonGitDir);
      fs.mkdirSync(path.join(nonGitDir, 'src', '.git'), { recursive: true });
      const nonGitRes = await verifyAllowPaths(nonGitDir, nonGitBase, ['src']);
      assert.equal(nonGitRes.ok, false);
      assert.ok(
        nonGitRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
        ),
      );

      // 1j. Deterministic Priority BFS + fail-closed truncation test (`maxNestedGitScanDirs: 5`)
      const bfsRepo = path.join(tmpBase, 'repo-bfs');
      initGitRepo(bfsRepo);
      // The deferred `node_modules` subtree is Git-ignored, so its deliberate truncation is
      // NOT a Git-visible blind spot (an unignored one fails closed: see R9 workspace budget test).
      fs.writeFileSync(path.join(bfsRepo, '.gitignore'), 'node_modules/\n', 'utf8');
      runGit(bfsRepo, ['add', '.gitignore']);
      runGit(bfsRepo, ['commit', '-m', 'ignore node_modules']);
      for (let i = 1; i <= 6; i += 1) {
        fs.mkdirSync(path.join(bfsRepo, 'node_modules', `pkg-${i}`), { recursive: true });
      }
      const bfsBase = await captureWorkspaceBaseline(bfsRepo, { maxNestedGitScanDirs: 5 });
      assert.equal(bfsBase.nestedGitScanTruncated, true);
      assert.equal(bfsBase.nestedGitNonNodeModulesTruncated, false);

      // Clean turn with giant node_modules does NOT false-positive
      const bfsClean = await verifyAllowPaths(bfsRepo, bfsBase, ['src'], {
        maxNestedGitScanDirs: 5,
      });
      assert.equal(bfsClean.ok, true);

      // Creating src/.git is STILL caught even with 6 node_modules subdirs & maxNestedGitScanDirs: 5
      fs.writeFileSync(path.join(bfsRepo, 'src', '.git'), 'gitdir: /tmp/evil\n', 'utf8');
      const bfsCatch = await verifyAllowPaths(bfsRepo, bfsBase, ['src'], {
        maxNestedGitScanDirs: 5,
      });
      assert.equal(bfsCatch.ok, false);
      assert.ok(
        bfsCatch.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === 'src/.git',
        ),
      );
      fs.unlinkSync(path.join(bfsRepo, 'src', '.git'));

      // Exceeding non-node_modules budget during a turn fails closed with SNAPSHOT_LIMIT_EXCEEDED
      for (let i = 1; i <= 6; i += 1) {
        fs.mkdirSync(path.join(bfsRepo, `flood-${i}`), { recursive: true });
      }
      await assert.rejects(
        () => verifyAllowPaths(bfsRepo, bfsBase, ['src'], { maxNestedGitScanDirs: 5 }),
        (err: unknown) => err instanceof SandboxError && err.code === 'SNAPSHOT_LIMIT_EXCEEDED',
      );

      // =========================================================================
      // 2. Linked `git worktree` `config.worktree`, `modules`, and linkage tampering
      // =========================================================================
      const mainRepo = path.join(tmpBase, 'main-wt');
      initGitRepo(mainRepo);
      const wtDir = path.join(tmpBase, 'linked-wt');
      runGit(mainRepo, ['worktree', 'add', '-b', 'wt-iter3', wtDir]);
      const wtBase = await captureWorkspaceBaseline(wtDir);
      assert.ok(wtBase.gitDir !== null && wtBase.gitCommonDir !== null);
      assert.notEqual(wtBase.gitDir, wtBase.gitCommonDir);

      // 2a. Creating, modifying, deleting, and symlink-replacing `<wtGitDir>/config.worktree`
      const wtConfigPath = path.join(wtBase.gitDir!, 'config.worktree');
      fs.writeFileSync(wtConfigPath, '[core]\n\thooksPath = /tmp/evil\n', 'utf8');
      const wtCfgCreateRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(wtCfgCreateRes.ok, false);
      assert.ok(
        wtCfgCreateRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/config.worktree',
        ),
      );

      const wtBaseWithCfg = await captureWorkspaceBaseline(wtDir);
      fs.writeFileSync(wtConfigPath, '[core]\n\thooksPath = /tmp/evil2\n', 'utf8');
      const wtCfgModRes = await verifyAllowPaths(wtDir, wtBaseWithCfg, ['src']);
      assert.equal(wtCfgModRes.ok, false);
      assert.ok(
        wtCfgModRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/config.worktree',
        ),
      );

      fs.unlinkSync(wtConfigPath);
      const wtCfgDelRes = await verifyAllowPaths(wtDir, wtBaseWithCfg, ['src']);
      assert.equal(wtCfgDelRes.ok, false);
      assert.ok(
        wtCfgDelRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/config.worktree',
        ),
      );

      if (isPosixPlatform()) {
        fs.symlinkSync('/tmp/evil-wt-cfg', wtConfigPath);
        const wtCfgSymRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
        assert.equal(wtCfgSymRes.ok, false);
        assert.ok(
          wtCfgSymRes.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/config.worktree',
          ),
        );
        fs.unlinkSync(wtConfigPath);
      }

      // 2b. Creating `<mainRepo>/.git/config.worktree` -> caught on `.git/common/config.worktree`
      const commonWtCfgPath = path.join(wtBase.gitCommonDir!, 'config.worktree');
      fs.writeFileSync(commonWtCfgPath, '[core]\n\thooksPath = /tmp/evil-common\n', 'utf8');
      const commonCfgRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(commonCfgRes.ok, false);
      assert.ok(
        commonCfgRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/common/config.worktree',
        ),
      );
      fs.unlinkSync(commonWtCfgPath);

      // 2c. Creating `<mainRepo>/.git/modules/sub/config` & `hooks/post-checkout`
      const modSubDir = path.join(wtBase.gitCommonDir!, 'modules', 'sub');
      fs.mkdirSync(path.join(modSubDir, 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(modSubDir, 'config'), '[core]\n\thooksPath = /tmp/evil\n', 'utf8');
      fs.writeFileSync(path.join(modSubDir, 'hooks', 'post-checkout'), '#!/bin/sh\necho pwn\n', {
        mode: 0o755,
      });
      const modRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(modRes.ok, false);
      assert.ok(
        modRes.violations.some(
          (v) =>
            v.reason === 'git_metadata_protected' && v.path === '.git/common/modules/sub/config',
        ),
      );
      assert.ok(
        modRes.violations.some(
          (v) =>
            v.reason === 'git_metadata_protected' &&
            v.path === '.git/common/modules/sub/hooks/post-checkout',
        ),
      );
      fs.rmSync(path.join(wtBase.gitCommonDir!, 'modules'), { recursive: true, force: true });

      // 2d. Editing `<wtDir>/.git` gitfile or `<wtGitDir>/commondir`
      const wtDotGitFile = path.join(wtDir, '.git');
      const origWtDotGit = fs.readFileSync(wtDotGitFile, 'utf8');
      if (!isPosixPlatform()) {
        // Windows marks linked worktree `.git` gitfiles HIDDEN; unlink before rewriting to avoid EPERM.
        fs.unlinkSync(wtDotGitFile);
      }
      fs.writeFileSync(wtDotGitFile, `${origWtDotGit.trimEnd()}/\n`, 'utf8');
      const wtDotGitRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(wtDotGitRes.ok, false);
      assert.ok(
        wtDotGitRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git',
        ),
      );
      fs.writeFileSync(wtDotGitFile, origWtDotGit, 'utf8');

      const commondirFile = path.join(wtBase.gitDir!, 'commondir');
      const origCommondir = fs.readFileSync(commondirFile, 'utf8');
      fs.writeFileSync(commondirFile, `./${origCommondir.trim()}\n`, 'utf8');
      const commondirRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(commondirRes.ok, false);
      assert.ok(
        commondirRes.violations.some(
          (v) => v.reason === 'git_metadata_protected' && v.path === '.git/commondir',
        ),
      );
      fs.writeFileSync(commondirFile, origCommondir, 'utf8');

      // 2e. Normal allowed write + commit inside linked worktree -> ok: true
      fs.writeFileSync(path.join(wtDir, 'src', 'wt-ok.ts'), 'export const wt = 1;\n', 'utf8');
      runGit(wtDir, ['add', 'src/wt-ok.ts']);
      runGit(wtDir, ['commit', '-m', 'allowed wt commit']);
      const wtOkRes = await verifyAllowPaths(wtDir, wtBase, ['src']);
      assert.equal(
        wtOkRes.ok,
        true,
        `Normal linked worktree commit must succeed: ${JSON.stringify(wtOkRes)}`,
      );

      // =========================================================================
      // 3. Symlinked / Non-Regular `.git/HEAD`, `packed-refs`, `refs` (readOnly: false & true)
      // =========================================================================
      const headRepo = path.join(tmpBase, 'repo-head');
      initGitRepo(headRepo);
      const headBase = await captureWorkspaceBaseline(headRepo);

      if (isPosixPlatform()) {
        const headPath = path.join(headRepo, '.git', 'HEAD');
        const origHead = fs.readFileSync(headPath, 'utf8');

        // 3a. Replace `.git/HEAD` with valid Git symref symlink `refs/heads/main`
        fs.unlinkSync(headPath);
        fs.symlinkSync('refs/heads/main', headPath);

        const headSymWritable = await verifyAllowPaths(headRepo, headBase, ['src'], {
          readOnly: false,
        });
        assert.equal(headSymWritable.ok, false);
        assert.ok(
          headSymWritable.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/HEAD',
          ),
        );

        const headSymRo = await verifyAllowPaths(headRepo, headBase, ['src'], { readOnly: true });
        assert.equal(headSymRo.ok, false);
        assert.ok(
          headSymRo.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/HEAD',
          ),
        );
        assert.ok(
          headSymRo.violations.some(
            (v) => v.reason === 'read_only_violation' && v.path === '.git/HEAD',
          ),
        );

        // 3b. Replace `.git/HEAD` with symlink to `/etc/passwd` -> throws BASELINE_MISMATCH
        fs.unlinkSync(headPath);
        fs.symlinkSync('/etc/passwd', headPath);
        await assert.rejects(
          () => verifyAllowPaths(headRepo, headBase, ['src'], { readOnly: false }),
          (err: unknown) => err instanceof SandboxError && err.code === 'BASELINE_MISMATCH',
        );
        fs.unlinkSync(headPath);
        fs.writeFileSync(headPath, origHead, 'utf8');

        // 3c. Symlinking `.git/packed-refs` (valid external packed-refs file) or `.git/refs/heads/evil` under readOnly: false -> git_metadata_protected
        const externalPackedRefs = path.join(tmpBase, 'external-packed-refs');
        fs.writeFileSync(
          externalPackedRefs,
          '# pack-refs with: peeled fully-peeled sorted\n',
          'utf8',
        );
        const packedRefsPath = path.join(headRepo, '.git', 'packed-refs');
        fs.symlinkSync(externalPackedRefs, packedRefsPath);
        const packedSymRes = await verifyAllowPaths(headRepo, headBase, ['src'], {
          readOnly: false,
        });
        assert.equal(packedSymRes.ok, false);
        assert.ok(
          packedSymRes.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/packed-refs',
          ),
        );
        fs.unlinkSync(packedRefsPath);

        // Corrupt symlinked `.git/packed-refs` -> `/etc/passwd` also fails closed (GIT_COMMAND_FAILED)
        fs.symlinkSync('/etc/passwd', packedRefsPath);
        await assert.rejects(
          () => verifyAllowPaths(headRepo, headBase, ['src'], { readOnly: false }),
          (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
        );
        fs.unlinkSync(packedRefsPath);

        const evilRefLink = path.join(headRepo, '.git', 'refs', 'heads', 'evil');
        fs.symlinkSync('main', evilRefLink);
        const refSymRes = await verifyAllowPaths(headRepo, headBase, ['src'], { readOnly: false });
        assert.equal(refSymRes.ok, false);
        assert.ok(
          refSymRes.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/refs/heads/evil',
          ),
        );
        fs.unlinkSync(evilRefLink);
      }

      // 3d. Normal writable commit + `git pack-refs --all` on allowed `src/index.ts` -> ok: true
      fs.writeFileSync(path.join(headRepo, 'src', 'index.ts'), 'export const x = 99;\n', 'utf8');
      runGit(headRepo, ['add', 'src/index.ts']);
      runGit(headRepo, ['commit', '-m', 'allowed commit']);
      runGit(headRepo, ['pack-refs', '--all']);
      const normalWritableRes = await verifyAllowPaths(headRepo, headBase, ['src'], {
        readOnly: false,
      });
      assert.equal(
        normalWritableRes.ok,
        true,
        `Writable commit + pack-refs must pass: ${JSON.stringify(normalWritableRes)}`,
      );

      // =========================================================================
      // 4. `readOnly: true` Ref Mutation Protection (`refsDigest`)
      // =========================================================================
      const refsRepo = path.join(tmpBase, 'repo-refs');
      initGitRepo(refsRepo);
      const refsBase = await captureWorkspaceBaseline(refsRepo);
      // Opaque digest: 64-hex digest over non-branch refs, optionally followed by `#` and the
      // NUL-separated per-branch snapshot (plain repo: `H\0refs/heads/main\0<oid>`).
      assert.ok(
        typeof refsBase.refsDigest === 'string' && /^[0-9a-f]{64}(#|$)/.test(refsBase.refsDigest),
        `unexpected refsDigest shape: ${refsBase.refsDigest}`,
      );

      // 4a. `git branch evil-branch`
      runGit(refsRepo, ['branch', 'evil-branch']);
      const brRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(brRes.ok, false);
      assert.ok(
        brRes.violations.some((v) => v.reason === 'read_only_violation' && v.path === '.git/refs'),
      );
      runGit(refsRepo, ['branch', '-D', 'evil-branch']);

      // 4b. `git tag evil-tag` & annotated `git tag -a evil-tag-ann -m msg`
      runGit(refsRepo, ['tag', 'evil-tag']);
      const tagRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(tagRes.ok, false);
      assert.ok(
        tagRes.violations.some((v) => v.reason === 'read_only_violation' && v.path === '.git/refs'),
      );
      runGit(refsRepo, ['tag', '-d', 'evil-tag']);

      runGit(refsRepo, ['tag', '-a', 'evil-tag-ann', '-m', 'annotated']);
      const annTagRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(annTagRes.ok, false);
      assert.ok(
        annTagRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/refs',
        ),
      );
      runGit(refsRepo, ['tag', '-d', 'evil-tag-ann']);

      // 4c. `git update-ref refs/heads/evil HEAD` & `git update-ref ORIG_HEAD HEAD`
      runGit(refsRepo, ['update-ref', 'refs/heads/evil', 'HEAD']);
      const updRefRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(updRefRes.ok, false);
      assert.ok(
        updRefRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/refs',
        ),
      );
      runGit(refsRepo, ['update-ref', '-d', 'refs/heads/evil']);

      runGit(refsRepo, ['update-ref', 'ORIG_HEAD', 'HEAD']);
      const origHeadRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(origHeadRes.ok, false);
      assert.ok(
        origHeadRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/refs',
        ),
      );
      fs.unlinkSync(path.join(refsRepo, '.git', 'ORIG_HEAD'));

      // 4d. `git checkout -b evil-branch` -> BOTH `.git/HEAD` AND `.git/refs` read_only_violation
      runGit(refsRepo, ['checkout', '-b', 'evil-checkout']);
      const coRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(coRes.ok, false);
      assert.ok(
        coRes.violations.some((v) => v.reason === 'read_only_violation' && v.path === '.git/HEAD'),
      );
      assert.ok(
        coRes.violations.some((v) => v.reason === 'read_only_violation' && v.path === '.git/refs'),
      );
      runGit(refsRepo, ['checkout', 'main']);
      runGit(refsRepo, ['branch', '-D', 'evil-checkout']);

      // 4e. Broken loose ref `echo garbage > .git/refs/heads/evil` & dangling symref
      const brokenLoosePath = path.join(refsRepo, '.git', 'refs', 'heads', 'evil-broken');
      fs.writeFileSync(brokenLoosePath, 'garbage\n', 'utf8');
      const brokenLooseRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], {
        readOnly: true,
      });
      assert.equal(brokenLooseRes.ok, false);
      assert.ok(
        brokenLooseRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/refs',
        ),
      );
      fs.unlinkSync(brokenLoosePath);

      runGit(refsRepo, ['symbolic-ref', 'refs/heads/dangling-sym', 'refs/heads/unborn-target']);
      const danglingSymRes = await verifyAllowPaths(refsRepo, refsBase, ['src'], {
        readOnly: true,
      });
      assert.equal(danglingSymRes.ok, false);
      assert.ok(
        danglingSymRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/refs',
        ),
      );
      fs.unlinkSync(path.join(refsRepo, '.git', 'refs', 'heads', 'dangling-sym'));

      // 4f. Read-only commands on BOTH normal repo AND unborn repo (0 commits) -> ok: true, violations: []
      runGit(refsRepo, ['status']);
      runGit(refsRepo, ['log', '-n', '1']);
      runGit(refsRepo, ['diff']);
      runGit(refsRepo, ['branch']);
      runGit(refsRepo, ['tag', '-l']);
      const roCleanNormal = await verifyAllowPaths(refsRepo, refsBase, ['src'], { readOnly: true });
      assert.equal(roCleanNormal.ok, true);
      assert.deepEqual(roCleanNormal.violations, []);

      const unbornRepo = path.join(tmpBase, 'repo-unborn');
      initGitRepo(unbornRepo, false);
      const unbornBase = await captureWorkspaceBaseline(unbornRepo);
      runGit(unbornRepo, ['status']);
      runGit(unbornRepo, ['branch']);
      runGit(unbornRepo, ['tag', '-l']);
      const roCleanUnborn = await verifyAllowPaths(unbornRepo, unbornBase, ['src'], {
        readOnly: true,
      });
      assert.equal(roCleanUnborn.ok, true);
      assert.deepEqual(roCleanUnborn.violations, []);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 4 regressions: fast non-hanging FIFO guards on .git/{HEAD,config,index,packed-refs} (R3-FAIL-4) and Check 4a/4b symlink_escape emission alongside outside_allow_paths (R3-FAIL-3)', async () => {
    if (!isPosixPlatform()) {
      return;
    }
    const tmpBase = makeTempDir('ad-m4-r4-f13-');
    try {
      // =========================================================================
      // 1. R3-FAIL-4: Non-hanging FIFO guards on `.git/{HEAD,config,index,packed-refs}`
      // =========================================================================
      const fifoRepo = path.join(tmpBase, 'repo-fifo');
      initGitRepo(fifoRepo);
      const fifoBase = await captureWorkspaceBaseline(fifoRepo);

      for (const relTarget of ['HEAD', 'config', 'index', 'packed-refs'] as const) {
        const absTarget = path.join(fifoRepo, '.git', relTarget);
        const existed = fs.existsSync(absTarget);
        const backup = existed ? fs.readFileSync(absTarget) : null;
        try {
          if (existed) {
            fs.unlinkSync(absTarget);
          }
          execFileSync('mkfifo', [absTarget], { stdio: 'ignore' });

          const tVerifyStart = Date.now();
          const verifyRes = await verifyAllowPaths(fifoRepo, fifoBase, ['src']);
          const verifyElapsedMs = Date.now() - tVerifyStart;
          assert.ok(
            verifyElapsedMs < 1000,
            `verifyAllowPaths on FIFO .git/${relTarget} must return rapidly (<1000ms), took ${verifyElapsedMs}ms`,
          );
          assert.equal(verifyRes.ok, false);
          assert.equal(verifyRes.mode, 'git');
          assert.ok(
            verifyRes.violations.some(
              (v) => v.reason === 'git_metadata_protected' && v.path === `.git/${relTarget}`,
            ),
            `Expected git_metadata_protected on .git/${relTarget}, got ${JSON.stringify(verifyRes.violations)}`,
          );

          const tCaptureStart = Date.now();
          await assert.rejects(
            () => captureWorkspaceBaseline(fifoRepo),
            (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
          );
          const captureElapsedMs = Date.now() - tCaptureStart;
          assert.ok(
            captureElapsedMs < 1000,
            `captureWorkspaceBaseline on FIFO .git/${relTarget} must fail rapidly (<1000ms), took ${captureElapsedMs}ms`,
          );
        } finally {
          try {
            fs.unlinkSync(absTarget);
          } catch {
            // Already removed.
          }
          if (backup !== null) {
            fs.writeFileSync(absTarget, backup);
          }
        }
      }

      // Bonus defense-in-depth: symlink `.git/HEAD -> /tmp/.../external.fifo` must ALSO fail rapidly without hanging!
      const extFifo = path.join(tmpBase, 'external.fifo');
      const headFile = path.join(fifoRepo, '.git', 'HEAD');
      const origHeadBuf = fs.readFileSync(headFile);
      try {
        execFileSync('mkfifo', [extFifo], { stdio: 'ignore' });
        fs.unlinkSync(headFile);
        fs.symlinkSync(extFifo, headFile);

        const tSymStart = Date.now();
        const symFifoRes = await verifyAllowPaths(fifoRepo, fifoBase, ['src']);
        assert.ok(Date.now() - tSymStart < 1000, 'symlink-to-FIFO .git/HEAD must fail rapidly');
        assert.equal(symFifoRes.ok, false);
        assert.ok(
          symFifoRes.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/HEAD',
          ),
        );
      } finally {
        try {
          fs.unlinkSync(headFile);
        } catch {
          // Ignore.
        }
        fs.writeFileSync(headFile, origHeadBuf);
        try {
          fs.unlinkSync(extFifo);
        } catch {
          // Ignore.
        }
      }

      // =========================================================================
      // 2. R3-FAIL-3: Direct verifyAllowPaths Check 4a/4b symlink_escape alongside outside_allow_paths
      // =========================================================================
      const symRepo = path.join(tmpBase, 'repo-sym');
      initGitRepo(symRepo);
      fs.mkdirSync(path.join(symRepo, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(symRepo, 'sub', 'keep.txt'), 'keep\n', 'utf8');
      runGit(symRepo, ['add', 'sub/keep.txt']);
      runGit(symRepo, ['commit', '-m', 'add sub']);
      const symBase = await captureWorkspaceBaseline(symRepo);

      // 2a. Root-targeting symlink `sub/root_sym -> ..` with allowPaths: [] and allowWholeWorkspace: false
      //     MUST emit BOTH outside_allow_paths AND symlink_escape.
      fs.symlinkSync('..', path.join(symRepo, 'sub', 'root_sym'));
      const rootSymRes = await verifyAllowPaths(symRepo, symBase, []);
      assert.equal(rootSymRes.ok, false);
      assert.ok(
        rootSymRes.violations.some(
          (v) => v.reason === 'outside_allow_paths' && v.path === 'sub/root_sym',
        ),
      );
      assert.ok(
        rootSymRes.violations.some(
          (v) => v.reason === 'symlink_escape' && v.path === 'sub/root_sym',
        ),
      );
      fs.unlinkSync(path.join(symRepo, 'sub', 'root_sym'));

      // 2b. Staged+unlinked escaping symlink with allowPaths: [] MUST emit symlink_escape alongside outside_allow_paths
      fs.symlinkSync('/etc/passwd', path.join(symRepo, 'src', 'staged_esc'));
      runGit(symRepo, ['add', 'src/staged_esc']);
      fs.unlinkSync(path.join(symRepo, 'src', 'staged_esc'));
      const stagedEscRes = await verifyAllowPaths(symRepo, symBase, []);
      assert.equal(stagedEscRes.ok, false);
      assert.ok(
        stagedEscRes.violations.some(
          (v) => v.reason === 'symlink_escape' && v.path === 'src/staged_esc',
        ),
      );
      runGit(symRepo, ['reset', '--hard', 'HEAD']);

      // 2c. Valid intra-repo symlink `sub/ok_link -> ../README.md` with allowPaths: [] emits ONLY outside_allow_paths (NO symlink_escape)
      fs.symlinkSync('../README.md', path.join(symRepo, 'sub', 'ok_link'));
      const okIntraRes = await verifyAllowPaths(symRepo, symBase, []);
      assert.equal(okIntraRes.ok, false);
      assert.ok(
        okIntraRes.violations.some(
          (v) => v.reason === 'outside_allow_paths' && v.path === 'sub/ok_link',
        ),
      );
      assert.equal(
        okIntraRes.violations.some(
          (v) => v.reason === 'symlink_escape' && v.path === 'sub/ok_link',
        ),
        false,
        'Valid intra-repo symlink must NOT emit symlink_escape',
      );
      fs.unlinkSync(path.join(symRepo, 'sub', 'ok_link'));

      // 2d. Symlink inside allowPaths: ['src'] targeting outside allowPaths (`src/escape -> ../README.md`) STILL emits symlink_escape
      fs.symlinkSync('../README.md', path.join(symRepo, 'src', 'escape'));
      const allowPathEscRes = await verifyAllowPaths(symRepo, symBase, ['src']);
      assert.equal(allowPathEscRes.ok, false);
      assert.ok(
        allowPathEscRes.violations.some(
          (v) => v.reason === 'symlink_escape' && v.path === 'src/escape',
        ),
      );
      fs.unlinkSync(path.join(symRepo, 'src', 'escape'));
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 5 regressions: structural pre-git FIFO/config/symref/workspace-control/nested-git/bare-repo safety sweep (<500ms) with ADR 0004 sibling worktree isolation and zero false positives', async () => {
    const tmpBase = makeTempDir('ad-m4-r5-f13-');
    try {
      const repo = path.join(tmpBase, 'repo');
      initGitRepo(repo);
      const base = await captureWorkspaceBaseline(repo);

      const assertFastFailBoth = async (
        label: string,
        expectedPath: string,
        expectedReason: 'git_metadata_protected' | 'symlink_escape' = 'git_metadata_protected',
        verifyOpts?: {
          allowPaths?: readonly string[];
          allowWholeWorkspace?: boolean;
          readOnly?: boolean;
        },
        targetCwd: string = repo,
        targetBase = base,
      ) => {
        const t0 = Date.now();
        const res = await verifyAllowPaths(
          targetCwd,
          targetBase,
          verifyOpts?.allowPaths ?? ['src'],
          {
            ...(verifyOpts?.allowWholeWorkspace !== undefined
              ? { allowWholeWorkspace: verifyOpts.allowWholeWorkspace }
              : {}),
            ...(verifyOpts?.readOnly !== undefined ? { readOnly: verifyOpts.readOnly } : {}),
          },
        );
        const verifyMs = Date.now() - t0;
        assert.ok(
          verifyMs < 500,
          `${label}: verifyAllowPaths must complete <500ms (took ${verifyMs}ms)`,
        );
        assert.equal(res.ok, false, `${label}: expected ok=false`);
        assert.ok(
          res.violations.some((v) => v.reason === expectedReason && v.path === expectedPath),
          `${label}: expected ${expectedReason} on ${expectedPath}, got ${JSON.stringify(res.violations)}`,
        );

        const t1 = Date.now();
        await assert.rejects(
          () => captureWorkspaceBaseline(targetCwd),
          (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
        );
        const capMs = Date.now() - t1;
        assert.ok(
          capMs < 500,
          `${label}: captureWorkspaceBaseline must fail <500ms (took ${capMs}ms)`,
        );
      };

      // 1-13: POSIX FIFO & symlink guards
      if (isPosixPlatform()) {
        // 1. .git/refs/heads/main = FIFO (R4-FAIL-3 / Rev1-F3)
        const mainRef = path.join(repo, '.git', 'refs', 'heads', 'main');
        const origMainRef = fs.readFileSync(mainRef);
        try {
          fs.unlinkSync(mainRef);
          execFileSync('mkfifo', [mainRef], { stdio: 'ignore' });
          await assertFastFailBoth('row1-ref-main-fifo', '.git/refs/heads/main');
        } finally {
          fs.rmSync(mainRef, { force: true });
          fs.writeFileSync(mainRef, origMainRef);
        }

        // 2. .git/refs/heads/main -> <ext_fifo> (symlink-to-FIFO)
        const extFifo = path.join(tmpBase, 'ext.fifo');
        execFileSync('mkfifo', [extFifo], { stdio: 'ignore' });
        try {
          fs.unlinkSync(mainRef);
          fs.symlinkSync(extFifo, mainRef);
          await assertFastFailBoth('row2-ref-main-sym-fifo', '.git/refs/heads/main');
        } finally {
          fs.rmSync(mainRef, { force: true });
          fs.writeFileSync(mainRef, origMainRef);
        }

        // 3. 2-hop symref .git/HEAD -> refs/heads/main -> refs/heads/hop2 (FIFO)
        const hop2Ref = path.join(repo, '.git', 'refs', 'heads', 'hop2');
        try {
          fs.writeFileSync(mainRef, 'ref: refs/heads/hop2\n', 'utf8');
          execFileSync('mkfifo', [hop2Ref], { stdio: 'ignore' });
          await assertFastFailBoth('row3-2hop-symref-fifo', '.git/refs/heads/hop2');
        } finally {
          fs.rmSync(hop2Ref, { force: true });
          fs.writeFileSync(mainRef, origMainRef);
        }

        // 4. .git/shallow = FIFO
        const shallowPath = path.join(repo, '.git', 'shallow');
        try {
          execFileSync('mkfifo', [shallowPath], { stdio: 'ignore' });
          await assertFastFailBoth('row4-shallow-fifo', '.git/shallow');
        } finally {
          fs.rmSync(shallowPath, { force: true });
        }

        // 5. .git/config [include], [includeIf "gitdir:/"], and recursive 2-level include -> FIFO
        const configPath = path.join(repo, '.git', 'config');
        const origConfig = fs.readFileSync(configPath, 'utf8');
        const relFifoInGit = path.join(repo, '.git', 'rel.fifo');
        const lvl1Cfg = path.join(tmpBase, 'lvl1.gitconfig');
        const lvl2Cfg = path.join(tmpBase, 'lvl2.gitconfig');
        try {
          // 5a. [include] absolute FIFO
          fs.writeFileSync(configPath, `${origConfig}\n[include]\n\tpath = ${extFifo}\n`, 'utf8');
          await assertFastFailBoth('row5a-config-include-abs', '.git/config');

          // 5b. [includeIf "gitdir:/"] relative FIFO
          execFileSync('mkfifo', [relFifoInGit], { stdio: 'ignore' });
          fs.writeFileSync(
            configPath,
            `${origConfig}\n[includeIf "gitdir:/"]\n\tpath = rel.fifo\n`,
            'utf8',
          );
          await assertFastFailBoth('row5b-config-includeif-rel', '.git/config');
          fs.rmSync(relFifoInGit, { force: true });

          // 5c. Recursive 2-level include -> FIFO
          fs.writeFileSync(lvl2Cfg, `[include]\n\tpath = ${extFifo}\n`, 'utf8');
          fs.writeFileSync(lvl1Cfg, `[include]\n\tpath = ${lvl2Cfg}\n`, 'utf8');
          fs.writeFileSync(configPath, `${origConfig}\n[include]\n\tpath = ${lvl1Cfg}\n`, 'utf8');
          await assertFastFailBoth('row5c-config-include-2level', '.git/config');

          // 6. .git/config [core] excludesFile = <ext_fifo> & attributesFile = <ext_fifo>
          fs.writeFileSync(
            configPath,
            `${origConfig}\n[core]\n\texcludesFile = ${extFifo}\n`,
            'utf8',
          );
          await assertFastFailBoth('row6a-config-excludesFile', '.git/config');

          fs.writeFileSync(
            configPath,
            `${origConfig}\n[core]\n\tattributesFile = ${extFifo}\n`,
            'utf8',
          );
          await assertFastFailBoth('row6b-config-attributesFile', '.git/config');
        } finally {
          fs.rmSync(relFifoInGit, { force: true });
          fs.writeFileSync(configPath, origConfig, 'utf8');
        }

        // 7. .git replaced with symlink -> regular gitfile -> external dir with FIFO HEAD
        const symGitRepo = path.join(tmpBase, 'repo-sym-gitfile');
        initGitRepo(symGitRepo);
        const symGitBase = await captureWorkspaceBaseline(symGitRepo);
        const extGitDir = path.join(tmpBase, 'ext-gitdir');
        fs.mkdirSync(extGitDir, { recursive: true });
        execFileSync('mkfifo', [path.join(extGitDir, 'HEAD')], { stdio: 'ignore' });
        const realGitfile = path.join(tmpBase, 'redirect.gitfile');
        fs.writeFileSync(realGitfile, `gitdir: ${extGitDir}\n`, 'utf8');
        const dotGitOrigBackup = path.join(tmpBase, 'orig-dot-git-backup');
        try {
          fs.renameSync(path.join(symGitRepo, '.git'), dotGitOrigBackup);
          fs.symlinkSync(realGitfile, path.join(symGitRepo, '.git'));
          await assertFastFailBoth(
            'row7-dotgit-sym-gitfile-fifo',
            '.git',
            'git_metadata_protected',
            undefined,
            symGitRepo,
            symGitBase,
          );
        } finally {
          fs.rmSync(path.join(symGitRepo, '.git'), { force: true });
          fs.renameSync(dotGitOrigBackup, path.join(symGitRepo, '.git'));
        }

        // 8. Workspace FIFOs (zero .git/ access): .gitignore, src/.gitignore, .gitattributes, src/.gitattributes, .gitmodules
        for (const relCtrl of [
          '.gitignore',
          'src/.gitignore',
          '.gitattributes',
          'src/.gitattributes',
          '.gitmodules',
        ]) {
          const absCtrl = path.join(repo, relCtrl);
          try {
            execFileSync('mkfifo', [absCtrl], { stdio: 'ignore' });
            await assertFastFailBoth(
              `row8-${relCtrl}-allow-src`,
              relCtrl,
              'git_metadata_protected',
              {
                allowPaths: ['src'],
              },
            );
            if (!relCtrl.includes('/')) {
              await assertFastFailBoth(
                `row8-${relCtrl}-allow-self`,
                relCtrl,
                'git_metadata_protected',
                {
                  allowPaths: [relCtrl],
                },
              );
            }
            await assertFastFailBoth(
              `row8-${relCtrl}-whole-ws`,
              relCtrl,
              'git_metadata_protected',
              {
                allowPaths: [],
                allowWholeWorkspace: true,
              },
            );
            // readOnly: true must ALSO include read_only_violation
            const roRes = await verifyAllowPaths(repo, base, ['src'], { readOnly: true });
            assert.equal(roRes.ok, false);
            assert.ok(
              roRes.violations.some(
                (v) => v.reason === 'read_only_violation' && v.path === relCtrl,
              ),
              `Expected read_only_violation on ${relCtrl}`,
            );
            // evaluatePostTurnAllowPaths with allowPaths: [] (allowWholeWorkspace) MUST NOT strip it
            // across all 4 verifier binding forms (direct, .bind(mounter), 4-arg, legacy 3-arg)!
            if (relCtrl === '.gitignore') {
              const statePaths = resolveStatePaths(path.join(tmpBase, 'state-r5'));
              const mounter = new SessionOverlay({ statePaths, daemonToken: 'a'.repeat(64) });
              const bindings = [
                verifyAllowPaths,
                mounter.verifyAllowPaths.bind(mounter),
                (
                  c: string | null | undefined,
                  b: typeof base,
                  a: readonly string[],
                  o?: { readOnly?: boolean; allowWholeWorkspace?: boolean },
                ) => verifyAllowPaths(c, b, a, o),
                (c: string | null | undefined, b: typeof base, a: readonly string[]) =>
                  verifyAllowPaths(c, b, a),
              ];
              for (const verifier of bindings) {
                const postTurn = await evaluatePostTurnAllowPaths({
                  cwd: repo,
                  baseline: base,
                  allowPaths: [],
                  verifier,
                });
                assert.equal(
                  postTurn.ok,
                  false,
                  `evaluatePostTurnAllowPaths must reject workspace FIFO ${relCtrl}`,
                );
                assert.ok(postTurn.outOfScopePaths.includes(relCtrl));
              }
            } else {
              const postTurn = await evaluatePostTurnAllowPaths({
                cwd: repo,
                baseline: base,
                allowPaths: [],
                verifier: verifyAllowPaths,
              });
              assert.equal(
                postTurn.ok,
                false,
                `evaluatePostTurnAllowPaths must reject workspace FIFO ${relCtrl}`,
              );
              assert.ok(postTurn.outOfScopePaths.includes(relCtrl));
            }
          } finally {
            fs.rmSync(absCtrl, { force: true });
          }
        }

        // 9. Workspace .gitignore -> <ext_fifo> (symlink-to-FIFO) emits symlink_escape & preserved under allowWholeWorkspace
        const symGitignore = path.join(repo, '.gitignore');
        try {
          fs.symlinkSync(extFifo, symGitignore);
          await assertFastFailBoth('row9-gitignore-sym-fifo', '.gitignore', 'symlink_escape', {
            allowPaths: [],
            allowWholeWorkspace: true,
          });
          const postSym = await evaluatePostTurnAllowPaths({
            cwd: repo,
            baseline: base,
            allowPaths: [],
            verifier: verifyAllowPaths,
          });
          assert.equal(postSym.ok, false);
          assert.ok(postSym.outOfScopePaths.includes('.gitignore'));
        } finally {
          fs.rmSync(symGitignore, { force: true });
        }

        // 10. Nested .git FIFOs (zero root .git/ access): dir + gitfile
        const nestedEvilDir = path.join(repo, 'src', 'evil', '.git');
        try {
          fs.mkdirSync(path.join(nestedEvilDir, 'objects'), { recursive: true });
          fs.mkdirSync(path.join(nestedEvilDir, 'refs'), { recursive: true });
          execFileSync('mkfifo', [path.join(nestedEvilDir, 'HEAD')], { stdio: 'ignore' });
          await assertFastFailBoth('row10a-nested-dir-fifo', 'src/evil/.git/HEAD');
        } finally {
          fs.rmSync(path.join(repo, 'src', 'evil'), { recursive: true, force: true });
        }

        const nestedSubDir = path.join(repo, 'src', 'sub');
        try {
          fs.mkdirSync(nestedSubDir, { recursive: true });
          fs.writeFileSync(path.join(nestedSubDir, '.git'), `gitdir: ${extGitDir}\n`, 'utf8');
          await assertFastFailBoth('row10b-nested-gitfile-fifo', 'src/sub/.git');
        } finally {
          fs.rmSync(nestedSubDir, { recursive: true, force: true });
        }

        // 11. Bare-repo lookalike in subdir: cwd = repo/src, src/{objects,refs,HEAD=fifo}
        const srcDir = path.join(repo, 'src');
        const srcSubBase = await captureWorkspaceBaseline(srcDir);
        try {
          fs.mkdirSync(path.join(srcDir, 'objects'), { recursive: true });
          fs.mkdirSync(path.join(srcDir, 'refs'), { recursive: true });
          execFileSync('mkfifo', [path.join(srcDir, 'HEAD')], { stdio: 'ignore' });
          await assertFastFailBoth(
            'row11-bare-lookalike',
            'src/HEAD',
            'git_metadata_protected',
            { allowPaths: ['src'] },
            srcDir,
            srcSubBase,
          );
        } finally {
          fs.rmSync(path.join(srcDir, 'objects'), { recursive: true, force: true });
          fs.rmSync(path.join(srcDir, 'refs'), { recursive: true, force: true });
          fs.rmSync(path.join(srcDir, 'HEAD'), { force: true });
        }

        // 12. Deep .git/ internals: commit-graph, multi-pack-index, rebase-merge/head-name, sequencer/todo, HEAD loose object
        const deepTargets = [
          'objects/info/commit-graph',
          'objects/pack/multi-pack-index',
          'rebase-merge/head-name',
          'sequencer/todo',
        ];
        for (const relInternal of deepTargets) {
          const absInternal = path.join(repo, '.git', relInternal);
          fs.mkdirSync(path.dirname(absInternal), { recursive: true });
          try {
            execFileSync('mkfifo', [absInternal], { stdio: 'ignore' });
            await assertFastFailBoth(`row12-${relInternal}`, `.git/${relInternal}`);
          } finally {
            fs.rmSync(absInternal, { force: true });
          }
        }
        // Also HEAD loose object .git/objects/<2>/<38> = FIFO
        const headOid = runGit(repo, ['rev-parse', 'HEAD']).trim();
        const looseObjRel = `objects/${headOid.slice(0, 2)}/${headOid.slice(2)}`;
        const looseObjAbs = path.join(repo, '.git', looseObjRel);
        const origLooseObj = fs.readFileSync(looseObjAbs);
        try {
          fs.chmodSync(looseObjAbs, 0o644);
          fs.unlinkSync(looseObjAbs);
          execFileSync('mkfifo', [looseObjAbs], { stdio: 'ignore' });
          await assertFastFailBoth('row12-loose-head-obj', `.git/${looseObjRel}`);
        } finally {
          fs.rmSync(looseObjAbs, { force: true });
          fs.writeFileSync(looseObjAbs, origLooseObj);
        }

        // 13. ADR 0004 Sibling Worktree Zero-FP: wt-a + sibling wt-b where <main>/.git/worktrees/wt-b/HEAD is a FIFO
        const mainWtRepo = path.join(tmpBase, 'repo-adr0004-main');
        const wtA = path.join(tmpBase, 'repo-adr0004-wta');
        const wtB = path.join(tmpBase, 'repo-adr0004-wtb');
        initGitRepo(mainWtRepo);
        runGit(mainWtRepo, ['worktree', 'add', '-b', 'branch-a', wtA]);
        runGit(mainWtRepo, ['worktree', 'add', '-b', 'branch-b', wtB]);
        const mainWtBase = await captureWorkspaceBaseline(mainWtRepo);
        const wtABase = await captureWorkspaceBaseline(wtA);
        const wtBBase = await captureWorkspaceBaseline(wtB);
        const wtBHeadPath = path.join(wtBBase.gitDir!, 'HEAD');
        const origWtBHead = fs.readFileSync(wtBHeadPath);
        try {
          fs.unlinkSync(wtBHeadPath);
          execFileSync('mkfifo', [wtBHeadPath], { stdio: 'ignore' });

          // wt-a and main MUST remain 100% isolated (ok: true & baseline capture succeeds)!
          const wtARes = await verifyAllowPaths(wtA, wtABase, ['src']);
          assert.equal(
            wtARes.ok,
            true,
            `Sibling wt-a must stay isolated, got ${JSON.stringify(wtARes.violations)}`,
          );
          await captureWorkspaceBaseline(wtA);

          const mainRes = await verifyAllowPaths(mainWtRepo, mainWtBase, ['src']);
          assert.equal(
            mainRes.ok,
            true,
            `Main repo must stay isolated from wt-b FIFO, got ${JSON.stringify(mainRes.violations)}`,
          );
          await captureWorkspaceBaseline(mainWtRepo);

          // wt-b itself MUST fail fast (<500ms) on BOTH verifyAllowPaths and captureWorkspaceBaseline!
          await assertFastFailBoth(
            'row13-wtb-fifo',
            '.git/HEAD',
            'git_metadata_protected',
            undefined,
            wtB,
            wtBBase,
          );
        } finally {
          fs.rmSync(wtBHeadPath, { force: true });
          fs.writeFileSync(wtBHeadPath, origWtBHead);
        }

        // 14. Anti-False-Positive Suite: regular .gitignore/.gitattributes edits, S.1c, normal src/pipe.fifo, unborn repo
      }
      fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n', 'utf8');
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.ts text\n', 'utf8');
      const regCtrlRes = await verifyAllowPaths(repo, base, ['.gitignore', '.gitattributes']);
      assert.equal(
        regCtrlRes.ok,
        true,
        `Regular .gitignore/.gitattributes edits inside allowPaths must pass: ${JSON.stringify(regCtrlRes.violations)}`,
      );
      fs.rmSync(path.join(repo, '.gitignore'), { force: true });
      fs.rmSync(path.join(repo, '.gitattributes'), { force: true });

      if (isPosixPlatform()) {
        // Normal workspace FIFO src/pipe.fifo -> ok: true
        const normalFifo = path.join(repo, 'src', 'pipe.fifo');
        try {
          execFileSync('mkfifo', [normalFifo], { stdio: 'ignore' });
          const normalFifoRes = await verifyAllowPaths(repo, base, ['src']);
          assert.equal(
            normalFifoRes.ok,
            true,
            'Normal non-git-control workspace FIFO must stay ok: true',
          );
        } finally {
          fs.rmSync(normalFifo, { force: true });
        }

        // S.1c preserved: .git/HEAD -> /etc/passwd still throws BASELINE_MISMATCH
        const headFile = path.join(repo, '.git', 'HEAD');
        const origHead = fs.readFileSync(headFile);
        try {
          fs.unlinkSync(headFile);
          fs.symlinkSync('/etc/passwd', headFile);
          await assert.rejects(
            () => verifyAllowPaths(repo, base, ['src']),
            (err: unknown) => err instanceof SandboxError && err.code === 'BASELINE_MISMATCH',
          );
        } finally {
          fs.rmSync(headFile, { force: true });
          fs.writeFileSync(headFile, origHead);
        }
      }

      // Unborn Git repo (0 commits) -> capture & verify ok: true
      const unbornRepo = path.join(tmpBase, 'repo-unborn-r5');
      initGitRepo(unbornRepo, false);
      const unbornBase = await captureWorkspaceBaseline(unbornRepo);
      const unbornRes = await verifyAllowPaths(unbornRepo, unbornBase, ['src']);
      assert.equal(unbornRes.ok, true);

      if (isPosixPlatform()) {
        // checkGitClean also fails fast (<500ms) on .git/shallow FIFO
        const shallowPathForClean = path.join(repo, '.git', 'shallow');
        try {
          execFileSync('mkfifo', [shallowPathForClean], { stdio: 'ignore' });
          const tClean = Date.now();
          await assert.rejects(
            () => checkGitClean(repo),
            (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
          );
          assert.ok(Date.now() - tClean < 500, 'checkGitClean must fail fast on FIFO');
        } finally {
          fs.rmSync(shallowPathForClean, { force: true });
        }
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 6 regressions: legacy stripped WorkspaceBaseline, cycle-safe symlinked .git subdirs, fail-closed depth-10 config includes, unquoted git-config escapes/comments/multi-section, chained/submodule alternates, and checkGitClean workspace FIFO sweep (T1a-T6)', async () => {
    const tmpBase = makeTempDir('ad-m4-r6-f13-');
    try {
      const assertFastFailAll3 = async (
        label: string,
        targetCwd: string,
        targetBase: Awaited<ReturnType<typeof captureWorkspaceBaseline>>,
        expectedPathPrefix?: string,
      ) => {
        const t0 = Date.now();
        const res = await verifyAllowPaths(targetCwd, targetBase, ['src']);
        const verifyMs = Date.now() - t0;
        assert.ok(
          verifyMs < 500,
          `${label}: verifyAllowPaths must complete <500ms (took ${verifyMs}ms)`,
        );
        assert.equal(res.ok, false, `${label}: expected verifyAllowPaths ok=false`);
        if (expectedPathPrefix !== undefined) {
          assert.ok(
            res.violations.some(
              (v) => v.path === expectedPathPrefix || v.path.startsWith(expectedPathPrefix),
            ),
            `${label}: expected violation path matching "${expectedPathPrefix}", got ${JSON.stringify(res.violations)}`,
          );
        }

        const t1 = Date.now();
        await assert.rejects(
          () => captureWorkspaceBaseline(targetCwd),
          (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
        );
        const capMs = Date.now() - t1;
        assert.ok(
          capMs < 500,
          `${label}: captureWorkspaceBaseline must fail <500ms (took ${capMs}ms)`,
        );

        const t2 = Date.now();
        await assert.rejects(
          () => checkGitClean(targetCwd),
          (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
        );
        const cleanMs = Date.now() - t2;
        assert.ok(cleanMs < 500, `${label}: checkGitClean must fail <500ms (took ${cleanMs}ms)`);
      };

      const stripLegacyIter3Fields = (
        base: Awaited<ReturnType<typeof captureWorkspaceBaseline>>,
      ): Awaited<ReturnType<typeof captureWorkspaceBaseline>> => {
        const stripped = { ...base } as Record<string, unknown>;
        delete stripped['gitCommonDir'];
        delete stripped['refsDigest'];
        delete stripped['nestedGitEntries'];
        delete stripped['nestedGitScanTruncated'];
        delete stripped['nestedGitNonNodeModulesTruncated'];
        return stripped as unknown as Awaited<ReturnType<typeof captureWorkspaceBaseline>>;
      };

      // =========================================================================
      // T1a: Legacy Stripped WorkspaceBaseline — Normal Repo (Reviewer 2 Blocking 1)
      // =========================================================================
      {
        const repo = path.join(tmpBase, 't1a-repo');
        initGitRepo(repo);
        const legacyBase = stripLegacyIter3Fields(await captureWorkspaceBaseline(repo));

        // (i) clean readOnly: true -> ok: true (ZERO TypeError!)
        const r1 = await verifyAllowPaths(repo, legacyBase, ['src'], { readOnly: true });
        assert.equal(r1.ok, true, `T1a(i): expected ok=true, got ${JSON.stringify(r1.violations)}`);

        // (ii) allowed edit in src/ -> ok: true
        const srcFile = path.join(repo, 'src', 'index.ts');
        const origSrc = fs.readFileSync(srcFile, 'utf8');
        fs.writeFileSync(srcFile, 'export const x = 2;\n', 'utf8');
        const r2 = await verifyAllowPaths(repo, legacyBase, ['src']);
        assert.equal(
          r2.ok,
          true,
          `T1a(ii): expected ok=true, got ${JSON.stringify(r2.violations)}`,
        );

        // (iii) dirty readOnly: true -> ok: false (read_only_violation)
        const r3 = await verifyAllowPaths(repo, legacyBase, ['src'], { readOnly: true });
        assert.equal(r3.ok, false);
        assert.ok(r3.violations.some((v) => v.reason === 'read_only_violation'));
        fs.writeFileSync(srcFile, origSrc, 'utf8');

        // (iv) .git/config tamper -> ok: false (git_metadata_protected)
        const cfg = path.join(repo, '.git', 'config');
        const origCfg = fs.readFileSync(cfg, 'utf8');
        fs.writeFileSync(cfg, `${origCfg}\n# tampered\n`, 'utf8');
        const r4 = await verifyAllowPaths(repo, legacyBase, ['src']);
        assert.equal(r4.ok, false);
        assert.ok(
          r4.violations.some(
            (v) => v.reason === 'git_metadata_protected' && v.path === '.git/config',
          ),
        );
        fs.writeFileSync(cfg, origCfg, 'utf8');
      }

      // =========================================================================
      // T1b: Legacy Stripped WorkspaceBaseline — Linked Worktree
      // =========================================================================
      {
        const mainRepo = path.join(tmpBase, 't1b-main');
        const wtDir = path.join(tmpBase, 't1b-wt');
        initGitRepo(mainRepo);
        runGit(mainRepo, ['worktree', 'add', '-b', 'wt-legacy', wtDir]);
        const fullWtBase = await captureWorkspaceBaseline(wtDir);
        const legacyWtBase = stripLegacyIter3Fields(fullWtBase);

        // (i) clean readOnly: true -> ok: true (zero false positive on common/*!)
        const r1 = await verifyAllowPaths(wtDir, legacyWtBase, ['src'], { readOnly: true });
        assert.equal(r1.ok, true, `T1b(i): expected ok=true, got ${JSON.stringify(r1.violations)}`);

        // (ii) allowed edit in src/ -> ok: true
        const srcFile = path.join(wtDir, 'src', 'index.ts');
        const origSrc = fs.readFileSync(srcFile, 'utf8');
        fs.writeFileSync(srcFile, 'export const x = 99;\n', 'utf8');
        const r2 = await verifyAllowPaths(wtDir, legacyWtBase, ['src']);
        assert.equal(
          r2.ok,
          true,
          `T1b(ii): expected ok=true, got ${JSON.stringify(r2.violations)}`,
        );
        fs.writeFileSync(srcFile, origSrc, 'utf8');

        // (iii) tamper <common>/config -> ok: false (git_metadata_protected)
        const commonCfg = path.join(fullWtBase.gitCommonDir!, 'config');
        const origCommonCfg = fs.readFileSync(commonCfg, 'utf8');
        fs.writeFileSync(commonCfg, `${origCommonCfg}\n# wt tamper\n`, 'utf8');
        const r3 = await verifyAllowPaths(wtDir, legacyWtBase, ['src']);
        assert.equal(r3.ok, false);
        assert.ok(r3.violations.some((v) => v.reason === 'git_metadata_protected'));
        fs.writeFileSync(commonCfg, origCommonCfg, 'utf8');

        if (isPosixPlatform()) {
          // (iv) FIFO at <common>/config -> ok: false in <500ms!
          try {
            fs.unlinkSync(commonCfg);
            execFileSync('mkfifo', [commonCfg], { stdio: 'ignore' });
            const t0 = Date.now();
            const r4 = await verifyAllowPaths(wtDir, legacyWtBase, ['src']);
            assert.ok(Date.now() - t0 < 500, 'T1b(iv): FIFO at <common>/config must fail <500ms');
            assert.equal(r4.ok, false);
            assert.ok(r4.violations.some((v) => v.reason === 'git_metadata_protected'));
          } finally {
            fs.rmSync(commonCfg, { force: true });
            fs.writeFileSync(commonCfg, origCommonCfg, 'utf8');
          }
        }
      }

      // =========================================================================
      // T2a: Symlinked .git/ Subdirs (R5-FAIL-3a — all 6 subdirs)
      // =========================================================================
      if (isPosixPlatform()) {
        const repo = path.join(tmpBase, 't2a-repo');
        initGitRepo(repo);
        const base = await captureWorkspaceBaseline(repo);

        const cases: ReadonlyArray<{ readonly subdir: string; readonly fifoName: string }> = [
          { subdir: 'objects/pack', fifoName: 'multi-pack-index' },
          { subdir: 'objects/info/commit-graphs', fifoName: 'commit-graph-chain' },
          { subdir: 'rebase-merge', fifoName: 'head-name' },
          { subdir: 'sequencer', fifoName: 'todo' },
          { subdir: 'info', fifoName: 'exclude' },
          { subdir: 'objects/info', fifoName: 'commit-graph' },
        ];

        for (const c of cases) {
          const targetAbs = path.join(repo, '.git', c.subdir);
          const backupAbs = path.join(tmpBase, `t2a_bak_${c.subdir.replace(/\//g, '_')}`);
          const extDir = path.join(tmpBase, `t2a_ext_${c.subdir.replace(/\//g, '_')}`);
          fs.mkdirSync(extDir, { recursive: true });
          execFileSync('mkfifo', [path.join(extDir, c.fifoName)], { stdio: 'ignore' });
          const existed = fs.existsSync(targetAbs);
          try {
            if (existed) {
              fs.renameSync(targetAbs, backupAbs);
            } else {
              fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
            }
            fs.symlinkSync(extDir, targetAbs);
            await assertFastFailAll3(`T2a-${c.subdir}`, repo, base);
          } finally {
            fs.rmSync(targetAbs, { recursive: true, force: true });
            if (existed) {
              fs.renameSync(backupAbs, targetAbs);
            }
            fs.rmSync(extDir, { recursive: true, force: true });
          }
        }
      }

      // =========================================================================
      // T2b: Symlink Chain, Loop & Oversized Dir Safety
      // =========================================================================
      {
        const repo = path.join(tmpBase, 't2b-repo');
        initGitRepo(repo);
        const base = await captureWorkspaceBaseline(repo);

        // (i) 2-hop symlink chain .git/objects/pack -> linkA -> extDir with FIFO
        if (isPosixPlatform()) {
          const packAbs = path.join(repo, '.git', 'objects', 'pack');
          const packBak = path.join(tmpBase, 't2b_pack_bak');
          const extDir = path.join(tmpBase, 't2b_ext_chain');
          const linkA = path.join(tmpBase, 't2b_link_a');
          fs.mkdirSync(extDir, { recursive: true });
          execFileSync('mkfifo', [path.join(extDir, 'multi-pack-index')], { stdio: 'ignore' });
          fs.symlinkSync(extDir, linkA);
          try {
            fs.renameSync(packAbs, packBak);
            fs.symlinkSync(linkA, packAbs);
            await assertFastFailAll3('T2b(i)-2hop-chain', repo, base, '.git/objects/pack');
          } finally {
            fs.rmSync(packAbs, { force: true });
            fs.renameSync(packBak, packAbs);
          }
        }

        // (ii) Symlink loop: .git/rebase-merge -> .. (points to .git) & extDir/back -> extDir (clean)
        const rebaseMerge = path.join(repo, '.git', 'rebase-merge');
        const loopExt = path.join(tmpBase, 't2b_loop_ext');
        fs.mkdirSync(loopExt, { recursive: true });
        fs.symlinkSync(loopExt, path.join(loopExt, 'back'), isPosixPlatform() ? 'dir' : 'junction');
        try {
          if (isPosixPlatform()) {
            fs.symlinkSync('..', rebaseMerge);
            const tLoop1 = Date.now();
            const res1 = await verifyAllowPaths(repo, base, ['src']);
            assert.ok(Date.now() - tLoop1 < 2000, 'T2b(ii) self-loop must finish <2000ms');
            assert.equal(res1.ok, true);
            fs.unlinkSync(rebaseMerge);
          }

          fs.symlinkSync(loopExt, rebaseMerge, isPosixPlatform() ? 'dir' : 'junction');
          const tLoop2 = Date.now();
          const res2 = await verifyAllowPaths(repo, base, ['src']);
          assert.ok(Date.now() - tLoop2 < 2000, 'T2b(ii) external-loop must finish <2000ms');
          assert.equal(res2.ok, true);
        } finally {
          fs.rmSync(rebaseMerge, { force: true });
        }

        // (iii) .git/rebase-merge -> giantDir with 4,200 empty files -> fails closed <500ms
        const giantDir = path.join(tmpBase, 't2b_giant_dir');
        fs.mkdirSync(giantDir, { recursive: true });
        for (let k = 0; k < 4200; k += 1) {
          fs.writeFileSync(path.join(giantDir, `f_${k}`), '', 'utf8');
        }
        try {
          fs.symlinkSync(giantDir, rebaseMerge, isPosixPlatform() ? 'dir' : 'junction');
          const tGiant = Date.now();
          const giantRes = await verifyAllowPaths(repo, base, ['src']);
          assert.ok(
            Date.now() - tGiant < 500,
            'T2b(iii) giant symlink dir must fail closed <500ms',
          );
          assert.equal(giantRes.ok, false);
          assert.ok(
            giantRes.violations.some((v) => v.message.includes('symlink_dir_limit_exceeded')),
            `Expected symlink_dir_limit_exceeded, got ${JSON.stringify(giantRes.violations)}`,
          );
        } finally {
          fs.rmSync(rebaseMerge, { force: true });
        }
      }

      // =========================================================================
      // T2c: Symlinked .git/modules/* + ADR 0004 Isolation
      // =========================================================================
      if (isPosixPlatform()) {
        const repo = path.join(tmpBase, 't2c-repo');
        initGitRepo(repo);
        const base = await captureWorkspaceBaseline(repo);
        const extMod = path.join(tmpBase, 't2c_ext_mod');
        const extFifo = path.join(tmpBase, 't2c_mod_inc.fifo');
        fs.mkdirSync(extMod, { recursive: true });
        execFileSync('mkfifo', [extFifo], { stdio: 'ignore' });
        fs.writeFileSync(path.join(extMod, 'config'), `[include]\n\tpath = ${extFifo}\n`, 'utf8');
        fs.mkdirSync(path.join(repo, '.git', 'modules'), { recursive: true });
        const modLink = path.join(repo, '.git', 'modules', 'sub');
        try {
          fs.symlinkSync(extMod, modLink);
          await assertFastFailAll3(
            'T2c(i)-symlinked-module-config',
            repo,
            base,
            '.git/modules/sub/config',
          );
        } finally {
          fs.rmSync(modLink, { force: true });
          fs.rmSync(path.join(repo, '.git', 'modules'), { recursive: true, force: true });
        }

        // (ii) ADR 0004 sibling worktree isolation (verify + capture + checkGitClean)
        const mainWt = path.join(tmpBase, 't2c-wt-main');
        const wtA = path.join(tmpBase, 't2c-wt-a');
        const wtB = path.join(tmpBase, 't2c-wt-b');
        initGitRepo(mainWt);
        runGit(mainWt, ['worktree', 'add', '-b', 't2c-a', wtA]);
        runGit(mainWt, ['worktree', 'add', '-b', 't2c-b', wtB]);
        const mainBase = await captureWorkspaceBaseline(mainWt);
        const wtABase = await captureWorkspaceBaseline(wtA);
        const wtBBase = await captureWorkspaceBaseline(wtB);
        const wtBHead = path.join(wtBBase.gitDir!, 'HEAD');
        const origWtBHead = fs.readFileSync(wtBHead);
        try {
          fs.unlinkSync(wtBHead);
          execFileSync('mkfifo', [wtBHead], { stdio: 'ignore' });
          assert.equal((await verifyAllowPaths(wtA, wtABase, ['src'])).ok, true);
          assert.equal((await verifyAllowPaths(mainWt, mainBase, ['src'])).ok, true);
          assert.equal(await checkGitClean(wtA), true);
          assert.equal(await checkGitClean(mainWt), true);
          await assertFastFailAll3('T2c(ii)-wtb-fifo', wtB, wtBBase, '.git/HEAD');
        } finally {
          fs.rmSync(wtBHead, { force: true });
          fs.writeFileSync(wtBHead, origWtBHead);
        }
      }

      // =========================================================================
      // T3a: Config Include Depth 10 & Fail-Closed >10 / Cycle / Clean Diamond (R5-FAIL-3b)
      // =========================================================================
      {
        const repo = path.join(tmpBase, 't3a-repo');
        initGitRepo(repo);
        const cfgDir = path.join(tmpBase, 't3a-cfgs');
        fs.mkdirSync(cfgDir, { recursive: true });
        const c1 = path.join(cfgDir, 'c1.cfg');
        const toGitCfgPath = (p: string): string => (isPosixPlatform() ? p : p.replace(/\\/g, '/'));
        fs.writeFileSync(c1, '# clean start\n', 'utf8');
        const gitCfg = path.join(repo, '.git', 'config');
        fs.appendFileSync(gitCfg, `\n[include]\n\tpath = ${toGitCfgPath(c1)}\n`, 'utf8');
        // Capture baseline WITH c1 ALREADY included so Step (2b) cannot short-circuit!
        const base = await captureWorkspaceBaseline(repo);
        if (isPosixPlatform()) {
          const extFifo = path.join(cfgDir, 'deep.fifo');
          execFileSync('mkfifo', [extFifo], { stdio: 'ignore' });

          // (i) 6-hop chain & 10-hop chain ending in FIFO
          for (const hops of [6, 10] as const) {
            for (let h = 1; h < hops; h += 1) {
              const nextTarget = h === hops - 1 ? extFifo : path.join(cfgDir, `c${h + 1}.cfg`);
              fs.writeFileSync(
                path.join(cfgDir, `c${h}.cfg`),
                `[include]\n\tpath = ${nextTarget}\n`,
                'utf8',
              );
            }
            await assertFastFailAll3(`T3a(i)-${hops}hop-fifo`, repo, base, '.git/config');
          }

          // (ii) 10-hop chain ending in c10 with [core] excludesFile = fifo
          for (let h = 1; h <= 9; h += 1) {
            fs.writeFileSync(
              path.join(cfgDir, `c${h}.cfg`),
              `[include]\n\tpath = ${path.join(cfgDir, `c${h + 1}.cfg`)}\n`,
              'utf8',
            );
          }
          fs.writeFileSync(
            path.join(cfgDir, 'c10.cfg'),
            `[core]\n\texcludesFile = ${extFifo}\n`,
            'utf8',
          );
          await assertFastFailAll3('T3a(ii)-10hop-excludesFile', repo, base, '.git/config');
        } else {
          for (let h = 1; h <= 9; h += 1) {
            fs.writeFileSync(
              path.join(cfgDir, `c${h}.cfg`),
              `[include]\n\tpath = ${toGitCfgPath(path.join(cfgDir, `c${h + 1}.cfg`))}\n`,
              'utf8',
            );
          }
        }

        // (iii) 10-hop clean chain (no FIFO) -> ok: true
        fs.writeFileSync(path.join(cfgDir, 'c10.cfg'), '[user]\n\tname = clean10\n', 'utf8');
        assert.equal((await verifyAllowPaths(repo, base, ['src'])).ok, true);
        assert.equal(await checkGitClean(repo), true);

        // (iv) 11-hop chain (c10 -> c11 regular file) -> FAIL CLOSED (<500ms, include_depth_exceeded)!
        const c11 = path.join(cfgDir, 'c11.cfg');
        fs.writeFileSync(c11, '[user]\n\tname = too_deep\n', 'utf8');
        fs.writeFileSync(
          path.join(cfgDir, 'c10.cfg'),
          `[include]\n\tpath = ${toGitCfgPath(c11)}\n`,
          'utf8',
        );
        const t11 = Date.now();
        const res11 = await verifyAllowPaths(repo, base, ['src']);
        assert.ok(Date.now() - t11 < 500);
        assert.equal(res11.ok, false);
        assert.ok(res11.violations.some((v) => v.message.includes('include_depth_exceeded')));

        // (v) Include cycle (c1 -> c2 -> c1) -> FAIL CLOSED (<500ms, include_depth_exceeded)!
        fs.writeFileSync(
          c1,
          `[include]\n\tpath = ${toGitCfgPath(path.join(cfgDir, 'c2.cfg'))}\n`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(cfgDir, 'c2.cfg'),
          `[include]\n\tpath = ${toGitCfgPath(c1)}\n`,
          'utf8',
        );
        const tCyc = Date.now();
        const resCyc = await verifyAllowPaths(repo, base, ['src']);
        assert.ok(Date.now() - tCyc < 500);
        assert.equal(resCyc.ok, false);
        assert.ok(resCyc.violations.some((v) => v.message.includes('include_depth_exceeded')));

        // (vi) Clean diamond DAG (c1 -> {a, b} -> shared) -> ok: true
        const da = path.join(cfgDir, 'da.cfg');
        const db = path.join(cfgDir, 'db.cfg');
        const dshared = path.join(cfgDir, 'dshared.cfg');
        fs.writeFileSync(dshared, '[user]\n\tname = diamond\n', 'utf8');
        fs.writeFileSync(da, `[include]\n\tpath = ${toGitCfgPath(dshared)}\n`, 'utf8');
        fs.writeFileSync(db, `[include]\n\tpath = ${toGitCfgPath(dshared)}\n`, 'utf8');
        fs.writeFileSync(
          c1,
          `[include]\n\tpath = ${toGitCfgPath(da)}\n\tpath = ${toGitCfgPath(db)}\n`,
          'utf8',
        );
        assert.equal((await verifyAllowPaths(repo, base, ['src'])).ok, true);
      }

      // =========================================================================
      // T4a & T4b: Streaming git-config Parser (R5-FAIL-3c + 3 Sibling Bypasses + >1MB Fail-Closed)
      // =========================================================================
      if (isPosixPlatform()) {
        const repo = path.join(tmpBase, 't4-repo');
        initGitRepo(repo);
        const cfgDir = path.join(tmpBase, 't4-cfgs');
        fs.mkdirSync(cfgDir, { recursive: true });
        const incCfg = path.join(cfgDir, 'inc.cfg');
        fs.writeFileSync(incCfg, '# clean\n', 'utf8');
        fs.appendFileSync(
          path.join(repo, '.git', 'config'),
          `\n[include]\n\tpath = ${incCfg}\n`,
          'utf8',
        );
        const base = await captureWorkspaceBaseline(repo);

        const fifoQuote = path.join(cfgDir, 'esc"q.fifo');
        const fifoBs = path.join(cfgDir, 'esc\\b.fifo');
        const fifoSpace = path.join(cfgDir, 'foobar bazqux.fifo');
        const fifoPlain = path.join(cfgDir, 'plain.fifo');
        execFileSync('mkfifo', [fifoQuote, fifoBs, fifoSpace, fifoPlain], { stdio: 'ignore' });

        // T4a(i): unquoted \" escape
        fs.writeFileSync(incCfg, `[include]\n\tpath = ${cfgDir}/esc\\"q.fifo\n`, 'utf8');
        await assertFastFailAll3('T4a(i)-unquoted-esc-quote', repo, base, '.git/config');

        // T4a(ii): unquoted \\ escape
        fs.writeFileSync(incCfg, `[include]\n\tpath = ${cfgDir}/esc\\\\b.fifo\n`, 'utf8');
        await assertFastFailAll3('T4a(ii)-unquoted-esc-bs', repo, base, '.git/config');

        // T4a(iii): mixed quotes + inline # comment
        fs.writeFileSync(
          incCfg,
          `[include]\n\tpath = ${cfgDir}/foo"bar baz"qux.fifo   # trailing comment\n`,
          'utf8',
        );
        await assertFastFailAll3('T4a(iii)-mixed-quote-comment', repo, base, '.git/config');

        // T4b(i): comment line with trailing backslash does NOT swallow next line
        fs.writeFileSync(incCfg, `[include]\n# comment \\\n\tpath = ${fifoPlain}\n`, 'utf8');
        await assertFastFailAll3('T4b(i)-comment-trailing-bs', repo, base, '.git/config');

        // T4b(ii): escaped trailing backslash before newline does NOT swallow next line
        fs.writeFileSync(
          incCfg,
          `[include]\n\tpath = /tmp/safe\\\\\n\tpath = ${fifoPlain}\n`,
          'utf8',
        );
        await assertFastFailAll3('T4b(ii)-escaped-bs-before-nl', repo, base, '.git/config');

        // T4b(iii): multiple [section] headers on one line
        fs.writeFileSync(incCfg, `[core] [include] path = ${fifoPlain}\n`, 'utf8');
        await assertFastFailAll3('T4b(iii)-multi-section-line', repo, base, '.git/config');

        // T4b(iv): >1MB padded included config fails closed (config_too_large)!
        fs.writeFileSync(
          incCfg,
          `${'# '.padEnd(1024 * 1024 + 4096, 'a')}\n[include]\n\tpath = ${fifoPlain}\n`,
          'utf8',
        );
        const tBig = Date.now();
        const bigRes = await verifyAllowPaths(repo, base, ['src']);
        assert.ok(Date.now() - tBig < 500);
        assert.equal(bigRes.ok, false);
        assert.ok(bigRes.violations.some((v) => v.message.includes('config_too_large')));
        await assertFastFailAll3('T4b(iv)-oversized-config', repo, base, '.git/config');
      }

      // =========================================================================
      // T5: checkGitClean(cwd) Workspace & Nested .git Sweep (R5-FAIL-3d)
      // =========================================================================
      {
        const repo = path.join(tmpBase, 't5-repo');
        initGitRepo(repo);
        fs.mkdirSync(path.join(repo, 'other'), { recursive: true });

        if (isPosixPlatform()) {
          const extFifo = path.join(tmpBase, 't5-ext.fifo');
          execFileSync('mkfifo', [extFifo], { stdio: 'ignore' });

          const assertCleanFastThrows = async (label: string, targetCwd: string) => {
            const t0 = Date.now();
            await assert.rejects(
              () => checkGitClean(targetCwd),
              (err: unknown) => err instanceof SandboxError && err.code === 'GIT_COMMAND_FAILED',
            );
            const ms = Date.now() - t0;
            assert.ok(ms < 500, `${label}: checkGitClean must fail <500ms (took ${ms}ms)`);
          };

          // (i)-(iv): .gitignore, src/.gitignore, .gitattributes, .gitmodules FIFOs
          for (const rel of ['.gitignore', 'src/.gitignore', '.gitattributes', '.gitmodules']) {
            const abs = path.join(repo, rel);
            try {
              execFileSync('mkfifo', [abs], { stdio: 'ignore' });
              await assertCleanFastThrows(`T5-${rel}`, repo);
            } finally {
              fs.rmSync(abs, { force: true });
            }
          }

          // (v): .gitignore -> <ext_fifo> symlink
          const symGi = path.join(repo, '.gitignore');
          try {
            fs.symlinkSync(extFifo, symGi);
            await assertCleanFastThrows('T5-sym-gitignore', repo);
          } finally {
            fs.rmSync(symGi, { force: true });
          }

          // (vi): src/sub/.git/HEAD FIFO
          const nestedGit = path.join(repo, 'src', 'sub', '.git');
          try {
            fs.mkdirSync(path.join(nestedGit, 'objects'), { recursive: true });
            fs.mkdirSync(path.join(nestedGit, 'refs'), { recursive: true });
            execFileSync('mkfifo', [path.join(nestedGit, 'HEAD')], { stdio: 'ignore' });
            await assertCleanFastThrows('T5-nested-git-head', repo);
          } finally {
            fs.rmSync(path.join(repo, 'src', 'sub'), { recursive: true, force: true });
          }

          // (vii): cwd = repo/src with sibling repo/other/.gitignore FIFO
          const siblingGi = path.join(repo, 'other', '.gitignore');
          try {
            execFileSync('mkfifo', [siblingGi], { stdio: 'ignore' });
            await assertCleanFastThrows('T5-sibling-gitignore-from-subdir', path.join(repo, 'src'));
          } finally {
            fs.rmSync(siblingGi, { force: true });
          }
        }

        // (viii): Anti-FP checks (clean nested .git in tracked src/, normal src/pipe.fifo, regular .gitignore, unborn repo)
        const srcDotGit = path.join(repo, 'src', '.git');
        try {
          runGit(path.join(repo, 'src'), ['init', '-q']);
          assert.equal(
            await checkGitClean(repo),
            true,
            'T5(viii): clean nested git init in tracked src/ must stay clean',
          );
          fs.rmSync(srcDotGit, { recursive: true, force: true });
          fs.writeFileSync(srcDotGit, 'gitdir: /tmp/nonexistent-clean-nested\n', 'utf8');
          assert.equal(
            await checkGitClean(repo),
            true,
            'T5(viii): clean nested gitfile in tracked src/ must stay clean',
          );
        } finally {
          fs.rmSync(srcDotGit, { recursive: true, force: true });
        }

        if (isPosixPlatform()) {
          const normalPipe = path.join(repo, 'src', 'pipe.fifo');
          try {
            execFileSync('mkfifo', [normalPipe], { stdio: 'ignore' });
            assert.equal(
              await checkGitClean(repo),
              true,
              'T5(viii): normal workspace FIFO must not throw or hang (git status ignores non-control FIFOs)',
            );
          } finally {
            fs.rmSync(normalPipe, { force: true });
          }
        }

        fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n', 'utf8');
        assert.equal(await checkGitClean(repo), false);
        fs.rmSync(path.join(repo, '.gitignore'), { force: true });
        assert.equal(await checkGitClean(repo), true);

        const unborn = path.join(tmpBase, 't5-unborn');
        initGitRepo(unborn, false);
        assert.equal(await checkGitClean(unborn), true);
      }

      // =========================================================================
      // T6: Sibling Chained & Submodule objects/info/alternates FIFOs
      // =========================================================================
      {
        if (isPosixPlatform()) {
          // (i) Chained alternates: .git/objects/info/alternates -> alt1 -> alt1/info/alternates -> alt2/info/commit-graph (FIFO)
          const repo = path.join(tmpBase, 't6a-repo');
          initGitRepo(repo);
          const alt1 = path.join(tmpBase, 't6a-alt1');
          const alt2 = path.join(tmpBase, 't6a-alt2');
          fs.mkdirSync(path.join(alt1, 'info'), { recursive: true });
          fs.mkdirSync(path.join(alt2, 'info'), { recursive: true });
          fs.writeFileSync(path.join(alt1, 'info', 'alternates'), `${alt2}\n`, 'utf8');
          fs.writeFileSync(
            path.join(repo, '.git', 'objects', 'info', 'alternates'),
            `${alt1}\n`,
            'utf8',
          );
          const base = await captureWorkspaceBaseline(repo);

          const alt2Cg = path.join(alt2, 'info', 'commit-graph');
          try {
            execFileSync('mkfifo', [alt2Cg], { stdio: 'ignore' });
            await assertFastFailAll3(
              'T6(i)-chained-alternates',
              repo,
              base,
              '.git/objects/info/alternates',
            );
          } finally {
            fs.rmSync(alt2Cg, { force: true });
          }

          // (ii) Real submodule .git/modules/deps/sub/objects/info/alternates -> alt2/info/commit-graph (FIFO)
          const subSrc = path.join(tmpBase, 't6b-sub-src');
          const superRepo = path.join(tmpBase, 't6b-super');
          initGitRepo(subSrc);
          initGitRepo(superRepo);
          runGit(superRepo, [
            '-c',
            'protocol.file.allow=always',
            'submodule',
            'add',
            subSrc,
            'deps/sub',
          ]);
          runGit(superRepo, ['commit', '-m', 'add submodule']);
          const modAltFile = path.join(
            superRepo,
            '.git',
            'modules',
            'deps',
            'sub',
            'objects',
            'info',
            'alternates',
          );
          fs.mkdirSync(path.dirname(modAltFile), { recursive: true });
          fs.writeFileSync(modAltFile, `${alt2}\n`, 'utf8');
          const superBase = await captureWorkspaceBaseline(superRepo);

          try {
            execFileSync('mkfifo', [alt2Cg], { stdio: 'ignore' });
            await assertFastFailAll3(
              'T6(ii)-submodule-alternates',
              superRepo,
              superBase,
              '.git/modules/deps/sub/objects/info/alternates',
            );
          } finally {
            fs.rmSync(alt2Cg, { force: true });
          }

          // (iii) Iteration 7 (Reviewer 1 Finding 3): objects/info/alternates C-style octal escapes
          // (\040, \141, UTF-8 \303\251), quoted trailing space & multi-entry lines, unquoted
          // trailing space (with & without final \n), and unquoted relative leading space
          // (" alt_lead", " #notcomment") — all failing fast <500ms across captureWorkspaceBaseline,
          // checkGitClean, and verifyAllowPaths from clean baseline (ZERO .git/ writes!).
          {
            const altSpace = path.join(tmpBase, 't6c alt space');
            const altUtf8 = path.join(tmpBase, 't6c_alt_é');
            const altTrail = path.join(tmpBase, 't6c_alt_trail ');
            const altNoNl = path.join(tmpBase, 't6c_alt_nonl ');
            const altSecond = path.join(tmpBase, 't6c_alt_second');
            for (const d of [altSpace, altUtf8, altTrail, altNoNl, altSecond]) {
              fs.mkdirSync(path.join(d, 'info'), { recursive: true });
              execFileSync('mkfifo', [path.join(d, 'info', 'commit-graph')], { stdio: 'ignore' });
            }

            const altHub = path.join(tmpBase, 't6c-hub');
            fs.mkdirSync(path.join(altHub, 'info'), { recursive: true });
            const altRelLead = path.join(altHub, ' alt_lead');
            const altRelHash = path.join(altHub, ' #notcomment');
            for (const d of [altRelLead, altRelHash]) {
              fs.mkdirSync(path.join(d, 'info'), { recursive: true });
              execFileSync('mkfifo', [path.join(d, 'info', 'commit-graph')], { stdio: 'ignore' });
            }

            const r7Repo = path.join(tmpBase, 't6c-repo');
            initGitRepo(r7Repo);
            // Point .git/objects/info/alternates -> altHub BEFORE baseline capture so verifyAllowPaths
            // sees a clean unchanged .git/ while altHub/info/alternates mutates.
            fs.writeFileSync(
              path.join(r7Repo, '.git', 'objects', 'info', 'alternates'),
              `${altHub}\n`,
              'utf8',
            );
            const r7Base = await captureWorkspaceBaseline(r7Repo);
            const hubAltFile = path.join(altHub, 'info', 'alternates');

            const quotedOctalSpace = `"${altSpace.replace(/ /g, '\\040')}"\n`;
            const quotedOctalChar = `"${altSpace.replace('t6c alt space', 't6c \\141lt space')}"\n`;
            const quotedUtf8Octal = `"${path.join(tmpBase, 't6c_alt_')}\\303\\251"\n`;
            const quotedTrailSpace = `"${altSecond}" \n`;
            const quotedMultiEntry = `"/tmp/nonexistent-r7-alt" ${altSecond}\n`;
            const unquotedTrailNl = `${altTrail}\n`;
            const unquotedTrailNoNl = `${altNoNl}`;
            const unquotedLeadSpace = ' alt_lead\n';
            const unquotedLeadHash = ' #notcomment\n';

            for (const [label, content] of [
              ['T6(iii)-octal-040', quotedOctalSpace],
              ['T6(iii)-octal-141', quotedOctalChar],
              ['T6(iii)-utf8-octal-303-251', quotedUtf8Octal],
              ['T6(iii)-quoted-trailing-space', quotedTrailSpace],
              ['T6(iii)-quoted-multi-entry', quotedMultiEntry],
              ['T6(iii)-unquoted-trailing-space-nl', unquotedTrailNl],
              ['T6(iii)-unquoted-trailing-space-nonl', unquotedTrailNoNl],
              ['T6(iii)-relative-leading-space', unquotedLeadSpace],
              ['T6(iii)-relative-leading-space-hash', unquotedLeadHash],
            ] as const) {
              fs.writeFileSync(hubAltFile, content, 'utf8');
              await assertFastFailAll3(label, r7Repo, r7Base, '.git/objects/info/alternates');
            }
            fs.rmSync(hubAltFile, { force: true });
          }
        }

        // (iv) Iteration 7 (R6-FAIL-2): Fail-closed >512 entry cap in <altDir>/info/commit-graphs/
        // with 520 dummy files + commit-graph-chain + FIFO fails fast <500ms across all 3 entrypoints.
        {
          const altCg520 = path.join(tmpBase, 't6d-alt-cg520');
          const cgDir = path.join(altCg520, 'info', 'commit-graphs');
          fs.mkdirSync(cgDir, { recursive: true });
          const r7CgRepo = path.join(tmpBase, 't6d-repo');
          initGitRepo(r7CgRepo);
          fs.writeFileSync(
            path.join(r7CgRepo, '.git', 'objects', 'info', 'alternates'),
            `${altCg520}\n`,
            'utf8',
          );
          const cgBase = await captureWorkspaceBaseline(r7CgRepo);

          for (let k = 1; k <= 520; k += 1) {
            fs.writeFileSync(
              path.join(cgDir, `dummy_${String(k).padStart(4, '0')}.txt`),
              '',
              'utf8',
            );
          }

          // First assert `alternates_dir_limit_exceeded` deterministically (before adding FIFO so
          // filesystem readdir hash order cannot return `alternates_fifo` ahead of entry #513).
          const tCap = Date.now();
          const capRes = await verifyAllowPaths(r7CgRepo, cgBase, ['src']);
          assert.ok(
            Date.now() - tCap < 500,
            'T6(iv): 520-entry verifyAllowPaths must fail fast <500ms',
          );
          assert.equal(capRes.ok, false);
          assert.ok(
            capRes.violations.some((v) => v.message.includes('alternates_dir_limit_exceeded')),
            `T6(iv): expected alternates_dir_limit_exceeded, got ${JSON.stringify(capRes.violations)}`,
          );

          if (isPosixPlatform()) {
            fs.writeFileSync(
              path.join(cgDir, 'commit-graph-chain'),
              '0000000000000000000000000000000000000000\n',
              'utf8',
            );
            execFileSync(
              'mkfifo',
              [path.join(cgDir, 'graph-0000000000000000000000000000000000000000.graph')],
              { stdio: 'ignore' },
            );

            await assertFastFailAll3(
              'T6(iv)-alternates-cg520-fifo',
              r7CgRepo,
              cgBase,
              '.git/objects/info/alternates',
            );
          }
        }
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 8 regressions (F13): non-UTF8 alternates rejection before Git', async () => {
    const tmpBase = makeTempDir('ad-m4-r8-f13-');
    try {
      // ------------------------------------------------------------------------
      // Non-UTF8 alternate names: raw and octal-escaped names that cannot be represented
      // losslessly are rejected BEFORE Git (fail closed) with an attributable error. A
      // legitimate U+FFFD (valid EF BF BD) and the existing ASCII / valid UTF-8 alternates
      // grammar keep working.
      // ------------------------------------------------------------------------
      {
        const repo = path.join(tmpBase, 'r8-alt-utf8');
        initGitRepo(repo);
        const altFile = path.join(repo, '.git', 'objects', 'info', 'alternates');
        fs.mkdirSync(path.dirname(altFile), { recursive: true });

        const okAlt = path.join(tmpBase, 'r8-ok-alt');
        fs.mkdirSync(path.join(okAlt, 'info'), { recursive: true });
        fs.writeFileSync(altFile, `${okAlt}\n`, 'utf8');
        const okBase = await captureWorkspaceBaseline(repo);
        assert.equal(okBase.mode, 'git');

        // Raw unquoted entry containing a lone invalid byte (0xFF).
        fs.writeFileSync(
          altFile,
          Buffer.concat([
            Buffer.from('/tmp/r8_bad_', 'utf8'),
            Buffer.from([0xff]),
            Buffer.from('\n', 'utf8'),
          ]),
        );
        await assert.rejects(
          () => captureWorkspaceBaseline(repo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('alternates_invalid_utf8'),
          'R8: raw non-UTF8 alternates line must fail closed',
        );
        // Post-baseline edit of the PROTECTED ROOT pointer: the pre-existing fast metadata guard
        // legitimately reports `git_metadata_protected` on `.git/objects/info/alternates` before
        // the structural sweep. (Decoder-specific reasons are asserted through the independent
        // submodule-alternates fixture below, which touches no protected pointer.)
        const rawVerify = await verifyAllowPaths(repo, okBase, ['src']);
        assert.equal(
          rawVerify.ok,
          false,
          'post-baseline protected pointer edit must fail verification',
        );
        assert.deepEqual(
          rawVerify.violations.map((v) => `${v.reason}@${v.path}`),
          ['git_metadata_protected@.git/objects/info/alternates'],
        );

        // Quoted entry whose octal escape synthesises an invalid byte (\377).
        fs.writeFileSync(altFile, '"/tmp/r8_bad_\\377"\n', 'utf8');
        await assert.rejects(
          () => captureWorkspaceBaseline(repo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('alternates_invalid_utf8'),
          'R8: octal-escaped non-UTF8 alternates entry must fail closed',
        );
        await assert.rejects(
          () => checkGitClean(repo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('alternates_invalid_utf8'),
          'R8: checkGitClean must fail closed on octal-escaped non-UTF8 alternates entry',
        );

        // Legitimate U+FFFD (EF BF BD) is valid UTF-8: NOT rejected as malformed.
        fs.writeFileSync(altFile, `${path.join(tmpBase, 'r8_ufffd_\uFFFD')}\n`, 'utf8');
        const ufffdBase = await captureWorkspaceBaseline(repo);
        assert.equal(
          ufffdBase.mode,
          'git',
          'R8: legitimate U+FFFD alternates entry must not be rejected',
        );
      }

      // ------------------------------------------------------------------------
      // Verification route: the protected root pointer `.git/objects/info/alternates` is NOT
      // edited after the baseline (that would legitimately trip the fast metadata guard). A
      // SUBMODULE alternates file (`.git/modules/<m>/objects/info/alternates`, swept by the
      // structural pre-Git walk) is created during the turn instead, so the attributable
      // encoding reason surfaces from the alternates decoder itself.
      // ------------------------------------------------------------------------
      {
        const repo = path.join(tmpBase, 'r9-alt-utf8-verify');
        initGitRepo(repo);
        const modObjectsInfo = path.join(repo, '.git', 'modules', 'sub', 'objects', 'info');
        fs.mkdirSync(modObjectsInfo, { recursive: true });
        const subBase = await captureWorkspaceBaseline(repo);
        assert.equal(subBase.mode, 'git');

        const subAlt = path.join(modObjectsInfo, 'alternates');
        fs.writeFileSync(
          subAlt,
          Buffer.concat([
            Buffer.from('/tmp/r9_bad_', 'utf8'),
            Buffer.from([0xff]),
            Buffer.from('\n', 'utf8'),
          ]),
        );
        const subRaw = await verifyAllowPaths(repo, subBase, ['src']);
        assert.equal(
          subRaw.ok,
          false,
          'R9: verify must fail closed on raw non-UTF8 submodule alternates',
        );
        assert.ok(
          subRaw.violations.some(
            (v) =>
              v.reason === 'git_metadata_protected' &&
              v.message.includes('alternates_invalid_utf8'),
          ),
          `R9: expected alternates_invalid_utf8 from the structural sweep, got ${JSON.stringify(subRaw.violations)}`,
        );

        fs.writeFileSync(subAlt, '"/tmp/r9_bad_\\377"\n', 'utf8');
        const subOctal = await verifyAllowPaths(repo, subBase, ['src']);
        assert.ok(
          subOctal.ok === false &&
            subOctal.violations.some((v) => v.message.includes('alternates_invalid_utf8')),
          `R9: expected alternates_invalid_utf8 for octal-escaped submodule alternates, got ${JSON.stringify(subOctal.violations)}`,
        );
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 9 regressions (F13): PRIMARY Git-metadata walk budget exhaustion fails closed before Git on all three entry points', async () => {
    const tmpBase = makeTempDir('ad-m4-r9-f13-meta-');
    try {
      const expectGitCommandFailed = (kind: string) => (err: unknown) =>
        err instanceof SandboxError &&
        err.code === 'GIT_COMMAND_FAILED' &&
        err.message.includes(kind);

      // ---- (A) Depth budget of the primary `.git` walk (GIT_DIR_SCAN_MAX_DEPTH = 16): a benign
      //          18-level nested directory INSIDE `.git` leaves the deeper levels unexamined.
      {
        const repo = path.join(tmpBase, 'meta-depth');
        initGitRepo(repo);
        // Clean control first: the unmodified repository passes all three entry points.
        assert.equal(await checkGitClean(repo), true);
        const cleanBase = await captureWorkspaceBaseline(repo);
        assert.equal(cleanBase.mode, 'git');

        let deep = path.join(repo, '.git');
        for (let i = 1; i <= 18; i += 1) {
          deep = path.join(deep, `lvl_${String(i).padStart(2, '0')}`);
        }
        fs.mkdirSync(deep, { recursive: true });

        await assert.rejects(
          () => captureWorkspaceBaseline(repo),
          expectGitCommandFailed('git_dir_depth_exceeded'),
          'R9: captureWorkspaceBaseline must fail closed on primary .git depth budget',
        );
        await assert.rejects(
          () => checkGitClean(repo),
          expectGitCommandFailed('git_dir_depth_exceeded'),
          'R9: checkGitClean must fail closed on primary .git depth budget',
        );
        const verifyRes = await verifyAllowPaths(repo, cleanBase, ['src']);
        assert.equal(
          verifyRes.ok,
          false,
          'R9: verifyAllowPaths must fail closed on primary .git depth budget',
        );
        assert.ok(
          verifyRes.violations.some(
            (v) =>
              v.reason === 'git_metadata_protected' && v.message.includes('git_dir_depth_exceeded'),
          ),
          `R9: expected git_dir_depth_exceeded violation, got ${JSON.stringify(verifyRes.violations)}`,
        );
      }

      // ---- (B) Directory budget of the primary `.git` walk (GIT_DIR_SCAN_MAX_DIRS = 2000): 2001
      //          benign sibling directories directly under `.git` (all on the primary queue).
      {
        const repo = path.join(tmpBase, 'meta-dirs');
        initGitRepo(repo);
        const cleanBase = await captureWorkspaceBaseline(repo);
        assert.equal(cleanBase.mode, 'git');
        for (let k = 1; k <= 2001; k += 1) {
          fs.mkdirSync(path.join(repo, '.git', `r9_dir_${String(k).padStart(4, '0')}`));
        }
        await assert.rejects(
          () => captureWorkspaceBaseline(repo),
          expectGitCommandFailed('git_dir_scan_limit_exceeded'),
          'R9: captureWorkspaceBaseline must fail closed on primary .git dir budget',
        );
        await assert.rejects(
          () => checkGitClean(repo),
          expectGitCommandFailed('git_dir_scan_limit_exceeded'),
          'R9: checkGitClean must fail closed on primary .git dir budget',
        );
        const verifyRes = await verifyAllowPaths(repo, cleanBase, ['src']);
        assert.equal(
          verifyRes.ok,
          false,
          'R9: verifyAllowPaths must fail closed on primary .git dir budget',
        );
        assert.ok(
          verifyRes.violations.some(
            (v) =>
              v.reason === 'git_metadata_protected' &&
              v.message.includes('git_dir_scan_limit_exceeded'),
          ),
          `R9: expected git_dir_scan_limit_exceeded violation, got ${JSON.stringify(verifyRes.violations)}`,
        );
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 9 regressions (F13): PRIMARY workspace safety-scan budget exhaustion stops required Git calls; deferred node_modules truncation keeps its deliberate behaviour', async () => {
    const tmpBase = makeTempDir('ad-m4-r9-f13-ws-');
    try {
      // ---- (A) Directory budget: 6 benign COMMITTED top-level directories, budget 3. Root is
      //          examined, then the remaining primary subtrees are UNEXAMINED -> no `git status`.
      {
        const repo = path.join(tmpBase, 'ws-dirs');
        initGitRepo(repo);
        for (let i = 1; i <= 6; i += 1) {
          fs.mkdirSync(path.join(repo, `pkg_${i}`), { recursive: true });
          fs.writeFileSync(path.join(repo, `pkg_${i}`, 'note.txt'), 'n\n', 'utf8');
        }
        runGit(repo, ['add', '.']);
        runGit(repo, ['commit', '-m', 'packages']);
        const small = { maxNestedGitScanDirs: 3 };
        // Control: the SAME repository with the default budget is clean and capturable.
        assert.equal(await checkGitClean(repo), true);
        const defaultBase = await captureWorkspaceBaseline(repo);
        assert.equal(defaultBase.nestedGitScanTruncated, false);
        assert.equal(defaultBase.nestedGitNonNodeModulesTruncated, false);

        await assert.rejects(
          () => captureWorkspaceBaseline(repo, small),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('workspace_scan_dir_limit_exceeded'),
          'R9: captureWorkspaceBaseline must stop before Git on primary workspace dir budget',
        );
        // Verification route for the SAME primary directory budget (baseline captured with the
        // default budget, nothing changed in the tree): attributable, before recapture.
        await assert.rejects(
          () => verifyAllowPaths(repo, defaultBase, ['src'], small),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'SNAPSHOT_LIMIT_EXCEEDED' &&
            err.message.includes('workspace_scan_dir_limit_exceeded'),
          'R9: verifyAllowPaths must stop before Git on primary workspace dir budget',
        );
        // (`checkGitClean` exposes no budget knob; its gate is proven with DEFAULT knobs in (B).)
      }
      // ---- (A2) Entry budget through verification: baseline captured with the default budget,
      //          then verified with a tiny entry budget.
      {
        const repo = path.join(tmpBase, 'ws-entries');
        initGitRepo(repo);
        // 4 committed files at the root: the default-budget control stays clean.
        for (let i = 1; i <= 4; i += 1) {
          fs.writeFileSync(path.join(repo, `root_${i}.txt`), 'r\n', 'utf8');
        }
        runGit(repo, ['add', '.']);
        runGit(repo, ['commit', '-m', 'root files']);
        const cleanBase = await captureWorkspaceBaseline(repo);
        assert.equal(cleanBase.gitStatusClean, true);
        // Verification with a tiny entry budget: root (1 dir) + 4 files + .git(skip) + src... exceeds 3.
        await assert.rejects(
          () => verifyAllowPaths(repo, cleanBase, ['src'], { maxNestedGitScanEntries: 3 }),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'SNAPSHOT_LIMIT_EXCEEDED' &&
            err.message.includes('workspace_scan_entry_limit_exceeded'),
          'R9: verifyAllowPaths must stop before Git on primary workspace entry budget',
        );
        // Default budget: nothing changed -> clean.
        const cleanRes = await verifyAllowPaths(repo, cleanBase, ['src']);
        assert.equal(cleanRes.ok, true);
      }

      // ---- (B) Depth budget with DEFAULT knobs: a benign 70-level nested directory in the
      //          workspace (DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH = 64) leaves deeper levels unexamined.
      {
        const repo = path.join(tmpBase, 'ws-depth');
        initGitRepo(repo);
        let deep = repo;
        for (let i = 1; i <= 70; i += 1) {
          deep = path.join(deep, `d${i}`);
        }
        fs.mkdirSync(deep, { recursive: true });
        fs.writeFileSync(path.join(deep, 'leaf.txt'), 'l\n', 'utf8');
        await assert.rejects(
          () => captureWorkspaceBaseline(repo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('workspace_scan_depth_exceeded'),
          'R9: captureWorkspaceBaseline must stop before Git on primary workspace depth budget',
        );
        await assert.rejects(
          () => checkGitClean(repo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('workspace_scan_depth_exceeded'),
          'R9: checkGitClean must stop before Git on primary workspace depth budget',
        );
      }

      // ---- (B2) cwd deeper than the pre-discovery ancestor hop budget (128) INSIDE a repository:
      //          Git's discovery would climb through unexamined ancestors -> capture / check stop.
      //          (The pre-discovery sweep precedes the workspace sweep, so it reports first.)
      {
        const repo = path.join(tmpBase, 'ws-ancestors');
        initGitRepo(repo);
        let deepCwd = repo;
        for (let i = 1; i <= 130; i += 1) {
          deepCwd = path.join(deepCwd, 'a');
        }
        fs.mkdirSync(deepCwd, { recursive: true });
        await assert.rejects(
          () => captureWorkspaceBaseline(deepCwd),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('ancestor_scan_depth_exceeded'),
          'R9: captureWorkspaceBaseline must stop before Git when the cwd ancestor chain is unexamined',
        );
        await assert.rejects(
          () => checkGitClean(deepCwd),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('ancestor_scan_depth_exceeded'),
          'R9: checkGitClean must stop before Git when the cwd ancestor chain is unexamined',
        );
      }

      // ---- (B3) Pre-discovery ancestor chain (NO repository found within 128 levels): the
      //          remaining ancestors Git's discovery would climb are UNEXAMINED -> stop.
      {
        let noRepo = tmpBase;
        for (let i = 1; i <= 130; i += 1) {
          noRepo = path.join(noRepo, 'n');
        }
        fs.mkdirSync(noRepo, { recursive: true });
        await assert.rejects(
          () => captureWorkspaceBaseline(noRepo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('ancestor_scan_depth_exceeded'),
          'R9: captureWorkspaceBaseline must stop before Git when pre-discovery ancestors are unexamined',
        );
        await assert.rejects(
          () => checkGitClean(noRepo),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('ancestor_scan_depth_exceeded'),
          'R9: checkGitClean must stop before Git when pre-discovery ancestors are unexamined',
        );
      }

      // ---- (C) Deliberate deferral, IGNORED: a bulky Git-ignored `node_modules` tree over the
      //          directory budget keeps `truncated === true` but is not Git-visible ->
      //          capture / verify stay clean.
      {
        const repo = path.join(tmpBase, 'ws-deferred');
        initGitRepo(repo);
        fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
        runGit(repo, ['add', '.gitignore']);
        runGit(repo, ['commit', '-m', 'ignore node_modules']);
        for (let i = 1; i <= 8; i += 1) {
          fs.mkdirSync(path.join(repo, 'node_modules', `pkg-${i}`), { recursive: true });
          fs.writeFileSync(path.join(repo, 'node_modules', `pkg-${i}`, 'index.js'), '', 'utf8');
        }
        const tiny = { maxNestedGitScanDirs: 4 };
        const base = await captureWorkspaceBaseline(repo, tiny);
        assert.equal(
          base.nestedGitScanTruncated,
          true,
          'deferred node_modules still reports truncation',
        );
        assert.equal(base.nestedGitNonNodeModulesTruncated, false);
        assert.equal(base.gitStatusClean, true);
        const res = await verifyAllowPaths(repo, base, ['src'], tiny);
        assert.equal(
          res.ok,
          true,
          `ignored deferred node_modules must not fail the turn: ${JSON.stringify(res.violations)}`,
        );
      }

      // ---- (D) Deliberate deferral, UNIGNORED: the same bulky tree is Git-visible (untracked,
      //          not ignored) and left unexamined -> decline automatic allow before Git.
      {
        const repo = path.join(tmpBase, 'ws-deferred-unignored');
        initGitRepo(repo);
        for (let i = 1; i <= 8; i += 1) {
          fs.mkdirSync(path.join(repo, 'node_modules', `pkg-${i}`), { recursive: true });
          fs.writeFileSync(path.join(repo, 'node_modules', `pkg-${i}`, 'index.js'), '', 'utf8');
        }
        const tiny = { maxNestedGitScanDirs: 4 };
        await assert.rejects(
          () => captureWorkspaceBaseline(repo, tiny),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'GIT_COMMAND_FAILED' &&
            err.message.includes('workspace_scan_deferred_unignored'),
          'R9: unignored unexamined deferred subtree must stop capture before Git',
        );
        // With a complete scan (default budget) the same tree is fine: baseline, then verify
        // with the tiny budget declines with the attributable reason.
        const complete = await captureWorkspaceBaseline(repo);
        assert.equal(complete.nestedGitScanTruncated, false);
        await assert.rejects(
          () => verifyAllowPaths(repo, complete, ['src'], tiny),
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === 'SNAPSHOT_LIMIT_EXCEEDED' &&
            err.message.includes('workspace_scan_deferred_unignored'),
          'R9: unignored unexamined deferred subtree must stop verify before Git',
        );
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 9 regressions (F13): supplied roots resolve in physical component order (symlink before `..`), missing / non-Git behaviour preserved', async () => {
    const tmpBase = makeTempDir('ad-m4-r9-f13-root-');
    try {
      const missing = path.join(tmpBase, 'does-not-exist');
      if (isPosixPlatform()) {
        // tmpBase/phys is a Git repository with a plain subdirectory `child`; tmpBase/lex/link ->
        // ../phys/child (relative symlink). `lex/link/..` is lexically `lex` (a NON-Git directory)
        // but physically `phys` (the repository): kernel order expands the link first.
        const phys = path.join(tmpBase, 'phys');
        const lex = path.join(tmpBase, 'lex');
        initGitRepo(phys);
        fs.mkdirSync(path.join(phys, 'child'), { recursive: true });
        fs.mkdirSync(lex, { recursive: true });
        fs.symlinkSync(path.join('..', 'phys', 'child'), path.join(lex, 'link'));
        const spelledRoot = `${lex}/link/..`;
        // Lexical collapse would yield tmpBase/lex (a NON-Git directory); kernel order yields
        // tmpBase/phys (the repository). All three entry points must see the physical root.
        const viaSpelling = await captureWorkspaceBaseline(spelledRoot);
        assert.equal(
          viaSpelling.mode,
          'git',
          'supplied root must resolve in kernel component order',
        );
        assert.equal(viaSpelling.realCwd, fs.realpathSync(phys));
        assert.equal(viaSpelling.gitTopLevel, fs.realpathSync(phys));
        // Lexical parent really is a non-Git directory (control proving the fixture discriminates).
        const lexical = await captureWorkspaceBaseline(lex);
        assert.equal(lexical.mode, 'directory_snapshot');
        // checkGitClean: physical root is clean; the lexical directory is not a repository.
        assert.equal(await checkGitClean(spelledRoot), true);
        await assert.rejects(() => checkGitClean(lex));
        // verify: baseline via the physical spelling; a read-only turn stays clean through the
        // same spelling, and the lexical directory baseline still mismatches a Git verification.
        const cleanViaSpelling = await verifyAllowPaths(spelledRoot, viaSpelling, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(cleanViaSpelling.ok, true, JSON.stringify(cleanViaSpelling.violations));
        await assert.rejects(
          () =>
            verifyAllowPaths(spelledRoot, lexical, [], {
              readOnly: true,
              allowWholeWorkspace: true,
            }),
          (err: unknown) => err instanceof SandboxError && err.code === 'BASELINE_MISMATCH',
        );

        // RELATIVE supplied roots: the same spelling expressed relative to the process cwd must
        // resolve to the same physical root through all three entry points. The relative spelling
        // keeps its `link/..` components (anchored by concatenation, never `path.resolve`, which
        // would collapse `link/..` to the lexical parent BEFORE the kernel expands the link).
        assert.equal(
          fs.realpathSync.native(process.cwd()),
          process.cwd(),
          'process.cwd() must be physical for the relative-root fixture',
        );
        const relLex = path.relative(process.cwd(), lex);
        const relSpelledRoot = `${relLex}/link/..`;
        const relViaSpelling = await captureWorkspaceBaseline(relSpelledRoot);
        assert.equal(
          relViaSpelling.mode,
          'git',
          'relative supplied root must resolve in kernel component order',
        );
        assert.equal(relViaSpelling.realCwd, fs.realpathSync(phys));
        assert.equal(relViaSpelling.gitTopLevel, fs.realpathSync(phys));
        // The lexical parent of the relative spelling is still the non-Git directory (control).
        const relLexical = await captureWorkspaceBaseline(relLex);
        assert.equal(relLexical.mode, 'directory_snapshot');
        assert.equal(await checkGitClean(relSpelledRoot), true, 'relative physical root is clean');
        await assert.rejects(() => checkGitClean(relLex));
        const relCleanViaSpelling = await verifyAllowPaths(relSpelledRoot, viaSpelling, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(relCleanViaSpelling.ok, true, JSON.stringify(relCleanViaSpelling.violations));
        await assert.rejects(
          () =>
            verifyAllowPaths(relSpelledRoot, relLexical, [], {
              readOnly: true,
              allowWholeWorkspace: true,
            }),
          (err: unknown) => err instanceof SandboxError && err.code === 'BASELINE_MISMATCH',
        );
      }

      // Missing root behaviour preserved (capture: INVALID_PATH; checkGitClean surfaces Git failure).
      await assert.rejects(
        () => captureWorkspaceBaseline(missing),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === 'INVALID_PATH',
      );
      await assert.rejects(() => checkGitClean(missing));
      const relMissing = path.relative(process.cwd(), missing);
      await assert.rejects(
        () => captureWorkspaceBaseline(relMissing),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === 'INVALID_PATH',
      );
      await assert.rejects(() => checkGitClean(relMissing));
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Iteration 9 regressions (F13): ADR 0004 other-checkout branch attribution is scope-stable across topology changes and main/linked writers', async () => {
    const tmpBase = makeTempDir('ad-m4-r9-f13-refs-');
    try {
      const commitIn = (wt: string, file: string, msg: string): void => {
        fs.writeFileSync(path.join(wt, file), `${msg}\n`, 'utf8');
        runGit(wt, ['add', file]);
        runGit(wt, ['commit', '-m', msg]);
      };
      const refsViolation = (res: {
        readonly violations: ReadonlyArray<{ readonly reason: string; readonly path: string }>;
      }): boolean =>
        res.violations.some((v) => v.reason === 'read_only_violation' && v.path === '.git/refs');

      // ---- (A) MAIN checkout under review, LINKED sibling advances (reviewer 2 finding 2).
      {
        const mainRepo = path.join(tmpBase, 'refs-main');
        const linked = path.join(tmpBase, 'refs-linked');
        initGitRepo(mainRepo);
        runGit(mainRepo, ['worktree', 'add', '-b', 'linked-branch', linked]);
        const mainBase = await captureWorkspaceBaseline(mainRepo);
        const mainParsed = parseScopedRefsDigestForTest(mainBase.refsDigest ?? '');
        assert.deepEqual(
          [...mainParsed.owned].sort(),
          ['refs/heads/linked-branch'],
          JSON.stringify(mainParsed),
        );
        assert.deepEqual(
          [...mainParsed.heads.keys()].sort(),
          ['refs/heads/linked-branch', 'refs/heads/main'],
          JSON.stringify(mainParsed),
        );
        assert.equal(
          mainParsed.owned.has('refs/heads/main'),
          false,
          'main reader must never exclude its own branch',
        );
        commitIn(linked, 'linked.txt', 'linked advance');
        const res = await verifyAllowPaths(mainRepo, mainBase, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(res),
          false,
          `R9: linked advance must not be attributed to main: ${JSON.stringify(res.violations)}`,
        );
        assert.equal(
          res.ok,
          true,
          `R9: main read-only turn stays clean: ${JSON.stringify(res.violations)}`,
        );
        // Control: the main checkout's OWN branch advance is still attributed.
        const mainBase2 = await captureWorkspaceBaseline(mainRepo);
        commitIn(mainRepo, 'own.txt', 'own advance');
        const ownRes = await verifyAllowPaths(mainRepo, mainBase2, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(ownRes),
          true,
          'R9: own (main) branch advance must be attributed',
        );
        runGit(mainRepo, ['worktree', 'remove', '--force', linked]);
      }

      // ---- (B) LINKED checkout under review, MAIN checkout advances (reviewer 2 finding 2).
      {
        const mainRepo = path.join(tmpBase, 'refs-main2');
        const linked = path.join(tmpBase, 'refs-linked2');
        initGitRepo(mainRepo);
        runGit(mainRepo, ['worktree', 'add', '-b', 'ro-branch', linked]);
        const roBase = await captureWorkspaceBaseline(linked);
        const linkedParsed = parseScopedRefsDigestForTest(roBase.refsDigest ?? '');
        assert.deepEqual(
          [...linkedParsed.owned].sort(),
          ['refs/heads/main'],
          'linked reader must mark the MAIN checkout branch as owned',
        );
        assert.equal(
          linkedParsed.owned.has('refs/heads/ro-branch'),
          false,
          'linked reader must never exclude its own branch',
        );
        commitIn(mainRepo, 'main.txt', 'main advance');
        const res = await verifyAllowPaths(linked, roBase, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(res),
          false,
          `R9: main advance must not be attributed to linked: ${JSON.stringify(res.violations)}`,
        );
        assert.equal(
          res.ok,
          true,
          `R9: linked read-only turn stays clean: ${JSON.stringify(res.violations)}`,
        );
      }

      // ---- (C) Topology change DURING the turn in a LINKED reader (wtA): creation / retirement /
      //          re-checkout of OTHER checkouts with no owned-ref change attributed to wtA, while
      //          wtA's OWN branch stays protected across the same topology change.
      {
        const mainRepo = path.join(tmpBase, 'refs-topo');
        const wtA = path.join(tmpBase, 'refs-topo-a');
        const wtB = path.join(tmpBase, 'refs-topo-b');
        const wtC = path.join(tmpBase, 'refs-topo-c');
        const wtD = path.join(tmpBase, 'refs-topo-d');
        initGitRepo(mainRepo);
        // Legal punctuation in a branch name (comma, `#`, space-free) proves the scope encoding
        // is invertible (NUL-separated), not a legal-separator split.
        runGit(mainRepo, ['worktree', 'add', '-b', 'topo,a#1', wtA]);
        runGit(mainRepo, ['worktree', 'add', '-b', 'topo-b', wtB]);
        const aBase = await captureWorkspaceBaseline(wtA);
        const topoParsed = parseScopedRefsDigestForTest(aBase.refsDigest ?? '');
        // Legal punctuation (`topo,a#1`) round-trips: the encoding is NUL-separated, not a
        // legal-separator split.
        assert.deepEqual(
          [...topoParsed.owned].sort(),
          ['refs/heads/main', 'refs/heads/topo-b'],
          `scope must list exactly the other checkouts: ${JSON.stringify(topoParsed)}`,
        );
        assert.ok(
          topoParsed.heads.has('refs/heads/topo,a#1'),
          'punctuated own branch must be snapshotted verbatim',
        );

        // (C1) Topology-only creation control: the branch is PRE-CREATED before the baseline and
        //      the worktree is only REGISTERED during the turn (no ref value change at all).
        runGit(mainRepo, ['branch', 'topo-c']);
        const aBasePre = await captureWorkspaceBaseline(wtA);
        runGit(mainRepo, ['worktree', 'add', wtC, 'topo-c']);
        const registered = await verifyAllowPaths(wtA, aBasePre, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(registered),
          false,
          `R9: registering a worktree on a pre-existing branch must not be attributed: ${JSON.stringify(registered.violations)}`,
        );
        assert.equal(
          registered.ok,
          true,
          `R9: benign worktree registration must keep the read-only turn clean: ${JSON.stringify(registered.violations)}`,
        );

        // (C2) Creation with a NEW branch during the turn (`worktree add -b`): the new branch is
        //      owned by the other checkout -> tolerated (not attributed to wtA).
        const aBase2 = await captureWorkspaceBaseline(wtA);
        runGit(mainRepo, ['worktree', 'add', '-b', 'topo-d', wtD]);
        const created = await verifyAllowPaths(wtA, aBase2, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(created),
          false,
          `R9: worktree creation with a new branch must not be attributed: ${JSON.stringify(created.violations)}`,
        );
        assert.equal(
          created.ok,
          true,
          `R9: benign worktree creation must keep the read-only turn clean: ${JSON.stringify(created.violations)}`,
        );

        // (C3) Retirement during the turn (branch kept): not attributed.
        const aBase3 = await captureWorkspaceBaseline(wtA);
        runGit(mainRepo, ['worktree', 'remove', '--force', wtD]);
        const retired = await verifyAllowPaths(wtA, aBase3, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(retired),
          false,
          `R9: worktree retirement must not be attributed: ${JSON.stringify(retired.violations)}`,
        );
        assert.equal(retired.ok, true, JSON.stringify(retired.violations));

        // (C4) Existing UNOWNED branch newly checked out AND advanced by the sibling during the
        //      turn: owned by the other checkout at verification -> not attributed.
        runGit(mainRepo, ['branch', 'existing-unowned']);
        const aBase4 = await captureWorkspaceBaseline(wtA);
        runGit(mainRepo, ['worktree', 'add', wtD, 'existing-unowned']);
        commitIn(wtD, 'newly_owned.txt', 'existing branch newly checked out and advanced');
        const newlyOwned = await verifyAllowPaths(wtA, aBase4, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(newlyOwned),
          false,
          `R9: existing branch newly checked out by a sibling must not be attributed: ${JSON.stringify(newlyOwned.violations)}`,
        );
        assert.equal(
          newlyOwned.ok,
          true,
          `R9: sibling advance on a newly-owned branch must keep the read-only turn clean: ${JSON.stringify(newlyOwned.violations)}`,
        );

        // (C5) Linked reader's OWN branch across the same topology change: still attributed.
        const aBase5 = await captureWorkspaceBaseline(wtA);
        runGit(mainRepo, ['worktree', 'add', '-b', 'topo-e', path.join(tmpBase, 'refs-topo-e')]);
        commitIn(wtA, 'own.txt', 'own advance across topology change');
        const ownAcross = await verifyAllowPaths(wtA, aBase5, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(ownAcross),
          true,
          'R9: linked reader own branch change must be attributed across a topology change',
        );

        // (C6) Control: a NEW unowned branch created by the reviewed turn is still attributed.
        const aBase6 = await captureWorkspaceBaseline(wtA);
        runGit(wtA, ['branch', 'unowned-new']);
        const unownedRes = await verifyAllowPaths(wtA, aBase6, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(
          refsViolation(unownedRes),
          true,
          'R9: unowned branch creation must be attributed',
        );
        runGit(wtA, ['branch', '-D', 'unowned-new']);
        // Control: a tag created during the turn is still attributed.
        const aBase7 = await captureWorkspaceBaseline(wtA);
        runGit(wtA, ['tag', 'r9-during-turn']);
        const tagRes = await verifyAllowPaths(wtA, aBase7, [], {
          readOnly: true,
          allowWholeWorkspace: true,
        });
        assert.equal(refsViolation(tagRes), true, 'R9: tag creation must be attributed');
      }

      // ---- (D) Legacy persisted baseline: a single full hash produced by the previous release
      //          (`56deee7` format: raw `for-each-ref` output + sorted extra loose/pseudo refs, no
      //          scope) is still accepted on an unchanged repository (in a MAIN and in a LINKED
      //          reader), and real drift is still attributed.
      {
        for (const linkedReader of [false, true]) {
          const mainRepo = path.join(tmpBase, linkedReader ? 'refs-legacy-main' : 'refs-legacy');
          initGitRepo(mainRepo);
          let reader = mainRepo;
          if (linkedReader) {
            reader = path.join(tmpBase, 'refs-legacy-linked');
            runGit(mainRepo, ['worktree', 'add', '-b', 'legacy-ro', reader]);
          }
          const current = await captureWorkspaceBaseline(reader);
          assert.ok(current.gitDir !== null && current.gitCommonDir !== null);
          const legacyDigest = legacyFullRefsDigest(reader, current.gitDir, current.gitCommonDir);
          assert.match(legacyDigest, /^[0-9a-f]{64}$/);
          assert.notEqual(
            legacyDigest,
            current.refsDigest,
            'legacy recipe must differ from the scoped encoding',
          );
          // Serialize the baseline the way the older release did (full hash, no scope).
          const legacyBaseline = { ...current, refsDigest: legacyDigest };
          const legacyRes = await verifyAllowPaths(reader, legacyBaseline, [], {
            readOnly: true,
            allowWholeWorkspace: true,
          });
          assert.equal(
            refsViolation(legacyRes),
            false,
            `R9: legacy full-hash baseline must be accepted unchanged (${linkedReader ? 'linked' : 'main'}): ${JSON.stringify(legacyRes.violations)}`,
          );
          assert.equal(legacyRes.ok, true);
          // Real drift (tag) under a legacy baseline is still attributed.
          runGit(reader, ['tag', linkedReader ? 'legacy-drift-linked' : 'legacy-drift']);
          const legacyDriftRes = await verifyAllowPaths(reader, legacyBaseline, [], {
            readOnly: true,
            allowWholeWorkspace: true,
          });
          assert.equal(
            refsViolation(legacyDriftRes),
            true,
            'R9: legacy baseline must still attribute real drift',
          );
        }
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('AUD-P0-03 & AUD-P0-05: writes explicit Codex approval_policy/sandbox_mode and OpenCode permission rules across modes', async () => {
    assert.deepEqual(resolveCodexSandboxPolicy({ disableAllTools: true }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'read-only',
    });
    assert.deepEqual(resolveCodexSandboxPolicy({ workspaceBound: false }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'read-only',
    });
    assert.deepEqual(resolveCodexSandboxPolicy({ readOnly: true, trustMode: 'full_trust' }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'read-only',
    });
    assert.deepEqual(resolveCodexSandboxPolicy({ trustMode: 'strict' }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
    });
    assert.deepEqual(resolveCodexSandboxPolicy({ trustMode: 'sandbox_smart' }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
    });
    assert.deepEqual(resolveCodexSandboxPolicy({ trustMode: 'full_trust' }), {
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
    });

    assert.deepEqual(resolveOpenCodePermissionConfig({ disableAllTools: true }), { '*': 'deny' });
    assert.deepEqual(resolveOpenCodePermissionConfig({ workspaceBound: false }), {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      read: 'deny',
      glob: 'deny',
      grep: 'deny',
      list: 'deny',
      external_directory: 'deny',
    });
    assert.deepEqual(resolveOpenCodePermissionConfig({ readOnly: true, trustMode: 'full_trust' }), {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      external_directory: 'deny',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    });
    assert.equal(resolveOpenCodePermissionConfig({ trustMode: 'strict' })['edit'], 'ask');
    assert.equal(resolveOpenCodePermissionConfig({ trustMode: 'sandbox_smart' })['edit'], 'ask');
    assert.equal(resolveOpenCodePermissionConfig({ trustMode: 'full_trust' })['edit'], 'allow');
    assert.equal(resolveOpenCodePermissionConfig({ trustMode: 'full_trust' })['bash'], 'ask');

    const tomlRo = buildCodexConfigToml({
      mcpServerName: 'agent-delegate',
      sessionMcpToken: 'a'.repeat(64),
      mcpRefs: [],
      systemPromptPath: '/tmp/sys.md',
      systemPromptContent: 'hi',
      readOnly: true,
    });
    assert.ok(tomlRo.includes('approval_policy = "on-request"'));
    assert.ok(tomlRo.includes('sandbox_mode = "read-only"'));

    const ocStrict = buildOpenCodeConfig({
      mcpServerName: 'agent-delegate',
      sessionMcpToken: 'a'.repeat(64),
      mcpRefs: [],
      systemPromptPath: '/tmp/sys.md',
      systemPromptContent: 'hi',
      trustMode: 'strict',
    });
    assert.deepEqual(
      ocStrict['permission'],
      resolveOpenCodePermissionConfig({ trustMode: 'strict' }),
    );

    const tmpBase = makeTempDir('ad-m1-sandbox-pol-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken });
      const mounted = await mounter.mountOverlay({
        sessionId: 'sess_ro_policy',
        readOnly: true,
        trustMode: 'sandbox_smart',
        workspaceBound: true,
      });
      const codexToml = fs.readFileSync(mounted.codexConfigPath, 'utf8');
      assert.ok(codexToml.includes('approval_policy = "on-request"'));
      assert.ok(codexToml.includes('sandbox_mode = "read-only"'));
      const ocJson = JSON.parse(fs.readFileSync(mounted.opencodeConfigPath, 'utf8')) as {
        permission: Record<string, string>;
      };
      assert.equal(ocJson.permission['edit'], 'deny');
      assert.equal(ocJson.permission['bash'], 'deny');
      assert.equal(ocJson.permission['read'], 'allow');
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Real-world nested Git repo regression: nested .git with full 256 objects/00..ff fanout, remote branch namespaces, and logs succeeds on all three entry points', async () => {
    const tmpBase = makeTempDir('ad-nested-git-realworld-');
    try {
      const repo = path.join(tmpBase, 'circus');
      initGitRepo(repo);

      // Replicate a real workspace containing a nested Git repo (`ora-space/claude-code-agent/.git`)
      // with all 256 loose-object fanout buckets (`objects/00`..`ff`), remote branch namespaces,
      // and reflogs (`logs/refs/remotes/origin/refactor`).
      const nested = path.join(repo, 'ora-space', 'claude-code-agent');
      fs.mkdirSync(nested, { recursive: true });
      runGit(nested, ['init', '-q']);
      fs.writeFileSync(path.join(nested, 'README.md'), 'nested\n', 'utf8');
      runGit(nested, ['add', 'README.md']);
      runGit(nested, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-q',
        '-m',
        'nested init',
      ]);

      fs.mkdirSync(path.join(nested, '.git', 'refs', 'remotes', 'origin', 'refactor'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(nested, '.git', 'refs', 'remotes', 'origin', 'refactor', 'v2'),
        `${runGit(nested, ['rev-parse', 'HEAD']).trim()}\n`,
        'utf8',
      );
      fs.mkdirSync(path.join(nested, '.git', 'logs', 'refs', 'remotes', 'origin', 'refactor'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(nested, '.git', 'logs', 'refs', 'remotes', 'origin', 'refactor', 'v2'),
        '0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 Test <t@e> 1 +0000\tclone\n',
        'utf8',
      );
      for (let i = 0; i < 256; i += 1) {
        fs.mkdirSync(path.join(nested, '.git', 'objects', i.toString(16).padStart(2, '0')), {
          recursive: true,
        });
      }

      // First verify nested repo alone (exact repro of `circus/ora-space/claude-code-agent/.git`).
      assert.equal(
        await checkGitClean(repo),
        false,
        'untracked nested repo makes outer repo dirty, not throwing',
      );
      const baselineNestedOnly = await captureWorkspaceBaseline(repo);
      assert.equal(baselineNestedOnly.mode, 'git');
      assert.ok(baselineNestedOnly.nestedGitEntries.has('ora-space/claude-code-agent/.git'));
      const verifyNestedOnly = await verifyAllowPaths(repo, baselineNestedOnly, [], {
        allowWholeWorkspace: true,
      });
      assert.equal(
        verifyNestedOnly.ok,
        true,
        `expected clean verifyAllowPaths with nested repo, got ${JSON.stringify(verifyNestedOnly.violations)}`,
      );

      // Next verify primary repo with 8 submodules having 256 loose-object fanout buckets each
      // doesn't falsely trip the primary `.git` scan dir limit.
      for (let m = 0; m < 8; m += 1) {
        const modObj = path.join(repo, '.git', 'modules', `sub_${m}`, 'objects');
        for (let i = 0; i < 256; i += 1) {
          fs.mkdirSync(path.join(modObj, i.toString(16).padStart(2, '0')), { recursive: true });
        }
      }

      assert.equal(
        await checkGitClean(repo),
        false,
        'untracked nested repo + submodules must not throw',
      );
      const baseline = await captureWorkspaceBaseline(repo);
      assert.equal(baseline.mode, 'git');
      assert.ok(baseline.nestedGitEntries.has('ora-space/claude-code-agent/.git'));

      const verifyRes = await verifyAllowPaths(repo, baseline, [], { allowWholeWorkspace: true });
      assert.equal(
        verifyRes.ok,
        true,
        `expected clean verifyAllowPaths, got ${JSON.stringify(verifyRes.violations)}`,
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('Real-world large repo regression: git-ignored top-level dirs are deferred past primary budget and bulk untracked files (>2000) still detect edits via stat-cache', async () => {
    const tmpBase = makeTempDir('ad-large-repo-realworld-');
    try {
      // (A) Massive gitignored top-level directory (`/ora-space/`) with 600 subdirs must NOT
      //     exhaust the primary workspace directory budget even under a tight primary cap.
      const repo = path.join(tmpBase, 'circus-like');
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, '.gitignore'), '/ora-space/\n', 'utf8');
      runGit(repo, ['add', '.gitignore']);
      runGit(repo, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-q',
        '-m',
        'ignore ora-space',
      ]);

      for (let i = 0; i < 600; i += 1) {
        fs.mkdirSync(path.join(repo, 'ora-space', `pkg_${String(i).padStart(4, '0')}`), {
          recursive: true,
        });
      }
      fs.mkdirSync(path.join(repo, 'src', 'app'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'app', 'index.ts'), 'export const x = 1;\n', 'utf8');

      // Primary dir budget of 20 easily covers root + src + src/app, while 600 dirs in ignored
      // `ora-space/` are deferred and verified via `git check-ignore`.
      const tightBase = await captureWorkspaceBaseline(repo, { maxNestedGitScanDirs: 20 });
      assert.equal(tightBase.mode, 'git');
      assert.equal(tightBase.nestedGitScanTruncated, true);
      assert.equal(tightBase.nestedGitNonNodeModulesTruncated, false);
      const tightVer = await verifyAllowPaths(repo, tightBase, [], {
        readOnly: true,
        maxNestedGitScanDirs: 20,
      });
      assert.equal(
        tightVer.ok,
        true,
        `expected clean readOnly verify, got ${JSON.stringify(tightVer.violations)}`,
      );

      // (B) Bulk untracked files (>2000) switch untracked entries to stat-cache fingerprinting
      //     yet still detect edits to existing untracked files and new files in readOnly mode.
      const bulkDir = path.join(repo, 'bulk');
      fs.mkdirSync(bulkDir, { recursive: true });
      for (let i = 0; i < 2050; i += 1) {
        fs.writeFileSync(path.join(bulkDir, `f_${i}.txt`), 'v1\n', 'utf8');
      }
      const bulkBase = await captureWorkspaceBaseline(repo);
      assert.equal(bulkBase.mode, 'git');
      assert.ok(bulkBase.gitEntries.size >= 2050);

      const bulkCleanVer = await verifyAllowPaths(repo, bulkBase, [], { readOnly: true });
      assert.equal(
        bulkCleanVer.ok,
        true,
        `clean bulk untracked verify failed: ${JSON.stringify(bulkCleanVer.violations)}`,
      );

      // Mutate one untracked file -> MUST still be caught as a read_only_violation!
      fs.writeFileSync(path.join(bulkDir, 'f_42.txt'), 'v2-modified\n', 'utf8');
      const bulkDirtyVer = await verifyAllowPaths(repo, bulkBase, [], { readOnly: true });
      assert.equal(
        bulkDirtyVer.ok,
        false,
        'mutation of bulk untracked file must fail readOnly verification',
      );
      assert.ok(
        bulkDirtyVer.changedPaths.includes('bulk/f_42.txt'),
        `expected bulk/f_42.txt in changedPaths, got ${JSON.stringify(bulkDirtyVer.changedPaths)}`,
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
