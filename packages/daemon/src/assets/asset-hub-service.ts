import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ASSET_TARGET_CLI_IDS,
  type AbsorbExternalAssetRequest,
  AbsorbExternalAssetRequestSchema,
  type AbsorbExternalAssetResponse,
  AbsorbExternalAssetResponseSchema,
  type AssetConflictDetail,
  AssetConflictDetailSchema,
  type AssetsOverviewResponse,
  AssetsOverviewResponseSchema,
  type AssetSyncMode,
  type AssetSyncRecord,
  type AssetSyncSettings,
  type AssetSyncStatus,
  type AssetTargetCliId,
  CreateMcpAssetRequestSchema,
  CreateMemoryAssetRequestSchema,
  type DeleteMcpAssetResponse,
  DeleteMcpAssetResponseSchema,
  type DeleteMemoryAssetResponse,
  DeleteMemoryAssetResponseSchema,
  EntityIdSchema,
  type ListMcpAssetsResponse,
  ListMcpAssetsResponseSchema,
  type ListMemoryAssetsQuery,
  ListMemoryAssetsQuerySchema,
  type ListMemoryAssetsResponse,
  ListMemoryAssetsResponseSchema,
  type McpAssetResponse,
  McpAssetResponseSchema,
  type McpAssetServer,
  type McpHubServerRuntimeStatus,
  type McpSyncPreviewTarget,
  McpSyncPreviewTargetSchema,
  type MemoryAssetBlock,
  type MemoryAssetResponse,
  MemoryAssetResponseSchema,
  type MemoryGuardrailWarning,
  type PreviewMcpSyncRequest,
  PreviewMcpSyncRequestSchema,
  type PreviewMcpSyncResponse,
  PreviewMcpSyncResponseSchema,
  type ResolveConflictRequest,
  ResolveConflictRequestSchema,
  SAFE_SKILL_NAME_REGEX,
  type Skill,
  type SkillMatrixRow,
  SkillMatrixRowSchema,
  type SkillsMatrixResponse,
  SkillsMatrixResponseSchema,
  type SkillToolMatrixCell,
  type SyncAssetResultResponse,
  SyncAssetResultResponseSchema,
  type SyncMcpTargetsRequest,
  SyncMcpTargetsRequestSchema,
  type SyncMemoryTargetsRequest,
  SyncMemoryTargetsRequestSchema,
  type SyncOperationResultItem,
  SyncOperationResultItemSchema,
  type SyncSkillTargetsRequest,
  SyncSkillTargetsRequestSchema,
  type UnifiedAssetSyncRequest,
  UnifiedAssetSyncRequestSchema,
  UpdateMcpAssetRequestSchema,
  UpdateMemoryAssetRequestSchema,
  type UpdateToolSyncSettingsRequest,
  UpdateToolSyncSettingsRequestSchema,
  type UpdateToolSyncSettingsResponse,
  UpdateToolSyncSettingsResponseSchema,
  type WithdrawSkillTargetResultItem,
  WithdrawSkillTargetResultItemSchema,
  type WithdrawSkillTargetsRequest,
  WithdrawSkillTargetsRequestSchema,
  type WithdrawSkillTargetsResponse,
  WithdrawSkillTargetsResponseSchema,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  resolveSkillDir,
  resolveSkillMdPath,
  type StatePaths,
  StateRootSecurityError,
} from '../config/index.js';
import type {
  AssetsMcpServersRepository,
  AssetsMemoryBlocksRepository,
  AssetSyncLedgerRepository,
  AssetSyncSettingsRepository,
} from '../db/repositories/assets.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import { DaemonServiceError, isSqliteUniqueError } from '../services/service-errors.js';
import { parseSkillFrontmatter } from '../services/skill-frontmatter.js';
import type { SkillService } from '../services/skill-service.js';
import {
  fromCursorMdc,
  hasAgentsMdBridgeOrRef,
  hasManagedMemoryBlock,
  insertAgentsMdBridgeText,
  inspectMemoryGuardrails,
  mergeManagedMemoryBlockText,
  stripManagedMemoryBlock,
  toCursorMdc,
} from './agents-bridge.js';
import {
  type ExtractedMcpServerDraft,
  assertNoPlaintextSecrets,
  extractJsoncMcpServers,
  extractTomlMcpServers,
  patchJsoncMcpConfig,
  patchTomlMcpConfig,
} from './ast-patchers.js';
import {
  type BackupManager,
  computeDirectoryCompositeSha256,
  computeSha256Hex,
  writeTempThenRenameWithRetry,
} from './backup-manager.js';
import {
  type CliTargetPathOptions,
  resolveCliMcpConfigPath,
  resolveCliMcpConfigRoot,
  resolveCliMemoryTargetPath,
  resolveCliMemoryTargetRoot,
  resolveCliSkillDir,
  resolveCliSkillsRoot,
  verifySafeExternalTargetPath,
} from './cli-target-paths.js';

export const CLAUDE_ONLY_FRONTMATTER_KEYS = ['allowed-tools', 'hooks'] as const;

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const TOP_LEVEL_KEY_REGEX = /^([A-Za-z0-9_-]+):(.*)$/;

export interface SanitizedSkillMarkdownResult {
  readonly content: string;
  readonly sanitizedFields: string[];
}

/**
 * Strips Claude-only YAML frontmatter keys (`allowed-tools`, `hooks`) for non-`claude-code`
 * CLI targets while preserving all other frontmatter keys and Markdown body verbatim.
 */
export function sanitizeSkillMarkdownForTarget(
  markdown: string,
  targetCli: AssetTargetCliId,
): SanitizedSkillMarkdownResult {
  if (targetCli === 'claude-code') {
    return { content: markdown, sanitizedFields: [] };
  }

  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = FRONTMATTER_REGEX.exec(normalized);
  if (!match) {
    return { content: markdown, sanitizedFields: [] };
  }

  const frontmatterBody = match[1] ?? '';
  const body = normalized.slice(match[0].length);
  const lines = frontmatterBody.split('\n');
  const retainedLines: string[] = [];
  const sanitizedSet = new Set<string>();
  const stripKeys = new Set<string>(CLAUDE_ONLY_FRONTMATTER_KEYS);

  let skippingBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const isIndentedOrBlank = line.trim().length === 0 || /^[ \t]/.test(line);
    if (!isIndentedOrBlank) {
      const keyMatch = TOP_LEVEL_KEY_REGEX.exec(line);
      if (keyMatch && stripKeys.has(keyMatch[1]!)) {
        sanitizedSet.add(keyMatch[1]!);
        skippingBlock = true;
        continue;
      }
      skippingBlock = false;
      retainedLines.push(line);
    } else if (!skippingBlock) {
      retainedLines.push(line);
    }
  }

  if (sanitizedSet.size === 0) {
    return { content: markdown, sanitizedFields: [] };
  }

  while (retainedLines.length > 0 && retainedLines[retainedLines.length - 1]!.trim() === '') {
    retainedLines.pop();
  }

  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const header =
    retainedLines.length > 0
      ? `---${eol}${retainedLines.join(eol)}${eol}---${eol}`
      : `---${eol}---${eol}`;
  const renderedBody = eol === '\r\n' ? body.replace(/\n/g, '\r\n') : body;
  const content = renderedBody.length > 0 ? `${header}${renderedBody}` : header;

  return {
    content,
    sanitizedFields: Array.from(sanitizedSet),
  };
}

export function extractFrontmatterFieldNames(markdown: string): string[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = FRONTMATTER_REGEX.exec(normalized);
  if (!match) {
    return [];
  }
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const line of (match[1] ?? '').split('\n')) {
    if (/^[ \t]/.test(line) || line.trim().length === 0 || line.trimStart().startsWith('#')) {
      continue;
    }
    const keyMatch = TOP_LEVEL_KEY_REGEX.exec(line);
    if (keyMatch && !seen.has(keyMatch[1]!)) {
      seen.add(keyMatch[1]!);
      fields.push(keyMatch[1]!);
    }
  }
  return fields;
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

function readRegularFileTextNoFollow(filePath: string): string | null {
  const opened = openExistingRegularFileNoFollow(filePath);
  if (opened === null) {
    return null;
  }
  try {
    return readFileFromFdUtf8(opened.fd);
  } finally {
    fs.closeSync(opened.fd);
  }
}

function readDirectoryFileChecksums(
  rootDir: string,
  overrideSkillMdContent?: string,
): Record<string, string> {
  const realRoot = fs.realpathSync(rootDir);
  const checksums: Record<string, string> = {};

  const walk = (currentDir: string, relParts: readonly string[]): void => {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      const nextRel = [...relParts, entry.name];
      const st = fs.lstatSync(entryPath);

      if (st.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(entryPath);
          assertPathContained(realRoot, realTarget);
        } catch (err) {
          throw new StateRootSecurityError(
            'SYMLINK_REJECTED',
            `Rejected escaping or dangling symlink in skill directory: ${entryPath}`,
            { targetPath: entryPath, cause: err },
          );
        }
        const targetStat = fs.statSync(realTarget);
        assertOwnedByCurrentUid(targetStat, realTarget);
        if (targetStat.isFile()) {
          checksums[nextRel.join('/')] = computeSha256Hex(fs.readFileSync(realTarget));
        }
        continue;
      }

      assertOwnedByCurrentUid(st, entryPath);
      if (st.isDirectory()) {
        walk(entryPath, nextRel);
      } else if (st.isFile()) {
        const opened = openExistingRegularFileNoFollow(entryPath);
        if (opened !== null) {
          try {
            const chunks: Buffer[] = [];
            const scratch = Buffer.allocUnsafe(8192);
            for (;;) {
              const n = fs.readSync(opened.fd, scratch, 0, scratch.length, null);
              if (n === 0) break;
              chunks.push(Buffer.from(scratch.subarray(0, n)));
            }
            checksums[nextRel.join('/')] = computeSha256Hex(Buffer.concat(chunks));
          } finally {
            fs.closeSync(opened.fd);
          }
        }
      }
    }
  };

  walk(realRoot, []);
  if (overrideSkillMdContent !== undefined) {
    checksums['SKILL.md'] = computeSha256Hex(overrideSkillMdContent);
  }
  return checksums;
}

function computeSkillTreeSha256(dirPath: string, overrideSkillMdContent?: string): string {
  return computeDirectoryCompositeSha256(
    readDirectoryFileChecksums(dirPath, overrideSkillMdContent),
  );
}

