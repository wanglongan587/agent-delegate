import fs from 'node:fs';
import path from 'node:path';
import {
  type NativeSessionBranch,
  type NativeSessionScanDiagnostic,
  type NormalizedSessionNode,
} from '@agent-delegate/shared';
import { categorizeTool } from '../../drivers/core/tool-categorizer.js';
import { getErrnoCode } from '../../config/fs-security.js';
import {
  buildExcerptFromNodes,
  checkRootAccessible,
  deriveProjectNameFromCwd,
  deriveSessionTitle,
  formatToolInputCommand,
  getSqliteTableColumns,
  inferEndReason,
  isWslUncPath,
  MAX_ZSTD_DECOMPRESSED_BYTES,
  normalizeIsoTimestamp,
  normalizeRealCwd,
  normalizeSafeNativeSessionId,
  readHeadAndTailSlice,
  readZstdFileBoundedSync,
  safeJsonParse,
  sliceUtf8ByByteLimit,
  streamLinesBounded,
  walkRegularFilesSafe,
  withSqliteReadOnly,
  ZDR_REDACTED_TEXT,
  ZstdDecompressionLimitError,
} from './parser-utils.js';
import type {
  DiscoveredSessionSource,
  NativeSessionParser,
  ParsedSessionMetadata,
  ParsedSessionTranscript,
  ParserDiscoveryContext,
  ParserDiscoveryResult,
} from './types.js';

interface CodexSqliteThreadRow {
  readonly id: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly branch: string | null;
  readonly model: string | null;
  readonly rolloutPath: string | null;
  readonly createdAt: string | null;
  readonly updatedAtMs: number;
}

function readCodexSqliteThreads(
  dbPath: string,
): { readonly threads: CodexSqliteThreadRow[]; readonly diagnostics: NativeSessionScanDiagnostic[] } {
  const diagnostics: NativeSessionScanDiagnostic[] = [];
  const res = withSqliteReadOnly('codex', dbPath, (db) => {
    const cols = getSqliteTableColumns(db, 'threads');
    if (cols.size === 0) {
      return [] as CodexSqliteThreadRow[];
    }
    const idCol = cols.has('id') ? 'id' : cols.has('thread_id') ? 'thread_id' : null;
    if (idCol === null) {
      return [] as CodexSqliteThreadRow[];
    }
    const titleCol = cols.has('title') ? 'title' : cols.has('name') ? 'name' : 'NULL';
    const cwdCol = cols.has('cwd') ? 'cwd' : 'NULL';
    const branchCol = cols.has('git_branch')
      ? 'git_branch'
      : cols.has('branch')
        ? 'branch'
        : 'NULL';
    const modelCol = cols.has('model')
      ? 'model'
      : cols.has('model_provider')
        ? 'model_provider'
        : 'NULL';
    const rolloutCol = cols.has('rollout_path') ? 'rollout_path' : 'NULL';
    const createdCol = cols.has('created_at') ? 'created_at' : 'NULL';
    const updatedCol = cols.has('updated_at')
      ? 'updated_at'
      : cols.has('created_at')
        ? 'created_at'
        : '0';

    const rows = db
      .prepare(
        `SELECT ${idCol} AS id, ${titleCol} AS title, ${cwdCol} AS cwd, ${branchCol} AS branch,
                ${modelCol} AS model, ${rolloutCol} AS rollout_path,
                ${createdCol} AS created_at, ${updatedCol} AS updated_at
         FROM threads`,
      )
      .all() as Array<Record<string, unknown>>;

    const out: CodexSqliteThreadRow[] = [];
    for (const row of rows) {
      if (typeof row['id'] !== 'string' || row['id'].trim().length === 0) {
        continue;
      }
      const createdAt = normalizeIsoTimestamp(row['created_at']);
      const updatedIso = normalizeIsoTimestamp(row['updated_at']);
      let updatedAtMs = 0;
      if (typeof row['updated_at'] === 'number' && Number.isFinite(row['updated_at'])) {
        updatedAtMs = row['updated_at'] < 1e11 ? Math.trunc(row['updated_at'] * 1000) : Math.trunc(row['updated_at']);
      } else if (updatedIso !== null) {
        updatedAtMs = Date.parse(updatedIso);
      } else if (createdAt !== null) {
        updatedAtMs = Date.parse(createdAt);
      }
      out.push({
        id: row['id'].trim(),
        title: typeof row['title'] === 'string' && row['title'].trim().length > 0 ? row['title'].trim() : null,
        cwd: normalizeRealCwd(row['cwd']),
        branch: typeof row['branch'] === 'string' && row['branch'].trim().length > 0 ? row['branch'].trim() : null,
        model: typeof row['model'] === 'string' && row['model'].trim().length > 0 ? row['model'].trim() : null,
        rolloutPath:
          typeof row['rollout_path'] === 'string' && row['rollout_path'].trim().length > 0
            ? row['rollout_path'].trim()
            : null,
        createdAt,
        updatedAtMs: Number.isFinite(updatedAtMs) && updatedAtMs >= 0 ? updatedAtMs : 0,
      });
    }
    return out;
  });

  if (!res.ok) {
    if (res.diagnostic.code !== 'ENOENT') {
      diagnostics.push(res.diagnostic);
    }
    return { threads: [], diagnostics };
  }
  return { threads: res.value, diagnostics };
}

function extractTextFromCodexContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['text'] === 'string' && rec['text'].length > 0) {
      parts.push(rec['text']);
    } else if (typeof rec['input_text'] === 'string' && rec['input_text'].length > 0) {
      parts.push(rec['input_text']);
    } else if (typeof rec['output_text'] === 'string' && rec['output_text'].length > 0) {
      parts.push(rec['output_text']);
    }
  }
  return parts.join('\n');
}

function extractCodexIdFromFilename(filePath: string): string {
  const base = path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/i, '');
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
  if (uuidMatch?.[1]) {
    return uuidMatch[1];
  }
  return base.replace(/^rollout-(?:migrated-)?/, '') || base;
}

interface CodexParseAccumulator {
  sessionId: string | null;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  headerTimestamp: string | null;
  redactedZdrCount: number;
  aborted: boolean;
  sawCodexRecord: boolean;
  readonly nodes: NormalizedSessionNode[];
  readonly pendingToolNodesByCallId: Map<string, number>;
  lastUserText: string | null;
  lastAssistantText: string | null;
  seq: number;
}

function createCodexAccumulator(): CodexParseAccumulator {
  return {
    sessionId: null,
    cwd: null,
    branch: null,
    model: null,
    headerTimestamp: null,
    redactedZdrCount: 0,
    aborted: false,
    sawCodexRecord: false,
    nodes: [],
    pendingToolNodesByCallId: new Map(),
    lastUserText: null,
    lastAssistantText: null,
    seq: 0,
  };
}

