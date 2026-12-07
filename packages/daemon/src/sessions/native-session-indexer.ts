import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EntityIdSchema,
  type GetNativeSessionTranscriptResponse,
  GetNativeSessionTranscriptResponseSchema,
  type ListNativeSessionsResponse,
  ListNativeSessionsResponseSchema,
  ListNativeSessionsQuerySchema,
  NATIVE_AGENT_SOURCES,
  type NativeAgentSource,
  type NativeSessionScanDiagnostic,
  type NativeSessionScanRootsConfig,
  NativeSessionScanRootsConfigSchema,
  type NativeSessionStorageKind,
  type NativeSessionSummary,
  type ReindexNativeSessionsRequest,
  ReindexNativeSessionsRequestSchema,
  type ReindexNativeSessionsResponse,
  ReindexNativeSessionsResponseSchema,
  type ReindexSourceStats,
  UpdateNativeSessionScanRootsRequestSchema,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import {
  ensurePrivateDirectory,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  readFileFromFdUtf8,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from '../config/fs-security.js';
import type { StatePaths } from '../config/state-paths.js';
import type {
  NativeSessionsIndexRepository,
  UpsertNativeSessionInput,
} from '../db/repositories/native-sessions.js';
import { redactSecrets, writeStderrLine } from '../server/log-redaction.js';
import { DaemonServiceError } from '../services/service-errors.js';
import {
  checkExplicitExtraRootAccessible,
  checkRootAccessible,
  createDefaultSessionParsers,
  isWslUncPath,
  makeNativeSessionPk,
  normalizeSafeNativeSessionId,
  type DiscoveredSessionSource,
  type NativeSessionParser,
  type ParsedSessionMetadata,
  type ParserDiscoveryContext,
  resolveAgyBinary,
} from './parsers/index.js';

export const NATIVE_SESSION_SCAN_CONFIG_FILE = 'native-session-scan-config.json';
export const NATIVE_SESSION_SCAN_CACHE_FILE = 'native-session-scan-cache.json';

interface ScanCacheEntry {
  readonly id: string;
  readonly source: NativeAgentSource;
  readonly nativeSessionId: string;
  readonly filePath: string;
  readonly fileMtimeMs: number;
  readonly sizeBytes: number;
  readonly storageKind: NativeSessionStorageKind;
  readonly hasEncryptedReasoning: boolean;
  readonly compactionFilteredCount: number;
  readonly hasBranching: boolean;
}

interface ScanCacheFile {
  lastScannedAt: string | null;
  entries: Record<string, ScanCacheEntry>;
}

export interface NativeSessionIndexerOptions {
  readonly statePaths: StatePaths;
  readonly nativeSessionsRepo: NativeSessionsIndexRepository;
  readonly eventBus?: Pick<EventBus, 'publish'>;
  readonly isStoreOpen?: () => boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => string;
  readonly parsers?: ReadonlyMap<NativeAgentSource, NativeSessionParser>;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function cacheKey(source: NativeAgentSource, nativeSessionId: string): string {
  return `${source}\0${nativeSessionId}`;
}

function defaultStorageKindForSummary(summary: NativeSessionSummary): NativeSessionStorageKind {
  switch (summary.source) {
    case 'claude-code':
      return 'jsonl';
    case 'codex':
      if (summary.filePath.endsWith('.jsonl.zst')) return 'jsonl_zst';
      if (summary.filePath.endsWith('.sqlite') || summary.filePath.endsWith('.db')) return 'sqlite_ro';
      return 'jsonl';
    case 'opencode':
      return 'sqlite_ro';
    case 'pi':
      return 'tree_jsonl';
    case 'cursor':
      return 'vscdb_ro';
    case 'antigravity':
      return 'antigravity_ro';
  }
}

function deriveResumeCommandHint(summary: NativeSessionSummary): string | null {
  if (!summary.supportsNativeResume) {
    return null;
  }
  switch (summary.source) {
    case 'claude-code':
      return `claude --resume ${summary.nativeSessionId} --fork-session`;
    case 'codex':
      return `codex exec resume ${summary.nativeSessionId}`;
    case 'opencode':
      return `opencode run --session ${summary.nativeSessionId} --fork`;
    case 'pi':
      return 'pi --session <cloned>';
    case 'cursor':
      return null;
    case 'antigravity':
      return `agy --conversation ${summary.nativeSessionId}`;
  }
}

function isPathInsideAnyRoot(targetPath: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false;
  const normalizedTarget = path.normalize(targetPath);
  for (const root of roots) {
    const normalizedRoot = path.normalize(root);
    if (
      normalizedTarget === normalizedRoot ||
      normalizedTarget.startsWith(normalizedRoot + path.sep) ||
      normalizedTarget.toLowerCase().startsWith((normalizedRoot + path.sep).toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

export class NativeSessionIndexer {
  private readonly statePaths: StatePaths;
  private readonly nativeSessionsRepo: NativeSessionsIndexRepository;
  private readonly eventBus: Pick<EventBus, 'publish'> | undefined;
  private readonly isStoreOpen: () => boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => string;
  private readonly parsers: ReadonlyMap<NativeAgentSource, NativeSessionParser>;

  private disposed = false;
  private abortCtl = new AbortController();
  private activeScanPromise: Promise<ReindexNativeSessionsResponse> | null = null;
  private scanCache: ScanCacheFile | null = null;

  constructor(options: NativeSessionIndexerOptions) {
    this.statePaths = options.statePaths;
    this.nativeSessionsRepo = options.nativeSessionsRepo;
    this.eventBus = options.eventBus;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir ?? os.homedir();
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => new Date().toISOString());
    this.parsers = options.parsers ?? createDefaultSessionParsers();
  }

  private get scanConfigPath(): string {
    return path.join(this.statePaths.stateDir, NATIVE_SESSION_SCAN_CONFIG_FILE);
  }

  private get scanCachePath(): string {
    return path.join(this.statePaths.stateDir, NATIVE_SESSION_SCAN_CACHE_FILE);
  }

  private ensureStateDir(): void {
    const parent = path.dirname(this.statePaths.stateDir);
    if (parent !== this.statePaths.stateDir) {
      fs.mkdirSync(parent, { recursive: true });
    }
    ensurePrivateDirectory(this.statePaths.stateDir);
  }

  private readScanCache(): ScanCacheFile {
    if (this.scanCache !== null) {
      return this.scanCache;
    }
    try {
      const opened = openExistingRegularFileNoFollow(this.scanCachePath);
      if (opened !== null) {
        try {
          const raw = readFileFromFdUtf8(opened.fd);
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const rec = parsed as Record<string, unknown>;
            const lastScannedAt =
              typeof rec['lastScannedAt'] === 'string' ? rec['lastScannedAt'] : null;
            const rawEntries =
              typeof rec['entries'] === 'object' && rec['entries'] !== null && !Array.isArray(rec['entries'])
                ? (rec['entries'] as Record<string, ScanCacheEntry>)
                : {};
            this.scanCache = { lastScannedAt, entries: { ...rawEntries } };
            return this.scanCache;
          }
        } finally {
          fs.closeSync(opened.fd);
        }
      }
    } catch {
      // Corrupt or unreadable cache falls back cleanly to empty cache.
    }
    this.scanCache = { lastScannedAt: null, entries: {} };
    return this.scanCache;
  }

  private writeScanCache(cache: ScanCacheFile): void {
    this.scanCache = cache;
    try {
      this.ensureStateDir();
      writePrivateFileAtomic(this.scanCachePath, JSON.stringify(cache, null, 2));
    } catch {
      // Non-fatal if stateDir is read-only or unavailable during teardown.
    }
  }

  private canonicalizeFilePath(filePath: string): string {
    let resolved: string;
    try {
      resolved = fs.existsSync(filePath)
        ? fs.realpathSync.native(filePath)
        : path.resolve(filePath);
    } catch {
      resolved = path.resolve(filePath);
    }
    return this.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private handleScanConfigFault(err: unknown): DaemonServiceError {
    const correlationId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const reasonCode =
      err instanceof StateRootSecurityError
        ? err.code
        : err instanceof DaemonServiceError
          ? err.code
          : (getErrnoCode(err) ?? (err instanceof SyntaxError ? 'INVALID_JSON' : 'READ_FAILED'));
    const redactedPath = `<stateDir>/${NATIVE_SESSION_SCAN_CONFIG_FILE}`;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const scrubbedMsg = rawMsg
      .split(this.scanConfigPath)
      .join(redactedPath)
      .split(this.statePaths.stateDir)
      .join('<stateDir>')
      .replace(/\r\n?|\n/g, ' | ');
    const stderrLine = redactSecrets(
      `agent-delegate-daemon diagnostic: correlationId=${correlationId} code=SCAN_ROOTS_CONFIG_ERROR reason=${reasonCode} path=${redactedPath} message=${scrubbedMsg}`,
    );
    writeStderrLine(process.stderr, stderrLine);
    return new DaemonServiceError(
      500,
      'SCAN_ROOTS_CONFIG_ERROR',
      `Unable to read native session scan-roots configuration (${reasonCode}; ref=${correlationId}).`,
      {
        details: {
          correlationId,
          reason: reasonCode,
          file: NATIVE_SESSION_SCAN_CONFIG_FILE,
        },
        cause: err,
      },
    );
  }

  private readPersistedScanRootsConfig(): {
    readonly includeDefaultWindowsRoots: boolean;
    readonly extraRoots: string[];
  } {
    let opened: ReturnType<typeof openExistingRegularFileNoFollow>;
    try {
      opened = openExistingRegularFileNoFollow(this.scanConfigPath);
    } catch (err) {
      throw this.handleScanConfigFault(err);
    }
    if (opened === null) {
      // Return defaults ONLY on ENOENT.
      const defaults = UpdateNativeSessionScanRootsRequestSchema.parse({});
      return {
        includeDefaultWindowsRoots: defaults.includeDefaultWindowsRoots,
        extraRoots: defaults.extraRoots,
      };
    }
    try {
      const raw = readFileFromFdUtf8(opened.fd);
      const rawJson = JSON.parse(raw) as unknown;
      const parsed = UpdateNativeSessionScanRootsRequestSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_SCAN_CONFIG', 'Scan config schema validation failed.', {
          details: parsed.error.issues,
        });
      }
      return {
        includeDefaultWindowsRoots: parsed.data.includeDefaultWindowsRoots,
        extraRoots: parsed.data.extraRoots,
      };
    } catch (err) {
      throw this.handleScanConfigFault(err);
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  private collectScanRootsDiagnostics(config: {
    readonly includeDefaultWindowsRoots: boolean;
    readonly extraRoots: readonly string[];
  }): NativeSessionScanDiagnostic[] {
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const seen = new Set<string>();
    const pushDeduped = (diag: NativeSessionScanDiagnostic): void => {
      const key = `${diag.code}\0${diag.path !== null ? this.canonicalizeFilePath(diag.path) : diag.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      diagnostics.push(diag);
    };

    if (config.includeDefaultWindowsRoots) {
      const defaultRoots: Array<{ readonly source: NativeAgentSource; readonly dir: string }> = [
        {
          source: 'claude-code',
          dir: path.join(
            typeof this.env['CLAUDE_CONFIG_DIR'] === 'string' && this.env['CLAUDE_CONFIG_DIR'].trim().length > 0
              ? this.env['CLAUDE_CONFIG_DIR'].trim()
              : path.join(this.userHomeDir, '.claude'),
            'projects',
          ),
        },
        {
          source: 'codex',
          dir:
            typeof this.env['CODEX_HOME'] === 'string' && this.env['CODEX_HOME'].trim().length > 0
              ? this.env['CODEX_HOME'].trim()
              : path.join(this.userHomeDir, '.codex'),
        },
        {
          source: 'pi',
          dir: path.join(
            typeof this.env['PI_CODING_AGENT_DIR'] === 'string' && this.env['PI_CODING_AGENT_DIR'].trim().length > 0
              ? this.env['PI_CODING_AGENT_DIR'].trim()
              : path.join(this.userHomeDir, '.pi', 'agent'),
            'sessions',
          ),
        },
        {
          source: 'antigravity',
          dir: path.join(this.userHomeDir, '.gemini', 'antigravity'),
        },
      ];
      for (const def of defaultRoots) {
        if (isWslUncPath(def.dir)) continue;
        const access = checkRootAccessible(def.source, def.dir, { explicit: false });
        if (!access.accessible && access.diagnostic) {
          pushDeduped(access.diagnostic);
        }
      }
    }

    for (const extraRoot of config.extraRoots) {
      const diag = checkExplicitExtraRootAccessible('claude-code', extraRoot);
      if (diag !== null) {
        pushDeduped(diag);
      }
    }

    return diagnostics;
  }

  getScanRoots(): NativeSessionScanRootsConfig {
    const persisted = this.readPersistedScanRootsConfig();
    const diagnostics = this.collectScanRootsDiagnostics(persisted);
    return {
      includeDefaultWindowsRoots: persisted.includeDefaultWindowsRoots,
      extraRoots: persisted.extraRoots,
      diagnostics,
    };
  }

  updateScanRoots(rawInput: unknown): NativeSessionScanRootsConfig {
    const parsed = UpdateNativeSessionScanRootsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid scan-roots configuration.', {
        details: parsed.error.issues,
      });
    }

    const dedupedRoots: string[] = [];
    const seen = new Set<string>();
    for (const rawRoot of parsed.data.extraRoots) {
      if (rawRoot.includes('\0')) {
        throw new DaemonServiceError(400, 'INVALID_PATH', 'Scan root must not contain NUL bytes.');
      }
      const trimmed = rawRoot.trim();
      if (trimmed.length === 0) {
        throw new DaemonServiceError(400, 'INVALID_PATH', 'Scan root must not be empty.');
      }
      const isUnc = isWslUncPath(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
      if (!isUnc && !path.isAbsolute(trimmed)) {
        throw new DaemonServiceError(
          400,
          'INVALID_PATH',
          `Scan root must be an absolute path or explicit UNC root: "${trimmed}".`,
        );
      }
      const normalized = isUnc ? trimmed : path.normalize(trimmed);
      const key = this.platform === 'win32' ? normalized.toLowerCase() : normalized;
      if (!seen.has(key)) {
        seen.add(key);
        dedupedRoots.push(normalized);
      }
    }

    const persistedConfig = {
      includeDefaultWindowsRoots: parsed.data.includeDefaultWindowsRoots,
      extraRoots: dedupedRoots,
    };
    this.ensureStateDir();
    writePrivateFileAtomic(this.scanConfigPath, JSON.stringify(persistedConfig, null, 2));
    const diagnostics = this.collectScanRootsDiagnostics(persistedConfig);
    return {
      ...persistedConfig,
      diagnostics,
    };
  }

  private buildDiscoveryContext(): ParserDiscoveryContext {
    const cfg = this.readPersistedScanRootsConfig();
    return {
      env: this.env,
      userHomeDir: this.userHomeDir,
      platform: this.platform,
      includeDefaultWindowsRoots: cfg.includeDefaultWindowsRoots,
      extraRoots: cfg.extraRoots,
    };
  }

  private enrichSummary(summary: NativeSessionSummary): NativeSessionSummary {
    const cache = this.readScanCache();
    const cached = cache.entries[cacheKey(summary.source, summary.nativeSessionId)];

    let supportsNativeResume = summary.supportsNativeResume;
    let resumeDisabledReason = summary.resumeDisabledReason;
    if (summary.source === 'cursor') {
      supportsNativeResume = false;
    } else if (summary.source === 'antigravity') {
      const agyPresent = resolveAgyBinary(this.env, this.platform) !== null;
      supportsNativeResume = agyPresent;
      if (!agyPresent && resumeDisabledReason === null) {
        resumeDisabledReason = '本机未检测到 agy CLI 可执行文件，仅支持「生成简报转交」接力。';
      }
    }

    const storageKind = cached?.storageKind ?? summary.storageKind ?? defaultStorageKindForSummary(summary);
    const resumeCommandHint =
      summary.resumeCommandHint ??
      deriveResumeCommandHint({
        ...summary,
        supportsNativeResume,
        resumeDisabledReason,
      });

    return {
      ...summary,
      supportsNativeResume,
      resumeDisabledReason,
      storageKind,
      resumeCommandHint,
      hasEncryptedReasoning: cached?.hasEncryptedReasoning ?? summary.hasEncryptedReasoning ?? false,
      compactionFilteredCount: cached?.compactionFilteredCount ?? summary.compactionFilteredCount ?? 0,
      hasBranching: cached?.hasBranching ?? summary.hasBranching ?? false,
    };
  }

  listSessions(rawQuery?: unknown): ListNativeSessionsResponse {
    const parsed = ListNativeSessionsQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list native sessions query.', {
        details: parsed.error.issues,
      });
    }
    const query = parsed.data;
    const rawQ = query.q !== undefined ? query.q.replace(/\0/g, '').trim() : '';
    const hasSearchQuery = rawQ.length > 0;

    let rows: NativeSessionSummary[];
    let total: number;
    if (hasSearchQuery) {
      rows = this.nativeSessionsRepo.searchFts(rawQ, {
        ...(query.source !== undefined ? { source: query.source } : {}),
        ...(query.endReason !== undefined ? { endReason: query.endReason } : {}),
        limit: query.limit,
        offset: query.offset,
      });
      total = this.nativeSessionsRepo.countSearchFts(rawQ, {
        ...(query.source !== undefined ? { source: query.source } : {}),
        ...(query.endReason !== undefined ? { endReason: query.endReason } : {}),
      });
    } else {
      rows = this.nativeSessionsRepo.list({
        ...(query.source !== undefined ? { source: query.source } : {}),
        ...(query.endReason !== undefined ? { endReason: query.endReason } : {}),
        limit: query.limit,
        offset: query.offset,
      });
      total = this.nativeSessionsRepo.count({
        ...(query.source !== undefined ? { source: query.source } : {}),
        ...(query.endReason !== undefined ? { endReason: query.endReason } : {}),
      });
    }

    const bySourceCount = this.nativeSessionsRepo.countBySource(
      query.endReason !== undefined ? { endReason: query.endReason } : undefined,
    );
    const cache = this.readScanCache();

    return ListNativeSessionsResponseSchema.parse({
      sessions: rows.map((r) => this.enrichSummary(r)),
      total,
      bySourceCount,
      ftsReady: true,
      lastScannedAt: cache.lastScannedAt,
    });
  }

  getSessionById(id: string): NativeSessionSummary {
    const validId = EntityIdSchema.safeParse(id);
    if (!validId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid native session id "${String(id)}".`);
    }
    const found = this.nativeSessionsRepo.findById(validId.data);
    if (found === null) {
      throw new DaemonServiceError(
        404,
        'NATIVE_SESSION_NOT_FOUND',
        `Native session "${validId.data}" not found.`,
      );
    }
    return this.enrichSummary(found);
  }

  async getTranscript(id: string, branchId?: string): Promise<GetNativeSessionTranscriptResponse> {
    const session = this.getSessionById(id);
    const parser = this.parsers.get(session.source);
    if (parser === undefined) {
      throw new DaemonServiceError(
        500,
        'PARSER_UNAVAILABLE',
        `No parser registered for source "${session.source}".`,
      );
    }

    const ctx = this.buildDiscoveryContext();
    let parsed;
    try {
      parsed = await parser.parseTranscript(session.filePath, {
        nativeSessionId: session.nativeSessionId,
        ...(branchId !== undefined ? { branchId } : {}),
        ctx,
      });
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') {
        parsed = null;
      } else {
        throw err;
      }
    }

    if (parsed === null) {
      throw new DaemonServiceError(
        404,
        'NATIVE_SESSION_FILE_NOT_FOUND',
        `Source session file not found or unreadable: ${session.filePath}`,
      );
    }

    const activeBranchId = parsed.activeBranchId;
    const nodes = parsed.nodesByBranch.get(activeBranchId) ?? [];
    const enrichedSession: NativeSessionSummary = {
      ...session,
      storageKind: parsed.metadata.storageKind,
      resumeCommandHint: parsed.metadata.resumeCommandHint,
      hasEncryptedReasoning: parsed.redactedZdrCount > 0 || session.hasEncryptedReasoning,
      compactionFilteredCount: parsed.compactionFilteredCount,
      hasBranching: parsed.branches.length > 1,
    };

    return GetNativeSessionTranscriptResponseSchema.parse({
      session: enrichedSession,
      branches: parsed.branches,
      activeBranchId,
      nodes,
      redactedZdrCount: parsed.redactedZdrCount,
      compactionFilteredCount: parsed.compactionFilteredCount,
      warnings: parsed.warnings,
    });
  }

  async reindex(rawInput?: unknown): Promise<ReindexNativeSessionsResponse> {
    if (this.disposed || !this.isStoreOpen()) {
      throw new DaemonServiceError(503, 'INDEXER_DISPOSED', 'NativeSessionIndexer is disposed.');
    }

    let req: ReindexNativeSessionsRequest;
    if (rawInput !== undefined) {
      const parsed = ReindexNativeSessionsRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid reindex request.', {
          details: parsed.error.issues,
        });
      }
      req = parsed.data;
    }

    if (this.activeScanPromise !== null) {
      return this.activeScanPromise;
    }

    const promise = this.executeReindex(req ?? { fullRescan: false });
    this.activeScanPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.activeScanPromise === promise) {
        this.activeScanPromise = null;
      }
    }
  }

  private async executeReindex(
    req: NonNullable<ReindexNativeSessionsRequest>,
  ): Promise<ReindexNativeSessionsResponse> {
    const fullRescan = req.fullRescan === true;
    const targetSources: readonly NativeAgentSource[] =
      req.sources !== undefined && req.sources.length > 0 ? req.sources : NATIVE_AGENT_SOURCES;
    const ctx = this.buildDiscoveryContext();
    const cache = this.readScanCache();
    const nextEntries: Record<string, ScanCacheEntry> = { ...cache.entries };

    const bySource: Record<NativeAgentSource, ReindexSourceStats> = {
      'claude-code': { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
      codex: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
      opencode: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
      pi: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
      cursor: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
      antigravity: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
    };
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const seenDiagnostics = new Set<string>();
    const pushDiagnostic = (diag: NativeSessionScanDiagnostic): void => {
      const key = `${diag.code}\0${diag.path !== null ? this.canonicalizeFilePath(diag.path) : diag.message}`;
      if (seenDiagnostics.has(key)) return;
      seenDiagnostics.add(key);
      diagnostics.push(diag);
    };
    const claimedFiles = new Map<string, NativeAgentSource>();
    let totalUpserted = 0;
    let totalSkipped = 0;
    let totalRemoved = 0;

    const existingRowsBySource = new Map<
      NativeAgentSource,
      Map<string, { id: string; filePath: string; fileMtimeMs: number }>
    >();
    if (this.isStoreOpen() && !this.disposed) {
      for (const meta of this.nativeSessionsRepo.listIdAndFileMeta()) {
        let map = existingRowsBySource.get(meta.source);
        if (map === undefined) {
          map = new Map();
          existingRowsBySource.set(meta.source, map);
        }
        map.set(meta.nativeSessionId, {
          id: meta.id,
          filePath: meta.filePath,
          fileMtimeMs: meta.fileMtimeMs,
        });
      }
    }

    const YIELD_BUDGET_MS = 16;
    const UPSERT_CHUNK_SIZE = 25;
    let lastYieldMs = performance.now();
    const maybeYield = async (): Promise<void> => {
      if (performance.now() - lastYieldMs >= YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        lastYieldMs = performance.now();
      }
    };

    for (const source of targetSources) {
      if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
        break;
      }
      await yieldToEventLoop();
      lastYieldMs = performance.now();
      if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
        break;
      }
      const parser = this.parsers.get(source);
      if (parser === undefined) {
        continue;
      }

      const discovery = parser.discover(ctx);
      for (const diag of discovery.diagnostics) {
        pushDiagnostic(diag);
      }
      bySource[source].discovered = discovery.items.length;

      const existingMap = existingRowsBySource.get(source) ?? new Map();
      const discoveredNativeIds = new Set<string>();
      const phase1Inputs: UpsertNativeSessionInput[] = [];
      const changedMetaItems: Array<{
        readonly item: DiscoveredSessionSource;
        readonly meta: ParsedSessionMetadata;
      }> = [];

      // Phase 1: Fast Metadata Pass
      for (const item of discovery.items) {
        if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
          break;
        }
        await maybeYield();
        if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
          break;
        }
        const canonPath = this.canonicalizeFilePath(item.filePath);
        const existingOwner = claimedFiles.get(canonPath);
        if (existingOwner !== undefined && existingOwner !== source) {
          if (bySource[source].discovered > 0) {
            bySource[source].discovered -= 1;
          }
          continue;
        }

        const rawHintId = item.nativeSessionIdHint;
        if (rawHintId !== undefined && !fullRescan) {
          const normHintId = normalizeSafeNativeSessionId(rawHintId, item.filePath);
          const existingRow = existingMap.get(normHintId) ?? existingMap.get(rawHintId);
          const cached = nextEntries[cacheKey(source, normHintId)] ?? nextEntries[cacheKey(source, rawHintId)];
          if (
            existingRow !== undefined &&
            cached !== undefined &&
            cached.filePath === item.filePath &&
            cached.fileMtimeMs === item.mtimeMs &&
            cached.sizeBytes === item.sizeBytes
          ) {
            claimedFiles.set(canonPath, source);
            discoveredNativeIds.add(cached.nativeSessionId);
            bySource[source].skipped += 1;
            totalSkipped += 1;
            continue;
          }
        }

        const metaRes = await parser.parseMetadata(item, ctx);
        for (const diag of metaRes.diagnostics) {
          pushDiagnostic(diag);
        }
        if (metaRes.metadata === null) {
          if (metaRes.diagnostics.length === 0 && bySource[source].discovered > 0) {
            bySource[source].discovered -= 1;
          }
          continue;
        }
        claimedFiles.set(canonPath, source);
        const meta = metaRes.metadata;
        discoveredNativeIds.add(meta.nativeSessionId);

        if (!fullRescan) {
          const existingRow = existingMap.get(meta.nativeSessionId);
          const cached = nextEntries[cacheKey(source, meta.nativeSessionId)];
          if (
            existingRow !== undefined &&
            cached !== undefined &&
            cached.filePath === meta.filePath &&
            cached.fileMtimeMs === meta.fileMtimeMs &&
            cached.sizeBytes === meta.sizeBytes
          ) {
            bySource[source].skipped += 1;
            totalSkipped += 1;
            continue;
          }
        }

        const pk = existingMap.get(meta.nativeSessionId)?.id ?? makeNativeSessionPk(source, meta.nativeSessionId);
        const nowIso = this.now();
        phase1Inputs.push({
          id: pk,
          source,
          nativeSessionId: meta.nativeSessionId,
          title: meta.title,
          cwd: meta.cwd,
          projectName: meta.projectName,
          branch: meta.branch,
          model: meta.model,
          turnCount: meta.turnCount,
          endReason: meta.endReason,
          supportsNativeResume: meta.supportsNativeResume,
          resumeDisabledReason: meta.resumeDisabledReason,
          transcriptExcerpt: meta.transcriptExcerpt ?? '',
          filePath: meta.filePath,
          fileMtimeMs: meta.fileMtimeMs,
          indexedAt: nowIso,
        });
        changedMetaItems.push({ item, meta });
        nextEntries[cacheKey(source, meta.nativeSessionId)] = {
          id: pk,
          source,
          nativeSessionId: meta.nativeSessionId,
          filePath: meta.filePath,
          fileMtimeMs: meta.fileMtimeMs,
          sizeBytes: meta.sizeBytes,
          storageKind: meta.storageKind,
          hasEncryptedReasoning: meta.hasEncryptedReasoning,
          compactionFilteredCount: meta.compactionFilteredCount,
          hasBranching: meta.hasBranching,
        };
      }

      if (phase1Inputs.length > 0 && !this.disposed && !this.abortCtl.signal.aborted && this.isStoreOpen()) {
        for (let i = 0; i < phase1Inputs.length; i += UPSERT_CHUNK_SIZE) {
          if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
            break;
          }
          await maybeYield();
          if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
            break;
          }
          const chunk = phase1Inputs.slice(i, i + UPSERT_CHUNK_SIZE);
          const upserted = this.nativeSessionsRepo.upsertMany(chunk);
          bySource[source].upserted += upserted.length;
          totalUpserted += upserted.length;
        }
      }

      // Phase 2: Incremental Full-Text FTS5 Streamer
      for (const { meta } of changedMetaItems) {
        if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
          break;
        }
        await maybeYield();
        if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
          break;
        }
        try {
          const fullTranscript = await parser.parseTranscript(meta.filePath, {
            nativeSessionId: meta.nativeSessionId,
            ctx,
            signal: this.abortCtl.signal,
          });
          if (fullTranscript === null) {
            continue;
          }
          if (this.disposed || this.abortCtl.signal.aborted || !this.isStoreOpen()) {
            break;
          }
          const pk = existingMap.get(meta.nativeSessionId)?.id ?? makeNativeSessionPk(source, meta.nativeSessionId);
          const ft = fullTranscript.metadata;
          this.nativeSessionsRepo.upsert({
            id: pk,
            source,
            nativeSessionId: ft.nativeSessionId,
            title: ft.title,
            cwd: ft.cwd,
            projectName: ft.projectName,
            branch: ft.branch,
            model: ft.model,
            turnCount: ft.turnCount,
            endReason: ft.endReason,
            supportsNativeResume: ft.supportsNativeResume,
            resumeDisabledReason: ft.resumeDisabledReason,
            transcriptExcerpt: fullTranscript.transcriptExcerpt,
            filePath: ft.filePath,
            fileMtimeMs: ft.fileMtimeMs,
            indexedAt: this.now(),
          });
          nextEntries[cacheKey(source, ft.nativeSessionId)] = {
            id: pk,
            source,
            nativeSessionId: ft.nativeSessionId,
            filePath: ft.filePath,
            fileMtimeMs: ft.fileMtimeMs,
            sizeBytes: ft.sizeBytes,
            storageKind: ft.storageKind,
            hasEncryptedReasoning: fullTranscript.redactedZdrCount > 0 || ft.hasEncryptedReasoning,
            compactionFilteredCount: fullTranscript.compactionFilteredCount,
            hasBranching: fullTranscript.branches.length > 1,
          };
        } catch (err) {
          if (this.disposed || this.abortCtl.signal.aborted) {
            break;
          }
          pushDiagnostic({
            source,
            level: 'warning',
            path: meta.filePath,
            code: 'FTS_STREAM_FAILED',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Vanished-file pruning (preserving unreachable/offline UNC roots unless fullRescan === true)
      if (!this.disposed && !this.abortCtl.signal.aborted && this.isStoreOpen()) {
        for (const [nativeId, row] of existingMap.entries()) {
          if (discoveredNativeIds.has(nativeId)) {
            continue;
          }
          if (!fullRescan && isPathInsideAnyRoot(row.filePath, discovery.inaccessibleRoots)) {
            continue;
          }
          if (this.nativeSessionsRepo.delete(row.id)) {
            bySource[source].removed += 1;
            totalRemoved += 1;
          }
          delete nextEntries[cacheKey(source, nativeId)];
        }
      }

      if (
        !this.disposed &&
        this.isStoreOpen() &&
        this.eventBus !== undefined &&
        (bySource[source].upserted > 0 || bySource[source].removed > 0)
      ) {
        try {
          this.eventBus.publish({
            event_type: 'native_session.indexed',
            created_at: this.now(),
            payload: {
              source,
              upsertedCount: bySource[source].upserted,
              removedCount: bySource[source].removed,
            },
          });
        } catch {
          // Ignore closed EventBus during shutdown.
        }
      }
    }

    const scannedAt = this.now();
    this.writeScanCache({
      lastScannedAt: scannedAt,
      entries: nextEntries,
    });

    const totalIndexed =
      this.isStoreOpen() && !this.disposed ? this.nativeSessionsRepo.count() : 0;

    return ReindexNativeSessionsResponseSchema.parse({
      upsertedCount: totalUpserted,
      skippedCount: totalSkipped,
      removedCount: totalRemoved,
      totalIndexed,
      bySource,
      diagnostics,
      scannedAt,
    });
  }

  async whenIdle(): Promise<void> {
    if (this.activeScanPromise !== null) {
      await this.activeScanPromise.catch(() => {});
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.abortCtl.abort();
    await this.whenIdle();
  }
}
