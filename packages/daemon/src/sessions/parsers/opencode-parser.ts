import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type NativeSessionBranch,
  type NativeSessionScanDiagnostic,
  type NormalizedSessionNode,
} from '@agent-delegate/shared';
import { categorizeTool } from '../../drivers/core/tool-categorizer.js';
import {
  buildExcerptFromNodes,
  checkExplicitExtraRootAccessible,
  deriveProjectNameFromCwd,
  deriveSessionTitle,
  formatToolInputCommand,
  getSqliteTableColumns,
  inferEndReason,
  isWslUncPath,
  normalizeIsoTimestamp,
  normalizeRealCwd,
  normalizeSafeNativeSessionId,
  safeJsonParse,
  sliceUtf8ByByteLimit,
  withSqliteReadOnly,
} from './parser-utils.js';
import type {
  DiscoveredSessionSource,
  NativeSessionParser,
  ParsedSessionMetadata,
  ParsedSessionTranscript,
  ParserDiscoveryContext,
  ParserDiscoveryResult,
} from './types.js';

interface OpenCodeSessionRow {
  readonly id: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly createdAt: string | null;
  readonly updatedAtMs: number;
}

function readOpenCodeSessions(db: DatabaseSync): OpenCodeSessionRow[] {
  const sCols = getSqliteTableColumns(db, 'session');
  if (sCols.size === 0 || !sCols.has('id')) {
    return [];
  }
  const titleExpr = sCols.has('title') ? 'title' : 'NULL';
  const cwdExpr = sCols.has('directory')
    ? 'directory'
    : sCols.has('cwd')
      ? 'cwd'
      : 'NULL';
  const createdExpr = sCols.has('time_created')
    ? 'time_created'
    : sCols.has('created_at')
      ? 'created_at'
      : 'NULL';
  const updatedExpr = sCols.has('time_updated')
    ? 'time_updated'
    : sCols.has('updated_at')
      ? 'updated_at'
      : createdExpr;

  const rows = db
    .prepare(
      `SELECT id, ${titleExpr} AS title, ${cwdExpr} AS cwd,
              ${createdExpr} AS created_at, ${updatedExpr} AS updated_at
       FROM session`,
    )
    .all() as Array<Record<string, unknown>>;

  const out: OpenCodeSessionRow[] = [];
  for (const row of rows) {
    if (typeof row['id'] !== 'string' || row['id'].trim().length === 0) continue;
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
      createdAt,
      updatedAtMs: Number.isFinite(updatedAtMs) && updatedAtMs >= 0 ? updatedAtMs : 0,
    });
  }
  return out;
}

function readOpenCodeSessionById(db: DatabaseSync, rawSessionId: string): OpenCodeSessionRow | null {
  const sCols = getSqliteTableColumns(db, 'session');
  if (sCols.size === 0 || !sCols.has('id')) {
    return null;
  }
  const titleExpr = sCols.has('title') ? 'title' : 'NULL';
  const cwdExpr = sCols.has('directory')
    ? 'directory'
    : sCols.has('cwd')
      ? 'cwd'
      : 'NULL';
  const createdExpr = sCols.has('time_created')
    ? 'time_created'
    : sCols.has('created_at')
      ? 'created_at'
      : 'NULL';
  const updatedExpr = sCols.has('time_updated')
    ? 'time_updated'
    : sCols.has('updated_at')
      ? 'updated_at'
      : createdExpr;

  const row = db
    .prepare(
      `SELECT id, ${titleExpr} AS title, ${cwdExpr} AS cwd,
              ${createdExpr} AS created_at, ${updatedExpr} AS updated_at
       FROM session
       WHERE id = ?
       LIMIT 1`,
    )
    .get(rawSessionId) as Record<string, unknown> | undefined;

  if (row === undefined || typeof row['id'] !== 'string' || row['id'].trim().length === 0) {
    return null;
  }
  const createdAt = normalizeIsoTimestamp(row['created_at']);
  const updatedIso = normalizeIsoTimestamp(row['updated_at']);
  let updatedAtMs = 0;
  if (typeof row['updated_at'] === 'number' && Number.isFinite(row['updated_at'])) {
    updatedAtMs =
      row['updated_at'] < 1e11 ? Math.trunc(row['updated_at'] * 1000) : Math.trunc(row['updated_at']);
  } else if (updatedIso !== null) {
    updatedAtMs = Date.parse(updatedIso);
  } else if (createdAt !== null) {
    updatedAtMs = Date.parse(createdAt);
  }
  return {
    id: row['id'].trim(),
    title: typeof row['title'] === 'string' && row['title'].trim().length > 0 ? row['title'].trim() : null,
    cwd: normalizeRealCwd(row['cwd']),
    createdAt,
    updatedAtMs: Number.isFinite(updatedAtMs) && updatedAtMs >= 0 ? updatedAtMs : 0,
  };
}

