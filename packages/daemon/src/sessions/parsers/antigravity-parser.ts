import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type NativeSessionBranch,
  type NativeSessionScanDiagnostic,
  type NormalizedSessionNode,
} from '@agent-delegate/shared';
import {
  ANTIGRAVITY_NO_BIN_REASON,
  buildExcerptFromNodes,
  checkRootAccessible,
  deriveProjectNameFromCwd,
  deriveSessionTitle,
  getSqliteTableColumns,
  inferEndReason,
  isWslUncPath,
  normalizeIsoTimestamp,
  normalizeRealCwd,
  normalizeSafeNativeSessionId,
  safeJsonParse,
  sliceUtf8ByByteLimit,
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

export function resolveAgyBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const override = env['AGENT_DELEGATE_AGY_BIN']?.trim();
  const pathDirs = (env['PATH'] ?? env['Path'] ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((d) => d.trim())
    .filter((d) => d.length > 0);

  const isExecutableFile = (candidate: string): boolean => {
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) return false;
      if (platform !== 'win32') {
        fs.accessSync(candidate, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };

  if (override && override.length > 0 && !override.includes('\0')) {
    if (override.includes('/') || override.includes('\\') || path.isAbsolute(override)) {
      return isExecutableFile(override) ? override : null;
    }
    const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const cand = override.endsWith(ext) ? path.join(dir, override) : path.join(dir, `${override}${ext}`);
        if (isExecutableFile(cand)) return cand;
      }
    }
    return null;
  }

  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
  for (const dir of pathDirs) {
    for (const name of names) {
      const cand = path.join(dir, name);
      if (isExecutableFile(cand)) {
        return cand;
      }
    }
  }
  return null;
}

interface ExtractedAntigravitySession {
  readonly nativeSessionId: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly model: string | null;
  readonly headerTimestamp: string | null;
  readonly mtimeMs: number;
  readonly nodes: NormalizedSessionNode[];
}

