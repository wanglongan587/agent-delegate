import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AssetTargetCliId,
  AssetTargetCliIdSchema,
  type MemoryAssetScope,
  MemoryAssetScopeSchema,
  SAFE_SKILL_NAME_REGEX,
} from '@agent-delegate/shared';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  getErrnoCode,
  resolveSkillDir,
  resolveSkillMdPath,
  type StatePaths,
  StateRootSecurityError,
} from '../config/index.js';

export interface CliTargetPathOptions {
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly workspacePath?: string;
  readonly slug?: string;
}

function resolveUserHome(opts?: CliTargetPathOptions): string {
  if (opts?.userHomeDir !== undefined) {
    assertValidPathInput(opts.userHomeDir, 'userHomeDir');
    return path.resolve(opts.userHomeDir);
  }
  const envHome = opts?.env?.['HOME'] ?? opts?.env?.['USERPROFILE'];
  if (envHome !== undefined && envHome.trim().length > 0) {
    assertValidPathInput(envHome, 'HOME');
    return path.resolve(envHome);
  }
  return path.resolve(os.homedir());
}

function resolveEnvDir(
  env: NodeJS.ProcessEnv | undefined,
  varName: string,
  fallbackPath: string,
): string {
  const raw = env?.[varName];
  if (raw !== undefined && raw.trim().length > 0) {
    assertValidPathInput(raw, varName);
    return path.resolve(raw);
  }
  return path.resolve(fallbackPath);
}

export function assertSafeAssetSlug(slug: string, label = 'slug'): string {
  if (
    typeof slug !== 'string' ||
    slug.length === 0 ||
    slug.length > 128 ||
    slug.includes('..') ||
    !SAFE_SKILL_NAME_REGEX.test(slug)
  ) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `Invalid ${label} "${String(slug)}": must match ${SAFE_SKILL_NAME_REGEX.source} without "..".`,
    );
  }
  return slug;
}

export function resolveCodexHome(opts?: CliTargetPathOptions): string {
  const home = resolveUserHome(opts);
  return resolveEnvDir(opts?.env ?? process.env, 'CODEX_HOME', path.join(home, '.codex'));
}

export function resolveXdgConfigHome(opts?: CliTargetPathOptions): string {
  const home = resolveUserHome(opts);
  return resolveEnvDir(opts?.env ?? process.env, 'XDG_CONFIG_HOME', path.join(home, '.config'));
}

export function resolvePiAgentDir(opts?: CliTargetPathOptions): string {
  const home = resolveUserHome(opts);
  return resolveEnvDir(
    opts?.env ?? process.env,
    'PI_CODING_AGENT_DIR',
    path.join(home, '.pi', 'agent'),
  );
}

/**
 * Resolves the root skills directory for a given external CLI tool.
 */
export function resolveCliSkillsRoot(
  targetCli: AssetTargetCliId,
  opts?: CliTargetPathOptions,
): string {
  const validCli = AssetTargetCliIdSchema.parse(targetCli);
  const home = resolveUserHome(opts);

  switch (validCli) {
    case 'claude-code':
      return path.join(home, '.claude', 'skills');
    case 'codex':
      return path.join(resolveCodexHome(opts), 'skills');
    case 'opencode':
      return path.join(resolveXdgConfigHome(opts), 'opencode', 'skills');
    case 'pi':
      return path.join(resolvePiAgentDir(opts), 'skills');
    case 'cursor':
      return path.join(home, '.cursor', 'skills');
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'skills');
  }
}

/**
 * Resolves the canonical target directory for a single skill on an external CLI tool,
 * enforcing `SAFE_SKILL_NAME_REGEX` and path containment under the CLI's skills root.
 */
export function resolveCliSkillDir(
  targetCli: AssetTargetCliId,
  skillName: string,
  opts?: CliTargetPathOptions,
): string {
  const safeName = assertSafeAssetSlug(skillName, 'skillName');
  const root = resolveCliSkillsRoot(targetCli, opts);
  const targetDir = path.join(root, safeName);
  assertPathContained(root, targetDir);
  return targetDir;
}

/**
 * Resolves the canonical MCP configuration file path for a given external CLI tool.
 */