function readOpenCodeSessionTranscriptFromDb(
  db: DatabaseSync,
  rawSessionId: string,
  dbPath: string,
  dbStat: fs.Stats,
): ParsedSessionTranscript | null {
  const sessionRow = readOpenCodeSessionById(db, rawSessionId);
  if (sessionRow === null) {
    return null;
  }

  const mCols = getSqliteTableColumns(db, 'message');
  const pCols = getSqliteTableColumns(db, 'part');
  const warnings: string[] = [];
  let compactionFilteredCount = 0;
  let model: string | null = null;
  const nodes: NormalizedSessionNode[] = [];
  let prevNodeId: string | null = null;

  const pushNode = (partial: Omit<NormalizedSessionNode, 'parentNodeId'>): void => {
    nodes.push({
      ...partial,
      parentNodeId: prevNodeId,
    });
    prevNodeId = partial.nodeId;
  };

  if (mCols.size > 0 && mCols.has('id') && mCols.has('session_id')) {
    const mDataCol = mCols.has('data') ? 'data' : mCols.has('content_json') ? 'content_json' : null;
    const mRoleCol = mCols.has('role') ? 'role' : 'NULL';
    const mTimeCol = mCols.has('time_created')
      ? 'time_created'
      : mCols.has('created_at')
        ? 'created_at'
        : '0';

    const msgRows = db
      .prepare(
        `SELECT id, ${mRoleCol} AS role, ${mTimeCol} AS created_at${mDataCol ? `, ${mDataCol} AS data` : ''}
         FROM message
         WHERE session_id = ?
         ORDER BY ${mTimeCol} ASC, id ASC`,
      )
      .all(rawSessionId) as Array<Record<string, unknown>>;

    // Load parts grouped by message_id if part table exists
    const partsByMsgId = new Map<string, Array<{ id: string; data: unknown; ts: string | null }>>();
    const orphanSessionParts: Array<{ id: string; data: unknown; ts: string | null }> = [];

    if (pCols.size > 0 && pCols.has('id')) {
      const pDataCol = pCols.has('data') ? 'data' : pCols.has('content_json') ? 'content_json' : null;
      const pTimeCol = pCols.has('time_created')
        ? 'time_created'
        : pCols.has('created_at')
          ? 'created_at'
          : '0';
      const pMsgCol = pCols.has('message_id') ? 'message_id' : null;
      const pSessCol = pCols.has('session_id') ? 'session_id' : null;

      let partRows: Array<Record<string, unknown>> = [];
      if (pSessCol !== null) {
        partRows = db
          .prepare(
            `SELECT id${pMsgCol ? `, ${pMsgCol} AS message_id` : ''}, ${pTimeCol} AS created_at${pDataCol ? `, ${pDataCol} AS data` : ''}
             FROM part
             WHERE ${pSessCol} = ?
             ORDER BY ${pTimeCol} ASC, id ASC`,
          )
          .all(rawSessionId) as Array<Record<string, unknown>>;
      } else if (pMsgCol !== null && msgRows.length > 0) {
        const msgIds = msgRows.map((m) => String(m['id']));
        const placeholders = msgIds.map(() => '?').join(', ');
        partRows = db
          .prepare(
            `SELECT id, ${pMsgCol} AS message_id, ${pTimeCol} AS created_at${pDataCol ? `, ${pDataCol} AS data` : ''}
             FROM part
             WHERE ${pMsgCol} IN (${placeholders})
             ORDER BY ${pTimeCol} ASC, id ASC`,
          )
          .all(...msgIds) as Array<Record<string, unknown>>;
      }

      for (const prow of partRows) {
        const pid = typeof prow['id'] === 'string' ? prow['id'] : String(prow['id'] ?? '');
        const rawData = prow['data'];
        const parsedData = typeof rawData === 'string' ? safeJsonParse(rawData) : rawData;
        if (typeof rawData === 'string' && parsedData === null) {
          warnings.push(`Skipped malformed JSON in OpenCode part row ${pid}.`);
          continue;
        }
        const ts = normalizeIsoTimestamp(prow['created_at']);
        const msgId = typeof prow['message_id'] === 'string' ? prow['message_id'] : null;
        const entry = { id: pid, data: parsedData, ts };
        if (msgId !== null) {
          let list = partsByMsgId.get(msgId);
          if (list === undefined) {
            list = [];
            partsByMsgId.set(msgId, list);
          }
          list.push(entry);
        } else {
          orphanSessionParts.push(entry);
        }
      }
    }

    for (const mrow of msgRows) {
      const msgId = String(mrow['id'] ?? '');
      const rawData = mrow['data'];
      const dataObj =
        typeof rawData === 'string'
          ? (safeJsonParse(rawData) as Record<string, unknown> | null)
          : typeof rawData === 'object' && rawData !== null
            ? (rawData as Record<string, unknown>)
            : null;
      if (typeof rawData === 'string' && dataObj === null) {
        warnings.push(`Skipped malformed JSON in OpenCode message row ${msgId}.`);
        continue;
      }

      if (dataObj !== null && (dataObj['summary'] === true || dataObj['mode'] === 'compaction')) {
        compactionFilteredCount += 1;
        continue;
      }

      const ts = normalizeIsoTimestamp(mrow['created_at']);
      const rawRole =
        typeof dataObj?.['role'] === 'string'
          ? dataObj['role']
          : typeof mrow['role'] === 'string'
            ? mrow['role']
            : 'assistant';
      const role: 'user' | 'assistant' | 'system' =
        rawRole === 'user' ? 'user' : rawRole === 'system' ? 'system' : 'assistant';

      if (dataObj !== null) {
        if (typeof dataObj['modelID'] === 'string' && dataObj['modelID'].trim().length > 0) {
          const prov =
            typeof dataObj['providerID'] === 'string' && dataObj['providerID'].trim().length > 0
              ? `${dataObj['providerID'].trim()}/`
              : '';
          model = `${prov}${dataObj['modelID'].trim()}`;
        } else if (typeof dataObj['model'] === 'string' && dataObj['model'].trim().length > 0) {
          model = dataObj['model'].trim();
        }
      }

      const parts = partsByMsgId.get(msgId) ?? [];
      const textChunks: string[] = [];
      if (dataObj !== null && typeof dataObj['text'] === 'string' && dataObj['text'].trim().length > 0) {
        textChunks.push(dataObj['text'].trim());
      }

      const emitBufferedText = (suffix: string): void => {
        if (textChunks.length === 0) return;
        const combined = textChunks.join('\n').trim();
        textChunks.length = 0;
        if (combined.length > 0) {
          pushNode({
            nodeId: `${msgId}_${suffix}`,
            role,
            text: combined,
            toolName: null,
            toolCategory: null,
            timestamp: ts,
            isBranchHead: false,
            redactedZdr: false,
            interrupted: false,
            rawToolCommand: null,
          });
        }
      };

      for (let pi = 0; pi < parts.length; pi += 1) {
        const part = parts[pi]!;
        const pObj =
          typeof part.data === 'object' && part.data !== null && !Array.isArray(part.data)
            ? (part.data as Record<string, unknown>)
            : null;
        if (pObj === null) continue;
        const pType = typeof pObj['type'] === 'string' ? pObj['type'] : '';

        if (pType === 'compaction') {
          compactionFilteredCount += 1;
          continue;
        }
        if (pType === 'text' && typeof pObj['text'] === 'string') {
          if (pObj['text'].trim().length > 0) {
            textChunks.push(pObj['text'].trim());
          }
          continue;
        }
        if (pType === 'tool' || pType === 'tool-invocation' || pType === 'tool_use') {
          emitBufferedText(`t${pi}`);
          const toolName =
            typeof pObj['tool'] === 'string' && pObj['tool'].trim().length > 0
              ? pObj['tool'].trim()
              : typeof pObj['name'] === 'string' && pObj['name'].trim().length > 0
                ? pObj['name'].trim()
                : 'tool';
          const state =
            typeof pObj['state'] === 'object' && pObj['state'] !== null
              ? (pObj['state'] as Record<string, unknown>)
              : null;
          const input = state?.['input'] ?? pObj['input'];
          const output = state?.['output'] ?? pObj['output'];
          const status = typeof state?.['status'] === 'string' ? state['status'] : '';
          const rawCmd = formatToolInputCommand(input);
          const outText =
            typeof output === 'string'
              ? output.trim()
              : output !== undefined
                ? JSON.stringify(output)
                : '';
          const preview = outText.length > 0 ? `\n→ ${sliceUtf8ByByteLimit(outText, 1024)}` : '';
          const summary = rawCmd !== null ? `${toolName}: ${rawCmd}` : toolName;
          pushNode({
            nodeId: part.id || `${msgId}_tool_${pi}`,
            role: 'tool',
            text: `${summary}${preview}`,
            toolName,
            toolCategory: categorizeTool(toolName),
            timestamp: part.ts ?? ts,
            isBranchHead: false,
            redactedZdr: false,
            interrupted: status === 'pending' || status === 'running',
            rawToolCommand: rawCmd,
          });
        }
      }
      emitBufferedText('end');
    }

    // Handle any orphan parts attached directly to session without message_id
    for (let oi = 0; oi < orphanSessionParts.length; oi += 1) {
      const part = orphanSessionParts[oi]!;
      const pObj =
        typeof part.data === 'object' && part.data !== null && !Array.isArray(part.data)
          ? (part.data as Record<string, unknown>)
          : null;
      if (pObj === null) continue;
      if (pObj['type'] === 'compaction') {
        compactionFilteredCount += 1;
        continue;
      }
      if (pObj['type'] === 'text' && typeof pObj['text'] === 'string' && pObj['text'].trim().length > 0) {
        pushNode({
          nodeId: part.id || `orphan_${oi}`,
          role: 'assistant',
          text: pObj['text'].trim(),
          toolName: null,
          toolCategory: null,
          timestamp: part.ts,
          isBranchHead: false,
          redactedZdr: false,
          interrupted: false,
          rawToolCommand: null,
        });
      }
    }
  }

  if (nodes.length > 0) {
    const last = nodes[nodes.length - 1]!;
    nodes[nodes.length - 1] = { ...last, isBranchHead: true };
  }

  const nativeSessionId = normalizeSafeNativeSessionId(sessionRow.id, `${dbPath}#${sessionRow.id}`);
  const title = deriveSessionTitle(sessionRow.title, nodes, nativeSessionId);
  const turnCount = nodes.filter((n) => n.role === 'user').length;
  const endReason = inferEndReason(nodes);
  const leafNodeId = nodes.length > 0 ? nodes[nodes.length - 1]!.nodeId : 'root';
  const branches: NativeSessionBranch[] = [
    { branchId: 'main', label: 'main', leafNodeId, nodeCount: nodes.length, isDefault: true },
  ];

  const metadata: ParsedSessionMetadata = {
    source: 'opencode',
    nativeSessionId,
    title,
    cwd: sessionRow.cwd,
    projectName: deriveProjectNameFromCwd(sessionRow.cwd),
    branch: null,
    model,
    turnCount,
    endReason,
    supportsNativeResume: true,
    resumeDisabledReason: null,
    storageKind: 'sqlite_ro',
    resumeCommandHint: `opencode run --session ${nativeSessionId} --fork`,
    hasEncryptedReasoning: false,
    compactionFilteredCount,
    hasBranching: false,
    filePath: dbPath,
    fileMtimeMs: sessionRow.updatedAtMs > 0 ? sessionRow.updatedAtMs : Math.trunc(dbStat.mtimeMs),
    sizeBytes: dbStat.size,
    headerTimestamp: sessionRow.createdAt,
  };

  return {
    metadata,
    branches,
    activeBranchId: 'main',
    nodesByBranch: new Map([['main', nodes]]),
    redactedZdrCount: 0,
    compactionFilteredCount,
    warnings,
    transcriptExcerpt: buildExcerptFromNodes(nodes),
  };
}