function ingestCodexLine(acc: CodexParseAccumulator, line: string): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  const parsed = safeJsonParse(trimmed);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return;
  }
  const rec = parsed as Record<string, unknown>;
  const ts = normalizeIsoTimestamp(rec['timestamp']);
  if (ts !== null && acc.headerTimestamp === null) {
    acc.headerTimestamp = ts;
  }
  const topType = typeof rec['type'] === 'string' ? rec['type'] : '';
  const payload =
    typeof rec['payload'] === 'object' && rec['payload'] !== null && !Array.isArray(rec['payload'])
      ? (rec['payload'] as Record<string, unknown>)
      : rec;

  const pushNode = (partial: Omit<NormalizedSessionNode, 'nodeId' | 'parentNodeId'>): number => {
    const idx = acc.seq++;
    const prevId = acc.nodes.length > 0 ? acc.nodes[acc.nodes.length - 1]!.nodeId : null;
    acc.nodes.push({
      ...partial,
      nodeId: `cx_${idx}`,
      parentNodeId: prevId,
    });
    return acc.nodes.length - 1;
  };

  if (topType === 'session_meta') {
    acc.sawCodexRecord = true;
    if (typeof payload['id'] === 'string' && payload['id'].trim().length > 0) {
      acc.sessionId = payload['id'].trim();
    }
    const metaCwd = normalizeRealCwd(payload['cwd']);
    if (metaCwd !== null) acc.cwd = metaCwd;
    const metaTs = normalizeIsoTimestamp(payload['timestamp']);
    if (metaTs !== null && acc.headerTimestamp === null) acc.headerTimestamp = metaTs;
    const git =
      typeof payload['git'] === 'object' && payload['git'] !== null
        ? (payload['git'] as Record<string, unknown>)
        : null;
    if (git !== null && typeof git['branch'] === 'string' && git['branch'].trim().length > 0) {
      acc.branch = git['branch'].trim();
    }
    if (typeof payload['model'] === 'string' && payload['model'].trim().length > 0) {
      acc.model = payload['model'].trim();
    }
    return;
  }

  if (topType === 'turn_context') {
    acc.sawCodexRecord = true;
    const ctxCwd = normalizeRealCwd(payload['cwd']);
    if (ctxCwd !== null && acc.cwd === null) acc.cwd = ctxCwd;
    if (typeof payload['model'] === 'string' && payload['model'].trim().length > 0) {
      acc.model = payload['model'].trim();
    }
    return;
  }

  // Handle ZDR encrypted_content anywhere on reasoning items
  const payloadType = typeof payload['type'] === 'string' ? payload['type'] : topType;
  const hasEncryptedField =
    typeof payload['encrypted_content'] === 'string' && payload['encrypted_content'].trim().length > 0;
  if (
    hasEncryptedField ||
    (payloadType === 'reasoning' &&
      extractTextFromCodexContent(payload['summary'] ?? payload['content']).trim().length === 0)
  ) {
    acc.sawCodexRecord = true;
    acc.redactedZdrCount += 1;
    pushNode({
      role: 'system',
      text: ZDR_REDACTED_TEXT,
      toolName: null,
      toolCategory: null,
      timestamp: ts,
      isBranchHead: false,
      redactedZdr: true,
      interrupted: false,
      rawToolCommand: null,
    });
    return;
  }

  if (topType === 'response_item' || (payloadType === 'message' && typeof rec['payload'] === 'object' && rec['payload'] !== null)) {
    acc.sawCodexRecord = true;
    if (payloadType === 'message') {
      const roleRaw = typeof payload['role'] === 'string' ? payload['role'] : '';
      const role: 'user' | 'assistant' | 'system' =
        roleRaw === 'user' ? 'user' : roleRaw === 'assistant' ? 'assistant' : 'system';
      // Skip developer/instruction preamble noise when clearly injected? Keep short system if explicit, skip huge developer blocks? Wait: keep user/assistant!
      if (roleRaw === 'developer') {
        return;
      }
      const text = extractTextFromCodexContent(payload['content']).trim();
      if (text.length === 0) return;
      if (role === 'user') {
        if (acc.lastUserText === text) return;
        acc.lastUserText = text;
      } else if (role === 'assistant') {
        if (acc.lastAssistantText === text) return;
        acc.lastAssistantText = text;
      }
      pushNode({
        role,
        text,
        toolName: null,
        toolCategory: null,
        timestamp: ts,
        isBranchHead: false,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: null,
      });
      return;
    }

    if (
      payloadType === 'function_call' ||
      payloadType === 'custom_tool_call' ||
      payloadType === 'local_shell_call'
    ) {
      const toolName =
        typeof payload['name'] === 'string' && payload['name'].trim().length > 0
          ? payload['name'].trim()
          : payloadType === 'local_shell_call'
            ? 'shell'
            : 'tool';
      const rawArgs = payload['arguments'] ?? payload['input'] ?? payload['action'];
      const parsedArgs = typeof rawArgs === 'string' ? (safeJsonParse(rawArgs) ?? rawArgs) : rawArgs;
      const rawCmd = formatToolInputCommand(parsedArgs);
      const summary = rawCmd !== null ? `${toolName}: ${rawCmd}` : toolName;
      const callId = typeof payload['call_id'] === 'string' ? payload['call_id'] : '';
      const nodeIdx = pushNode({
        role: 'tool',
        text: summary,
        toolName,
        toolCategory: categorizeTool(toolName),
        timestamp: ts,
        isBranchHead: false,
        redactedZdr: false,
        interrupted: true,
        rawToolCommand: rawCmd,
      });
      if (callId.length > 0) {
        acc.pendingToolNodesByCallId.set(callId, nodeIdx);
      }
      return;
    }

    if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
      const callId = typeof payload['call_id'] === 'string' ? payload['call_id'] : '';
      const outRaw = payload['output'];
      const outText =
        typeof outRaw === 'string'
          ? outRaw.trim()
          : outRaw !== undefined
            ? JSON.stringify(outRaw)
            : '';
      const targetIdx = callId.length > 0 ? acc.pendingToolNodesByCallId.get(callId) : undefined;
      if (targetIdx !== undefined) {
        const existing = acc.nodes[targetIdx]!;
        const preview = outText.length > 0 ? `\n→ ${sliceUtf8ByByteLimit(outText, 1024)}` : '';
        acc.nodes[targetIdx] = {
          ...existing,
          text: `${existing.text}${preview}`,
          interrupted: false,
        };
        acc.pendingToolNodesByCallId.delete(callId);
      }
      return;
    }
  }

  if (topType === 'event_msg') {
    acc.sawCodexRecord = true;
    if (payloadType === 'user_message') {
      const text =
        typeof payload['message'] === 'string'
          ? payload['message'].trim()
          : typeof payload['text'] === 'string'
            ? payload['text'].trim()
            : '';
      if (text.length > 0 && acc.lastUserText !== text) {
        acc.lastUserText = text;
        pushNode({
          role: 'user',
          text,
          toolName: null,
          toolCategory: null,
          timestamp: ts,
          isBranchHead: false,
          redactedZdr: false,
          interrupted: false,
          rawToolCommand: null,
        });
      }
      return;
    }
    if (payloadType === 'agent_message') {
      const text =
        typeof payload['message'] === 'string'
          ? payload['message'].trim()
          : typeof payload['text'] === 'string'
            ? payload['text'].trim()
            : '';
      if (text.length > 0 && acc.lastAssistantText !== text) {
        acc.lastAssistantText = text;
        pushNode({
          role: 'assistant',
          text,
          toolName: null,
          toolCategory: null,
          timestamp: ts,
          isBranchHead: false,
          redactedZdr: false,
          interrupted: false,
          rawToolCommand: null,
        });
      }
      return;
    }
    if (payloadType === 'turn_aborted') {
      acc.aborted = true;
    }
  }

  // Fallback for `codex exec --json` style entries (`thread.started`, `item.completed`)
  if (topType === 'thread.started' && typeof rec['thread_id'] === 'string') {
    acc.sawCodexRecord = true;
    acc.sessionId = rec['thread_id'];
  } else if (topType === 'item.completed' && typeof rec['item'] === 'object' && rec['item'] !== null) {
    acc.sawCodexRecord = true;
    const item = rec['item'] as Record<string, unknown>;
    if (item['type'] === 'agent_message' && typeof item['text'] === 'string' && item['text'].trim().length > 0) {
      pushNode({
        role: 'assistant',
        text: item['text'].trim(),
        toolName: null,
        toolCategory: null,
        timestamp: ts,
        isBranchHead: false,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: null,
      });
    }
  }
}