function readAntigravitySqliteSessions(
  db: DatabaseSync,
  dbPath: string,
  dbStat: fs.Stats,
): ExtractedAntigravitySession[] {
  const tablesRes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name?: unknown }>;
  const tableNames = tablesRes
    .map((r) => (typeof r.name === 'string' ? r.name : ''))
    .filter((n) => n.length > 0);

  const results: ExtractedAntigravitySession[] = [];
  const defaultMtime = Math.trunc(dbStat.mtimeMs);
  const baseSessionId = path.basename(dbPath, path.extname(dbPath));

  // 1. Check summary/conversation metadata tables
  for (const tName of ['conversation_summaries', 'conversations', 'sessions', 'metadata']) {
    if (!tableNames.includes(tName)) continue;
    const cols = getSqliteTableColumns(db, tName);
    const idCol = cols.has('conversation_id')
      ? 'conversation_id'
      : cols.has('session_id')
        ? 'session_id'
        : cols.has('id')
          ? 'id'
          : null;
    if (idCol === null) continue;
    const titleCol = cols.has('title') ? 'title' : cols.has('summary') ? 'summary' : 'NULL';
    const cwdCol = cols.has('cwd')
      ? 'cwd'
      : cols.has('workspace_path')
        ? 'workspace_path'
        : cols.has('workspace')
          ? 'workspace'
          : 'NULL';
    const modelCol = cols.has('model') ? 'model' : 'NULL';
    const createdCol = cols.has('created_at') ? 'created_at' : 'NULL';
    const updatedCol = cols.has('updated_at') ? 'updated_at' : createdCol;

    const rows = db
      .prepare(
        `SELECT ${idCol} AS id, ${titleCol} AS title, ${cwdCol} AS cwd,
                ${modelCol} AS model, ${createdCol} AS created_at, ${updatedCol} AS updated_at
         FROM ${tName}`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const row of rows) {
      const id = typeof row['id'] === 'string' && row['id'].trim().length > 0 ? row['id'].trim() : '';
      if (id.length === 0) continue;
      const createdAt = normalizeIsoTimestamp(row['created_at']);
      const updatedAt = normalizeIsoTimestamp(row['updated_at']);
      const mtimeMs = updatedAt ? Date.parse(updatedAt) : createdAt ? Date.parse(createdAt) : defaultMtime;
      results.push({
        nativeSessionId: id,
        title: typeof row['title'] === 'string' && row['title'].trim().length > 0 ? row['title'].trim() : null,
        cwd: normalizeRealCwd(row['cwd']),
        model: typeof row['model'] === 'string' && row['model'].trim().length > 0 ? row['model'].trim() : null,
        headerTimestamp: createdAt,
        mtimeMs: Number.isFinite(mtimeMs) && mtimeMs >= 0 ? mtimeMs : defaultMtime,
        nodes: [],
      });
    }
  }

  // 2. Check message/turn/event tables for conversation/*.db
  const nodes: NormalizedSessionNode[] = [];
  let prevId: string | null = null;
  for (const msgTable of ['messages', 'turns', 'events', 'items']) {
    if (!tableNames.includes(msgTable)) continue;
    const cols = getSqliteTableColumns(db, msgTable);
    const textCol = cols.has('content')
      ? 'content'
      : cols.has('text')
        ? 'text'
        : cols.has('body')
          ? 'body'
          : cols.has('data')
            ? 'data'
            : null;
    if (textCol === null) continue;
    const roleCol = cols.has('role') ? 'role' : cols.has('sender') ? 'sender' : 'NULL';
    const tsCol = cols.has('created_at')
      ? 'created_at'
      : cols.has('timestamp')
        ? 'timestamp'
        : 'NULL';
    const idCol = cols.has('id') ? 'id' : 'rowid';

    const rows = db
      .prepare(`SELECT ${idCol} AS id, ${roleCol} AS role, ${textCol} AS body, ${tsCol} AS ts FROM ${msgTable}`)
      .all() as Array<Record<string, unknown>>;

    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      let text = '';
      if (typeof r['body'] === 'string') {
        const maybeJson = r['body'].trim().startsWith('{') ? safeJsonParse(r['body']) : null;
        if (typeof maybeJson === 'object' && maybeJson !== null && !Array.isArray(maybeJson)) {
          const obj = maybeJson as Record<string, unknown>;
          text =
            typeof obj['text'] === 'string'
              ? obj['text']
              : typeof obj['content'] === 'string'
                ? obj['content']
                : r['body'];
        } else {
          text = r['body'];
        }
      }
      text = text.trim();
      if (text.length === 0) continue;
      const rawRole = typeof r['role'] === 'string' ? r['role'].toLowerCase() : 'assistant';
      const role: 'user' | 'assistant' | 'system' =
        rawRole === 'user' || rawRole === 'human'
          ? 'user'
          : rawRole === 'system'
            ? 'system'
            : 'assistant';
      const nodeId = `agy_${String(r['id'] ?? i)}`;
      nodes.push({
        nodeId,
        parentNodeId: prevId,
        role,
        text,
        toolName: null,
        toolCategory: null,
        timestamp: normalizeIsoTimestamp(r['ts']),
        isBranchHead: false,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: null,
      });
      prevId = nodeId;
    }
    if (nodes.length > 0) break;
  }

  if (nodes.length > 0) {
    nodes[nodes.length - 1] = { ...nodes[nodes.length - 1]!, isBranchHead: true };
  }

  if (results.length > 0) {
    if (nodes.length > 0) {
      const first = results[0]!;
      results[0] = { ...first, nodes };
    }
    return results;
  }

  if (nodes.length > 0) {
    return [
      {
        nativeSessionId: baseSessionId,
        title: null,
        cwd: null,
        model: null,
        headerTimestamp: nodes[0]?.timestamp ?? null,
        mtimeMs: defaultMtime,
        nodes,
      },
    ];
  }

  return [];
}