export class OpenCodeSessionParser implements NativeSessionParser {
  readonly source = 'opencode' as const;

  private resolveDbCandidates(
    ctx: ParserDiscoveryContext,
  ): Array<{ readonly dbPath: string; readonly rootDir: string; readonly explicit: boolean }> {
    const rawCandidates: Array<{ readonly dbPath: string; readonly rootDir: string; readonly explicit: boolean }> = [];

    if (ctx.includeDefaultWindowsRoots) {
      const xdgDataHome =
        typeof ctx.env['XDG_DATA_HOME'] === 'string' && ctx.env['XDG_DATA_HOME'].trim().length > 0
          ? ctx.env['XDG_DATA_HOME'].trim()
          : path.join(ctx.userHomeDir, '.local', 'share');
      rawCandidates.push({
        dbPath: path.join(xdgDataHome, 'opencode', 'opencode.db'),
        rootDir: path.join(xdgDataHome, 'opencode'),
        explicit: false,
      });

      if (typeof ctx.env['LOCALAPPDATA'] === 'string' && ctx.env['LOCALAPPDATA'].trim().length > 0) {
        const localApp = ctx.env['LOCALAPPDATA'].trim();
        rawCandidates.push({
          dbPath: path.join(localApp, 'opencode', 'opencode.db'),
          rootDir: path.join(localApp, 'opencode'),
          explicit: false,
        });
      }

      const homeLocalApp = path.join(ctx.userHomeDir, 'AppData', 'Local', 'opencode');
      rawCandidates.push({
        dbPath: path.join(homeLocalApp, 'opencode.db'),
        rootDir: homeLocalApp,
        explicit: false,
      });
    }

    for (const extra of ctx.extraRoots) {
      if (extra.endsWith('.db') || extra.endsWith('.sqlite')) {
        rawCandidates.push({ dbPath: extra, rootDir: path.dirname(extra), explicit: true });
      } else {
        const directDb = path.join(extra, 'opencode.db');
        const nestedDb = path.join(extra, 'opencode', 'opencode.db');
        if (fs.existsSync(directDb)) {
          rawCandidates.push({ dbPath: directDb, rootDir: extra, explicit: true });
        } else if (fs.existsSync(nestedDb)) {
          rawCandidates.push({ dbPath: nestedDb, rootDir: path.join(extra, 'opencode'), explicit: true });
        } else {
          rawCandidates.push({ dbPath: directDb, rootDir: extra, explicit: true });
        }
      }
    }

    const deduped: Array<{ readonly dbPath: string; readonly rootDir: string; readonly explicit: boolean }> = [];
    const seenReal = new Set<string>();
    for (const cand of rawCandidates) {
      if (!cand.explicit && isWslUncPath(cand.dbPath)) {
        continue;
      }
      let key: string;
      try {
        key = fs.existsSync(cand.dbPath)
          ? fs.realpathSync.native(cand.dbPath)
          : path.resolve(cand.dbPath);
      } catch {
        key = path.resolve(cand.dbPath);
      }
      if (process.platform === 'win32') {
        key = key.toLowerCase();
      }
      if (seenReal.has(key)) continue;
      seenReal.add(key);
      deduped.push(cand);
    }
    return deduped;
  }

  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult {
    const candidates = this.resolveDbCandidates(ctx);
    const items: DiscoveredSessionSource[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const accessibleRoots: string[] = [];
    const inaccessibleRoots: string[] = [];

    for (const cand of candidates) {
      if (!fs.existsSync(cand.dbPath)) {
        if (cand.explicit) {
          inaccessibleRoots.push(cand.rootDir);
          const rootDiag = checkExplicitExtraRootAccessible(this.source, cand.rootDir);
          if (rootDiag !== null) {
            diagnostics.push(rootDiag);
          }
        }
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cand.dbPath);
      } catch {
        inaccessibleRoots.push(cand.rootDir);
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        diagnostics.push({
          source: 'opencode',
          level: 'warning',
          path: cand.dbPath,
          code: 'SYMLINK_SKIPPED',
          message: `Skipped non-regular or symlinked OpenCode DB: ${cand.dbPath}`,
        });
        continue;
      }

      const sqRes = withSqliteReadOnly('opencode', cand.dbPath, (db) => readOpenCodeSessions(db));
      if (!sqRes.ok) {
        diagnostics.push(sqRes.diagnostic);
        inaccessibleRoots.push(cand.rootDir);
        continue;
      }

      accessibleRoots.push(cand.rootDir);
      for (const s of sqRes.value) {
        items.push({
          filePath: cand.dbPath,
          mtimeMs: s.updatedAtMs > 0 ? s.updatedAtMs : Math.trunc(st.mtimeMs),
          sizeBytes: st.size,
          nativeSessionIdHint: s.id,
          metaHint: {
            ...(s.title !== null ? { title: s.title } : {}),
            ...(s.cwd !== null ? { cwd: s.cwd } : {}),
            ...(s.createdAt !== null ? { headerTimestamp: s.createdAt } : {}),
          },
          rootDir: cand.rootDir,
        });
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
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const rawId = item.nativeSessionIdHint;
    if (!rawId) {
      return { metadata: null, warnings: [], diagnostics };
    }
    if (item.metaHint !== undefined) {
      const nativeSessionId = normalizeSafeNativeSessionId(rawId, `${item.filePath}#${rawId}`);
      const cwd = item.metaHint.cwd ?? null;
      return {
        metadata: {
          source: 'opencode',
          nativeSessionId,
          title: item.metaHint.title ?? nativeSessionId,
          cwd,
          projectName: deriveProjectNameFromCwd(cwd),
          branch: null,
          model: null,
          turnCount: 0,
          endReason: 'completed',
          supportsNativeResume: true,
          resumeDisabledReason: null,
          storageKind: 'sqlite_ro',
          resumeCommandHint: `opencode run --session ${nativeSessionId} --fork`,
          hasEncryptedReasoning: false,
          compactionFilteredCount: 0,
          hasBranching: false,
          filePath: item.filePath,
          fileMtimeMs: item.mtimeMs,
          sizeBytes: item.sizeBytes,
          headerTimestamp: item.metaHint.headerTimestamp ?? null,
          transcriptExcerpt: item.metaHint.title ?? '',
        },
        warnings: [],
        diagnostics,
      };
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(item.filePath);
    } catch {
      return { metadata: null, warnings: [], diagnostics };
    }
    const res = withSqliteReadOnly('opencode', item.filePath, (db) =>
      readOpenCodeSessionTranscriptFromDb(db, rawId, item.filePath, st),
    );
    if (!res.ok) {
      diagnostics.push(res.diagnostic);
      return { metadata: null, warnings: [], diagnostics };
    }
    if (res.value === null) {
      return { metadata: null, warnings: [], diagnostics };
    }
    return {
      metadata: {
        ...res.value.metadata,
        transcriptExcerpt: res.value.transcriptExcerpt,
      },
      warnings: res.value.warnings,
      diagnostics,
    };
  }

  async parseTranscript(
    filePath: string,
    options?: { readonly nativeSessionId?: string },
  ): Promise<ParsedSessionTranscript | null> {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const res = withSqliteReadOnly('opencode', filePath, (db) => {
      const targetId =
        options?.nativeSessionId ?? readOpenCodeSessions(db)[0]?.id;
      if (!targetId) {
        return null;
      }
      return readOpenCodeSessionTranscriptFromDb(db, targetId, filePath, st);
    });
    if (!res.ok) {
      return null;
    }
    return res.value;
  }
}
