import fs from 'node:fs';
import path from 'node:path';
import { AdapterIdSchema, SafeSessionIdSchema } from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  resolveSessionOverlayDir,
  type SessionOverlayRootKind,
  type StatePaths,
  StateRootSecurityError,
} from '../../config/index.js';
import {
  type AllowPathsVerifierLike,
  evaluatePostTurnAllowPathsWithFs,
  type PostTurnFsProbe,
} from '../../domain/allow-paths/path-policy.js';
import { captureWorkspaceBaseline } from './baseline-scanner.js';
import { verifyAllowPaths } from './workspace-allow-paths-verifier.js';
import { mountAuthSymlinks } from './auth-symlinks.js';
import { buildClaudeConfigOverlay } from './claude-config-overlay.js';
import { sanitizeChildEnv } from '../../config/env-sanitizer.js';
import { writeSandboxMcpConfigs } from './mcp-config.js';
import { assembleSystemPrompt } from './prompt-assembler.js';
import { mountSkills, safeRemoveOverlayDir } from './skill-mounter.js';
import type {
  AllowPathsVerificationResult,
  CaptureBaselineOptions,
  MountedOverlay,
  MountOverlayInput,
  SessionOverlayOptions,
  VerifyAllowPathsOptions,
  WorkspaceBaseline,
} from './types.js';

/**
 * Zero-pollution runtime configuration overlay (`<stateDir>/sessions/<sessionId>/`, mode `0700`).
 * Never writes, touches, or pollutes target repository or office folder directories.
 */
export class SessionOverlay {
  private readonly statePaths: StatePaths;
  private readonly defaultDaemonToken?: string;
  private readonly defaultUserHomeDir?: string;
  private readonly defaultAllowedSkillRoots?: readonly string[];
  private readonly defaultRootKind: SessionOverlayRootKind;

  constructor(options: SessionOverlayOptions) {
    this.statePaths = options.statePaths;
    this.defaultRootKind = options.defaultRootKind ?? 'sessions';
    if (options.daemonToken !== undefined) {
      this.defaultDaemonToken = options.daemonToken;
    }
    if (options.userHomeDir !== undefined) {
      this.defaultUserHomeDir = options.userHomeDir;
    }
    if (options.allowedSkillRoots !== undefined) {
      this.defaultAllowedSkillRoots = options.allowedSkillRoots;
    }
  }