export function resolveCliMcpConfigPath(
  targetCli: AssetTargetCliId,
  opts?: CliTargetPathOptions,
): string {
  const validCli = AssetTargetCliIdSchema.parse(targetCli);
  const home = resolveUserHome(opts);

  switch (validCli) {
    case 'claude-code':
      return path.join(home, '.claude.json');
    case 'codex':
      return path.join(resolveCodexHome(opts), 'config.toml');
    case 'opencode':
      return path.join(resolveXdgConfigHome(opts), 'opencode', 'opencode.jsonc');
    case 'cursor':
      return path.join(home, '.cursor', 'mcp.json');
    case 'pi':
      return path.join(resolvePiAgentDir(opts), 'mcp.json');
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  }
}

/**
 * Resolves the root directory that bounds a given CLI's MCP config file for containment checks.
 */
export function resolveCliMcpConfigRoot(
  targetCli: AssetTargetCliId,
  opts?: CliTargetPathOptions,
): string {
  const validCli = AssetTargetCliIdSchema.parse(targetCli);
  const home = resolveUserHome(opts);

  switch (validCli) {
    case 'claude-code':
      return home;
    case 'codex':
      return resolveCodexHome(opts);
    case 'opencode':
      return path.join(resolveXdgConfigHome(opts), 'opencode');
    case 'cursor':
      return path.join(home, '.cursor');
    case 'pi':
      return resolvePiAgentDir(opts);
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity');
  }
}

/**
 * Resolves the memory/rules target file path for a given external CLI tool and scope.
 */
export function resolveCliMemoryTargetPath(
  targetCli: AssetTargetCliId,
  scope: MemoryAssetScope,
  opts?: CliTargetPathOptions,
): string {
  const validCli = AssetTargetCliIdSchema.parse(targetCli);
  const validScope = MemoryAssetScopeSchema.parse(scope);
  const home = resolveUserHome(opts);

  const isGlobal = validScope === 'global';
  let workspaceDir: string | undefined;
  if (!isGlobal) {
    if (opts?.workspacePath === undefined) {
      throw new StateRootSecurityError(
        'INVALID_PATH',
        `workspacePath is required to resolve ${validScope}-scoped memory target path for ${validCli}.`,
      );
    }
    assertValidPathInput(opts.workspacePath, 'workspacePath');
    workspaceDir = path.resolve(opts.workspacePath);
  }

  switch (validCli) {
    case 'claude-code':
      return isGlobal
        ? path.join(home, '.claude', 'CLAUDE.md')
        : path.join(workspaceDir!, 'CLAUDE.md');
    case 'codex':
      return isGlobal
        ? path.join(resolveCodexHome(opts), 'AGENTS.md')
        : path.join(workspaceDir!, 'AGENTS.md');
    case 'opencode':
      return isGlobal
        ? path.join(resolveXdgConfigHome(opts), 'opencode', 'AGENTS.md')
        : path.join(workspaceDir!, 'AGENTS.md');
    case 'pi':
      return isGlobal
        ? path.join(resolvePiAgentDir(opts), 'AGENTS.md')
        : path.join(workspaceDir!, 'AGENTS.md');
    case 'cursor': {
      const slug = assertSafeAssetSlug(opts?.slug ?? 'agent-delegate', 'cursorRuleSlug');
      const rulesDir = isGlobal
        ? path.join(home, '.cursor', 'rules')
        : path.join(workspaceDir!, '.cursor', 'rules');
      const targetPath = path.join(rulesDir, `${slug}.mdc`);
      assertPathContained(rulesDir, targetPath);
      return targetPath;
    }
    case 'antigravity':
      return isGlobal
        ? path.join(home, '.gemini', 'GEMINI.md')
        : path.join(workspaceDir!, 'GEMINI.md');
  }
}

