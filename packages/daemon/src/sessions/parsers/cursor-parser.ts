import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type NativeSessionBranch,
  type NativeSessionScanDiagnostic,
  type NormalizedSessionNode,
} from '@agent-delegate/shared';
import { categorizeTool } from '../../drivers/core/tool-categorizer.js';
import { getErrnoCode } from '../../config/fs-security.js';
import {
  buildExcerptFromNodes,
  checkExplicitExtraRootAccessible,
  CURSOR_RESUME_DISABLED_REASON,
  deriveProjectNameFromCwd,
  deriveSessionTitle,
  formatToolInputCommand,
  getSqliteTableColumns,
  inferEndReason,
  isWslUncPath,
  normalizeIsoTimestamp,
  normalizeRealCwd,
  normalizeSafeNativeSessionId,
  readHeadAndTailSlice,
  safeJsonParse,
  sliceUtf8ByByteLimit,
  streamLinesBounded,
  walkRegularFilesSafe,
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

function decodeSqliteValueToString(val: unknown): string | null {
  if (typeof val === 'string') {
    return val;
  }
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return Buffer.from(val).toString('utf8');
  }
  return null;
}

interface ExtractedCursorSession {
  readonly nativeSessionId: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly model: string | null;
  readonly headerTimestamp: string | null;
  readonly mtimeMs: number;
  readonly nodes: NormalizedSessionNode[];
}