function copySkillDirectoryWithOverride(
  centralDir: string,
  targetDir: string,
  skillMdContent: string,
): void {
  const realCentral = fs.realpathSync(centralDir);
  const parentDir = path.dirname(targetDir);
  fs.mkdirSync(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });

  const stagingDir = path.join(
    parentDir,
    `.skill-sync.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  const backupDir = path.join(
    parentDir,
    `.skill-sync.bak.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  assertPathContained(parentDir, stagingDir);
  assertPathContained(parentDir, backupDir);

  let stagingActive = false;
  let movedExisting = false;

  try {
    ensurePrivateDirectory(stagingDir);

    const copyWalk = (srcDir: string, dstDir: string, relParts: readonly string[]): void => {
      const entries = fs
        .readdirSync(srcDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        const srcPath = path.join(srcDir, entry.name);
        const dstPath = path.join(dstDir, entry.name);
        const nextRel = [...relParts, entry.name];
        assertPathContained(stagingDir, dstPath);

        const st = fs.lstatSync(srcPath);
        if (st.isSymbolicLink()) {
          const realTarget = fs.realpathSync(srcPath);
          assertPathContained(realCentral, realTarget);
          const targetStat = fs.statSync(realTarget);
          if (targetStat.isFile()) {
            const relPosix = nextRel.join('/');
            if (relPosix === 'SKILL.md') {
              writeTempThenRenameWithRetry(dstPath, skillMdContent, { mode: PRIVATE_FILE_MODE });
            } else {
              writeTempThenRenameWithRetry(dstPath, fs.readFileSync(realTarget), {
                mode: PRIVATE_FILE_MODE,
              });
            }
          }
          continue;
        }

        if (st.isDirectory()) {
          ensurePrivateDirectory(dstPath);
          copyWalk(srcPath, dstPath, nextRel);
        } else if (st.isFile()) {
          const relPosix = nextRel.join('/');
          if (relPosix === 'SKILL.md') {
            writeTempThenRenameWithRetry(dstPath, skillMdContent, { mode: PRIVATE_FILE_MODE });
          } else {
            writeTempThenRenameWithRetry(dstPath, fs.readFileSync(srcPath), {
              mode: PRIVATE_FILE_MODE,
            });
          }
        }
      }
    };

    copyWalk(realCentral, stagingDir, []);
    // Ensure SKILL.md is always written even if missing during walk edge case.
    const stagedMdPath = path.join(stagingDir, 'SKILL.md');
    writeTempThenRenameWithRetry(stagedMdPath, skillMdContent, { mode: PRIVATE_FILE_MODE });
    stagingActive = true;

    const existingStat = lstatIfExists(targetDir);
    if (existingStat !== null) {
      if (existingStat.isSymbolicLink()) {
        fs.unlinkSync(targetDir);
      } else {
        fs.renameSync(targetDir, backupDir);
        movedExisting = true;
      }
    }

    fs.renameSync(stagingDir, targetDir);
    stagingActive = false;

    if (movedExisting) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of replaced directory.
      }
    }
  } catch (err) {
    if (movedExisting && lstatIfExists(targetDir) === null) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {
        // Best-effort restore.
      }
    }
    throw err;
  } finally {
    if (stagingActive) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

function mountSkillJunctionOrFallback(
  centralDir: string,
  targetDir: string,
  skillMdContent: string,
): 'auto_symlink' | 'auto_copy' {
  const realCentral = fs.realpathSync(centralDir);
  const parentDir = path.dirname(targetDir);
  fs.mkdirSync(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });

  const existingStat = lstatIfExists(targetDir);
  if (existingStat !== null && existingStat.isSymbolicLink()) {
    try {
      const existingReal = fs.realpathSync(targetDir);
      if (existingReal === realCentral) {
        return 'auto_symlink';
      }
    } catch {
      // Dangling symlink; will be replaced after security check above.
    }
  }

  const tmpLink = path.join(
    parentDir,
    `.skill-link.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  const backupDir = path.join(
    parentDir,
    `.skill-link.bak.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  assertPathContained(parentDir, tmpLink);
  assertPathContained(parentDir, backupDir);

  let movedExisting = false;
  try {
    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(realCentral, tmpLink, symlinkType);

    if (existingStat !== null) {
      if (existingStat.isSymbolicLink()) {
        fs.unlinkSync(targetDir);
      } else {
        fs.renameSync(targetDir, backupDir);
        movedExisting = true;
      }
    }

    fs.renameSync(tmpLink, targetDir);
    if (movedExisting) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    return 'auto_symlink';
  } catch (err) {
    try {
      if (lstatIfExists(tmpLink) !== null) {
        fs.unlinkSync(tmpLink);
      }
    } catch {
      // Ignore cleanup error.
    }
    if (movedExisting && lstatIfExists(targetDir) === null) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {
        // Ignore restore error.
      }
    }
    const code = getErrnoCode(err);
    if (code === 'EPERM' || code === 'EXDEV' || code === 'EACCES') {
      copySkillDirectoryWithOverride(centralDir, targetDir, skillMdContent);
      return 'auto_copy';
    }
    throw err;
  }
}

function deriveSafeSlug(rawName: string, fallback: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 128);
  if (cleaned.length > 0 && !cleaned.includes('..') && SAFE_SKILL_NAME_REGEX.test(cleaned)) {
    return cleaned;
  }
  return fallback;
}

function removeSymlinkOrJunctionOnly(targetPath: string): void {
  try {
    fs.unlinkSync(targetPath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return;
    }
    if (code === 'EPERM' || code === 'EISDIR') {
      fs.rmdirSync(targetPath);
      return;
    }
    throw err;
  }
}

function areMcpDraftsEquivalent(
  server: McpAssetServer,
  existing: ExtractedMcpServerDraft,
): boolean {
  if (server.transport !== existing.transport || server.enabled !== existing.enabled) {
    return false;
  }
  if ((server.command ?? null) !== (existing.command ?? null)) {
    return false;
  }
  if ((server.url ?? null) !== (existing.url ?? null)) {
    return false;
  }
  if ((server.bearerTokenEnvVar ?? null) !== (existing.bearerTokenEnvVar ?? null)) {
    return false;
  }
  if (
    server.args.length !== existing.args.length ||
    server.args.some((arg, i) => arg !== existing.args[i])
  ) {
    return false;
  }
  const expectedEnv = [...server.envKeys].sort();
  const actualEnv = [...existing.envKeys].sort();
  return (
    expectedEnv.length === actualEnv.length &&
    expectedEnv.every((key, i) => key === actualEnv[i])
  );
}