export function resolveCliMemoryTargetRoot(
  targetCli: AssetTargetCliId,
  scope: MemoryAssetScope,
  opts?: CliTargetPathOptions,
): string {
  const validCli = AssetTargetCliIdSchema.parse(targetCli);
  const validScope = MemoryAssetScopeSchema.parse(scope);
  const home = resolveUserHome(opts);

  if (validScope !== 'global') {
    if (opts?.workspacePath === undefined) {
      throw new StateRootSecurityError(
        'INVALID_PATH',
        `workspacePath is required to resolve ${validScope}-scoped memory target root for ${validCli}.`,
      );
    }
    assertValidPathInput(opts.workspacePath, 'workspacePath');
    const workspaceDir = path.resolve(opts.workspacePath);
    return validCli === 'cursor' ? path.join(workspaceDir, '.cursor', 'rules') : workspaceDir;
  }

  switch (validCli) {
    case 'claude-code':
      return path.join(home, '.claude');
    case 'codex':
      return resolveCodexHome(opts);
    case 'opencode':
      return path.join(resolveXdgConfigHome(opts), 'opencode');
    case 'pi':
      return resolvePiAgentDir(opts);
    case 'cursor':
      return path.join(home, '.cursor', 'rules');
    case 'antigravity':
      return path.join(home, '.gemini');
  }
}

/**
 * Single central skill authority: `StatePaths.skillsDir`.
 */
export function getCentralSkillDir(statePaths: StatePaths, skillName: string): string {
  return resolveSkillDir(statePaths, skillName);
}

export function getCentralSkillMdPath(statePaths: StatePaths, skillName: string): string {
  return resolveSkillMdPath(statePaths, skillName);
}

function lstatIfExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export interface VerifyExternalTargetOptions {
  /** Allow `targetPath` itself to be a symlink/junction only when its resolved realpath lies inside `allowedSymlinkTargetRoot`. */
  readonly allowedSymlinkTargetRoot?: string;
}

/**
 * Verifies that `targetPath` is strictly contained within `expectedRoot`, that no existing
 * directory component from `expectedRoot` down to `path.dirname(targetPath)` is a symlink,
 * and that `targetPath` itself is not an escaping symlink (`SYMLINK_REJECTED`).
 */
export function verifySafeExternalTargetPath(
  targetPath: string,
  expectedRoot: string,
  options?: VerifyExternalTargetOptions,
): void {
  assertValidPathInput(targetPath, 'targetPath');
  assertValidPathInput(expectedRoot, 'expectedRoot');

  const resolvedRoot = path.resolve(expectedRoot);
  const resolvedTarget = path.resolve(targetPath);
  assertPathContained(resolvedRoot, resolvedTarget);

  const rootStat = lstatIfExists(resolvedRoot);
  if (rootStat !== null) {
    if (rootStat.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink external target root: ${resolvedRoot}`,
        { targetPath: resolvedRoot },
      );
    }
    if (!rootStat.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected external target root directory: ${resolvedRoot}`,
        { targetPath: resolvedRoot },
      );
    }
    assertOwnedByCurrentUid(rootStat, resolvedRoot);
  }

  // Check intermediate subdirectories between expectedRoot and targetPath's parent.
  const rel = path.relative(resolvedRoot, resolvedTarget);
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cursor = resolvedRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const st = lstatIfExists(cursor);
    if (st === null) {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink ancestor directory on external target path: ${cursor}`,
        { targetPath: cursor },
      );
    }
    if (!st.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected directory on external target path: ${cursor}`,
        { targetPath: cursor },
      );
    }
    assertOwnedByCurrentUid(st, cursor);
  }

  const targetStat = lstatIfExists(resolvedTarget);
  if (targetStat === null) {
    return;
  }

  if (targetStat.isSymbolicLink()) {
    if (options?.allowedSymlinkTargetRoot !== undefined) {
      let realTarget: string;
      let realAllowedRoot: string;
      try {
        realTarget = fs.realpathSync(resolvedTarget);
        realAllowedRoot = fs.realpathSync(options.allowedSymlinkTargetRoot);
      } catch (err) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Rejected dangling or unresolvable symlink at external target: ${resolvedTarget}`,
          { targetPath: resolvedTarget, cause: err },
        );
      }
      try {
        assertPathContained(realAllowedRoot, realTarget);
      } catch (err) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Rejected symlink at external target escaping allowed root: ${resolvedTarget} -> ${realTarget}`,
          { targetPath: resolvedTarget, cause: err },
        );
      }
      return;
    }

    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing symlink at external target path: ${resolvedTarget}`,
      { targetPath: resolvedTarget },
    );
  }

  assertOwnedByCurrentUid(targetStat, resolvedTarget);

  if (rootStat !== null) {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedTarget);
    assertPathContained(realRoot, realTarget);
  }
}