function extractBubblesToNodes(
  bubbles: readonly Record<string, unknown>[],
  prefix: string,
): NormalizedSessionNode[] {
  const nodes: NormalizedSessionNode[] = [];
  let prevId: string | null = null;
  let seq = 0;

  for (const b of bubbles) {
    const rawType = b['type'];
    const rawRole = typeof b['role'] === 'string' ? b['role'] : '';
    const role: 'user' | 'assistant' | 'system' =
      rawType === 1 || rawType === 'user' || rawRole === 'user'
        ? 'user'
        : rawType === 2 || rawType === 'assistant' || rawRole === 'assistant' || rawRole === 'ai'
          ? 'assistant'
          : rawRole === 'system'
            ? 'system'
            : 'assistant';

    const ts = normalizeIsoTimestamp(b['createdAt'] ?? b['timestamp'] ?? b['timingInfo']);
    const textCandidates = [b['text'], b['rawText'], b['content'], b['message']];
    let text = '';
    for (const c of textCandidates) {
      if (typeof c === 'string' && c.trim().length > 0) {
        text = c.trim();
        break;
      }
    }

    if (text.length > 0) {
      const nodeId = typeof b['bubbleId'] === 'string' ? b['bubbleId'] : `${prefix}_${seq++}`;
      nodes.push({
        nodeId,
        parentNodeId: prevId,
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
      prevId = nodeId;
    }

    const toolData =
      typeof b['toolFormerData'] === 'object' && b['toolFormerData'] !== null
        ? (b['toolFormerData'] as Record<string, unknown>)
        : null;
    if (toolData !== null) {
      const toolName =
        typeof toolData['name'] === 'string' && toolData['name'].trim().length > 0
          ? toolData['name'].trim()
          : 'tool';
      const rawArgs =
        typeof toolData['rawArgs'] === 'string'
          ? (safeJsonParse(toolData['rawArgs']) ?? toolData['rawArgs'])
          : toolData['params'] ?? toolData['input'];
      const rawCmd = formatToolInputCommand(rawArgs);
      const resultStr =
        typeof toolData['result'] === 'string'
          ? toolData['result'].trim()
          : toolData['result'] !== undefined
            ? JSON.stringify(toolData['result'])
            : '';
      const preview = resultStr.length > 0 ? `\n→ ${sliceUtf8ByByteLimit(resultStr, 1024)}` : '';
      const nodeId = `${prefix}_tool_${seq++}`;
      nodes.push({
        nodeId,
        parentNodeId: prevId,
        role: 'tool',
        text: `${rawCmd !== null ? `${toolName}: ${rawCmd}` : toolName}${preview}`,
        toolName,
        toolCategory: categorizeTool(toolName),
        timestamp: ts,
        isBranchHead: false,
        redactedZdr: false,
        interrupted: toolData['status'] === 'cancelled' || toolData['status'] === 'aborted',
        rawToolCommand: rawCmd,
      });
      prevId = nodeId;
    }
  }

  if (nodes.length > 0) {
    nodes[nodes.length - 1] = { ...nodes[nodes.length - 1]!, isBranchHead: true };
  }
  return nodes;
}

function readWorkspaceJsonFolder(vscdbPath: string): string | null {
  try {
    const wsJsonPath = path.join(path.dirname(vscdbPath), 'workspace.json');
    if (!fs.existsSync(wsJsonPath)) return null;
    const lst = fs.lstatSync(wsJsonPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const parsed = safeJsonParse(fs.readFileSync(wsJsonPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    return normalizeRealCwd(rec['folder'] ?? rec['workspace']);
  } catch {
    return null;
  }
}

function extractCursorSessionsFromVscdb(
  db: DatabaseSync,
  dbPath: string,
  dbStat: fs.Stats,
): ExtractedCursorSession[] {
  const results: ExtractedCursorSession[] = [];
  const workspaceCwd = readWorkspaceJsonFolder(dbPath);
  const seenIds = new Set<string>();
  const defaultMtime = Math.trunc(dbStat.mtimeMs);

  // Layer 1: cursorDiskKV (`composerData:<id>` + `bubbleId:<composerId>:<bubbleId>`)
  const diskKvCols = getSqliteTableColumns(db, 'cursorDiskKV');
  if (diskKvCols.has('key') && diskKvCols.has('value')) {
    const composerRows = db
      .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
      .all() as Array<{ key?: unknown; value?: unknown }>;

    for (const row of composerRows) {
      if (typeof row.key !== 'string') continue;
      const composerId = row.key.slice('composerData:'.length).trim();
      if (composerId.length === 0) continue;
      const jsonStr = decodeSqliteValueToString(row.value);
      const data = jsonStr !== null ? safeJsonParse(jsonStr) : null;
      if (typeof data !== 'object' || data === null || Array.isArray(data)) continue;
      const rec = data as Record<string, unknown>;

      let bubbles: Record<string, unknown>[] = [];
      if (Array.isArray(rec['conversation'])) {
        bubbles = rec['conversation'].filter(
          (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
        );
      } else {
        // Fetch separate bubbleId:<composerId>:% rows if conversation headers reference them
        const bubbleRows = db
          .prepare('SELECT key, value FROM cursorDiskKV WHERE key LIKE ?')
          .all(`bubbleId:${composerId}:%`) as Array<{ key?: unknown; value?: unknown }>;
        for (const brow of bubbleRows) {
          const bStr = decodeSqliteValueToString(brow.value);
          const bParsed = bStr !== null ? safeJsonParse(bStr) : null;
          if (typeof bParsed === 'object' && bParsed !== null && !Array.isArray(bParsed)) {
            bubbles.push(bParsed as Record<string, unknown>);
          }
        }
      }

      const nodes = extractBubblesToNodes(bubbles, composerId);
      const createdAt = normalizeIsoTimestamp(rec['createdAt']);
      const updatedIso = normalizeIsoTimestamp(rec['lastUpdatedAt'] ?? rec['updatedAt']);
      const mtimeMs = updatedIso ? Date.parse(updatedIso) : createdAt ? Date.parse(createdAt) : defaultMtime;
      const cwd = normalizeRealCwd(rec['workspaceFolder'] ?? rec['cwd']) ?? workspaceCwd;
      const modelConfig =
        typeof rec['modelConfig'] === 'object' && rec['modelConfig'] !== null
          ? (rec['modelConfig'] as Record<string, unknown>)
          : null;
      const model =
        typeof modelConfig?.['modelName'] === 'string'
          ? modelConfig['modelName']
          : typeof rec['model'] === 'string'
            ? rec['model']
            : null;
      const title =
        typeof rec['name'] === 'string' && rec['name'].trim().length > 0
          ? rec['name'].trim()
          : typeof rec['title'] === 'string' && rec['title'].trim().length > 0
            ? rec['title'].trim()
            : null;

      seenIds.add(composerId);
      results.push({
        nativeSessionId: composerId,
        title,
        cwd,
        model,
        headerTimestamp: createdAt,
        mtimeMs: Number.isFinite(mtimeMs) && mtimeMs >= 0 ? mtimeMs : defaultMtime,
        nodes,
      });
    }
  }

  // Layer 2: ItemTable (`composer.composerData`, `workbench.panel.aichat.view.aichat.chatdata`)
  const itemCols = getSqliteTableColumns(db, 'ItemTable');
  if (itemCols.has('key') && itemCols.has('value')) {
    const composerRow = db
      .prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'")
      .get() as { value?: unknown } | undefined;
    if (composerRow !== undefined) {
      const jsonStr = decodeSqliteValueToString(composerRow.value);
      const data = jsonStr !== null ? safeJsonParse(jsonStr) : null;
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        const allComposers = (data as Record<string, unknown>)['allComposers'];
        if (Array.isArray(allComposers)) {
          for (const item of allComposers) {
            if (typeof item !== 'object' || item === null) continue;
            const rec = item as Record<string, unknown>;
            const composerId =
              typeof rec['composerId'] === 'string' && rec['composerId'].trim().length > 0
                ? rec['composerId'].trim()
                : typeof rec['id'] === 'string'
                  ? rec['id'].trim()
                  : '';
            if (composerId.length === 0 || seenIds.has(composerId)) continue;
            const bubbles = Array.isArray(rec['conversation'])
              ? rec['conversation'].filter(
                  (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
                )
              : [];
            const nodes = extractBubblesToNodes(bubbles, composerId);
            const createdAt = normalizeIsoTimestamp(rec['createdAt']);
            const updatedIso = normalizeIsoTimestamp(rec['lastUpdatedAt'] ?? rec['updatedAt']);
            const mtimeMs = updatedIso ? Date.parse(updatedIso) : createdAt ? Date.parse(createdAt) : defaultMtime;
            seenIds.add(composerId);
            results.push({
              nativeSessionId: composerId,
              title: typeof rec['name'] === 'string' && rec['name'].trim().length > 0 ? rec['name'].trim() : null,
              cwd: workspaceCwd,
              model: null,
              headerTimestamp: createdAt,
              mtimeMs: Number.isFinite(mtimeMs) && mtimeMs >= 0 ? mtimeMs : defaultMtime,
              nodes,
            });
          }
        }
      }
    }

    const chatRow = db
      .prepare("SELECT value FROM ItemTable WHERE key = 'workbench.panel.aichat.view.aichat.chatdata'")
      .get() as { value?: unknown } | undefined;
    if (chatRow !== undefined) {
      const jsonStr = decodeSqliteValueToString(chatRow.value);
      const data = jsonStr !== null ? safeJsonParse(jsonStr) : null;
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        const tabs = (data as Record<string, unknown>)['tabs'];
        if (Array.isArray(tabs)) {
          for (let ti = 0; ti < tabs.length; ti += 1) {
            const tab = tabs[ti];
            if (typeof tab !== 'object' || tab === null) continue;
            const rec = tab as Record<string, unknown>;
            const tabId =
              typeof rec['tabId'] === 'string' && rec['tabId'].trim().length > 0
                ? rec['tabId'].trim()
                : `chat_${ti}`;
            if (seenIds.has(tabId)) continue;
            const bubbles = Array.isArray(rec['bubbles'])
              ? rec['bubbles'].filter(
                  (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
                )
              : [];
            const nodes = extractBubblesToNodes(bubbles, tabId);
            if (nodes.length === 0 && typeof rec['chatTitle'] !== 'string') continue;
            const ts = normalizeIsoTimestamp(rec['lastSendTime'] ?? rec['timestamp']);
            const mtimeMs = ts ? Date.parse(ts) : defaultMtime;
            seenIds.add(tabId);
            results.push({
              nativeSessionId: tabId,
              title:
                typeof rec['chatTitle'] === 'string' && rec['chatTitle'].trim().length > 0
                  ? rec['chatTitle'].trim()
                  : null,
              cwd: workspaceCwd,
              model: null,
              headerTimestamp: ts,
              mtimeMs: Number.isFinite(mtimeMs) && mtimeMs >= 0 ? mtimeMs : defaultMtime,
              nodes,
            });
          }
        }
      }
    }
  }

  return results;
}

function extractCursorSessionsFromStoreDb(
  db: DatabaseSync,
  dbPath: string,
  dbStat: fs.Stats,
): ExtractedCursorSession[] {
  const defaultId = path.basename(path.dirname(dbPath)) || path.basename(dbPath, '.db');
  const mtimeMs = Math.trunc(dbStat.mtimeMs);
  const metaCols = getSqliteTableColumns(db, 'meta');
  let title: string | null = null;
  let cwd: string | null = null;
  let sessionId = defaultId;
  let createdAt: string | null = null;

  if (metaCols.has('key') && metaCols.has('value')) {
    const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key?: unknown; value?: unknown }>;
    for (const r of rows) {
      const k = typeof r.key === 'string' ? r.key : '';
      const raw = decodeSqliteValueToString(r.value);
      if (!raw) continue;
      const parsed = safeJsonParse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj['name'] === 'string') title = obj['name'];
        if (typeof obj['agentId'] === 'string') sessionId = obj['agentId'];
        if (typeof obj['createdAt'] === 'number' || typeof obj['createdAt'] === 'string') {
          createdAt = normalizeIsoTimestamp(obj['createdAt']);
        }
        if (typeof obj['cwd'] === 'string') cwd = normalizeRealCwd(obj['cwd']);
      } else if (k === 'name' || k === 'title') {
        title = raw;
      }
    }
  }

  const nodes: NormalizedSessionNode[] = [];
  let prevId: string | null = null;
  const blobsCols = getSqliteTableColumns(db, 'blobs');
  if (blobsCols.has('data')) {
    const rows = db.prepare('SELECT rowid, data FROM blobs ORDER BY rowid ASC').all() as Array<{
      rowid?: unknown;
      data?: unknown;
    }>;
    for (let i = 0; i < rows.length; i += 1) {
      const str = decodeSqliteValueToString(rows[i]!.data);
      if (!str) continue;
      const parsed = safeJsonParse(str);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const rawRole = typeof rec['role'] === 'string' ? rec['role'] : '';
      if (rawRole !== 'user' && rawRole !== 'assistant' && rawRole !== 'system') continue;
      const content = rec['content'];
      let text = '';
      if (typeof content === 'string') {
        text = content.trim();
      } else if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const c of content) {
          if (typeof c === 'object' && c !== null && typeof (c as Record<string, unknown>)['text'] === 'string') {
            parts.push((c as Record<string, unknown>)['text'] as string);
          }
        }
        text = parts.join('\n').trim();
      }
      if (text.length === 0) continue;
      const nodeId = `blob_${i}`;
      nodes.push({
        nodeId,
        parentNodeId: prevId,
        role: rawRole,
        text,
        toolName: null,
        toolCategory: null,
        timestamp: normalizeIsoTimestamp(rec['timestamp']),
        isBranchHead: false,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: null,
      });
      prevId = nodeId;
    }
  }

  if (nodes.length > 0) {
    nodes[nodes.length - 1] = { ...nodes[nodes.length - 1]!, isBranchHead: true };
  }

  if (title === null && nodes.length === 0) {
    return [];
  }

  return [
    {
      nativeSessionId: sessionId,
      title,
      cwd,
      model: null,
      headerTimestamp: createdAt,
      mtimeMs,
      nodes,
    },
  ];
}

const CURSOR_FOREIGN_ENVELOPE_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'summary',
  'file-history-snapshot',
  'queue-operation',
  'progress',
  'session',
  'session_meta',
  'turn_context',
  'response_item',
  'event_msg',
  'message',
  'model_change',
  'compaction',
  'branch_summary',
  'thread.started',
  'item.completed',
]);