export interface AssetHubServiceOptions {
  readonly statePaths: StatePaths;
  readonly skillsRepo: SkillsIndexRepository;
  readonly mcpRepo: AssetsMcpServersRepository;
  readonly memoryRepo: AssetsMemoryBlocksRepository;
  readonly ledgerRepo: AssetSyncLedgerRepository;
  readonly settingsRepo: AssetSyncSettingsRepository;
  readonly skillService: Pick<
    SkillService,
    'listSkills' | 'getSkillDetail' | 'createSkill' | 'updateSkill'
  >;
  readonly backupManager: BackupManager;
  readonly eventBus: Pick<EventBus, 'publish'>;
  readonly getMcpRuntimeStatuses?: () => McpHubServerRuntimeStatus[];
  readonly targetPathOptions?: CliTargetPathOptions;
  readonly withTransaction?: <T>(fn: () => T) => T;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

/**
 * Orchestrates the Unified Asset Sync Center:
 * - 10x6 Skills Distribution Matrix (`StatePaths.skillsDir` single source of truth + frontmatter sanitization)
 * - Lossless AST MCP config sync & absorb (`jsonc-parser` & `@decimalturn/toml-patch`)
 * - Memory & Rules sync, `.mdc` conversion, `@AGENTS.md` bridge, guardrails, drift & 3-way conflict resolution
 * - 30 rolling backups via `BackupManager`
 */
export class AssetHubService {
  private readonly statePaths: StatePaths;
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly mcpRepo: AssetsMcpServersRepository;
  private readonly memoryRepo: AssetsMemoryBlocksRepository;
  private readonly ledgerRepo: AssetSyncLedgerRepository;
  private readonly settingsRepo: AssetSyncSettingsRepository;
  private readonly skillService: Pick<
    SkillService,
    'listSkills' | 'getSkillDetail' | 'createSkill' | 'updateSkill'
  >;
  private readonly backupManager: BackupManager;
  private readonly eventBus: Pick<EventBus, 'publish'>;
  private readonly getMcpRuntimeStatuses?: () => McpHubServerRuntimeStatus[];
  private readonly targetPathOptions?: CliTargetPathOptions;
  private readonly withTransaction: <T>(fn: () => T) => T;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  constructor(options: AssetHubServiceOptions) {
    this.statePaths = options.statePaths;
    this.skillsRepo = options.skillsRepo;
    this.mcpRepo = options.mcpRepo;
    this.memoryRepo = options.memoryRepo;
    this.ledgerRepo = options.ledgerRepo;
    this.settingsRepo = options.settingsRepo;
    this.skillService = options.skillService;
    this.backupManager = options.backupManager;
    this.eventBus = options.eventBus;
    this.getMcpRuntimeStatuses = options.getMcpRuntimeStatuses;
    this.targetPathOptions = options.targetPathOptions;
    this.withTransaction = options.withTransaction ?? ((fn) => fn());
    this.idGenerator = options.idGenerator ?? (() => `asset_${crypto.randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private emitSyncStatusChanged(
    assetKind: 'skill' | 'mcp_server' | 'memory_block',
    assetId: string,
    targetCli: AssetTargetCliId,
    status: AssetSyncStatus,
  ): void {
    this.eventBus.publish({
      event_type: 'asset.sync_status_changed',
      workspace_id: null,
      created_at: this.now(),
      payload: {
        assetKind,
        assetId,
        targetCli,
        status,
      },
    });
  }

  private upsertLedger(input: {
    assetKind: 'skill' | 'mcp_server' | 'memory_block';
    assetId: string;
    targetCli: AssetTargetCliId;
    targetPath: string;
    syncMode: AssetSyncMode;
    status: AssetSyncStatus;
    lastSyncedSha256: string;
    errorMessage?: string | null;
  }): AssetSyncRecord {
    const existing = this.ledgerRepo.findByKey(input.assetKind, input.assetId, input.targetCli);
    return this.ledgerRepo.upsert({
      id: existing?.id ?? this.idGenerator(),
      assetKind: input.assetKind,
      assetId: input.assetId,
      targetCli: input.targetCli,
      targetPath: input.targetPath,
      syncMode: input.syncMode,
      status: input.status,
      lastSyncedSha256: input.lastSyncedSha256,
      lastSyncedAt: this.now(),
      errorMessage: input.errorMessage ?? null,
    });
  }

  // ── Overview & Unified Sync ────────────────────────────────────────────────

  getOverview(): AssetsOverviewResponse {
    return AssetsOverviewResponseSchema.parse({
      skillsMatrix: this.getSkillsMatrix(),
      mcp: this.listMcpAssets(),
      memory: this.listMemoryAssets(),
      backups: this.backupManager.listBackups(30),
    });
  }

  syncUnified(rawInput: unknown): SyncAssetResultResponse {
    const parsed = UnifiedAssetSyncRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid unified asset sync request.', {
        details: parsed.error.issues,
      });
    }
    const req: UnifiedAssetSyncRequest = parsed.data;
    switch (req.assetKind) {
      case 'skill':
        return this.syncSkills(req);
      case 'mcp_server':
        return this.syncMcpTargets(req);
      case 'memory_block':
        return this.syncMemoryTargets(req);
    }
  }

  // ── Sync Settings ──────────────────────────────────────────────────────────

  getSyncSettings(): AssetSyncSettings[] {
    const existing = this.settingsRepo.list();
    const byCli = new Map<AssetTargetCliId, AssetSyncSettings>(
      existing.map((s) => [s.targetCli, s]),
    );
    const defaultTs = this.now();
    return ASSET_TARGET_CLI_IDS.map(
      (cli) =>
        byCli.get(cli) ?? {
          targetCli: cli,
          autoSyncSkills: false,
          autoSyncMcp: false,
          autoSyncMemory: false,
          updatedAt: defaultTs,
        },
    );
  }

  updateToolSyncSettings(rawInput: unknown): UpdateToolSyncSettingsResponse {
    const parsed = UpdateToolSyncSettingsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid tool sync settings request.', {
        details: parsed.error.issues,
      });
    }
    const input: UpdateToolSyncSettingsRequest = parsed.data;
    const prev = this.settingsRepo.get(input.targetCli);

    const nextSetting = this.settingsRepo.upsert({
      targetCli: input.targetCli,
      autoSyncSkills: input.autoSyncSkills ?? prev?.autoSyncSkills ?? false,
      autoSyncMcp: input.autoSyncMcp ?? prev?.autoSyncMcp ?? false,
      autoSyncMemory: input.autoSyncMemory ?? prev?.autoSyncMemory ?? false,
      updatedAt: this.now(),
    });

    // Trigger immediate non-clobbering sync when auto-sync flags are enabled.
    if (nextSetting.autoSyncSkills && (prev === null || !prev.autoSyncSkills || input.autoSyncSkills === true)) {
      if (this.skillsRepo.list().length > 0) {
        this.syncSkills({
          targetClis: [input.targetCli],
          mode: 'auto_symlink',
          forceOverwrite: false,
        });
      }
    }
    if (nextSetting.autoSyncMcp && (prev === null || !prev.autoSyncMcp || input.autoSyncMcp === true)) {
      if (this.mcpRepo.list().length > 0) {
        this.syncMcpTargets({
          targetClis: [input.targetCli],
          forceOverwrite: false,
        });
      }
    }
    if (nextSetting.autoSyncMemory && (prev === null || !prev.autoSyncMemory || input.autoSyncMemory === true)) {
      const globalBlocks = this.memoryRepo.list({ scope: 'global', enabledOnly: true });
      const syncableBlocks =
        this.targetPathOptions?.workspacePath !== undefined
          ? this.memoryRepo.list({ enabledOnly: true })
          : globalBlocks;
      if (syncableBlocks.length > 0) {
        this.syncMemoryTargets({
          blockIds: syncableBlocks.map((b) => b.id),
          targetClis: [input.targetCli],
          forceOverwrite: false,
        });
      }
    }

    return UpdateToolSyncSettingsResponseSchema.parse({
      setting: nextSetting,
      settings: this.getSyncSettings(),
    });
  }

  // ── Skills 10x6 Matrix & Sync ──────────────────────────────────────────────

  getSkillsMatrix(): SkillsMatrixResponse {
    const skills = this.skillsRepo.list();
    const settings = this.getSyncSettings();
    const rows: SkillMatrixRow[] = [];
    const guardrailsSet = new Set<string>();

    for (const skill of skills) {
      const centralDir = resolveSkillDir(this.statePaths, skill.name);
      const centralMdPath = resolveSkillMdPath(this.statePaths, skill.name);
      const centralMd = readRegularFileTextNoFollow(centralMdPath) ?? '';
      const sourceSha256 =
        lstatIfExists(centralDir) !== null
          ? computeSkillTreeSha256(centralDir)
          : computeSha256Hex(centralMd);
      const frontmatterFields = extractFrontmatterFieldNames(centralMd);

      const cells: SkillToolMatrixCell[] = [];
      for (const targetCli of ASSET_TARGET_CLI_IDS) {
        const targetPath = resolveCliSkillDir(targetCli, skill.name, this.targetPathOptions);
        const skillsRoot = resolveCliSkillsRoot(targetCli, this.targetPathOptions);
        const ledger = this.ledgerRepo.findByKey('skill', skill.id, targetCli);
        const sanitized = sanitizeSkillMarkdownForTarget(centralMd, targetCli);

        if (sanitized.sanitizedFields.length > 0) {
          guardrailsSet.add(
            `${targetCli}: stripped Claude-only frontmatter keys (${sanitized.sanitizedFields.join(', ')})`,
          );
        }

        const expectedTargetSha256 =
          sanitized.sanitizedFields.length > 0 && lstatIfExists(centralDir) !== null
            ? computeSkillTreeSha256(centralDir, sanitized.content)
            : sourceSha256;

        let status: SkillToolMatrixCell['status'] = 'unlinked';
        let errorMessage: string | null = null;
        let actualSha256: string | null = null;

        try {
          verifySafeExternalTargetPath(targetPath, skillsRoot, {
            allowedSymlinkTargetRoot: this.statePaths.skillsDir,
          });
          const targetStat = lstatIfExists(targetPath);
          if (targetStat === null) {
            status = ledger !== null ? 'drifted' : 'unlinked';
          } else if (targetStat.isSymbolicLink()) {
            const realTarget = fs.realpathSync(targetPath);
            const realCentral = fs.realpathSync(centralDir);
            if (realTarget === realCentral) {
              status = sanitized.sanitizedFields.length > 0 ? 'drifted' : 'synced';
            } else {
              status = 'error';
              errorMessage = `Symlink points to unexpected skill directory: ${realTarget}`;
            }
          } else if (targetStat.isDirectory()) {
            actualSha256 = computeSkillTreeSha256(targetPath);
            if (
              actualSha256 === expectedTargetSha256 &&
              (ledger === null || ledger.lastSyncedSha256 === actualSha256)
            ) {
              status = 'synced';
            } else {
              status = 'drifted';
            }
          } else {
            status = 'error';
            errorMessage = `Expected skill directory at ${targetPath}, found regular file.`;
          }
        } catch (err) {
          status = 'error';
          errorMessage = err instanceof Error ? err.message : String(err);
        }

        cells.push({
          targetCli,
          targetPath,
          syncMode:
            ledger?.syncMode ??
            (sanitized.sanitizedFields.length > 0 ? 'auto_copy' : 'auto_symlink'),
          status,
          sanitizedFields: sanitized.sanitizedFields,
          lastSyncedSha256: ledger?.lastSyncedSha256 ?? null,
          lastSyncedAt: ledger?.lastSyncedAt ?? null,
          errorMessage: errorMessage ?? ledger?.errorMessage ?? null,
        });
      }

      rows.push(
        SkillMatrixRowSchema.parse({
          skillId: skill.id,
          name: skill.name,
          description: skill.description,
          sourceSha256,
          frontmatterFields,
          cells,
        }),
      );
    }

    return SkillsMatrixResponseSchema.parse({
      rows,
      settings,
      guardrails: Array.from(guardrailsSet),
    });
  }

  syncSkills(rawInput: unknown): SyncAssetResultResponse {
    const parsed = SyncSkillTargetsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid sync skills request.', {
        details: parsed.error.issues,
      });
    }
    const input: SyncSkillTargetsRequest = parsed.data;
    const skills = this.resolveTargetSkills(input.skillIds);
    const requestedMode: AssetSyncMode = input.mode ?? 'auto_symlink';

    const results: SyncOperationResultItem[] = [];
    const conflicts: AssetConflictDetail[] = [];

    for (const skill of skills) {
      const centralDir = resolveSkillDir(this.statePaths, skill.name);
      const centralMdPath = resolveSkillMdPath(this.statePaths, skill.name);
      const centralMd = readRegularFileTextNoFollow(centralMdPath);
      if (centralMd === null) {
        throw new DaemonServiceError(
          404,
          'SKILL_NOT_FOUND',
          `Central SKILL.md missing for skill "${skill.name}".`,
        );
      }
      const realCentralDir = fs.realpathSync(centralDir);

      for (const targetCli of input.targetClis) {
        const targetPath = resolveCliSkillDir(targetCli, skill.name, this.targetPathOptions);
        const skillsRoot = resolveCliSkillsRoot(targetCli, this.targetPathOptions);
        const sanitized = sanitizeSkillMarkdownForTarget(centralMd, targetCli);
        const expectedTargetSha256 = computeSkillTreeSha256(centralDir, sanitized.content);
        const ledger = this.ledgerRepo.findByKey('skill', skill.id, targetCli);

        verifySafeExternalTargetPath(targetPath, skillsRoot, {
          allowedSymlinkTargetRoot: this.statePaths.skillsDir,
        });

        const existingStat = lstatIfExists(targetPath);
        const isJunctionToCentral =
          existingStat !== null &&
          existingStat.isSymbolicLink() &&
          fs.realpathSync(targetPath) === realCentralDir;

        if (existingStat !== null && !isJunctionToCentral) {
          if (!existingStat.isDirectory()) {
            throw new StateRootSecurityError(
              'NOT_A_REGULAR_FILE',
              `Refusing to overwrite non-directory entry at skill target: ${targetPath}`,
              { targetPath },
            );
          }
          const actualTargetSha256 = computeSkillTreeSha256(targetPath);
          const externalMd = readRegularFileTextNoFollow(path.join(targetPath, 'SKILL.md')) ?? '';
          const driftedExternally =
            actualTargetSha256 !== expectedTargetSha256 &&
            (ledger === null || actualTargetSha256 !== ledger.lastSyncedSha256);

          if (driftedExternally && input.forceOverwrite !== true) {
            conflicts.push(
              AssetConflictDetailSchema.parse({
                assetKind: 'skill',
                assetId: skill.id,
                assetName: skill.name,
                targetCli,
                targetPath,
                localContent: sanitized.content,
                localSha256: expectedTargetSha256,
                externalContent: externalMd,
                externalSha256: actualTargetSha256,
                lastSyncedSha256: ledger?.lastSyncedSha256 ?? null,
              }),
            );
            this.upsertLedger({
              assetKind: 'skill',
              assetId: skill.id,
              targetCli,
              targetPath,
              syncMode: ledger?.syncMode ?? requestedMode,
              status: 'drifted',
              lastSyncedSha256: ledger?.lastSyncedSha256 ?? expectedTargetSha256,
            });
            this.emitSyncStatusChanged('skill', skill.id, targetCli, 'drifted');
            results.push(
              SyncOperationResultItemSchema.parse({
                assetKind: 'skill',
                assetId: skill.id,
                targetCli,
                targetPath,
                status: 'drifted',
                backupId: null,
                errorMessage: 'External skill directory drifted; conflict resolution required.',
                sanitizedFields: sanitized.sanitizedFields,
              }),
            );
            continue;
          }
        }

        const backup = this.backupManager.createBackup({
          reason: 'skill_sync',
          assetKind: 'skill',
          assetId: skill.id,
          targetCli,
          targetPath,
          summary: `Sync skill "${skill.name}" to ${targetCli}`,
          allowedSymlinkTargetRoot: this.statePaths.skillsDir,
        });

        let effectiveSyncMode: AssetSyncMode;
        if (sanitized.sanitizedFields.length > 0) {
          copySkillDirectoryWithOverride(centralDir, targetPath, sanitized.content);
          effectiveSyncMode = requestedMode === 'manual' ? 'manual' : 'auto_copy';
        } else if (requestedMode === 'auto_symlink') {
          effectiveSyncMode = mountSkillJunctionOrFallback(
            centralDir,
            targetPath,
            sanitized.content,
          );
        } else {
          copySkillDirectoryWithOverride(centralDir, targetPath, sanitized.content);
          effectiveSyncMode = requestedMode;
        }

        this.upsertLedger({
          assetKind: 'skill',
          assetId: skill.id,
          targetCli,
          targetPath,
          syncMode: effectiveSyncMode,
          status: 'synced',
          lastSyncedSha256: expectedTargetSha256,
        });
        this.emitSyncStatusChanged('skill', skill.id, targetCli, 'synced');

        results.push(
          SyncOperationResultItemSchema.parse({
            assetKind: 'skill',
            assetId: skill.id,
            targetCli,
            targetPath,
            status: 'synced',
            backupId: backup.backupId,
            errorMessage: null,
            sanitizedFields: sanitized.sanitizedFields,
          }),
        );
      }
    }

    return SyncAssetResultResponseSchema.parse({ results, conflicts });
  }

  private verifySafeWithdrawTarget(targetPath: string, skillsRoot: string): {
    readonly stat: fs.Stats | null;
    readonly isDanglingLink: boolean;
  } {
    // Verify root & parent path containment without requiring targetPath symlink resolution first.
    const probeChild = path.join(skillsRoot, '__withdraw_probe__');
    verifySafeExternalTargetPath(probeChild, skillsRoot);

    const targetStat = lstatIfExists(targetPath);
    if (targetStat === null) {
      return { stat: null, isDanglingLink: false };
    }

    if (targetStat.isSymbolicLink()) {
      const allowedRoot = path.resolve(this.statePaths.skillsDir);
      try {
        const realTarget = fs.realpathSync(targetPath);
        const realAllowed = fs.realpathSync(allowedRoot);
        assertPathContained(realAllowed, realTarget);
        return { stat: targetStat, isDanglingLink: false };
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          const linkDest = fs.readlinkSync(targetPath);
          const resolvedLinkDest = path.resolve(path.dirname(targetPath), linkDest);
          assertPathContained(allowedRoot, resolvedLinkDest);
          return { stat: targetStat, isDanglingLink: true };
        }
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing to withdraw symlink outside managed skills root: ${targetPath}`,
          { targetPath, cause: err },
        );
      }
    }