function readBrainSessionDir(
  brainSessionDir: string,
): ExtractedAntigravitySession | null {
  const sessionId = path.basename(brainSessionDir);
  const artifactFiles = ['task.md', 'implementation_plan.md', 'walkthrough.md'];
  const nodes: NormalizedSessionNode[] = [];
  let prevId: string | null = null;
  let latestMtime = 0;
  let title: string | null = null;
  let cwd: string | null = null;
  let headerTimestamp: string | null = null;

  const metaJsonPath = path.join(brainSessionDir, '.metadata.json');
  if (fs.existsSync(metaJsonPath)) {
    try {
      const st = fs.lstatSync(metaJsonPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        latestMtime = Math.max(latestMtime, Math.trunc(st.mtimeMs));
        const parsed = safeJsonParse(fs.readFileSync(metaJsonPath, 'utf8'));
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec['title'] === 'string' && rec['title'].trim().length > 0) {
            title = rec['title'].trim();
          } else if (typeof rec['summary'] === 'string' && rec['summary'].trim().length > 0) {
            title = rec['summary'].trim();
          }
          cwd = normalizeRealCwd(rec['cwd'] ?? rec['workspacePath'] ?? rec['workspace']);
          headerTimestamp = normalizeIsoTimestamp(rec['createdAt'] ?? rec['updatedAt']);
        }
      }
    } catch {
      // Ignore malformed .metadata.json
    }
  }

  for (const fname of artifactFiles) {
    const fpath = path.join(brainSessionDir, fname);
    if (!fs.existsSync(fpath)) continue;
    try {
      const st = fs.lstatSync(fpath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      latestMtime = Math.max(latestMtime, Math.trunc(st.mtimeMs));
      const content = fs.readFileSync(fpath, 'utf8').trim();
      if (content.length === 0) continue;
      if (title === null) {
        const h1 = /^#\s+(.+)$/m.exec(content);
        if (h1?.[1]) title = h1[1].trim();
      }
      const nodeId = `brain_${fname.replace(/\./g, '_')}`;
      nodes.push({
        nodeId,
        parentNodeId: prevId,
        role: fname === 'task.md' ? 'user' : 'assistant',
        text: `[${fname}]\n${sliceUtf8ByByteLimit(content, 8192)}`,
        toolName: null,
        toolCategory: null,
        timestamp: new Date(st.mtimeMs).toISOString(),
        isBranchHead: false,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: null,
      });
      prevId = nodeId;
    } catch {
      // Ignore unreadable artifact
    }
  }

  if (nodes.length === 0 && title === null) {
    return null;
  }
  if (nodes.length > 0) {
    nodes[nodes.length - 1] = { ...nodes[nodes.length - 1]!, isBranchHead: true };
  }

  return {
    nativeSessionId: sessionId,
    title,
    cwd,
    model: null,
    headerTimestamp,
    mtimeMs: latestMtime,
    nodes,
  };
}

export class AntigravitySessionParser implements NativeSessionParser {
  readonly source = 'antigravity' as const;

