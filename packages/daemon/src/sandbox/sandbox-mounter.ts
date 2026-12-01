import fs from 'node:fs';
import path from 'node:path';
import { AdapterIdSchema } from '@agent-delegate/shared';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  resolveSandboxDir,
  type StatePaths,
  StateRootSecurityError,
} from '../config/index.js';
import {
  captureWorkspaceBaseline,
  verifyAllowPaths,
} from './allow-paths-verifier.js';
import { mountAuthSymlinks } from './auth-symlinks.js';
import { sanitizeChildEnv } from './env-sanitizer.js';
import { writeSandboxMcpConfigs } from './mcp-config.js';
import { assembleSystemPrompt } from './prompt-assembler.js';
import { mountSkills } from './skill-mounter.js';
import type {
  AllowPathsVerificationResult,
  CaptureBaselineOptions,
  MountedSandbox,
  SandboxMounterOptions,
  SandboxMountSpec,
  VerifyAllowPathsOptions,
  WorkspaceBaseline,
} from './types.js';

/**
 * Zero-pollution external sandbox mounter (`<stateDir>/sandboxes/<sessionId>/`, mode `0700`).
 * Never writes, touches, or pollutes business repository directories.
 */
export class SandboxMounter {
  private readonly statePaths: StatePaths;
  private readonly defaultDaemonToken?: string;
  private readonly defaultUserHomeDir?: string;
  private readonly defaultAllowedSkillRoots?: readonly string[];