export class CodexSessionParser implements NativeSessionParser {
  readonly source = 'codex' as const;

  private resolveCodexHomes(ctx: ParserDiscoveryContext): Array<{ readonly dir: string; readonly explicit: boolean }> {
    const homes: Array<{ readonly dir: string; readonly explicit: boolean }> = [];
    if (ctx.includeDefaultWindowsRoots) {
      const codexHome =
        typeof ctx.env['CODEX_HOME'] === 'string' && ctx.env['CODEX_HOME'].trim().length > 0
          ? ctx.env['CODEX_HOME'].trim()
          : path.join(ctx.userHomeDir, '.codex');
      homes.push({ dir: codexHome, explicit: false });
    }
    for (const extra of ctx.extraRoots) {
      homes.push({ dir: extra, explicit: true });
    }
    return homes;
  }

  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult {
    const homes = this.resolveCodexHomes(ctx);
    const items: DiscoveredSessionSource[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const accessibleRoots: string[] = [];
    const inaccessibleRoots: string[] = [];
    const seenFiles = new Set<string>();
    const sqliteByThreadId = new Map<string, CodexSqliteThreadRow>();
    const sqliteByRolloutPath = new Map<string, CodexSqliteThreadRow>();

    for (const home of homes) {
      if (!home.explicit && isWslUncPath(home.dir)) {
        continue;
      }
      if (home.explicit && /\.(?:db|sqlite|vscdb)$/i.test(home.dir) && fs.existsSync(home.dir)) {
        continue;
      }
      const access = checkRootAccessible(this.source, home.dir, { explicit: home.explicit });
      if (!access.accessible) {
        inaccessibleRoots.push(home.dir);
        if (access.diagnostic) {
          diagnostics.push(access.diagnostic);
        }
        continue;
      }
      accessibleRoots.push(home.dir);

      const onWalkError = (targetPath: string, code: string, err: unknown): void => {
        diagnostics.push({
          source: this.source,
          level: 'warning',
          path: targetPath,
          code,
          message: err instanceof Error ? err.message : String(err),
        });
      };

      const sqlitePath = path.join(home.dir, 'state_5.sqlite');
      if (fs.existsSync(sqlitePath)) {
        const sq = readCodexSqliteThreads(sqlitePath);
        diagnostics.push(...sq.diagnostics);
        for (const t of sq.threads) {
          sqliteByThreadId.set(t.id, t);
          if (t.rolloutPath !== null) {
            sqliteByRolloutPath.set(path.resolve(t.rolloutPath), t);
          }
        }
      }

      const subDirs = [
        path.join(home.dir, 'sessions'),
        path.join(home.dir, 'archived_sessions'),
      ];
      let foundAnySub = false;
      for (const sub of subDirs) {
        if (!fs.existsSync(sub)) continue;
        foundAnySub = true;
        const files = walkRegularFilesSafe(sub, {
          maxDepth: 8,
          filterFile: (_fullPath, name) =>
            name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
          onError: onWalkError,
        });
        for (const f of files) {
          if (seenFiles.has(f.filePath)) continue;
          seenFiles.add(f.filePath);
          const idHint = extractCodexIdFromFilename(f.filePath);
          const sqHint =
            sqliteByRolloutPath.get(path.resolve(f.filePath)) ??
            sqliteByThreadId.get(idHint);
          items.push({
            filePath: f.filePath,
            mtimeMs: f.mtimeMs,
            sizeBytes: f.sizeBytes,
            nativeSessionIdHint: sqHint?.id ?? idHint,
            ...(sqHint !== undefined
              ? {
                  metaHint: {
                    ...(sqHint.title !== null ? { title: sqHint.title } : {}),
                    ...(sqHint.cwd !== null ? { cwd: sqHint.cwd } : {}),
                    ...(sqHint.branch !== null ? { branch: sqHint.branch } : {}),
                    ...(sqHint.model !== null ? { model: sqHint.model } : {}),
                    ...(sqHint.createdAt !== null ? { headerTimestamp: sqHint.createdAt } : {}),
                  },
                }
              : {}),
            rootDir: home.dir,
          });
        }
      }

      // If extraRoot directly contains *.jsonl / *.jsonl.zst without sessions/ subdir
      if (home.explicit && !foundAnySub) {
        const files = walkRegularFilesSafe(home.dir, {
          maxDepth: 6,
          filterFile: (_fullPath, name) =>
            name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
          onError: onWalkError,
        });
        for (const f of files) {
          if (seenFiles.has(f.filePath)) continue;
          seenFiles.add(f.filePath);
          const idHint = extractCodexIdFromFilename(f.filePath);
          items.push({
            filePath: f.filePath,
            mtimeMs: f.mtimeMs,
            sizeBytes: f.sizeBytes,
            nativeSessionIdHint: idHint,
            rootDir: home.dir,
          });
        }
      }

      // Union-reconcile threads from state_5.sqlite whose rollout file is absent on disk
      if (fs.existsSync(sqlitePath)) {
        const sqStat = fs.lstatSync(sqlitePath);
        const sq = readCodexSqliteThreads(sqlitePath);
        for (const t of sq.threads) {
          const rolloutResolved = t.rolloutPath !== null ? path.resolve(t.rolloutPath) : null;
          const alreadySeenByPath = rolloutResolved !== null && seenFiles.has(rolloutResolved);
          const alreadySeenById = items.some((it) => it.nativeSessionIdHint === t.id);
          if (!alreadySeenByPath && !alreadySeenById) {
            items.push({
              filePath: sqlitePath,
              mtimeMs: t.updatedAtMs > 0 ? t.updatedAtMs : Math.trunc(sqStat.mtimeMs),
              sizeBytes: sqStat.size,
              nativeSessionIdHint: t.id,
              metaHint: {
                storageKind: 'sqlite_ro',
                ...(t.title !== null ? { title: t.title } : {}),
                ...(t.cwd !== null ? { cwd: t.cwd } : {}),
                ...(t.branch !== null ? { branch: t.branch } : {}),
                ...(t.model !== null ? { model: t.model } : {}),
                ...(t.createdAt !== null ? { headerTimestamp: t.createdAt } : {}),
              },
              rootDir: home.dir,
            });
          }
        }
      }
    }

    return { items, diagnostics, accessibleRoots, inaccessibleRoots };
  }

  async parseMetadata(
    item: DiscoveredSessionSource,
  ): Promise<{
    readonly metadata: ParsedSessionMetadata | null;
    readonly warnings: string[];
    readonly diagnostics: NativeSessionScanDiagnostic[];
  }> {
    const warnings: string[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];

    if (item.filePath.endsWith('.sqlite')) {
      const nativeSessionId = normalizeSafeNativeSessionId(item.nativeSessionIdHint, item.filePath);
      const cwd = item.metaHint?.cwd ?? null;
      const title = item.metaHint?.title ?? nativeSessionId;
      return {
        metadata: {
          source: 'codex',
          nativeSessionId,
          title,
          cwd,
          projectName: deriveProjectNameFromCwd(cwd),
          branch: item.metaHint?.branch ?? null,
          model: item.metaHint?.model ?? null,
          turnCount: 0,
          endReason: 'completed',
          supportsNativeResume: true,
          resumeDisabledReason: null,
          storageKind: 'sqlite_ro',
          resumeCommandHint: `codex exec resume ${nativeSessionId}`,
          hasEncryptedReasoning: false,
          compactionFilteredCount: 0,
          hasBranching: false,
          filePath: item.filePath,
          fileMtimeMs: item.mtimeMs,
          sizeBytes: item.sizeBytes,
          headerTimestamp: item.metaHint?.headerTimestamp ?? null,
          transcriptExcerpt: title,
        },
        warnings,
        diagnostics,
      };
    }

    const isZst = item.filePath.endsWith('.jsonl.zst');
    try {
      const acc = createCodexAccumulator();
      let sizeBytes = item.sizeBytes;
      let mtimeMs = item.mtimeMs;

      if (isZst) {
        try {
          const zstRes = readZstdFileBoundedSync(item.filePath, MAX_ZSTD_DECOMPRESSED_BYTES);
          sizeBytes = zstRes.sizeBytes;
          mtimeMs = zstRes.mtimeMs;
          const text = zstRes.content.toString('utf8');
          for (const line of text.split(/\r?\n/)) {
            ingestCodexLine(acc, line);
          }
        } catch (err) {
          const code =
            err instanceof Error && 'code' in err && typeof err.code === 'string'
              ? err.code
              : 'ZSTD_DECOMPRESS_ERROR';
          diagnostics.push({
            source: 'codex',
            level: 'warning',
            path: item.filePath,
            code: err instanceof ZstdDecompressionLimitError ? 'ZSTD_LIMIT_EXCEEDED' : code,
            message: err instanceof Error ? err.message : String(err),
          });
          return { metadata: null, warnings, diagnostics };
        }
      } else {
        const slice = readHeadAndTailSlice(item.filePath);
        sizeBytes = slice.sizeBytes;
        mtimeMs = slice.mtimeMs;
        const lines =
          slice.head === slice.tail
            ? slice.head.split(/\r?\n/)
            : [...slice.head.split(/\r?\n/), ...slice.tail.split(/\r?\n/)];
        for (const line of lines) {
          ingestCodexLine(acc, line);
        }
      }

      if (!acc.sawCodexRecord) {
        return { metadata: null, warnings, diagnostics };
      }

      const nativeSessionId = normalizeSafeNativeSessionId(
        acc.sessionId ?? item.nativeSessionIdHint,
        item.filePath,
      );
      const cwd = acc.cwd ?? item.metaHint?.cwd ?? null;
      const branch = acc.branch ?? item.metaHint?.branch ?? null;
      const model = acc.model ?? item.metaHint?.model ?? null;
      const title = deriveSessionTitle(item.metaHint?.title, acc.nodes, nativeSessionId);
      const turnCount = acc.nodes.filter((n) => n.role === 'user').length;
      const endReason = inferEndReason(acc.nodes, {
        explicitStopReason: acc.aborted ? 'aborted' : null,
      });

      return {
        metadata: {
          source: 'codex',
          nativeSessionId,
          title,
          cwd,
          projectName: deriveProjectNameFromCwd(cwd),
          branch,
          model,
          turnCount,
          endReason,
          supportsNativeResume: true,
          resumeDisabledReason: null,
          storageKind: isZst ? 'jsonl_zst' : 'jsonl',
          resumeCommandHint: `codex exec resume ${nativeSessionId}`,
          hasEncryptedReasoning: acc.redactedZdrCount > 0,
          compactionFilteredCount: 0,
          hasBranching: false,
          filePath: item.filePath,
          fileMtimeMs: mtimeMs,
          sizeBytes,
          headerTimestamp: acc.headerTimestamp ?? item.metaHint?.headerTimestamp ?? null,
          transcriptExcerpt: buildExcerptFromNodes(acc.nodes),
        },
        warnings,
        diagnostics,
      };
    } catch (err) {
      diagnostics.push({
        source: 'codex',
        level: 'warning',
        path: item.filePath,
        code: getErrnoCode(err) ?? 'PARSE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
      return { metadata: null, warnings, diagnostics };
    }
  }

  async parseTranscript(
    filePath: string,
    options?: { readonly nativeSessionId?: string; readonly signal?: AbortSignal },
  ): Promise<ParsedSessionTranscript | null> {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(filePath);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return null;
    }

    if (filePath.endsWith('.sqlite')) {
      const sq = readCodexSqliteThreads(filePath);
      const target = options?.nativeSessionId
        ? sq.threads.find((t) => t.id === options.nativeSessionId)
        : sq.threads[0];
      if (!target) {
        return null;
      }

      const nativeSessionId = normalizeSafeNativeSessionId(target.id, filePath);
      const branches: NativeSessionBranch[] = [
        { branchId: 'main', label: 'main', leafNodeId: 'root', nodeCount: 0, isDefault: true },
      ];
      const metadata: ParsedSessionMetadata = {
        source: 'codex',
        nativeSessionId,
        title: target.title ?? nativeSessionId,
        cwd: target.cwd,
        projectName: deriveProjectNameFromCwd(target.cwd),
        branch: target.branch,
        model: target.model,
        turnCount: 0,
        endReason: 'completed',
        supportsNativeResume: true,
        resumeDisabledReason: null,
        storageKind: 'sqlite_ro',
        resumeCommandHint: `codex exec resume ${nativeSessionId}`,
        hasEncryptedReasoning: false,
        compactionFilteredCount: 0,
        hasBranching: false,
        filePath,
        fileMtimeMs: target.updatedAtMs > 0 ? target.updatedAtMs : Math.trunc(lst.mtimeMs),
        sizeBytes: lst.size,
        headerTimestamp: target.createdAt,
      };
      return {
        metadata,
        branches,
        activeBranchId: 'main',
        nodesByBranch: new Map([['main', []]]),
        redactedZdrCount: 0,
        compactionFilteredCount: 0,
        warnings: ['Rollout JSONL file missing; showing metadata from state_5.sqlite only.'],
        transcriptExcerpt: metadata.title,
      };
    }

    const isZst = filePath.endsWith('.jsonl.zst');
    const acc = createCodexAccumulator();
    const warnings: string[] = [];

    const streamRes = await streamLinesBounded({
      filePath,
      isZstd: isZst,
      maxDecompressedBytes: MAX_ZSTD_DECOMPRESSED_BYTES,
      signal: options?.signal,
      onLine: (line) => {
        ingestCodexLine(acc, line);
      },
    });
    if (streamRes.truncatedByLimit) {
      warnings.push('Decompressed Codex rollout exceeded 64 MiB ceiling and was truncated.');
    }

    if (acc.nodes.length > 0) {
      const last = acc.nodes[acc.nodes.length - 1]!;
      acc.nodes[acc.nodes.length - 1] = { ...last, isBranchHead: true };
    }

    const nativeSessionId = normalizeSafeNativeSessionId(
      acc.sessionId ?? options?.nativeSessionId ?? extractCodexIdFromFilename(filePath),
      filePath,
    );
    const title = deriveSessionTitle(undefined, acc.nodes, nativeSessionId);
    const turnCount = acc.nodes.filter((n) => n.role === 'user').length;
    const endReason = inferEndReason(acc.nodes, {
      explicitStopReason: acc.aborted ? 'aborted' : null,
    });

    const leafNodeId = acc.nodes.length > 0 ? acc.nodes[acc.nodes.length - 1]!.nodeId : 'root';
    const branches: NativeSessionBranch[] = [
      {
        branchId: 'main',
        label: 'main',
        leafNodeId,
        nodeCount: acc.nodes.length,
        isDefault: true,
      },
    ];

    const metadata: ParsedSessionMetadata = {
      source: 'codex',
      nativeSessionId,
      title,
      cwd: acc.cwd,
      projectName: deriveProjectNameFromCwd(acc.cwd),
      branch: acc.branch,
      model: acc.model,
      turnCount,
      endReason,
      supportsNativeResume: true,
      resumeDisabledReason: null,
      storageKind: isZst ? 'jsonl_zst' : 'jsonl',
      resumeCommandHint: `codex exec resume ${nativeSessionId}`,
      hasEncryptedReasoning: acc.redactedZdrCount > 0,
      compactionFilteredCount: 0,
      hasBranching: false,
      filePath,
      fileMtimeMs: Math.trunc(lst.mtimeMs),
      sizeBytes: lst.size,
      headerTimestamp: acc.headerTimestamp,
    };

    return {
      metadata,
      branches,
      activeBranchId: 'main',
      nodesByBranch: new Map([['main', acc.nodes]]),
      redactedZdrCount: acc.redactedZdrCount,
      compactionFilteredCount: 0,
      warnings,
      transcriptExcerpt: buildExcerptFromNodes(acc.nodes),
    };
  }
}