  /**
   * Creates/refreshes an isolated `0700` session overlay directory containing persona/memory
   * prompts, validated `SKILL.md` junctions/symlinks, `0600` session-scoped MCP configs,
   * isolated `CLAUDE_CONFIG_DIR` (`claude-config/`) for `claude-code`, least-privilege
   * auth symlinks, and a token-scrubbed child process `env`.
   */
  async mountOverlay(input: MountOverlayInput): Promise<MountedOverlay> {
    const adapterId =
      input.adapterId !== undefined ? AdapterIdSchema.parse(input.adapterId) : undefined;
    const rootKind: SessionOverlayRootKind = input.rootKind ?? this.defaultRootKind;
    const daemonToken = input.daemonToken ?? this.defaultDaemonToken;
    const userHomeDir = input.userHomeDir ?? this.defaultUserHomeDir;
    const allowedSkillRoots = input.allowedSkillRoots ?? this.defaultAllowedSkillRoots;

    // 1. Validate sessionId and ensure parent dirs strictly parent-before-child without chmodding external ancestors.
    const overlayDir = resolveSessionOverlayDir(this.statePaths, input.sessionId, rootKind);
    const rootDir = this.statePaths.sessionsDir;

    const stateParentDir = path.dirname(this.statePaths.stateDir);
    if (stateParentDir !== this.statePaths.stateDir) {
      fs.mkdirSync(stateParentDir, { recursive: true });
    }
    ensurePrivateDirectory(this.statePaths.stateDir);
    ensurePrivateDirectory(rootDir);
    ensurePrivateDirectory(overlayDir);

    const realRootDir = fs.realpathSync(rootDir);
    const realOverlayDir = fs.realpathSync(overlayDir);
    assertPathContained(realRootDir, realOverlayDir);

    // 2. Create all 0700 overlay subdirectories.
    const skillsDir = path.join(overlayDir, 'skills');
    const scratchDir = path.join(overlayDir, 'scratch');
    const codexHomeDir = path.join(overlayDir, 'codex-home');
    const codexAgentsDir = path.join(codexHomeDir, '.agents');
    const codexSkillsDir = path.join(codexAgentsDir, 'skills');
    const opencodeConfigDir = path.join(overlayDir, 'opencode-config');
    const opencodeSkillsDir = path.join(opencodeConfigDir, 'skills');
    const opencodeDataDir = path.join(overlayDir, 'opencode-data');
    const opencodeDataSubdir = path.join(opencodeDataDir, 'opencode');
    const piAgentDir = path.join(overlayDir, 'pi-agent');
    const piSkillsDir = path.join(piAgentDir, 'skills');

    const subdirs = [
      skillsDir,
      scratchDir,
      codexHomeDir,
      codexAgentsDir,
      codexSkillsDir,
      opencodeConfigDir,
      opencodeSkillsDir,
      opencodeDataDir,
      opencodeDataSubdir,
      piAgentDir,
      piSkillsDir,
    ];
    for (const dir of subdirs) {
      ensurePrivateDirectory(dir);
    }

    // 3. Validate & mount SKILL.md junctions/symlinks across canonical and adapter skill directories.
    const mountedSkills = mountSkills({
      statePaths: this.statePaths,
      sandboxDir: overlayDir,
      ...(input.skillPaths !== undefined ? { skillInputs: input.skillPaths } : {}),
      ...(allowedSkillRoots !== undefined ? { allowedSkillRoots } : {}),
      mirrorTargetDirs: [skillsDir, codexSkillsDir, opencodeSkillsDir, piSkillsDir],
    });

    // 4. Assemble system-prompt.md (0600) strictly inside overlayDir.
    const systemPromptPath = path.join(overlayDir, 'system-prompt.md');
    const promptResult = assembleSystemPrompt({
      statePaths: this.statePaths,
      systemPromptPath,
      ...(input.personaPrompt !== undefined ? { personaPrompt: input.personaPrompt } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.workspaceMemory !== undefined ? { workspaceMemory: input.workspaceMemory } : {}),
      ...(input.workspaceMemoryPath !== undefined
        ? { workspaceMemoryPath: input.workspaceMemoryPath }
        : {}),
      ...(input.rosterAgentId !== undefined ? { rosterAgentId: input.rosterAgentId } : {}),
      ...(input.agentMemo !== undefined ? { agentMemo: input.agentMemo } : {}),
      ...(input.agentMemoPath !== undefined ? { agentMemoPath: input.agentMemoPath } : {}),
      ...(input.memoryBlocks !== undefined ? { memoryBlocks: input.memoryBlocks } : {}),
      ...(input.extraInstructions !== undefined
        ? { extraInstructions: input.extraInstructions }
        : {}),
      mountedSkills,
      ...(input.softBudgetBytes !== undefined ? { softBudgetBytes: input.softBudgetBytes } : {}),
      ...(input.onDemandDocs !== undefined ? { onDemandDocs: input.onDemandDocs } : {}),
    });

    // 5. Generate/validate sessionMcpToken and write 0600 MCP configs for Claude, OpenCode, Codex.
    const mcpConfigPath = path.join(overlayDir, 'mcp-config.json');
    const opencodeConfigPath = path.join(opencodeConfigDir, 'opencode.json');
    const codexConfigPath = path.join(codexHomeDir, 'config.toml');
    const piMcpConfigPath = path.join(piAgentDir, 'mcp.json');
    const piSessionPath = path.join(piAgentDir, 'session.jsonl');

    const resolvedMcpTransport =
      input.daemonMcpTransport ??
      (input.baseEnv?.['AGENT_DELEGATE_MCP_TRANSPORT']?.trim().toLowerCase() === 'stdio'
        ? 'stdio'
        : undefined);
    const mcpConfigs = writeSandboxMcpConfigs({
      mcpConfigPath,
      opencodeConfigPath,
      codexConfigPath,
      piMcpConfigPath,
      includeDaemonMcpForPi: input.mcpSessionRole === 'planner',
      systemPromptPath,
      systemPromptContent: promptResult.systemPromptContent,
      ...(adapterId !== undefined ? { adapterId } : {}),
      ...(userHomeDir !== undefined ? { userHomeDir } : {}),
      ...(input.mcpServerName !== undefined ? { mcpServerName: input.mcpServerName } : {}),
      ...(input.mcpUrl !== undefined ? { mcpUrl: input.mcpUrl } : {}),
      ...(input.mcpHubUrl !== undefined ? { mcpHubUrl: input.mcpHubUrl } : {}),
      ...(input.runToken !== undefined ? { runToken: input.runToken } : {}),
      ...(resolvedMcpTransport !== undefined ? { daemonMcpTransport: resolvedMcpTransport } : {}),
      ...(input.sessionMcpToken !== undefined ? { sessionMcpToken: input.sessionMcpToken } : {}),
      ...(daemonToken !== undefined ? { daemonToken } : {}),
      ...(input.mcpRefs !== undefined ? { mcpRefs: input.mcpRefs } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.disableAllTools !== undefined ? { disableAllTools: input.disableAllTools } : {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
      ...(input.readOnlyExtraDirs !== undefined && input.readOnlyExtraDirs.length > 0
        ? { readOnlyExtraDirs: input.readOnlyExtraDirs }
        : {}),
      ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
      ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
    });

    // 6. Symlink existing user auth files read-only (least-privilege scoped by adapterId).
    const authResult = mountAuthSymlinks({
      sandboxDir: overlayDir,
      ...(adapterId !== undefined ? { adapterId } : {}),
      ...(userHomeDir !== undefined ? { userHomeDir } : {}),
    });

    // 7. Build isolated <overlayDir>/claude-config/ for claude-code (or unspecified adapter).
    let claudeConfigDir: string | null = null;
    if (adapterId === undefined || adapterId === 'claude-code') {
      const claudeOverlay = buildClaudeConfigOverlay({
        overlayDir,
        ...(adapterId !== undefined ? { adapterId } : {}),
        ...(userHomeDir !== undefined ? { userHomeDir } : {}),
        mountedSkills,
      });
      claudeConfigDir = claudeOverlay.claudeConfigDir;
    }

    // 8. Build sanitized child environment stripping forbidden token vars and scrubbing secrets.
    const scrubbedSecrets = [
      ...(input.additionalSecretsToScrub ?? []),
      ...(input.runToken !== undefined ? [input.runToken] : []),
    ];
    const env = sanitizeChildEnv({
      ...(adapterId !== undefined ? { adapterId } : {}),
      ...(claudeConfigDir !== null ? { claudeConfigDir } : {}),
      codexHomeDir,
      opencodeConfigPath,
      opencodeConfigDir,
      opencodeDataDir,
      piAgentDir,
      ...(input.baseEnv !== undefined ? { baseEnv: input.baseEnv } : {}),
      ...(input.extraEnv !== undefined ? { extraEnv: input.extraEnv } : {}),
      ...(daemonToken !== undefined ? { daemonToken } : {}),
      sessionMcpToken: mcpConfigs.sessionMcpToken,
      ...(scrubbedSecrets.length > 0 ? { additionalSecretsToScrub: scrubbedSecrets } : {}),
    });

    return {
      sessionId: input.sessionId,
      rootKind,
      ...(adapterId !== undefined ? { adapterId } : {}),
      overlayDir,
      sandboxDir: overlayDir,
      scratchDir,
      skillsDir,
      systemPromptPath,
      systemPromptContent: promptResult.systemPromptContent,
      mcpConfigPath,
      claudeConfigDir,
      codexHomeDir,
      codexConfigPath,
      opencodeConfigDir,
      opencodeConfigPath,
      piAgentDir,
      piMcpConfigPath,
      piSessionPath,
      sessionMcpToken: mcpConfigs.sessionMcpToken,
      mcpServerName: mcpConfigs.mcpServerName,
      ...(mcpConfigs.mcpUrl !== undefined ? { mcpUrl: mcpConfigs.mcpUrl } : {}),
      mountedSkills,
      mountedSkillPaths: promptResult.budgetReport.mountedSkillPaths,
      budgetReport: promptResult.budgetReport,
      symlinkedAuthFiles: authResult.symlinkedAuthFiles,
      skippedAuthFiles: authResult.skippedAuthFiles,
      env,
    };
  }

  /**
   * Removes `<stateDir>/<rootKind>/<sessionId>/` safely via `safeRemoveOverlayDir()` without
   * recursing into NTFS Junctions or POSIX symlinks (leaving source skills & auth intact).
   * Returns `false` if already absent.
   */
  async disposeOverlay(
    sessionId: string,
    rootKind: SessionOverlayRootKind = this.defaultRootKind,
  ): Promise<boolean> {
    const overlayDir = resolveSessionOverlayDir(this.statePaths, sessionId, rootKind);
    const rootDir = this.statePaths.sessionsDir;

    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(overlayDir);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return false;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to dispose symlinked overlay directory: ${overlayDir}`,
        { targetPath: overlayDir },
      );
    }
    if (!lst.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Refusing to dispose non-directory overlay path: ${overlayDir}`,
        { targetPath: overlayDir },
      );
    }
    assertOwnedByCurrentUid(lst, overlayDir);

    const realRootDir = fs.realpathSync(rootDir);
    const realOverlayDir = fs.realpathSync(overlayDir);
    assertPathContained(realRootDir, realOverlayDir);

    return safeRemoveOverlayDir(overlayDir);
  }