function parseCursorAgentTranscriptLines(
  lines: readonly string[],
  filePath: string,
): {
  readonly nodes: NormalizedSessionNode[];
  readonly cwd: string | null;
  readonly ts: string | null;
  readonly sawForeignEnvelope: boolean;
} {
  const nodes: NormalizedSessionNode[] = [];
  let prevId: string | null = null;
  let cwd: string | null = null;
  let headerTs: string | null = null;
  let sawForeignEnvelope = false;
  let seq = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const obj = safeJsonParse(trimmed);
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue;
    const rec = obj as Record<string, unknown>;
    const rawType = typeof rec['type'] === 'string' ? rec['type'] : '';
    if (rawType.length > 0 && CURSOR_FOREIGN_ENVELOPE_TYPES.has(rawType)) {
      sawForeignEnvelope = true;
      continue;
    }
    if (cwd === null) cwd = normalizeRealCwd(rec['cwd']);
    const ts = normalizeIsoTimestamp(rec['timestamp']);
    if (headerTs === null && ts !== null) headerTs = ts;
    const rawRole = typeof rec['role'] === 'string' ? rec['role'] : '';
    if (rawRole !== 'user' && rawRole !== 'assistant' && rawRole !== 'system') {
      continue;
    }
    const role: 'user' | 'assistant' | 'system' = rawRole;
    const msg =
      typeof rec['message'] === 'object' && rec['message'] !== null
        ? (rec['message'] as Record<string, unknown>)
        : rec;
    let text = '';
    if (typeof msg['text'] === 'string') text = msg['text'].trim();
    else if (typeof msg['content'] === 'string') text = msg['content'].trim();
    else if (Array.isArray(msg['content'])) {
      const parts: string[] = [];
      for (const c of msg['content']) {
        if (typeof c === 'object' && c !== null && typeof (c as Record<string, unknown>)['text'] === 'string') {
          parts.push((c as Record<string, unknown>)['text'] as string);
        }
      }
      text = parts.join('\n').trim();
    }
    if (text.length === 0) continue;
    const nodeId = `cur_${path.basename(filePath, '.jsonl')}_${seq++}`;
    nodes.push({
      nodeId,
      parentNodeId: prevId,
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
    prevId = nodeId;
  }

  if (nodes.length > 0) {
    nodes[nodes.length - 1] = { ...nodes[nodes.length - 1]!, isBranchHead: true };
  }
  return { nodes, cwd, ts: headerTs, sawForeignEnvelope };
}

export class CursorSessionParser implements NativeSessionParser {
  readonly source = 'cursor' as const;

  private collectCandidatePaths(ctx: ParserDiscoveryContext): {
    readonly vscdbFiles: Array<{ readonly filePath: string; readonly rootDir: string; readonly explicit: boolean }>;
    readonly transcriptFiles: Array<{ readonly filePath: string; readonly rootDir: string; readonly explicit: boolean }>;
    readonly storeDbFiles: Array<{ readonly filePath: string; readonly rootDir: string; readonly explicit: boolean }>;
    readonly accessibleRoots: string[];
    readonly inaccessibleRoots: string[];
    readonly diagnostics: NativeSessionScanDiagnostic[];
  } {
    const vscdbFiles: Array<{ readonly filePath: string; readonly rootDir: string; readonly explicit: boolean }> = [];
    const transcriptFiles: Array<{ readonly filePath: string; readonly rootDir: string; readonly explicit: boolean }> = [];
    const storeDbFiles: Array<{ readonly filePath: string; readonly rootDir: string; readonly explicit: boolean }> = [];
    const accessibleRoots: string[] = [];
    const inaccessibleRoots: string[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const seen = new Set<string>();

    const addVscdb = (filePath: string, rootDir: string, explicit: boolean): void => {
      if (!explicit && isWslUncPath(filePath)) return;
      const key = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
      if (seen.has(key)) return;
      if (fs.existsSync(filePath)) {
        seen.add(key);
        vscdbFiles.push({ filePath, rootDir, explicit });
        accessibleRoots.push(rootDir);
      }
    };

    if (ctx.includeDefaultWindowsRoots) {
      const appDataCandidates = [
        ctx.env['APPDATA']?.trim(),
        path.join(ctx.userHomeDir, 'AppData', 'Roaming'),
      ].filter((x): x is string => Boolean(x && x.length > 0));
      const xdgConfig =
        typeof ctx.env['XDG_CONFIG_HOME'] === 'string' && ctx.env['XDG_CONFIG_HOME'].trim().length > 0
          ? ctx.env['XDG_CONFIG_HOME'].trim()
          : path.join(ctx.userHomeDir, '.config');

      const cursorUserRoots = [
        ...appDataCandidates.map((a) => path.join(a, 'Cursor', 'User')),
        path.join(xdgConfig, 'Cursor', 'User'),
        path.join(ctx.userHomeDir, 'Library', 'Application Support', 'Cursor', 'User'),
      ];

      for (const userRoot of cursorUserRoots) {
        if (isWslUncPath(userRoot) || !fs.existsSync(userRoot)) continue;
        addVscdb(path.join(userRoot, 'globalStorage', 'state.vscdb'), userRoot, false);
        const wsStorageRoot = path.join(userRoot, 'workspaceStorage');
        if (fs.existsSync(wsStorageRoot)) {
          const found = walkRegularFilesSafe(wsStorageRoot, {
            maxDepth: 3,
            filterFile: (_p, name) => name === 'state.vscdb',
          });
          for (const f of found) {
            addVscdb(f.filePath, wsStorageRoot, false);
          }
        }
      }

      const dotCursor = path.join(ctx.userHomeDir, '.cursor');
      if (!isWslUncPath(dotCursor) && fs.existsSync(dotCursor)) {
        accessibleRoots.push(dotCursor);
        const projectsDir = path.join(dotCursor, 'projects');
        if (fs.existsSync(projectsDir)) {
          for (const f of walkRegularFilesSafe(projectsDir, {
            maxDepth: 5,
            filterFile: (p, name) => name.endsWith('.jsonl') && p.includes('agent-transcripts'),
          })) {
            transcriptFiles.push({ filePath: f.filePath, rootDir: projectsDir, explicit: false });
          }
        }
        const chatsDir = path.join(dotCursor, 'chats');
        if (fs.existsSync(chatsDir)) {
          for (const f of walkRegularFilesSafe(chatsDir, {
            maxDepth: 4,
            filterFile: (_p, name) => name === 'store.db',
          })) {
            storeDbFiles.push({ filePath: f.filePath, rootDir: chatsDir, explicit: false });
          }
        }
      }
    }

    for (const extra of ctx.extraRoots) {
      const accessDiag = checkExplicitExtraRootAccessible(this.source, extra);
      if (accessDiag !== null) {
        inaccessibleRoots.push(extra);
        diagnostics.push(accessDiag);
        continue;
      }
      accessibleRoots.push(extra);
      if (extra.endsWith('.vscdb')) {
        addVscdb(extra, path.dirname(extra), true);
        continue;
      }
      if (extra.endsWith('.db') || extra.endsWith('.sqlite')) {
        if (path.basename(extra) === 'store.db') {
          storeDbFiles.push({ filePath: extra, rootDir: path.dirname(extra), explicit: true });
        }
        continue;
      }
      for (const f of walkRegularFilesSafe(extra, {
        maxDepth: 6,
        filterFile: (_p, name) => name === 'state.vscdb' || name === 'store.db' || name.endsWith('.jsonl'),
        onError: (targetPath, code, err) => {
          diagnostics.push({
            source: this.source,
            level: 'warning',
            path: targetPath,
            code,
            message: err instanceof Error ? err.message : String(err),
          });
        },
      })) {
        if (f.filePath.endsWith('state.vscdb')) {
          addVscdb(f.filePath, extra, true);
        } else if (f.filePath.endsWith('store.db')) {
          storeDbFiles.push({ filePath: f.filePath, rootDir: extra, explicit: true });
        } else if (f.filePath.endsWith('.jsonl')) {
          transcriptFiles.push({ filePath: f.filePath, rootDir: extra, explicit: true });
        }
      }
    }

    return { vscdbFiles, transcriptFiles, storeDbFiles, accessibleRoots, inaccessibleRoots, diagnostics };
  }

  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult {
    const collected = this.collectCandidatePaths(ctx);
    const items: DiscoveredSessionSource[] = [];
    const diagnostics = [...collected.diagnostics];

    for (const vscdb of collected.vscdbFiles) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(vscdb.filePath);
      } catch {
        continue;
      }
      const res = withSqliteReadOnly('cursor', vscdb.filePath, (db) =>
        extractCursorSessionsFromVscdb(db, vscdb.filePath, st),
      );
      if (!res.ok) {
        diagnostics.push(res.diagnostic);
        continue;
      }
      for (const s of res.value) {
        items.push({
          filePath: vscdb.filePath,
          mtimeMs: s.mtimeMs,
          sizeBytes: st.size,
          nativeSessionIdHint: s.nativeSessionId,
          metaHint: {
            ...(s.title !== null ? { title: s.title } : {}),
            ...(s.cwd !== null ? { cwd: s.cwd } : {}),
            ...(s.model !== null ? { model: s.model } : {}),
            ...(s.headerTimestamp !== null ? { headerTimestamp: s.headerTimestamp } : {}),
          },
          rootDir: vscdb.rootDir,
        });
      }
    }

    for (const storeDb of collected.storeDbFiles) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(storeDb.filePath);
      } catch {
        continue;
      }
      const res = withSqliteReadOnly('cursor', storeDb.filePath, (db) =>
        extractCursorSessionsFromStoreDb(db, storeDb.filePath, st),
      );
      if (!res.ok) {
        diagnostics.push(res.diagnostic);
        continue;
      }
      for (const s of res.value) {
        items.push({
          filePath: storeDb.filePath,
          mtimeMs: s.mtimeMs,
          sizeBytes: st.size,
          nativeSessionIdHint: s.nativeSessionId,
          metaHint: {
            ...(s.title !== null ? { title: s.title } : {}),
            ...(s.cwd !== null ? { cwd: s.cwd } : {}),
            ...(s.headerTimestamp !== null ? { headerTimestamp: s.headerTimestamp } : {}),
          },
          rootDir: storeDb.rootDir,
        });
      }
    }

    for (const tr of collected.transcriptFiles) {
      try {
        const st = fs.lstatSync(tr.filePath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        items.push({
          filePath: tr.filePath,
          mtimeMs: Math.trunc(st.mtimeMs),
          sizeBytes: st.size,
          nativeSessionIdHint: path.basename(tr.filePath, '.jsonl'),
          rootDir: tr.rootDir,
        });
      } catch {
        // Ignore vanished file.
      }
    }

    return {
      items,
      diagnostics,
      accessibleRoots: [...new Set(collected.accessibleRoots)],
      inaccessibleRoots: [...new Set(collected.inaccessibleRoots)],
    };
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

    if (item.filePath.endsWith('.jsonl')) {
      try {
        const slice = readHeadAndTailSlice(item.filePath);
        const lines =
          slice.head === slice.tail
            ? slice.head.split(/\r?\n/)
            : [...slice.head.split(/\r?\n/), ...slice.tail.split(/\r?\n/)];
        const parsed = parseCursorAgentTranscriptLines(lines, item.filePath);
        if (parsed.sawForeignEnvelope || parsed.nodes.length === 0) {
          return { metadata: null, warnings, diagnostics };
        }
        const nativeSessionId = normalizeSafeNativeSessionId(item.nativeSessionIdHint, item.filePath);
        const title = deriveSessionTitle(item.metaHint?.title, parsed.nodes, nativeSessionId);
        return {
          metadata: {
            source: 'cursor',
            nativeSessionId,
            title,
            cwd: parsed.cwd,
            projectName: deriveProjectNameFromCwd(parsed.cwd),
            branch: null,
            model: null,
            turnCount: parsed.nodes.filter((n) => n.role === 'user').length,
            endReason: inferEndReason(parsed.nodes),
            supportsNativeResume: false,
            resumeDisabledReason: CURSOR_RESUME_DISABLED_REASON,
            storageKind: 'vscdb_ro',
            resumeCommandHint: null,
            hasEncryptedReasoning: false,
            compactionFilteredCount: 0,
            hasBranching: false,
            filePath: item.filePath,
            fileMtimeMs: slice.mtimeMs,
            sizeBytes: slice.sizeBytes,
            headerTimestamp: parsed.ts,
            transcriptExcerpt: buildExcerptFromNodes(parsed.nodes),
          },
          warnings,
          diagnostics,
        };
      } catch (err) {
        diagnostics.push({
          source: 'cursor',
          level: 'warning',
          path: item.filePath,
          code: getErrnoCode(err) ?? 'PARSE_FAILED',
          message: err instanceof Error ? err.message : String(err),
        });
        return { metadata: null, warnings, diagnostics };
      }
    }

    let st: fs.Stats;
    try {
      st = fs.lstatSync(item.filePath);
    } catch {
      return { metadata: null, warnings, diagnostics };
    }

    const res = withSqliteReadOnly('cursor', item.filePath, (db) => {
      const sessions = item.filePath.endsWith('store.db')
        ? extractCursorSessionsFromStoreDb(db, item.filePath, st)
        : extractCursorSessionsFromVscdb(db, item.filePath, st);
      return sessions.find((s) => s.nativeSessionId === item.nativeSessionIdHint) ?? sessions[0] ?? null;
    });

    if (!res.ok) {
      diagnostics.push(res.diagnostic);
      return { metadata: null, warnings, diagnostics };
    }
    const found = res.value;
    if (found === null) {
      return { metadata: null, warnings, diagnostics };
    }

    const nativeSessionId = normalizeSafeNativeSessionId(found.nativeSessionId, item.filePath);
    const title = deriveSessionTitle(found.title ?? item.metaHint?.title, found.nodes, nativeSessionId);

    return {
      metadata: {
        source: 'cursor',
        nativeSessionId,
        title,
        cwd: found.cwd,
        projectName: deriveProjectNameFromCwd(found.cwd),
        branch: null,
        model: found.model,
        turnCount: found.nodes.filter((n) => n.role === 'user').length,
        endReason: inferEndReason(found.nodes),
        supportsNativeResume: false,
        resumeDisabledReason: CURSOR_RESUME_DISABLED_REASON,
        storageKind: 'vscdb_ro',
        resumeCommandHint: null,
        hasEncryptedReasoning: false,
        compactionFilteredCount: 0,
        hasBranching: false,
        filePath: item.filePath,
        fileMtimeMs: found.mtimeMs,
        sizeBytes: st.size,
        headerTimestamp: found.headerTimestamp,
        transcriptExcerpt: buildExcerptFromNodes(found.nodes),
      },
      warnings,
      diagnostics,
    };
  }

  async parseTranscript(
    filePath: string,
    options?: { readonly nativeSessionId?: string; readonly signal?: AbortSignal },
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

    if (filePath.endsWith('.jsonl')) {
      const lines: string[] = [];
      const warnings: string[] = [];
      const streamRes = await streamLinesBounded({
        filePath,
        isZstd: false,
        signal: options?.signal,
        onLine: (line) => {
          if (line.trim().length > 0) lines.push(line);
        },
      });
      if (streamRes.truncatedByLimit) {
        warnings.push('Cursor transcript exceeded 64 MiB limit and was truncated.');
      }
      const parsed = parseCursorAgentTranscriptLines(lines, filePath);
      const nativeSessionId = normalizeSafeNativeSessionId(
        options?.nativeSessionId ?? path.basename(filePath, '.jsonl'),
        filePath,
      );
      const title = deriveSessionTitle(undefined, parsed.nodes, nativeSessionId);
      const leafId = parsed.nodes.length > 0 ? parsed.nodes[parsed.nodes.length - 1]!.nodeId : 'root';
      const branches: NativeSessionBranch[] = [
        { branchId: 'main', label: 'main', leafNodeId: leafId, nodeCount: parsed.nodes.length, isDefault: true },
      ];
      return {
        metadata: {
          source: 'cursor',
          nativeSessionId,
          title,
          cwd: parsed.cwd,
          projectName: deriveProjectNameFromCwd(parsed.cwd),
          branch: null,
          model: null,
          turnCount: parsed.nodes.filter((n) => n.role === 'user').length,
          endReason: inferEndReason(parsed.nodes),
          supportsNativeResume: false,
          resumeDisabledReason: CURSOR_RESUME_DISABLED_REASON,
          storageKind: 'vscdb_ro',
          resumeCommandHint: null,
          hasEncryptedReasoning: false,
          compactionFilteredCount: 0,
          hasBranching: false,
          filePath,
          fileMtimeMs: Math.trunc(st.mtimeMs),
          sizeBytes: st.size,
          headerTimestamp: parsed.ts,
        },
        branches,
        activeBranchId: 'main',
        nodesByBranch: new Map([['main', parsed.nodes]]),
        redactedZdrCount: 0,
        compactionFilteredCount: 0,
        warnings,
        transcriptExcerpt: buildExcerptFromNodes(parsed.nodes),
      };
    }

    const res = withSqliteReadOnly('cursor', filePath, (db) => {
      const sessions = filePath.endsWith('store.db')
        ? extractCursorSessionsFromStoreDb(db, filePath, st)
        : extractCursorSessionsFromVscdb(db, filePath, st);
      return options?.nativeSessionId
        ? sessions.find(
            (s) =>
              s.nativeSessionId === options.nativeSessionId ||
              normalizeSafeNativeSessionId(s.nativeSessionId, filePath) === options.nativeSessionId,
          ) ?? null
        : sessions[0] ?? null;
    });
    if (!res.ok || res.value === null) {
      return null;
    }

    const found = res.value;
    const nativeSessionId = normalizeSafeNativeSessionId(found.nativeSessionId, filePath);
    const title = deriveSessionTitle(found.title, found.nodes, nativeSessionId);
    const leafId = found.nodes.length > 0 ? found.nodes[found.nodes.length - 1]!.nodeId : 'root';
    const branches: NativeSessionBranch[] = [
      { branchId: 'main', label: 'main', leafNodeId: leafId, nodeCount: found.nodes.length, isDefault: true },
    ];

    return {
      metadata: {
        source: 'cursor',
        nativeSessionId,
        title,
        cwd: found.cwd,
        projectName: deriveProjectNameFromCwd(found.cwd),
        branch: null,
        model: found.model,
        turnCount: found.nodes.filter((n) => n.role === 'user').length,
        endReason: inferEndReason(found.nodes),
        supportsNativeResume: false,
        resumeDisabledReason: CURSOR_RESUME_DISABLED_REASON,
        storageKind: 'vscdb_ro',
        resumeCommandHint: null,
        hasEncryptedReasoning: false,
        compactionFilteredCount: 0,
        hasBranching: false,
        filePath,
        fileMtimeMs: found.mtimeMs,
        sizeBytes: st.size,
        headerTimestamp: found.headerTimestamp,
      },
      branches,
      activeBranchId: 'main',
      nodesByBranch: new Map([['main', found.nodes]]),
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
      transcriptExcerpt: buildExcerptFromNodes(found.nodes),
    };
  }
}