    if (!targetStat.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected skill directory or junction at ${targetPath}`,
        { targetPath },
      );
    }
    assertOwnedByCurrentUid(targetStat, targetPath);
    const realRoot = fs.realpathSync(skillsRoot);
    const realTarget = fs.realpathSync(targetPath);
    assertPathContained(realRoot, realTarget);
    return { stat: targetStat, isDanglingLink: false };
  }

  private withdrawSingleSkillTarget(
    skill: Skill,
    targetCli: AssetTargetCliId,
  ): WithdrawSkillTargetResultItem {
    const targetPath = resolveCliSkillDir(targetCli, skill.name, this.targetPathOptions);
    const skillsRoot = resolveCliSkillsRoot(targetCli, this.targetPathOptions);
    const { stat, isDanglingLink } = this.verifySafeWithdrawTarget(targetPath, skillsRoot);

    if (stat === null) {
      this.ledgerRepo.deleteByKey('skill', skill.id, targetCli);
      return WithdrawSkillTargetResultItemSchema.parse({
        skillId: skill.id,
        skillName: skill.name,
        targetCli,
        targetPath,
        status: 'already_absent',
        backupId: null,
      });
    }

    let backupId: string | null = null;
    if (!isDanglingLink) {
      const backup = this.backupManager.createBackup({
        reason: 'skill_sync',
        assetKind: 'skill',
        assetId: skill.id,
        targetCli,
        targetPath,
        summary: `Withdraw skill "${skill.name}" from ${targetCli} (keeping central source)`,
        allowedSymlinkTargetRoot: this.statePaths.skillsDir,
      });
      backupId = backup.backupId;
    }

    if (stat.isSymbolicLink()) {
      // On Windows, NTFS directory junctions report isSymbolicLink() === true.
      // Unlink/rmdir ONLY the junction/symlink itself; never recurse into centralDir.
      removeSymlinkOrJunctionOnly(targetPath);
    } else {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }

    this.ledgerRepo.deleteByKey('skill', skill.id, targetCli);

    return WithdrawSkillTargetResultItemSchema.parse({
      skillId: skill.id,
      skillName: skill.name,
      targetCli,
      targetPath,
      status: 'withdrawn',
      backupId,
    });
  }

  withdrawSkills(rawInput: unknown): WithdrawSkillTargetsResponse {
    const parsed = WithdrawSkillTargetsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid withdraw skills request.', {
        details: parsed.error.issues,
      });
    }
    const input: WithdrawSkillTargetsRequest = parsed.data;
    const skills = this.resolveTargetSkills(input.skillIds);
    const results: WithdrawSkillTargetResultItem[] = [];

    for (const skill of skills) {
      for (const targetCli of input.targetClis) {
        results.push(this.withdrawSingleSkillTarget(skill, targetCli));
      }
    }

    return WithdrawSkillTargetsResponseSchema.parse({
      results,
      centralIntact: true,
    });
  }

  withdrawSkillFromAllTargets(skill: Skill): void {
    const centralDir = resolveSkillDir(this.statePaths, skill.name);
    const realCentralDir = lstatIfExists(centralDir) !== null ? fs.realpathSync(centralDir) : null;

    for (const targetCli of ASSET_TARGET_CLI_IDS) {
      try {
        const ledger = this.ledgerRepo.findByKey('skill', skill.id, targetCli);
        const targetPath = resolveCliSkillDir(targetCli, skill.name, this.targetPathOptions);
        const targetStat = lstatIfExists(targetPath);
        const isManagedJunction =
          targetStat !== null &&
          targetStat.isSymbolicLink() &&
          (realCentralDir !== null
            ? (() => {
                try {
                  return fs.realpathSync(targetPath) === realCentralDir;
                } catch {
                  return false;
                }
              })()
            : true);

        if (ledger !== null || isManagedJunction) {
          this.withdrawSingleSkillTarget(skill, targetCli);
        }
      } catch {
        // Best-effort cleanup during skill deletion; clear ledger row regardless.
        this.ledgerRepo.deleteByKey('skill', skill.id, targetCli);
      }
    }
  }

  notifySkillChanged(skillId: string): SyncAssetResultResponse {
    const parsedId = EntityIdSchema.safeParse(skillId);
    if (!parsedId.success) {
      return SyncAssetResultResponseSchema.parse({ results: [], conflicts: [] });
    }
    const skill = this.skillsRepo.findById(parsedId.data);
    if (skill === null) {
      return SyncAssetResultResponseSchema.parse({ results: [], conflicts: [] });
    }

    const enabledClis = this.getSyncSettings()
      .filter((setting) => setting.autoSyncSkills)
      .map((setting) => setting.targetCli);

    if (enabledClis.length === 0) {
      return SyncAssetResultResponseSchema.parse({ results: [], conflicts: [] });
    }

    const results: SyncOperationResultItem[] = [];
    const conflicts: AssetConflictDetail[] = [];

    for (const targetCli of enabledClis) {
      try {
        const res = this.syncSkills({
          skillIds: [skill.id],
          targetClis: [targetCli],
          mode: 'auto_symlink',
          forceOverwrite: false,
        });
        results.push(...res.results);
        conflicts.push(...res.conflicts);
      } catch (err) {
        const targetPath = resolveCliSkillDir(targetCli, skill.name, this.targetPathOptions);
        const message = err instanceof Error ? err.message : String(err);
        this.upsertLedger({
          assetKind: 'skill',
          assetId: skill.id,
          targetCli,
          targetPath,
          syncMode: 'auto_symlink',
          status: 'error',
          lastSyncedSha256: '',
          errorMessage: message,
        });
        this.emitSyncStatusChanged('skill', skill.id, targetCli, 'error');
        results.push(
          SyncOperationResultItemSchema.parse({
            assetKind: 'skill',
            assetId: skill.id,
            targetCli,
            targetPath,
            status: 'error',
            backupId: null,
            errorMessage: message,
          }),
        );
      }
    }

    return SyncAssetResultResponseSchema.parse({ results, conflicts });
  }

  private resolveTargetSkills(skillIds?: readonly string[]): Skill[] {
    if (skillIds === undefined) {
      return this.skillsRepo.list();
    }
    const skills: Skill[] = [];
    for (const id of skillIds) {
      const skill = this.skillsRepo.findById(id);
      if (skill === null) {
        throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${id}" not found.`);
      }
      skills.push(skill);
    }
    return skills;
  }

  // ── MCP Hub Assets & AST Sync ──────────────────────────────────────────────

  listMcpAssets(): ListMcpAssetsResponse {
    const servers = this.mcpRepo.list();
    const statuses: McpHubServerRuntimeStatus[] =
      this.getMcpRuntimeStatuses !== undefined
        ? this.getMcpRuntimeStatuses()
        : servers.map((server) => ({
            serverId: server.id,
            name: server.name,
            state: server.enabled ? 'idle' : 'disabled',
            activeInstances: 0,
            lastUsedAt: null,
            lastError: null,
          }));
    const syncRecords = this.ledgerRepo.list({ assetKind: 'mcp_server' });
    return ListMcpAssetsResponseSchema.parse({ servers, statuses, syncRecords });
  }

  createMcpAsset(rawInput: unknown): McpAssetResponse {
    const parsed = CreateMcpAssetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create MCP server request.', {
        details: parsed.error.issues,
      });
    }
    const input = parsed.data;
    assertNoPlaintextSecrets({
      name: input.name,
      transport: input.transport,
      command: input.command,
      args: input.args,
      url: input.url,
      envKeys: input.envKeys,
      bearerTokenEnvVar: input.bearerTokenEnvVar,
    });

    if (this.mcpRepo.findByName(input.name) !== null) {
      throw new DaemonServiceError(
        409,
        'MCP_SERVER_ALREADY_EXISTS',
        `MCP server "${input.name}" already exists.`,
      );
    }

    const timestamp = this.now();
    try {
      const server = this.mcpRepo.create({
        id: EntityIdSchema.parse(this.idGenerator()),
        name: input.name,
        transport: input.transport,
        command: input.command,
        args: input.args,
        url: input.url,
        envKeys: input.envKeys,
        bearerTokenEnvVar: input.bearerTokenEnvVar,
        lifecycle: input.lifecycle,
        scope: input.scope,
        enabled: input.enabled,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return McpAssetResponseSchema.parse({ server });
    } catch (err) {
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'MCP_SERVER_ALREADY_EXISTS',
          `MCP server "${input.name}" already exists.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  updateMcpAsset(id: string, rawInput: unknown): McpAssetResponse {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid MCP server id "${String(id)}".`);
    }
    const existing = this.mcpRepo.findById(parsedId.data);
    if (existing === null) {
      throw new DaemonServiceError(
        404,
        'MCP_SERVER_NOT_FOUND',
        `MCP server "${parsedId.data}" not found.`,
      );
    }

    const parsed = UpdateMcpAssetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update MCP server request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    const mergedValidation = {
      name: patch.name ?? existing.name,
      transport: patch.transport ?? existing.transport,
      command: patch.command !== undefined ? patch.command : existing.command,
      args: patch.args ?? existing.args,
      url: patch.url !== undefined ? patch.url : existing.url,
      envKeys: patch.envKeys ?? existing.envKeys,
      bearerTokenEnvVar:
        patch.bearerTokenEnvVar !== undefined
          ? patch.bearerTokenEnvVar
          : existing.bearerTokenEnvVar,
    };
    assertNoPlaintextSecrets(mergedValidation);

    try {
      const updated = this.mcpRepo.update(existing.id, {
        ...patch,
        updatedAt: this.now(),
      });
      if (updated === null) {
        throw new DaemonServiceError(
          404,
          'MCP_SERVER_NOT_FOUND',
          `MCP server "${existing.id}" not found.`,
        );
      }
      return McpAssetResponseSchema.parse({ server: updated });
    } catch (err) {
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'MCP_SERVER_ALREADY_EXISTS',
          `MCP server "${mergedValidation.name}" already exists.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  deleteMcpAsset(id: string): DeleteMcpAssetResponse {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid MCP server id "${String(id)}".`);
    }
    const existing = this.mcpRepo.findById(parsedId.data);
    if (existing === null) {
      throw new DaemonServiceError(
        404,
        'MCP_SERVER_NOT_FOUND',
        `MCP server "${parsedId.data}" not found.`,
      );
    }

    // AD-29: Before removing DB/ledger rows, auto-withdraw this server from all synced external configs.
    const ledgerRecords = this.ledgerRepo.list({
      assetKind: 'mcp_server',
      assetId: existing.id,
    });
    const handledClis = new Set<AssetTargetCliId>();
    for (const rec of ledgerRecords) {
      if (handledClis.has(rec.targetCli)) {
        continue;
      }
      handledClis.add(rec.targetCli);
      const targetPath = resolveCliMcpConfigPath(rec.targetCli, this.targetPathOptions);
      const configRoot = resolveCliMcpConfigRoot(rec.targetCli, this.targetPathOptions);
      verifySafeExternalTargetPath(targetPath, configRoot);

      const existingText = readRegularFileTextNoFollow(targetPath);
      if (existingText === null) {
        continue;
      }

      try {
        const existingEntries =
          rec.targetCli === 'codex'
            ? extractTomlMcpServers(existingText)
            : extractJsoncMcpServers(existingText, rec.targetCli);

        if (!existingEntries.some((entry) => entry.name === existing.name)) {
          continue;
        }

        const patchedText =
          rec.targetCli === 'codex'
            ? patchTomlMcpConfig(existingText, [], { previousManagedNames: [existing.name] })
            : patchJsoncMcpConfig(existingText, [], rec.targetCli, {
                previousManagedNames: [existing.name],
              });

        this.backupManager.createBackup({
          reason: 'mcp_sync',
          assetKind: 'mcp_server',
          assetId: existing.id,
          targetCli: rec.targetCli,
          targetPath,
          summary: `Auto-withdraw deleted MCP server "${existing.name}" from ${rec.targetCli}`,
        });

        writeTempThenRenameWithRetry(targetPath, patchedText, { mode: PRIVATE_FILE_MODE });
        const newSha256 = computeSha256Hex(patchedText);

        const siblingLedgers = this.ledgerRepo.list({
          assetKind: 'mcp_server',
          targetCli: rec.targetCli,
        });
        for (const sibling of siblingLedgers) {
          if (sibling.assetId !== existing.id && sibling.status === 'synced') {
            this.upsertLedger({
              assetKind: 'mcp_server',
              assetId: sibling.assetId,
              targetCli: rec.targetCli,
              targetPath,
              syncMode: sibling.syncMode,
              status: 'synced',
              lastSyncedSha256: newSha256,
            });
          }
        }
      } catch (err) {
        if (err instanceof StateRootSecurityError) {
          throw err;
        }
        // Best-effort if an external config file was externally corrupted; do not wedge DB deletion.
      }
    }

    const deleted = this.withTransaction(() => {
      const ok = this.mcpRepo.delete(parsedId.data);
      if (!ok) {
        return false;
      }
      this.ledgerRepo.deleteByAsset('mcp_server', parsedId.data);
      return true;
    });

    if (!deleted) {
      throw new DaemonServiceError(
        404,
        'MCP_SERVER_NOT_FOUND',
        `MCP server "${parsedId.data}" not found.`,
      );
    }
    return DeleteMcpAssetResponseSchema.parse({ deletedId: parsedId.data });
  }

  previewMcpSync(rawInput: unknown): PreviewMcpSyncResponse {
    const parsed = PreviewMcpSyncRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid preview MCP sync request.', {
        details: parsed.error.issues,
      });
    }
    const input: PreviewMcpSyncRequest = parsed.data;
    const servers = this.resolveTargetMcpServers(input.serverIds);
    for (const srv of servers) {
      assertNoPlaintextSecrets(srv);
    }

    const targets: McpSyncPreviewTarget[] = [];
    for (const targetCli of input.targetClis) {
      const targetPath = resolveCliMcpConfigPath(targetCli, this.targetPathOptions);
      const configRoot = resolveCliMcpConfigRoot(targetCli, this.targetPathOptions);
      verifySafeExternalTargetPath(targetPath, configRoot);

      const rawExisting = readRegularFileTextNoFollow(targetPath);
      const existed = rawExisting !== null;
      const existingText = rawExisting ?? '';
      const existingSha256 = existingText.length > 0 ? computeSha256Hex(existingText) : null;

      const patchedText =
        targetCli === 'codex'
          ? patchTomlMcpConfig(existingText, servers)
          : patchJsoncMcpConfig(existingText, servers, targetCli);
      const patchedSha256 = computeSha256Hex(patchedText);

      const beforeDrafts =
        targetCli === 'codex'
          ? extractTomlMcpServers(existingText)
          : extractJsoncMcpServers(existingText, targetCli);
      const beforeByName = new Map<string, ExtractedMcpServerDraft>(
        beforeDrafts.map((d) => [d.name, d]),
      );

      const addedServers: string[] = [];
      const updatedServers: string[] = [];
      const removedServers: string[] = [];
      const unchangedServers: string[] = [];

      for (const srv of servers) {
        const prev = beforeByName.get(srv.name);
        if (!srv.enabled) {
          if (prev !== undefined) {
            removedServers.push(srv.name);
          }
          continue;
        }
        if (prev === undefined) {
          addedServers.push(srv.name);
        } else if (areMcpDraftsEquivalent(srv, prev)) {
          unchangedServers.push(srv.name);
        } else {
          updatedServers.push(srv.name);
        }
      }

      const existingCliLedgers = this.ledgerRepo.list({
        assetKind: 'mcp_server',
        targetCli,
      });
      const hasAnyMatchingTrackedSha =
        existingSha256 !== null &&
        existingCliLedgers.some((rec) => rec.lastSyncedSha256 === existingSha256);

      const hasConflict =
        existingSha256 !== null &&
        existingCliLedgers.length > 0 &&
        !hasAnyMatchingTrackedSha &&
        existingSha256 !== patchedSha256 &&
        input.forceOverwrite !== true;

      const primaryServer = servers[0];
      const conflict =
        hasConflict && primaryServer !== undefined
          ? AssetConflictDetailSchema.parse({
              assetKind: 'mcp_server',
              assetId: primaryServer.id,
              assetName: primaryServer.name,
              targetCli,
              targetPath,
              localContent: patchedText,
              localSha256: patchedSha256,
              externalContent: existingText,
              externalSha256: existingSha256!,
              lastSyncedSha256: existingCliLedgers[0]!.lastSyncedSha256,
            })
          : null;

      targets.push(
        McpSyncPreviewTargetSchema.parse({
          targetCli,
          targetPath,
          configFormat: targetCli === 'codex' ? 'toml' : 'jsonc',
          existed,
          hasConflict,
          hasChanges: existingText !== patchedText,
          beforeContent: existingText,
          afterContent: patchedText,
          beforeSha256: existingSha256,
          afterSha256: patchedSha256,
          addedServers,
          updatedServers,
          removedServers,
          unchangedServers,
          conflict,
        }),
      );
    }

    return PreviewMcpSyncResponseSchema.parse({
      targets,
      hasAnyConflicts: targets.some((t) => t.hasConflict),
      hasAnyChanges: targets.some((t) => t.hasChanges),
    });
  }

  syncMcpTargets(rawInput: unknown): SyncAssetResultResponse {
    const parsed = SyncMcpTargetsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid sync MCP targets request.', {
        details: parsed.error.issues,
      });
    }
    const input: SyncMcpTargetsRequest = parsed.data;
    const servers = this.resolveTargetMcpServers(input.serverIds);
    for (const srv of servers) {
      assertNoPlaintextSecrets(srv);
    }

    const results: SyncOperationResultItem[] = [];
    const conflicts: AssetConflictDetail[] = [];

    for (const targetCli of input.targetClis) {
      const targetPath = resolveCliMcpConfigPath(targetCli, this.targetPathOptions);
      const configRoot = resolveCliMcpConfigRoot(targetCli, this.targetPathOptions);
      verifySafeExternalTargetPath(targetPath, configRoot);

      const existingText = readRegularFileTextNoFollow(targetPath) ?? '';
      const existingSha256 = existingText.length > 0 ? computeSha256Hex(existingText) : null;

      const patchedText =
        targetCli === 'codex'
          ? patchTomlMcpConfig(existingText, servers)
          : patchJsoncMcpConfig(existingText, servers, targetCli);
      const patchedSha256 = computeSha256Hex(patchedText);

      // Check if an existing tracked target file was edited externally since our last sync.
      const existingCliLedgers = this.ledgerRepo.list({
        assetKind: 'mcp_server',
        targetCli,
      });
      const hasAnyMatchingTrackedSha =
        existingSha256 !== null &&
        existingCliLedgers.some((rec) => rec.lastSyncedSha256 === existingSha256);

      if (
        existingSha256 !== null &&
        existingCliLedgers.length > 0 &&
        !hasAnyMatchingTrackedSha &&
        existingSha256 !== patchedSha256 &&
        input.forceOverwrite !== true
      ) {
        const primaryServer = servers[0];
        if (primaryServer !== undefined) {
          conflicts.push(
            AssetConflictDetailSchema.parse({
              assetKind: 'mcp_server',
              assetId: primaryServer.id,
              assetName: primaryServer.name,
              targetCli,
              targetPath,
              localContent: patchedText,
              localSha256: patchedSha256,
              externalContent: existingText,
              externalSha256: existingSha256,
              lastSyncedSha256: existingCliLedgers[0]!.lastSyncedSha256,
            }),
          );
        }
        for (const srv of servers) {
          const prevLedger = this.ledgerRepo.findByKey('mcp_server', srv.id, targetCli);
          this.upsertLedger({
            assetKind: 'mcp_server',
            assetId: srv.id,
            targetCli,
            targetPath,
            syncMode: prevLedger?.syncMode ?? 'manual',
            status: 'drifted',
            lastSyncedSha256: prevLedger?.lastSyncedSha256 ?? patchedSha256,
          });
          this.emitSyncStatusChanged('mcp_server', srv.id, targetCli, 'drifted');
          results.push(
            SyncOperationResultItemSchema.parse({
              assetKind: 'mcp_server',
              assetId: srv.id,
              targetCli,
              targetPath,
              status: 'drifted',
              backupId: null,
              errorMessage: 'External MCP config drifted since last sync; conflict resolution required.',
            }),
          );
        }
        continue;
      }

      const backup =
        servers.length > 0
          ? this.backupManager.createBackup({
              reason: 'mcp_sync',
              assetKind: 'mcp_server',
              assetId: servers[0]!.id,
              targetCli,
              targetPath,
              summary: `Sync ${servers.length} MCP server(s) to ${targetCli}`,
            })
          : null;

      writeTempThenRenameWithRetry(targetPath, patchedText, { mode: PRIVATE_FILE_MODE });

      // Update ledger records for synced servers AND keep other tracked servers sharing the file in sync.
      const syncedServerIds = new Set(servers.map((s) => s.id));
      for (const srv of servers) {
        this.upsertLedger({
          assetKind: 'mcp_server',
          assetId: srv.id,
          targetCli,
          targetPath,
          syncMode: 'manual',
          status: 'synced',
          lastSyncedSha256: patchedSha256,
        });
        this.emitSyncStatusChanged('mcp_server', srv.id, targetCli, 'synced');
        results.push(
          SyncOperationResultItemSchema.parse({
            assetKind: 'mcp_server',
            assetId: srv.id,
            targetCli,
            targetPath,
            status: 'synced',
            backupId: backup?.backupId ?? null,
            errorMessage: null,
          }),
        );
      }

      for (const other of existingCliLedgers) {
        if (!syncedServerIds.has(other.assetId) && other.status === 'synced') {
          this.upsertLedger({
            assetKind: 'mcp_server',
            assetId: other.assetId,
            targetCli,
            targetPath,
            syncMode: other.syncMode,
            status: 'synced',
            lastSyncedSha256: patchedSha256,
          });
        }
      }
    }

    return SyncAssetResultResponseSchema.parse({ results, conflicts });
  }

  private resolveTargetMcpServers(serverIds?: readonly string[]): McpAssetServer[] {
    if (serverIds === undefined) {
      return this.mcpRepo.list();
    }
    const servers: McpAssetServer[] = [];
    for (const id of serverIds) {
      const server = this.mcpRepo.findById(id);
      if (server === null) {
        throw new DaemonServiceError(404, 'MCP_SERVER_NOT_FOUND', `MCP server "${id}" not found.`);
      }
      servers.push(server);
    }
    return servers;
  }

  // ── Memory & Rules Assets, Guardrails & Sync ───────────────────────────────

  private collectBlockWarnings(block: MemoryAssetBlock): MemoryGuardrailWarning[] {
    return [
      ...inspectMemoryGuardrails('codex', block.contentMd),
      ...inspectMemoryGuardrails('claude-code', block.contentMd),
      ...inspectMemoryGuardrails('cursor', toCursorMdc(block)),
    ];
  }

  listMemoryAssets(rawQuery?: unknown): ListMemoryAssetsResponse {
    let filter: ListMemoryAssetsQuery | undefined;
    if (rawQuery !== undefined) {
      const parsed = ListMemoryAssetsQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list memory query.', {
          details: parsed.error.issues,
        });
      }
      filter = parsed.data;
    }

    const blocks = this.memoryRepo.list(filter);
    const syncRecords = this.ledgerRepo.list({ assetKind: 'memory_block' });
    const warnings: MemoryGuardrailWarning[] = [];
    for (const block of blocks) {
      warnings.push(...this.collectBlockWarnings(block));
    }
    return ListMemoryAssetsResponseSchema.parse({ blocks, syncRecords, warnings });
  }

  createMemoryAsset(rawInput: unknown): MemoryAssetResponse {
    const parsed = CreateMemoryAssetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create memory block request.', {
        details: parsed.error.issues,
      });
    }
    const input = parsed.data;
    if (this.memoryRepo.findByName(input.name) !== null) {
      throw new DaemonServiceError(
        409,
        'MEMORY_BLOCK_ALREADY_EXISTS',
        `Memory block "${input.name}" already exists.`,
      );
    }

    const timestamp = this.now();
    try {
      const block = this.memoryRepo.create({
        id: EntityIdSchema.parse(this.idGenerator()),
        name: input.name,
        title: input.title,
        scope: input.scope,
        targetId: input.targetId,
        contentMd: input.contentMd,
        priority: input.priority,
        enabled: input.enabled,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return MemoryAssetResponseSchema.parse({
        block,
        warnings: this.collectBlockWarnings(block),
      });
    } catch (err) {
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'MEMORY_BLOCK_ALREADY_EXISTS',
          `Memory block "${input.name}" already exists.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  updateMemoryAsset(id: string, rawInput: unknown): MemoryAssetResponse {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid memory block id "${String(id)}".`);
    }
    const parsed = UpdateMemoryAssetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update memory block request.', {
        details: parsed.error.issues,
      });
    }

    try {
      const updated = this.memoryRepo.update(parsedId.data, {
        ...parsed.data,
        updatedAt: this.now(),
      });
      if (updated === null) {
        throw new DaemonServiceError(
          404,
          'MEMORY_BLOCK_NOT_FOUND',
          `Memory block "${parsedId.data}" not found.`,
        );
      }
      return MemoryAssetResponseSchema.parse({
        block: updated,
        warnings: this.collectBlockWarnings(updated),
      });
    } catch (err) {
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'MEMORY_BLOCK_ALREADY_EXISTS',
          'A memory block with that name already exists.',
          { cause: err },
        );
      }
      throw err;
    }
  }

  deleteMemoryAsset(id: string): DeleteMemoryAssetResponse {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid memory block id "${String(id)}".`);
    }
    const deleted = this.withTransaction(() => {
      const ok = this.memoryRepo.delete(parsedId.data);
      if (!ok) {
        return false;
      }
      for (const rec of this.ledgerRepo.list({
        assetKind: 'memory_block',
        assetId: parsedId.data,
      })) {
        this.ledgerRepo.delete(rec.id);
      }
      return true;
    });

    if (!deleted) {
      throw new DaemonServiceError(
        404,
        'MEMORY_BLOCK_NOT_FOUND',
        `Memory block "${parsedId.data}" not found.`,
      );
    }
    return DeleteMemoryAssetResponseSchema.parse({ deletedId: parsedId.data });
  }

  syncMemoryTargets(rawInput: unknown): SyncAssetResultResponse {
    return this.syncMemoryTargetsInternal(rawInput, { replaceUnmanagedFile: false });
  }

  private syncMemoryTargetsInternal(
    rawInput: unknown,
    options?: { readonly replaceUnmanagedFile?: boolean },
  ): SyncAssetResultResponse {
    const parsed = SyncMemoryTargetsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid sync memory targets request.', {
        details: parsed.error.issues,
      });
    }
    const input: SyncMemoryTargetsRequest = parsed.data;
    const blocks = this.resolveTargetMemoryBlocks(input.blockIds);
    const effectiveOpts: CliTargetPathOptions = {
      ...this.targetPathOptions,
      ...(input.bridgeTargetDir !== undefined ? { workspacePath: input.bridgeTargetDir } : {}),
    };

    const results: SyncOperationResultItem[] = [];
    const conflicts: AssetConflictDetail[] = [];

    for (const targetCli of input.targetClis) {
      if (targetCli === 'cursor') {
        for (const block of blocks) {
          const slug = deriveSafeSlug(block.name, `rule-${block.id.slice(0, 8)}`);
          const blockOpts: CliTargetPathOptions = { ...effectiveOpts, slug };
          const targetPath = resolveCliMemoryTargetPath('cursor', block.scope, blockOpts);
          const targetRoot = resolveCliMemoryTargetRoot('cursor', block.scope, blockOpts);
          verifySafeExternalTargetPath(targetPath, targetRoot);

          const renderedContent = toCursorMdc(block);
          const warnings = inspectMemoryGuardrails('cursor', renderedContent);
          const renderedSha256 = computeSha256Hex(renderedContent);

          const existingContent = readRegularFileTextNoFollow(targetPath);
          const existingSha256 =
            existingContent !== null ? computeSha256Hex(existingContent) : null;
          const ledger = this.ledgerRepo.findByKey('memory_block', block.id, 'cursor');

          const driftedExternally =
            existingContent !== null &&
            existingSha256 !== renderedSha256 &&
            (ledger === null || existingSha256 !== ledger.lastSyncedSha256);

          if (driftedExternally && input.forceOverwrite !== true) {
            conflicts.push(
              AssetConflictDetailSchema.parse({
                assetKind: 'memory_block',
                assetId: block.id,
                assetName: block.name,
                targetCli: 'cursor',
                targetPath,
                localContent: renderedContent,
                localSha256: renderedSha256,
                externalContent: existingContent,
                externalSha256: existingSha256!,
                lastSyncedSha256: ledger?.lastSyncedSha256 ?? null,
              }),
            );
            this.upsertLedger({
              assetKind: 'memory_block',
              assetId: block.id,
              targetCli: 'cursor',
              targetPath,
              syncMode: ledger?.syncMode ?? 'manual',
              status: 'drifted',
              lastSyncedSha256: ledger?.lastSyncedSha256 ?? renderedSha256,
            });
            this.emitSyncStatusChanged('memory_block', block.id, 'cursor', 'drifted');
            results.push(
              SyncOperationResultItemSchema.parse({
                assetKind: 'memory_block',
                assetId: block.id,
                targetCli: 'cursor',
                targetPath,
                status: 'drifted',
                backupId: null,
                errorMessage: 'External Cursor .mdc rule drifted; conflict resolution required.',
                warnings,
              }),
            );
            continue;
          }

          const backup = this.backupManager.createBackup({
            reason: 'memory_sync',
            assetKind: 'memory_block',
            assetId: block.id,
            targetCli: 'cursor',
            targetPath,
            summary: `Sync memory rule "${block.name}" to Cursor`,
          });

          writeTempThenRenameWithRetry(targetPath, renderedContent, { mode: PRIVATE_FILE_MODE });
          this.upsertLedger({
            assetKind: 'memory_block',
            assetId: block.id,
            targetCli: 'cursor',
            targetPath,
            syncMode: 'manual',
            status: 'synced',
            lastSyncedSha256: renderedSha256,
          });
          this.emitSyncStatusChanged('memory_block', block.id, 'cursor', 'synced');
          results.push(
            SyncOperationResultItemSchema.parse({
              assetKind: 'memory_block',
              assetId: block.id,
              targetCli: 'cursor',
              targetPath,
              status: 'synced',
              backupId: backup.backupId,
              errorMessage: null,
              warnings,
            }),
          );
        }
        continue;
      }

      // Non-Cursor targets group blocks by resolved targetPath (e.g. global CLAUDE.md vs workspace CLAUDE.md).
      const groups = new Map<
        string,
        { targetRoot: string; blocks: MemoryAssetBlock[] }
      >();
      for (const block of blocks) {
        const targetPath = resolveCliMemoryTargetPath(targetCli, block.scope, effectiveOpts);
        const targetRoot = resolveCliMemoryTargetRoot(targetCli, block.scope, effectiveOpts);
        const group = groups.get(targetPath);
        if (group !== undefined) {
          group.blocks.push(block);
        } else {
          groups.set(targetPath, { targetRoot, blocks: [block] });
        }
      }

      for (const [targetPath, group] of groups.entries()) {
        verifySafeExternalTargetPath(targetPath, group.targetRoot);
        const primaryBlock = group.blocks[0]!;
        const rawManagedContent = group.blocks.map((b) => b.contentMd).join('\n\n');
        const existingContent = readRegularFileTextNoFollow(targetPath);
        const existingSha256 =
          existingContent !== null ? computeSha256Hex(existingContent) : null;

        const existingHasManaged =
          existingContent !== null && hasManagedMemoryBlock(existingContent);
        const outsideManagedContent =
          existingContent !== null ? stripManagedMemoryBlock(existingContent) : '';
        const outsideHasBridge =
          existingContent !== null && hasAgentsMdBridgeOrRef(outsideManagedContent);

        let managedPayload = rawManagedContent;
        if (
          input.injectAgentsBridge &&
          (targetCli === 'claude-code' || targetCli === 'antigravity') &&
          !outsideHasBridge
        ) {
          managedPayload = insertAgentsMdBridgeText(managedPayload).content;
        }

        const shouldUseManagedFence =
          existingHasManaged ||
          (existingContent !== null &&
            input.forceOverwrite === true &&
            options?.replaceUnmanagedFile !== true);

        const targetWriteContent = shouldUseManagedFence
          ? mergeManagedMemoryBlockText(existingContent!, managedPayload).content
          : managedPayload;

        const warnings = inspectMemoryGuardrails(targetCli, targetWriteContent);
        const managedSha256 = computeSha256Hex(managedPayload);
        const targetWriteSha256 = computeSha256Hex(targetWriteContent);
        const primaryLedger = this.ledgerRepo.findByKey(
          'memory_block',
          primaryBlock.id,
          targetCli,
        );

        const hasMatchingTrackedSha =
          existingSha256 !== null &&
          group.blocks.some((b) => {
            const rec = this.ledgerRepo.findByKey('memory_block', b.id, targetCli);
            return rec !== null && rec.lastSyncedSha256 === existingSha256;
          });

        if (
          existingContent !== null &&
          existingSha256 !== targetWriteSha256 &&
          !hasMatchingTrackedSha &&
          input.forceOverwrite !== true
        ) {
          conflicts.push(
            AssetConflictDetailSchema.parse({
              assetKind: 'memory_block',
              assetId: primaryBlock.id,
              assetName: primaryBlock.name,
              targetCli,
              targetPath,
              localContent: managedPayload,
              localSha256: managedSha256,
              externalContent: existingContent,
              externalSha256: existingSha256!,
              lastSyncedSha256: primaryLedger?.lastSyncedSha256 ?? null,
            }),
          );
          for (const block of group.blocks) {
            const rec = this.ledgerRepo.findByKey('memory_block', block.id, targetCli);
            this.upsertLedger({
              assetKind: 'memory_block',
              assetId: block.id,
              targetCli,
              targetPath,
              syncMode: rec?.syncMode ?? 'manual',
              status: 'drifted',
              lastSyncedSha256: rec?.lastSyncedSha256 ?? targetWriteSha256,
            });
            this.emitSyncStatusChanged('memory_block', block.id, targetCli, 'drifted');
            results.push(
              SyncOperationResultItemSchema.parse({
                assetKind: 'memory_block',
                assetId: block.id,
                targetCli,
                targetPath,
                status: 'drifted',
                backupId: null,
                errorMessage: 'External memory/rules file drifted; conflict resolution required.',
                warnings,
              }),
            );
          }
          continue;
        }

        const backup = this.backupManager.createBackup({
          reason: 'memory_sync',
          assetKind: 'memory_block',
          assetId: primaryBlock.id,
          targetCli,
          targetPath,
          summary: `Sync ${group.blocks.length} memory block(s) to ${targetCli}`,
        });

        writeTempThenRenameWithRetry(targetPath, targetWriteContent, { mode: PRIVATE_FILE_MODE });
        const finalSha256 = targetWriteSha256;

        for (const block of group.blocks) {
          this.upsertLedger({
            assetKind: 'memory_block',
            assetId: block.id,
            targetCli,
            targetPath,
            syncMode: 'manual',
            status: 'synced',
            lastSyncedSha256: finalSha256,
          });
          this.emitSyncStatusChanged('memory_block', block.id, targetCli, 'synced');
          results.push(
            SyncOperationResultItemSchema.parse({
              assetKind: 'memory_block',
              assetId: block.id,
              targetCli,
              targetPath,
              status: 'synced',
              backupId: backup.backupId,
              errorMessage: null,
              warnings,
            }),
          );
        }
      }
    }

    return SyncAssetResultResponseSchema.parse({ results, conflicts });
  }

  private resolveTargetMemoryBlocks(blockIds?: readonly string[]): MemoryAssetBlock[] {
    if (blockIds === undefined) {
      return this.memoryRepo.list({ enabledOnly: true });
    }
    const blocks: MemoryAssetBlock[] = [];
    for (const id of blockIds) {
      const block = this.memoryRepo.findById(id);
      if (block === null) {
        throw new DaemonServiceError(
          404,
          'MEMORY_BLOCK_NOT_FOUND',
          `Memory block "${id}" not found.`,
        );
      }
      blocks.push(block);
    }
    return blocks;
  }

  // ── Backups & Rollback Delegation ──────────────────────────────────────────

  listBackups(limit?: number) {
    return this.backupManager.listBackups(limit);
  }

  rollbackBackup(backupId: string) {
    return this.backupManager.rollbackBackup(backupId);
  }

  // ── Absorb External & Conflict Merge ───────────────────────────────────────

  absorbExternalAsset(rawInput: unknown): AbsorbExternalAssetResponse {
    const parsed = AbsorbExternalAssetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid absorb external asset request.', {
        details: parsed.error.issues,
      });
    }
    const input: AbsorbExternalAssetRequest = parsed.data;

    switch (input.assetKind) {
      case 'skill':
        return this.absorbExternalSkill(input);
      case 'mcp_server':
        return this.absorbExternalMcp(input);
      case 'memory_block':
        return this.absorbExternalMemory(input);
    }
  }

  private absorbExternalSkill(input: AbsorbExternalAssetRequest): AbsorbExternalAssetResponse {
    const existingSkill =
      input.skillId !== undefined ? this.skillsRepo.findById(input.skillId) : null;
    if (input.skillId !== undefined && existingSkill === null) {
      throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${input.skillId}" not found.`);
    }

    let externalDir: string;
    if (input.targetPath !== undefined) {
      externalDir = path.resolve(input.targetPath);
    } else if (existingSkill !== null) {
      externalDir = resolveCliSkillDir(
        input.targetCli,
        existingSkill.name,
        this.targetPathOptions,
      );
    } else {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        'Either skillId or targetPath is required to absorb an external skill.',
      );
    }

    const skillsRoot = resolveCliSkillsRoot(input.targetCli, this.targetPathOptions);
    if (externalDir.startsWith(path.resolve(skillsRoot))) {
      verifySafeExternalTargetPath(externalDir, skillsRoot, {
        allowedSymlinkTargetRoot: this.statePaths.skillsDir,
      });
    } else {
      const st = lstatIfExists(externalDir);
      if (st !== null && st.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing to absorb symlinked skill directory: ${externalDir}`,
          { targetPath: externalDir },
        );
      }
    }

    const extMdPath = path.join(externalDir, 'SKILL.md');
    const externalMd = readRegularFileTextNoFollow(extMdPath);
    if (externalMd === null) {
      throw new DaemonServiceError(
        404,
        'MISSING_SKILL_MD',
        `External skill SKILL.md not found at: ${extMdPath}`,
      );
    }
    const externalSha256 = computeSkillTreeSha256(externalDir);

    let backupId: string | null = null;
    let savedSkill: Skill;
    if (existingSkill !== null) {
      const centralDir = resolveSkillDir(this.statePaths, existingSkill.name);
      const backup = this.backupManager.createBackup({
        reason: 'absorb',
        assetKind: 'skill',
        assetId: existingSkill.id,
        targetCli: input.targetCli,
        targetPath: centralDir,
        summary: `Backup central skill "${existingSkill.name}" before absorbing from ${input.targetCli}`,
      });
      backupId = backup.backupId;
      const updated = this.skillService.updateSkill(existingSkill.id, {
        contentMarkdown: externalMd,
      });
      savedSkill = updated;
    } else {
      const fm = parseSkillFrontmatter(externalMd, path.basename(externalDir));
      const candidateName = deriveSafeSlug(
        fm.name ?? path.basename(externalDir),
        `skill-${crypto.randomUUID().slice(0, 8)}`,
      );
      const byName = this.skillsRepo.findByName(candidateName);
      if (byName !== null) {
        const centralDir = resolveSkillDir(this.statePaths, byName.name);
        const backup = this.backupManager.createBackup({
          reason: 'absorb',
          assetKind: 'skill',
          assetId: byName.id,
          targetCli: input.targetCli,
          targetPath: centralDir,
          summary: `Backup central skill "${byName.name}" before absorbing from ${input.targetCli}`,
        });
        backupId = backup.backupId;
        savedSkill = this.skillService.updateSkill(byName.id, { contentMarkdown: externalMd });
      } else {
        savedSkill = this.skillService.createSkill(
          {
            name: candidateName,
            description: fm.description || candidateName,
            contentMarkdown: externalMd,
          },
          { source: 'imported', originPath: externalDir },
        );
      }
    }

    this.upsertLedger({
      assetKind: 'skill',
      assetId: savedSkill.id,
      targetCli: input.targetCli,
      targetPath: externalDir,
      syncMode: 'manual',
      status: 'synced',
      lastSyncedSha256: externalSha256,
    });
    this.emitSyncStatusChanged('skill', savedSkill.id, input.targetCli, 'synced');

    return AbsorbExternalAssetResponseSchema.parse({
      absorbedCount: 1,
      assetKind: 'skill',
      updatedIds: [savedSkill.id],
      backupId,
    });
  }

  private absorbExternalMcp(input: AbsorbExternalAssetRequest): AbsorbExternalAssetResponse {
    const targetPath =
      input.targetPath !== undefined
        ? path.resolve(input.targetPath)
        : resolveCliMcpConfigPath(input.targetCli, this.targetPathOptions);

    const configRoot = resolveCliMcpConfigRoot(input.targetCli, this.targetPathOptions);
    if (targetPath.startsWith(path.resolve(configRoot))) {
      verifySafeExternalTargetPath(targetPath, configRoot);
    }

    const rawText = readRegularFileTextNoFollow(targetPath);
    if (rawText === null) {
      throw new DaemonServiceError(
        404,
        'FILE_NOT_FOUND',
        `External MCP config not found at: ${targetPath}`,
      );
    }
    const fileSha256 = computeSha256Hex(rawText);

    const drafts =
      input.targetCli === 'codex'
        ? extractTomlMcpServers(rawText)
        : extractJsoncMcpServers(rawText, input.targetCli);

    let filteredDrafts = drafts;
    if (input.serverId !== undefined) {
      const targetServer = this.mcpRepo.findById(input.serverId);
      if (targetServer === null) {
        throw new DaemonServiceError(
          404,
          'MCP_SERVER_NOT_FOUND',
          `MCP server "${input.serverId}" not found.`,
        );
      }
      filteredDrafts = drafts.filter((d) => d.name === targetServer.name);
    }

    const updatedIds: string[] = [];
    const timestamp = this.now();

    for (const draft of filteredDrafts) {
      // Masking/sanitizing already stripped plaintext secrets in extract*McpServers.
      assertNoPlaintextSecrets({
        name: draft.name,
        transport: draft.transport,
        command: draft.command,
        args: draft.args,
        url: draft.url,
        envKeys: draft.envKeys,
        bearerTokenEnvVar: draft.bearerTokenEnvVar,
      });

      const existing = this.mcpRepo.findByName(draft.name);
      let saved: McpAssetServer;
      if (existing !== null) {
        const updated = this.mcpRepo.update(existing.id, {
          transport: draft.transport,
          command: draft.command,
          args: draft.args,
          url: draft.url,
          envKeys: draft.envKeys,
          bearerTokenEnvVar: draft.bearerTokenEnvVar,
          enabled: draft.enabled,
          updatedAt: timestamp,
        });
        saved = updated ?? existing;
      } else {
        saved = this.mcpRepo.create({
          id: EntityIdSchema.parse(this.idGenerator()),
          name: draft.name,
          transport: draft.transport,
          command: draft.command,
          args: draft.args,
          url: draft.url,
          envKeys: draft.envKeys,
          bearerTokenEnvVar: draft.bearerTokenEnvVar,
          lifecycle: 'stateless',
          scope: 'global',
          enabled: draft.enabled,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }

      this.upsertLedger({
        assetKind: 'mcp_server',
        assetId: saved.id,
        targetCli: input.targetCli,
        targetPath,
        syncMode: 'manual',
        status: 'synced',
        lastSyncedSha256: fileSha256,
      });
      this.emitSyncStatusChanged('mcp_server', saved.id, input.targetCli, 'synced');
      updatedIds.push(saved.id);
    }

    return AbsorbExternalAssetResponseSchema.parse({
      absorbedCount: updatedIds.length,
      assetKind: 'mcp_server',
      updatedIds,
      backupId: null,
    });
  }

  private absorbExternalMemory(input: AbsorbExternalAssetRequest): AbsorbExternalAssetResponse {
    const existingBlock =
      input.memoryBlockId !== undefined ? this.memoryRepo.findById(input.memoryBlockId) : null;
    if (input.memoryBlockId !== undefined && existingBlock === null) {
      throw new DaemonServiceError(
        404,
        'MEMORY_BLOCK_NOT_FOUND',
        `Memory block "${input.memoryBlockId}" not found.`,
      );
    }

    const scope = existingBlock?.scope ?? 'global';
    const slug = existingBlock ? deriveSafeSlug(existingBlock.name, 'agent-delegate') : 'agent-delegate';
    const opts: CliTargetPathOptions = { ...this.targetPathOptions, slug };
    const targetPath =
      input.targetPath !== undefined
        ? path.resolve(input.targetPath)
        : resolveCliMemoryTargetPath(input.targetCli, scope, opts);

    if (input.targetPath === undefined) {
      const targetRoot = resolveCliMemoryTargetRoot(input.targetCli, scope, opts);
      verifySafeExternalTargetPath(targetPath, targetRoot);
    }

    const rawExternal = readRegularFileTextNoFollow(targetPath);
    if (rawExternal === null) {
      throw new DaemonServiceError(
        404,
        'FILE_NOT_FOUND',
        `External memory/rules file not found at: ${targetPath}`,
      );
    }

    const externalSha256 = computeSha256Hex(rawExternal);
    const canonicalContent = input.targetCli === 'cursor' ? fromCursorMdc(rawExternal) : rawExternal;
    const timestamp = this.now();

    let saved: MemoryAssetBlock;
    if (existingBlock !== null) {
      const updated = this.memoryRepo.update(existingBlock.id, {
        contentMd: canonicalContent,
        updatedAt: timestamp,
      });
      saved = updated ?? existingBlock;
    } else {
      const baseSlug = deriveSafeSlug(
        `${input.targetCli}-${path.basename(targetPath, path.extname(targetPath))}`,
        `memory-${crypto.randomUUID().slice(0, 8)}`,
      );
      const byName = this.memoryRepo.findByName(baseSlug);
      if (byName !== null) {
        const updated = this.memoryRepo.update(byName.id, {
          contentMd: canonicalContent,
          updatedAt: timestamp,
        });
        saved = updated ?? byName;
      } else {
        saved = this.memoryRepo.create({
          id: EntityIdSchema.parse(this.idGenerator()),
          name: baseSlug,
          title: `${input.targetCli} (${path.basename(targetPath)})`,
          scope: 'global',
          targetId: null,
          contentMd: canonicalContent,
          priority: 100,
          enabled: true,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
    }

    this.upsertLedger({
      assetKind: 'memory_block',
      assetId: saved.id,
      targetCli: input.targetCli,
      targetPath,
      syncMode: 'manual',
      status: 'synced',
      lastSyncedSha256: externalSha256,
    });
    this.emitSyncStatusChanged('memory_block', saved.id, input.targetCli, 'synced');

    return AbsorbExternalAssetResponseSchema.parse({
      absorbedCount: 1,
      assetKind: 'memory_block',
      updatedIds: [saved.id],
      backupId: null,
    });
  }

  resolveConflict(rawInput: unknown): SyncOperationResultItem {
    const parsed = ResolveConflictRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid resolve conflict request.', {
        details: parsed.error.issues,
      });
    }
    const input: ResolveConflictRequest = parsed.data;

    if (input.resolution === 'keep_local') {
      if (input.assetKind === 'skill') {
        const res = this.syncSkills({
          skillIds: [input.assetId],
          targetClis: [input.targetCli],
          forceOverwrite: true,
        });
        return res.results[0]!;
      }
      if (input.assetKind === 'mcp_server') {
        const res = this.syncMcpTargets({
          serverIds: [input.assetId],
          targetClis: [input.targetCli],
          forceOverwrite: true,
        });
        return res.results[0]!;
      }
      const res = this.syncMemoryTargetsInternal(
        {
          blockIds: [input.assetId],
          targetClis: [input.targetCli],
          forceOverwrite: true,
        },
        { replaceUnmanagedFile: true },
      );
      return res.results[0]!;
    }

    if (input.resolution === 'accept_external') {
      if (input.assetKind === 'skill') {
        const skill = this.skillsRepo.findById(input.assetId);
        if (skill === null) {
          throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${input.assetId}" not found.`);
        }
        const targetPath = resolveCliSkillDir(input.targetCli, skill.name, this.targetPathOptions);
        this.absorbExternalSkill({
          assetKind: 'skill',
          targetCli: input.targetCli,
          skillId: skill.id,
          targetPath,
        });
        const ledger = this.ledgerRepo.findByKey('skill', skill.id, input.targetCli);
        return SyncOperationResultItemSchema.parse({
          assetKind: 'skill',
          assetId: skill.id,
          targetCli: input.targetCli,
          targetPath,
          status: ledger?.status ?? 'synced',
          backupId: null,
          errorMessage: null,
        });
      }

      if (input.assetKind === 'mcp_server') {
        const server = this.mcpRepo.findById(input.assetId);
        if (server === null) {
          throw new DaemonServiceError(
            404,
            'MCP_SERVER_NOT_FOUND',
            `MCP server "${input.assetId}" not found.`,
          );
        }
        const targetPath = resolveCliMcpConfigPath(input.targetCli, this.targetPathOptions);
        this.absorbExternalMcp({
          assetKind: 'mcp_server',
          targetCli: input.targetCli,
          serverId: server.id,
          targetPath,
        });
        return SyncOperationResultItemSchema.parse({
          assetKind: 'mcp_server',
          assetId: server.id,
          targetCli: input.targetCli,
          targetPath,
          status: 'synced',
          backupId: null,
          errorMessage: null,
        });
      }

      const block = this.memoryRepo.findById(input.assetId);
      if (block === null) {
        throw new DaemonServiceError(
          404,
          'MEMORY_BLOCK_NOT_FOUND',
          `Memory block "${input.assetId}" not found.`,
        );
      }
      const slug = deriveSafeSlug(block.name, `rule-${block.id.slice(0, 8)}`);
      const targetPath = resolveCliMemoryTargetPath(input.targetCli, block.scope, {
        ...this.targetPathOptions,
        slug,
      });
      this.absorbExternalMemory({
        assetKind: 'memory_block',
        targetCli: input.targetCli,
        memoryBlockId: block.id,
        targetPath,
      });
      return SyncOperationResultItemSchema.parse({
        assetKind: 'memory_block',
        assetId: block.id,
        targetCli: input.targetCli,
        targetPath,
        status: 'synced',
        backupId: null,
        errorMessage: null,
      });
    }

    // resolution === 'manual_merge'
    const mergedContent = input.mergedContent!;

    if (input.assetKind === 'skill') {
      const skill = this.skillsRepo.findById(input.assetId);
      if (skill === null) {
        throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${input.assetId}" not found.`);
      }
      const targetPath = resolveCliSkillDir(input.targetCli, skill.name, this.targetPathOptions);
      const skillsRoot = resolveCliSkillsRoot(input.targetCli, this.targetPathOptions);
      verifySafeExternalTargetPath(targetPath, skillsRoot, {
        allowedSymlinkTargetRoot: this.statePaths.skillsDir,
      });

      const backup = this.backupManager.createBackup({
        reason: 'conflict_resolve',
        assetKind: 'skill',
        assetId: skill.id,
        targetCli: input.targetCli,
        targetPath,
        summary: `Manual merge skill "${skill.name}" for ${input.targetCli}`,
        allowedSymlinkTargetRoot: this.statePaths.skillsDir,
      });

      this.skillService.updateSkill(
        skill.id,
        { contentMarkdown: mergedContent },
        { skipAutoSync: true },
      );
      const centralDir = resolveSkillDir(this.statePaths, skill.name);
      const centralMd = readRegularFileTextNoFollow(resolveSkillMdPath(this.statePaths, skill.name)) ?? mergedContent;
      const sanitized = sanitizeSkillMarkdownForTarget(centralMd, input.targetCli);
      const newTargetSha256 = computeSkillTreeSha256(centralDir, sanitized.content);

      copySkillDirectoryWithOverride(centralDir, targetPath, sanitized.content);
      this.upsertLedger({
        assetKind: 'skill',
        assetId: skill.id,
        targetCli: input.targetCli,
        targetPath,
        syncMode: 'auto_copy',
        status: 'synced',
        lastSyncedSha256: newTargetSha256,
      });
      this.emitSyncStatusChanged('skill', skill.id, input.targetCli, 'synced');

      return SyncOperationResultItemSchema.parse({
        assetKind: 'skill',
        assetId: skill.id,
        targetCli: input.targetCli,
        targetPath,
        status: 'synced',
        backupId: backup.backupId,
        errorMessage: null,
        sanitizedFields: sanitized.sanitizedFields,
      });
    }

    if (input.assetKind === 'memory_block') {
      const block = this.memoryRepo.findById(input.assetId);
      if (block === null) {
        throw new DaemonServiceError(
          404,
          'MEMORY_BLOCK_NOT_FOUND',
          `Memory block "${input.assetId}" not found.`,
        );
      }
      const slug = deriveSafeSlug(block.name, `rule-${block.id.slice(0, 8)}`);
      const opts: CliTargetPathOptions = { ...this.targetPathOptions, slug };
      const targetPath = resolveCliMemoryTargetPath(input.targetCli, block.scope, opts);
      const targetRoot = resolveCliMemoryTargetRoot(input.targetCli, block.scope, opts);
      verifySafeExternalTargetPath(targetPath, targetRoot);

      const backup = this.backupManager.createBackup({
        reason: 'conflict_resolve',
        assetKind: 'memory_block',
        assetId: block.id,
        targetCli: input.targetCli,
        targetPath,
        summary: `Manual merge memory "${block.name}" for ${input.targetCli}`,
      });

      const canonicalMd =
        input.targetCli === 'cursor' ? fromCursorMdc(mergedContent) : mergedContent;
      const renderedTarget =
        input.targetCli === 'cursor'
          ? toCursorMdc({ title: block.title, scope: block.scope, contentMd: canonicalMd })
          : mergedContent;
      const newSha256 = computeSha256Hex(renderedTarget);

      writeTempThenRenameWithRetry(targetPath, renderedTarget, { mode: PRIVATE_FILE_MODE });
      this.withTransaction(() => {
        this.memoryRepo.update(block.id, {
          contentMd: canonicalMd,
          updatedAt: this.now(),
        });
        this.upsertLedger({
          assetKind: 'memory_block',
          assetId: block.id,
          targetCli: input.targetCli,
          targetPath,
          syncMode: 'manual',
          status: 'synced',
          lastSyncedSha256: newSha256,
        });
      });
      this.emitSyncStatusChanged('memory_block', block.id, input.targetCli, 'synced');

      return SyncOperationResultItemSchema.parse({
        assetKind: 'memory_block',
        assetId: block.id,
        targetCli: input.targetCli,
        targetPath,
        status: 'synced',
        backupId: backup.backupId,
        errorMessage: null,
        warnings: inspectMemoryGuardrails(input.targetCli, renderedTarget),
      });
    }

    // assetKind === 'mcp_server' manual_merge
    const server = this.mcpRepo.findById(input.assetId);
    if (server === null) {
      throw new DaemonServiceError(
        404,
        'MCP_SERVER_NOT_FOUND',
        `MCP server "${input.assetId}" not found.`,
      );
    }
    const targetPath = resolveCliMcpConfigPath(input.targetCli, this.targetPathOptions);
    const configRoot = resolveCliMcpConfigRoot(input.targetCli, this.targetPathOptions);
    verifySafeExternalTargetPath(targetPath, configRoot);

    const drafts =
      input.targetCli === 'codex'
        ? extractTomlMcpServers(mergedContent)
        : extractJsoncMcpServers(mergedContent, input.targetCli);

    for (const draft of drafts) {
      if (draft.detectedPlaintextSecrets.length > 0) {
        throw new DaemonServiceError(
          400,
          'VALIDATION_ERROR',
          `Merged MCP config contains plaintext secrets: ${draft.detectedPlaintextSecrets.join('; ')}`,
        );
      }
      assertNoPlaintextSecrets({
        name: draft.name,
        transport: draft.transport,
        command: draft.command,
        args: draft.args,
        url: draft.url,
        envKeys: draft.envKeys,
        bearerTokenEnvVar: draft.bearerTokenEnvVar,
      });
    }

    const backup = this.backupManager.createBackup({
      reason: 'conflict_resolve',
      assetKind: 'mcp_server',
      assetId: server.id,
      targetCli: input.targetCli,
      targetPath,
      summary: `Manual merge MCP config for ${input.targetCli}`,
    });

    writeTempThenRenameWithRetry(targetPath, mergedContent, { mode: PRIVATE_FILE_MODE });
    const newSha256 = computeSha256Hex(mergedContent);

    const matchedDraft = drafts.find((d) => d.name === server.name);
    this.withTransaction(() => {
      if (matchedDraft !== undefined) {
        this.mcpRepo.update(server.id, {
          transport: matchedDraft.transport,
          command: matchedDraft.command,
          args: matchedDraft.args,
          url: matchedDraft.url,
          envKeys: matchedDraft.envKeys,
          bearerTokenEnvVar: matchedDraft.bearerTokenEnvVar,
          enabled: matchedDraft.enabled,
          updatedAt: this.now(),
        });
      }
      this.upsertLedger({
        assetKind: 'mcp_server',
        assetId: server.id,
        targetCli: input.targetCli,
        targetPath,
        syncMode: 'manual',
        status: 'synced',
        lastSyncedSha256: newSha256,
      });
    });
    this.emitSyncStatusChanged('mcp_server', server.id, input.targetCli, 'synced');

    return SyncOperationResultItemSchema.parse({
      assetKind: 'mcp_server',
      assetId: server.id,
      targetCli: input.targetCli,
      targetPath,
      status: 'synced',
      backupId: backup.backupId,
      errorMessage: null,
    });
  }
}