  /**
   * Removes inactive session overlay directories safely while preserving all active sessions.
   */
  async cleanupStaleOverlays(
    activeSessionIds: ReadonlySet<string>,
    rootKind: SessionOverlayRootKind = this.defaultRootKind,
  ): Promise<readonly string[]> {
    const rootDir = this.statePaths.sessionsDir;
    let entries: string[];
    try {
      entries = fs.readdirSync(rootDir);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const removed: string[] = [];
    for (const entry of entries) {
      if (activeSessionIds.has(entry)) {
        continue;
      }
      if (!SafeSessionIdSchema.safeParse(entry).success) {
        continue;
      }
      const entryPath = path.join(rootDir, entry);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(entryPath);
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          continue;
        }
        throw err;
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        continue;
      }
      if (await this.disposeOverlay(entry, rootKind)) {
        removed.push(entry);
      }
    }
    return removed;
  }

  captureWorkspaceBaseline(
    cwd: string | null | undefined,
    opts?: CaptureBaselineOptions,
  ): Promise<WorkspaceBaseline> {
    return captureWorkspaceBaseline(cwd, opts);
  }

  verifyAllowPaths(
    cwd: string | null | undefined,
    baseline: WorkspaceBaseline,
    allowPaths: readonly string[],
    opts?: VerifyAllowPathsOptions,
  ): Promise<AllowPathsVerificationResult> {
    return verifyAllowPaths(cwd, baseline, allowPaths, opts);
  }

  verifyPostTurnAllowPaths<TBaseline>(opts: {
    readonly cwd: string | null | undefined;
    readonly baseline: TBaseline;
    readonly allowPaths: readonly string[];
    readonly readonlyPaths?: readonly string[];
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
    readonly verifier?: AllowPathsVerifierLike<TBaseline>;
  }): Promise<{
    readonly ok: boolean;
    readonly changedPaths: readonly string[];
    readonly outOfScopePaths: readonly string[];
  }> {
    const baseVerifier =
      opts.verifier ??
      (this.verifyAllowPaths.bind(this) as unknown as AllowPathsVerifierLike<TBaseline>);
    const ro = opts.readonlyPaths;
    const verifier: AllowPathsVerifierLike<TBaseline> = ro?.length
      ? (cwd, b, ap, vOpts) =>
          (baseVerifier as never as typeof verifyAllowPaths)(cwd, b as never, ap, {
            ...vOpts,
            readonlyPaths: ro,
          }) as never
      : baseVerifier;
    return evaluatePostTurnAllowPathsWithFs(
      {
        cwd: opts.cwd,
        baseline: opts.baseline,
        allowPaths: opts.allowPaths,
        ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
        ...(opts.disableAllTools !== undefined ? { disableAllTools: opts.disableAllTools } : {}),
        verifier,
      },
      overlayPostTurnFsProbe,
    );
  }
}

const overlayPostTurnFsProbe: PostTurnFsProbe = {
  resolveRealDirectory(absPath: string): string | null {
    try {
      const canonical = fs.realpathSync(absPath);
      return fs.statSync(canonical).isDirectory() ? canonical : null;
    } catch {
      return null;
    }
  },
  inspectEntry(absPath: string) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(absPath);
    } catch (err) {
      return getErrnoCode(err) === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
    }
    if (lst.isSymbolicLink()) {
      try {
        return { kind: 'symlink', realTarget: fs.realpathSync(absPath) };
      } catch {
        return { kind: 'symlink', realTarget: null };
      }
    }
    if (lst.isDirectory()) {
      let hasDotGit: boolean;
      try {
        fs.lstatSync(path.join(absPath, '.git'));
        hasDotGit = true;
      } catch {
        hasDotGit = false;
      }
      return { kind: 'directory', hasDotGit };
    }
    return { kind: 'other' };
  },
};