  private resolveAntigravityRoots(
    ctx: ParserDiscoveryContext,
  ): Array<{ readonly dir: string; readonly explicit: boolean }> {
    const roots: Array<{ readonly dir: string; readonly explicit: boolean }> = [];
    if (ctx.includeDefaultWindowsRoots) {
      roots.push({
        dir: path.join(ctx.userHomeDir, '.gemini', 'antigravity'),
        explicit: false,
      });
    }
    for (const extra of ctx.extraRoots) {
      roots.push({ dir: extra, explicit: true });
    }
    return roots;
  }

  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult {
    const roots = this.resolveAntigravityRoots(ctx);
    const items: DiscoveredSessionSource[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const accessibleRoots: string[] = [];
    const inaccessibleRoots: string[] = [];
    const seenKeys = new Set<string>();

    for (const root of roots) {
      if (!root.explicit && isWslUncPath(root.dir)) {
        continue;
      }
      if (root.explicit && /\.(?:vscdb)$/i.test(root.dir) && fs.existsSync(root.dir)) {
        continue;
      }
      const access = checkRootAccessible(this.source, root.dir, { explicit: root.explicit });
      if (!access.accessible) {
        inaccessibleRoots.push(root.dir);
        if (access.diagnostic) diagnostics.push(access.diagnostic);
        continue;
      }
      accessibleRoots.push(root.dir);

      const onWalkError = (targetPath: string, code: string, err: unknown): void => {
        diagnostics.push({
          source: this.source,
          level: 'warning',
          path: targetPath,
          code,
          message: err instanceof Error ? err.message : String(err),
        });
      };

      const dbFiles: string[] = [];
      const summaryDb = path.join(root.dir, 'conversation_summaries.db');
      if (fs.existsSync(summaryDb)) {
        dbFiles.push(summaryDb);
      }
      const convDir = path.join(root.dir, 'conversations');
      if (fs.existsSync(convDir)) {
        for (const f of walkRegularFilesSafe(convDir, {
          maxDepth: 2,
          filterFile: (_p, name) => name.endsWith('.db') || name.endsWith('.sqlite'),
          onError: onWalkError,
        })) {
          dbFiles.push(f.filePath);
        }
      }
      if (root.explicit) {
        for (const f of walkRegularFilesSafe(root.dir, {
          maxDepth: 2,
          filterFile: (p, name) =>
            (name.endsWith('.db') || name.endsWith('.sqlite')) && !dbFiles.includes(p),
          onError: onWalkError,
        })) {
          dbFiles.push(f.filePath);
        }
      }

      for (const dbPath of dbFiles) {
        let st: fs.Stats;
        try {
          st = fs.lstatSync(dbPath);
        } catch {
          continue;
        }
        const res = withSqliteReadOnly('antigravity', dbPath, (db) =>
          readAntigravitySqliteSessions(db, dbPath, st),
        );
        if (!res.ok) {
          diagnostics.push(res.diagnostic);
          continue;
        }
        for (const s of res.value) {
          if (seenKeys.has(s.nativeSessionId)) continue;
          seenKeys.add(s.nativeSessionId);
          items.push({
            filePath: dbPath,
            mtimeMs: s.mtimeMs,
            sizeBytes: st.size,
            nativeSessionIdHint: s.nativeSessionId,
            metaHint: {
              ...(s.title !== null ? { title: s.title } : {}),
              ...(s.cwd !== null ? { cwd: s.cwd } : {}),
              ...(s.model !== null ? { model: s.model } : {}),
              ...(s.headerTimestamp !== null ? { headerTimestamp: s.headerTimestamp } : {}),
            },
            rootDir: root.dir,
          });
        }
      }

      const brainDir = path.join(root.dir, 'brain');
      if (fs.existsSync(brainDir)) {
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(brainDir, { withFileTypes: true });
        } catch {
          entries = [];
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const sessionDir = path.join(brainDir, entry.name);
          const extracted = readBrainSessionDir(sessionDir);
          if (extracted === null) continue;
          if (seenKeys.has(extracted.nativeSessionId)) continue;
          seenKeys.add(extracted.nativeSessionId);
          const markerPath = fs.existsSync(path.join(sessionDir, '.metadata.json'))
            ? path.join(sessionDir, '.metadata.json')
            : fs.existsSync(path.join(sessionDir, 'task.md'))
              ? path.join(sessionDir, 'task.md')
              : fs.existsSync(path.join(sessionDir, 'implementation_plan.md'))
                ? path.join(sessionDir, 'implementation_plan.md')
                : path.join(sessionDir, 'walkthrough.md');
          let sizeBytes = 0;
          try {
            sizeBytes = fs.lstatSync(markerPath).size;
          } catch {
            sizeBytes = 0;
          }
          items.push({
            filePath: markerPath,
            mtimeMs: extracted.mtimeMs,
            sizeBytes,
            nativeSessionIdHint: extracted.nativeSessionId,
            metaHint: {
              ...(extracted.title !== null ? { title: extracted.title } : {}),
              ...(extracted.cwd !== null ? { cwd: extracted.cwd } : {}),
              ...(extracted.headerTimestamp !== null
                ? { headerTimestamp: extracted.headerTimestamp }
                : {}),
            },
            rootDir: root.dir,
          });
        }
      }
    }

    return { items, diagnostics, accessibleRoots, inaccessibleRoots };
  }