  constructor(options: SandboxMounterOptions) {
    this.statePaths = options.statePaths;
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
   * Creates/refreshes an isolated `0700` session sandbox directory containing persona/memory
   * prompts, validated `SKILL.md` symlinks, `0600` session-scoped MCP configs, least-privilege
   * read-only auth symlinks, and a token-scrubbed child process `env`.
   */
  async mountSession(spec: SandboxMountSpec): Promise<MountedSandbox> {
    const adapterId =
      spec.adapterId !== undefined ? AdapterIdSchema.parse(spec.adapterId) : undefined;
    const daemonToken = spec.daemonToken ?? this.defaultDaemonToken;
    const userHomeDir = spec.userHomeDir ?? this.defaultUserHomeDir;
    const allowedSkillRoots = spec.allowedSkillRoots ?? this.defaultAllowedSkillRoots;

    // 1. Validate sessionId and ensure parent dirs strictly parent-before-child without chmodding external ancestors.
    const sandboxDir = resolveSandboxDir(this.statePaths, spec.sessionId);

    const stateParentDir = path.dirname(this.statePaths.stateDir);
    if (stateParentDir !== this.statePaths.stateDir) {
      fs.mkdirSync(stateParentDir, { recursive: true });
    }
    ensurePrivateDirectory(this.statePaths.stateDir);
    ensurePrivateDirectory(this.statePaths.sandboxesDir);
    ensurePrivateDirectory(sandboxDir);

    const realSandboxesDir = fs.realpathSync(this.statePaths.sandboxesDir);
    const realSandboxDir = fs.realpathSync(sandboxDir);
    assertPathContained(realSandboxesDir, realSandboxDir);

    // 2. Create all 0700 sandbox subdirectories.
    const skillsDir = path.join(sandboxDir, 'skills');
    const scratchDir = path.join(sandboxDir, 'scratch');
    const codexHomeDir = path.join(sandboxDir, 'codex-home');
    const codexAgentsDir = path.join(codexHomeDir, '.agents');
    const codexSkillsDir = path.join(codexAgentsDir, 'skills');
    const opencodeConfigDir = path.join(sandboxDir, 'opencode-config');
    const opencodeSkillsDir = path.join(opencodeConfigDir, 'skills');
    const piAgentDir = path.join(sandboxDir, 'pi-agent');
    const piSkillsDir = path.join(piAgentDir, 'skills');

    const subdirs = [
      skillsDir,
      scratchDir,
      codexHomeDir,
      codexAgentsDir,
      codexSkillsDir,
      opencodeConfigDir,
      opencodeSkillsDir,
      piAgentDir,
      piSkillsDir,
    ];
    for (const dir of subdirs) {
      ensurePrivateDirectory(dir);
    }

    // 3. Validate & mount SKILL.md symlinks across canonical and adapter skill directories.
    const mountedSkills = mountSkills({
      statePaths: this.statePaths,
      sandboxDir,
      ...(spec.skillPaths !== undefined ? { skillInputs: spec.skillPaths } : {}),
      ...(allowedSkillRoots !== undefined ? { allowedSkillRoots } : {}),
      mirrorTargetDirs: [skillsDir, codexSkillsDir, opencodeSkillsDir, piSkillsDir],
    });

    // 4. Assemble system-prompt.md (0600) strictly inside sandboxDir.
    const systemPromptPath = path.join(sandboxDir, 'system-prompt.md');
    const promptResult = assembleSystemPrompt({
      statePaths: this.statePaths,
      systemPromptPath,
      ...(spec.personaPrompt !== undefined ? { personaPrompt: spec.personaPrompt } : {}),
      ...(spec.systemPrompt !== undefined ? { systemPrompt: spec.systemPrompt } : {}),
      ...(spec.workspaceId !== undefined ? { workspaceId: spec.workspaceId } : {}),
      ...(spec.workspaceMemory !== undefined ? { workspaceMemory: spec.workspaceMemory } : {}),
      ...(spec.workspaceMemoryPath !== undefined
        ? { workspaceMemoryPath: spec.workspaceMemoryPath }
        : {}),
      ...(spec.rosterAgentId !== undefined ? { rosterAgentId: spec.rosterAgentId } : {}),
      ...(spec.agentMemo !== undefined ? { agentMemo: spec.agentMemo } : {}),
      ...(spec.agentMemoPath !== undefined ? { agentMemoPath: spec.agentMemoPath } : {}),
      ...(spec.extraInstructions !== undefined ? { extraInstructions: spec.extraInstructions } : {}),
      mountedSkills,
    });

    // 5. Generate/validate sessionMcpToken and write 0600 MCP configs for Claude, OpenCode, Codex.
    const mcpConfigPath = path.join(sandboxDir, 'mcp-config.json');
    const opencodeConfigPath = path.join(opencodeConfigDir, 'opencode.json');
    const codexConfigPath = path.join(codexHomeDir, 'config.toml');
    const piSessionPath = path.join(piAgentDir, 'session.jsonl');

    const resolvedMcpTransport =
      spec.daemonMcpTransport ??
      (spec.baseEnv?.['AGENT_DELEGATE_MCP_TRANSPORT']?.trim().toLowerCase() === 'stdio'
        ? 'stdio'
        : undefined);
    const mcpConfigs = writeSandboxMcpConfigs({
      mcpConfigPath,
      opencodeConfigPath,
      codexConfigPath,
      systemPromptPath,
      systemPromptContent: promptResult.systemPromptContent,
      ...(spec.mcpServerName !== undefined ? { mcpServerName: spec.mcpServerName } : {}),
      ...(spec.mcpUrl !== undefined ? { mcpUrl: spec.mcpUrl } : {}),
      ...(resolvedMcpTransport !== undefined ? { daemonMcpTransport: resolvedMcpTransport } : {}),
      ...(spec.sessionMcpToken !== undefined ? { sessionMcpToken: spec.sessionMcpToken } : {}),
      ...(daemonToken !== undefined ? { daemonToken } : {}),
      ...(spec.mcpRefs !== undefined ? { mcpRefs: spec.mcpRefs } : {}),
      ...(spec.model !== undefined ? { model: spec.model } : {}),
      ...(spec.disableAllTools !== undefined ? { disableAllTools: spec.disableAllTools } : {}),
      ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
      ...(spec.readOnlyExtraDirs !== undefined && spec.readOnlyExtraDirs.length > 0
        ? { readOnlyExtraDirs: spec.readOnlyExtraDirs }
        : {}),
      ...(spec.trustMode !== undefined ? { trustMode: spec.trustMode } : {}),
      ...(spec.workspaceBound !== undefined ? { workspaceBound: spec.workspaceBound } : {}),
    });

    // 6. Symlink existing user auth files read-only (least-privilege scoped by adapterId).
    const authResult = mountAuthSymlinks({
      sandboxDir,
      ...(adapterId !== undefined ? { adapterId } : {}),
      ...(userHomeDir !== undefined ? { userHomeDir } : {}),
    });

    // 7. Build sanitized child environment stripping forbidden token vars and scrubbing secrets.
    const env = sanitizeChildEnv({
      ...(adapterId !== undefined ? { adapterId } : {}),
      codexHomeDir,
      opencodeConfigPath,
      opencodeConfigDir,
      piAgentDir,
      ...(spec.baseEnv !== undefined ? { baseEnv: spec.baseEnv } : {}),
      ...(spec.extraEnv !== undefined ? { extraEnv: spec.extraEnv } : {}),
      ...(daemonToken !== undefined ? { daemonToken } : {}),
      sessionMcpToken: mcpConfigs.sessionMcpToken,
      ...(spec.additionalSecretsToScrub !== undefined
        ? { additionalSecretsToScrub: spec.additionalSecretsToScrub }
        : {}),
    });

    return {
      sessionId: spec.sessionId,
      ...(adapterId !== undefined ? { adapterId } : {}),
      sandboxDir,
      scratchDir,
      skillsDir,
      systemPromptPath,
      systemPromptContent: promptResult.systemPromptContent,
      mcpConfigPath,
      codexHomeDir,
      codexConfigPath,
      opencodeConfigDir,
      opencodeConfigPath,
      piAgentDir,
      piSessionPath,
      sessionMcpToken: mcpConfigs.sessionMcpToken,
      mcpServerName: mcpConfigs.mcpServerName,
      ...(mcpConfigs.mcpUrl !== undefined ? { mcpUrl: mcpConfigs.mcpUrl } : {}),
      mountedSkills,
      symlinkedAuthFiles: authResult.symlinkedAuthFiles,
      skippedAuthFiles: authResult.skippedAuthFiles,
      env,
    };
  }

  /**
   * Removes `<stateDir>/sandboxes/<sessionId>/` cleanly without following or deleting symlinked
   * user auth files or source skill directories. Returns `false` if already absent.
   */
  async disposeSandbox(sessionId: string): Promise<boolean> {
    const sandboxDir = resolveSandboxDir(this.statePaths, sessionId);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(sandboxDir);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return false;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to dispose symlinked sandbox directory: ${sandboxDir}`,
        { targetPath: sandboxDir },
      );
    }
    if (!lst.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Refusing to dispose non-directory sandbox path: ${sandboxDir}`,
        { targetPath: sandboxDir },
      );
    }
    assertOwnedByCurrentUid(lst, sandboxDir);

    const realSandboxesDir = fs.realpathSync(this.statePaths.sandboxesDir);
    const realSandboxDir = fs.realpathSync(sandboxDir);
    assertPathContained(realSandboxesDir, realSandboxDir);

    fs.rmSync(sandboxDir, { recursive: true, force: false });
    return true;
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
}