  async parseMetadata(
    item: DiscoveredSessionSource,
    ctx: ParserDiscoveryContext,
  ): Promise<{
    readonly metadata: ParsedSessionMetadata | null;
    readonly warnings: string[];
    readonly diagnostics: NativeSessionScanDiagnostic[];
  }> {
    const agyBin = resolveAgyBinary(ctx.env, ctx.platform);
    const supportsNativeResume = agyBin !== null;
    const warnings: string[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];

    const transcript = await this.parseTranscript(item.filePath, {
      nativeSessionId: item.nativeSessionIdHint,
      ctx,
    });
    if (transcript === null) {
      return { metadata: null, warnings, diagnostics };
    }

    return {
      metadata: {
        ...transcript.metadata,
        supportsNativeResume,
        resumeDisabledReason: supportsNativeResume ? null : ANTIGRAVITY_NO_BIN_REASON,
        resumeCommandHint: supportsNativeResume
          ? `agy --conversation ${transcript.metadata.nativeSessionId}`
          : null,
        transcriptExcerpt: transcript.transcriptExcerpt,
      },
      warnings: transcript.warnings,
      diagnostics,
    };
  }

  async parseTranscript(
    filePath: string,
    options?: { readonly nativeSessionId?: string; readonly ctx?: ParserDiscoveryContext },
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

    const agyBin = options?.ctx
      ? resolveAgyBinary(options.ctx.env, options.ctx.platform)
      : resolveAgyBinary();
    const supportsNativeResume = agyBin !== null;

    let extracted: ExtractedAntigravitySession | null = null;
    if (filePath.endsWith('.db') || filePath.endsWith('.sqlite')) {
      const res = withSqliteReadOnly('antigravity', filePath, (db) => {
        const list = readAntigravitySqliteSessions(db, filePath, st);
        return options?.nativeSessionId
          ? list.find((s) => s.nativeSessionId === options.nativeSessionId) ?? list[0] ?? null
          : list[0] ?? null;
      });
      if (!res.ok || res.value === null) {
        return null;
      }
      extracted = res.value;
    } else {
      extracted = readBrainSessionDir(path.dirname(filePath));
      if (extracted === null) {
        return null;
      }
    }

    const nativeSessionId = normalizeSafeNativeSessionId(extracted.nativeSessionId, filePath);
    const title = deriveSessionTitle(extracted.title, extracted.nodes, nativeSessionId);
    const leafId =
      extracted.nodes.length > 0 ? extracted.nodes[extracted.nodes.length - 1]!.nodeId : 'root';
    const branches: NativeSessionBranch[] = [
      { branchId: 'main', label: 'main', leafNodeId: leafId, nodeCount: extracted.nodes.length, isDefault: true },
    ];

    const metadata: ParsedSessionMetadata = {
      source: 'antigravity',
      nativeSessionId,
      title,
      cwd: extracted.cwd,
      projectName: deriveProjectNameFromCwd(extracted.cwd),
      branch: null,
      model: extracted.model,
      turnCount: extracted.nodes.filter((n) => n.role === 'user').length,
      endReason: inferEndReason(extracted.nodes),
      supportsNativeResume,
      resumeDisabledReason: supportsNativeResume ? null : ANTIGRAVITY_NO_BIN_REASON,
      storageKind: 'antigravity_ro',
      resumeCommandHint: supportsNativeResume ? `agy --conversation ${nativeSessionId}` : null,
      hasEncryptedReasoning: false,
      compactionFilteredCount: 0,
      hasBranching: false,
      filePath,
      fileMtimeMs: extracted.mtimeMs,
      sizeBytes: st.size,
      headerTimestamp: extracted.headerTimestamp,
    };

    return {
      metadata,
      branches,
      activeBranchId: 'main',
      nodesByBranch: new Map([['main', extracted.nodes]]),
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
      transcriptExcerpt: buildExcerptFromNodes(extracted.nodes),
    };
  }
}
