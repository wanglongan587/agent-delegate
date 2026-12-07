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
} from './parser-utils.js';
import type {
  DiscoveredSessionSource,
  NativeSessionParser,
  ParsedSessionMetadata,
  ParsedSessionTranscript,
  ParserDiscoveryContext,
  ParserDiscoveryResult,
} from './types.js';

const IGNORED_METADATA_TYPES = new Set([
  'summary',
  'file-history-snapshot',
  'queue-operation',
  'progress',
  'system',
]);

/**
 * Deterministic Windows/POSIX Claude Code project directory slugging:
 * replaces every character outside `[A-Za-z0-9-]` with `-`.
 * Matches `claude.exe` (e.g. `C:\Users\name\app` -> `C--Users-name-app`).
 */
export function encodeClaudeProjectDir(targetCwd: string): string {
  return targetCwd.replace(/[^A-Za-z0-9-]/g, '-');
}

interface ClaudeRawEntry {
  readonly uuid: string;
  readonly parentUuid: string | null;
  readonly role: 'user' | 'assistant' | 'system';
  readonly messageId: string | null;
  readonly timestamp: string | null;
  readonly cwd: string | null;
  readonly branch: string | null;
  readonly model: string | null;
  readonly sessionId: string | null;
  readonly content: unknown;
  readonly isMeta: boolean;
  readonly stopReason: string | null;
  readonly orderIndex: number;
}

function extractTextAndToolsFromClaudeContent(
  content: unknown,
): {
  readonly textParts: string[];
  readonly toolUses: Array<{ readonly id: string; readonly name: string; readonly input: unknown }>;
  readonly toolResults: Array<{ readonly toolUseId: string; readonly text: string; readonly isError: boolean }>;
} {
  const textParts: string[] = [];
  const toolUses: Array<{ readonly id: string; readonly name: string; readonly input: unknown }> = [];
  const toolResults: Array<{ readonly toolUseId: string; readonly text: string; readonly isError: boolean }> = [];

  if (typeof content === 'string') {
    if (content.trim().length > 0) {
      textParts.push(content);
    }
    return { textParts, toolUses, toolResults };
  }

  if (!Array.isArray(content)) {
    return { textParts, toolUses, toolResults };
  }

  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) {
        textParts.push(item);
      }
      continue;
    }
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const block = item as Record<string, unknown>;
    const blockType = typeof block['type'] === 'string' ? block['type'] : '';
    if (blockType === 'text' && typeof block['text'] === 'string') {
      if (block['text'].trim().length > 0) {
        textParts.push(block['text']);
      }
    } else if (blockType === 'tool_use') {
      const id = typeof block['id'] === 'string' ? block['id'] : '';
      const name = typeof block['name'] === 'string' ? block['name'] : 'tool';
      toolUses.push({ id, name, input: block['input'] });
    } else if (blockType === 'tool_result') {
      const toolUseId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : '';
      const isError = block['is_error'] === true;
      let resText = '';
      if (typeof block['content'] === 'string') {
        resText = block['content'];
      } else if (Array.isArray(block['content'])) {
        const subTexts: string[] = [];
        for (const sub of block['content']) {
          if (typeof sub === 'object' && sub !== null && typeof (sub as Record<string, unknown>)['text'] === 'string') {
            subTexts.push((sub as Record<string, unknown>)['text'] as string);
          }
        }
        resText = subTexts.join('\n');
      }
      toolResults.push({ toolUseId, text: resText, isError });
    }
  }

  return { textParts, toolUses, toolResults };
}

const FOREIGN_SESSION_TYPES = new Set([
  'session',
  'session_meta',
  'turn_context',
  'response_item',
  'event_msg',
  'thread.started',
  'item.completed',
]);

const CLAUDE_SIGNATURE_TYPES = new Set([
  'user',
  'assistant',
  'summary',
  'file-history-snapshot',
  'queue-operation',
  'progress',
]);

function parseClaudeRawLine(
  line: string,
  orderIndex: number,
): {
  readonly entry: ClaudeRawEntry | null;
  readonly cwd: string | null;
  readonly branch: string | null;
  readonly model: string | null;
  readonly sessionId: string | null;
  readonly timestamp: string | null;
  readonly summaryTitle: string | null;
  readonly isClaudeRecord: boolean;
  readonly isForeignRecord: boolean;
} {
  const obj = safeJsonParse(line);
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return {
      entry: null,
      cwd: null,
      branch: null,
      model: null,
      sessionId: null,
      timestamp: null,
      summaryTitle: null,
      isClaudeRecord: false,
      isForeignRecord: false,
    };
  }
  const rec = obj as Record<string, unknown>;
  const rawType = typeof rec['type'] === 'string' ? rec['type'] : '';
  const isForeignRecord = FOREIGN_SESSION_TYPES.has(rawType);
  const isClaudeRecord =
    CLAUDE_SIGNATURE_TYPES.has(rawType) ||
    (rawType === 'system' &&
      (typeof rec['uuid'] === 'string' || typeof rec['sessionId'] === 'string'));
  const cwd = normalizeRealCwd(rec['cwd']);
  const branch = typeof rec['gitBranch'] === 'string' && rec['gitBranch'].trim().length > 0
    ? rec['gitBranch'].trim()
    : null;
  const sessionId = typeof rec['sessionId'] === 'string' && rec['sessionId'].trim().length > 0
    ? rec['sessionId'].trim()
    : null;
  const timestamp = normalizeIsoTimestamp(rec['timestamp']);
  const summaryTitle =
    rawType === 'summary' && typeof rec['summary'] === 'string' && rec['summary'].trim().length > 0
      ? rec['summary'].trim()
      : null;

  const message =
    typeof rec['message'] === 'object' && rec['message'] !== null && !Array.isArray(rec['message'])
      ? (rec['message'] as Record<string, unknown>)
      : null;
  const model =
    message !== null && typeof message['model'] === 'string' && message['model'].trim().length > 0
      ? message['model'].trim()
      : null;

  if (IGNORED_METADATA_TYPES.has(rawType)) {
    return { entry: null, cwd, branch, model, sessionId, timestamp, summaryTitle, isClaudeRecord, isForeignRecord };
  }
  if (rec['isSidechain'] === true) {
    return { entry: null, cwd, branch, model, sessionId, timestamp, summaryTitle, isClaudeRecord, isForeignRecord };
  }

  const msgRole = message !== null && typeof message['role'] === 'string' ? message['role'] : '';
  const effectiveRole: 'user' | 'assistant' | 'system' | null =
    rawType === 'user' || msgRole === 'user'
      ? 'user'
      : rawType === 'assistant' || msgRole === 'assistant'
        ? 'assistant'
        : null;

  if (effectiveRole === null) {
    return { entry: null, cwd, branch, model, sessionId, timestamp, summaryTitle, isClaudeRecord, isForeignRecord };
  }

  const rawUuid = typeof rec['uuid'] === 'string' && rec['uuid'].trim().length > 0
    ? rec['uuid'].trim()
    : `line_${orderIndex}`;
  const rawParent =
    typeof rec['parentUuid'] === 'string' && rec['parentUuid'].trim().length > 0
      ? rec['parentUuid'].trim()
      : typeof rec['logicalParentUuid'] === 'string' && rec['logicalParentUuid'].trim().length > 0
        ? rec['logicalParentUuid'].trim()
        : null;
  const messageId =
    message !== null && typeof message['id'] === 'string' && message['id'].trim().length > 0
      ? message['id'].trim()
      : null;
  const stopReason =
    message !== null && typeof message['stop_reason'] === 'string'
      ? message['stop_reason']
      : typeof rec['stopReason'] === 'string'
        ? rec['stopReason']
        : null;

  const entry: ClaudeRawEntry = {
    uuid: rawUuid,
    parentUuid: rawParent,
    role: effectiveRole,
    messageId,
    timestamp,
    cwd,
    branch,
    model,
    sessionId,
    content: message !== null ? message['content'] : rec['content'],
    isMeta: rec['isMeta'] === true,
    stopReason,
    orderIndex,
  };

  return { entry, cwd, branch, model, sessionId, timestamp, summaryTitle, isClaudeRecord, isForeignRecord };
}

function buildClaudeNodesAndBranches(rawEntries: readonly ClaudeRawEntry[]): {
  readonly branches: NativeSessionBranch[];
  readonly activeBranchId: string;
  readonly nodesByBranch: Map<string, NormalizedSessionNode[]>;
  readonly lastStopReason: string | null;
} {
  // Deduplicate streamed partial assistant/user frames sharing `message.id` or `uuid`.
  const dedupedByKey = new Map<string, ClaudeRawEntry>();
  const keyOrder: string[] = [];
  for (const entry of rawEntries) {
    const key =
      entry.role === 'assistant' && entry.messageId !== null
        ? `msg:${entry.messageId}`
        : `uuid:${entry.uuid}`;
    if (!dedupedByKey.has(key)) {
      keyOrder.push(key);
    }
    dedupedByKey.set(key, entry);
  }

  const deduped = keyOrder.map((k) => dedupedByKey.get(k)!).filter((e) => !e.isMeta);
  if (deduped.length === 0) {
    return {
      branches: [{ branchId: 'main', label: 'main', leafNodeId: 'root', nodeCount: 0, isDefault: true }],
      activeBranchId: 'main',
      nodesByBranch: new Map([['main', []]]),
      lastStopReason: null,
    };
  }

  const byUuid = new Map<string, ClaudeRawEntry>();
  for (const entry of deduped) {
    byUuid.set(entry.uuid, entry);
  }

  const parentUuids = new Set<string>();
  for (const entry of deduped) {
    if (entry.parentUuid !== null && byUuid.has(entry.parentUuid)) {
      parentUuids.add(entry.parentUuid);
    }
  }

  const leaves = deduped.filter((e) => !parentUuids.has(e.uuid));
  const orderedLeaves =
    leaves.length > 0
      ? [...leaves].sort((a, b) => b.orderIndex - a.orderIndex)
      : [deduped[deduped.length - 1]!];

  const expandLineageToNodes = (leaf: ClaudeRawEntry): { nodes: NormalizedSessionNode[]; lastStop: string | null } => {
    const chain: ClaudeRawEntry[] = [];
    const seen = new Set<string>();
    let cursor: ClaudeRawEntry | undefined = leaf;
    while (cursor !== undefined && !seen.has(cursor.uuid)) {
      seen.add(cursor.uuid);
      chain.push(cursor);
      cursor = cursor.parentUuid !== null ? byUuid.get(cursor.parentUuid) : undefined;
    }
    chain.reverse();

    // If tree has disconnected roots (e.g. compaction reset), fall back to full deduped order when chain is tiny vs total.
    const effectiveEntries =
      chain.length === 1 && deduped.length > 1 && orderedLeaves.length === 1 ? deduped : chain;

    // Collect tool_result statuses by tool_use_id for pairing
    const toolResultsById = new Map<string, { text: string; isError: boolean }>();
    for (const item of effectiveEntries) {
      const parsed = extractTextAndToolsFromClaudeContent(item.content);
      for (const tr of parsed.toolResults) {
        if (tr.toolUseId.length > 0) {
          toolResultsById.set(tr.toolUseId, { text: tr.text, isError: tr.isError });
        }
      }
    }

    const nodes: NormalizedSessionNode[] = [];
    let prevNodeId: string | null = null;
    let lastStop: string | null = null;

    for (const item of effectiveEntries) {
      if (item.stopReason !== null) {
        lastStop = item.stopReason;
      }
      const parsed = extractTextAndToolsFromClaudeContent(item.content);
      const text = parsed.textParts.join('\n').trim();
      const isLeafEntry = item.uuid === leaf.uuid;

      if (text.length > 0) {
        const nodeId = `${item.uuid}_msg`;
        nodes.push({
          nodeId,
          parentNodeId: prevNodeId,
          role: item.role,
          text,
          toolName: null,
          toolCategory: null,
          timestamp: item.timestamp,
          isBranchHead: isLeafEntry && parsed.toolUses.length === 0,
          redactedZdr: false,
          interrupted: false,
          rawToolCommand: null,
        });
        prevNodeId = nodeId;
      }

      for (let i = 0; i < parsed.toolUses.length; i += 1) {
        const tu = parsed.toolUses[i]!;
        const matchedResult = tu.id.length > 0 ? toolResultsById.get(tu.id) : undefined;
        const interrupted = matchedResult === undefined;
        const rawCmd = formatToolInputCommand(tu.input);
        const resultPreview =
          matchedResult && matchedResult.text.trim().length > 0
            ? `\n→ ${sliceUtf8ByByteLimit(matchedResult.text.trim(), 1024)}`
            : '';
        const inputSummary =
          rawCmd !== null ? `${tu.name}: ${rawCmd}` : tu.name;
        const nodeId = tu.id.length > 0 ? tu.id : `${item.uuid}_tu_${i}`;
        nodes.push({
          nodeId,
          parentNodeId: prevNodeId,
          role: 'tool',
          text: `${inputSummary}${resultPreview}`,
          toolName: tu.name,
          toolCategory: categorizeTool(tu.name),
          timestamp: item.timestamp,
          isBranchHead: isLeafEntry && i === parsed.toolUses.length - 1,
          redactedZdr: false,
          interrupted,
          rawToolCommand: rawCmd,
        });
        prevNodeId = nodeId;
      }
    }

    return { nodes, lastStop };
  };

  const branches: NativeSessionBranch[] = [];
  const nodesByBranch = new Map<string, NormalizedSessionNode[]>();
  let lastStopReason: string | null = null;

  for (let i = 0; i < orderedLeaves.length; i += 1) {
    const leaf = orderedLeaves[i]!;
    const branchId = i === 0 ? 'main' : leaf.uuid;
    const expanded = expandLineageToNodes(leaf);
    if (i === 0) {
      lastStopReason = expanded.lastStop;
    }
    const timeLabel = leaf.timestamp ? leaf.timestamp.slice(11, 16) : `#${i + 1}`;
    const label = i === 0 ? 'main' : `分支 ${i + 1} · ${timeLabel}`;
    branches.push({
      branchId,
      label,
      leafNodeId: leaf.uuid,
      nodeCount: expanded.nodes.length,
      isDefault: i === 0,
    });
    nodesByBranch.set(branchId, expanded.nodes);
  }

  return {
    branches,
    activeBranchId: 'main',
    nodesByBranch,
    lastStopReason,
  };
}

function hasPrimaryConversationEntry(filePath: string): boolean {
  try {
    const slice = readHeadAndTailSlice(filePath, 8192);
    for (const line of slice.head.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      const obj = safeJsonParse(line);
      if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        const t = rec['type'];
        if ((t === 'user' || t === 'assistant') && rec['isSidechain'] !== true) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export class ClaudeSessionParser implements NativeSessionParser {
  readonly source = 'claude-code' as const;

  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult {
    const candidateRoots: Array<{ readonly dir: string; readonly explicit: boolean }> = [];
    if (ctx.includeDefaultWindowsRoots) {
      const configDir =
        typeof ctx.env['CLAUDE_CONFIG_DIR'] === 'string' && ctx.env['CLAUDE_CONFIG_DIR'].trim().length > 0
          ? ctx.env['CLAUDE_CONFIG_DIR'].trim()
          : path.join(ctx.userHomeDir, '.claude');
      candidateRoots.push({ dir: path.join(configDir, 'projects'), explicit: false });
    }
    for (const extra of ctx.extraRoots) {
      const projectsSub = path.join(extra, 'projects');
      if (fs.existsSync(projectsSub)) {
        candidateRoots.push({ dir: projectsSub, explicit: true });
      } else {
        candidateRoots.push({ dir: extra, explicit: true });
      }
    }

    const items: DiscoveredSessionSource[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const accessibleRoots: string[] = [];
    const inaccessibleRoots: string[] = [];
    const seenPaths = new Set<string>();

    for (const cand of candidateRoots) {
      if (!cand.explicit && isWslUncPath(cand.dir)) {
        continue;
      }
      if (cand.explicit && /\.(?:db|sqlite|vscdb)$/i.test(cand.dir) && fs.existsSync(cand.dir)) {
        continue;
      }
      const access = checkRootAccessible(this.source, cand.dir, { explicit: cand.explicit });
      if (!access.accessible) {
        inaccessibleRoots.push(cand.dir);
        if (access.diagnostic) {
          diagnostics.push(access.diagnostic);
        }
        continue;
      }
      accessibleRoots.push(cand.dir);

      const onWalkError = (targetPath: string, code: string, err: unknown): void => {
        diagnostics.push({
          source: this.source,
          level: 'warning',
          path: targetPath,
          code,
          message: err instanceof Error ? err.message : String(err),
        });
      };

      const files = walkRegularFilesSafe(cand.dir, {
        maxDepth: 6,
        skipDirNames: new Set(['subagents', 'node_modules', '.git']),
        filterFile: (_fullPath, name) => {
          if (!name.endsWith('.jsonl')) {
            return false;
          }
          if (name.startsWith('agent-')) {
            return false;
          }
          return true;
        },
        onError: onWalkError,
      });

      // Also check any top-level agent-*.jsonl files inside project dirs ONLY if they have primary conversation roots.
      const agentFiles = walkRegularFilesSafe(cand.dir, {
        maxDepth: 3,
        skipDirNames: new Set(['subagents', 'node_modules', '.git']),
        filterFile: (_fullPath, name) => name.startsWith('agent-') && name.endsWith('.jsonl'),
        onError: onWalkError,
      });
      for (const af of agentFiles) {
        if (hasPrimaryConversationEntry(af.filePath)) {
          files.push(af);
        }
      }

      for (const f of files) {
        if (seenPaths.has(f.filePath)) continue;
        seenPaths.add(f.filePath);
        const baseName = path.basename(f.filePath, '.jsonl');
        items.push({
          filePath: f.filePath,
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
          nativeSessionIdHint: baseName,
          rootDir: cand.dir,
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
    const warnings: string[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    try {
      const slice = readHeadAndTailSlice(item.filePath);
      const rawLines =
        slice.head === slice.tail
          ? slice.head.split(/\r?\n/)
          : [...slice.head.split(/\r?\n/), ...slice.tail.split(/\r?\n/)];

      let cwd: string | null = null;
      let branch: string | null = null;
      let model: string | null = null;
      let rawSessionId: string | null = item.nativeSessionIdHint ?? path.basename(item.filePath, '.jsonl');
      let headerTimestamp: string | null = null;
      let summaryTitle: string | null = null;
      const entries: ClaudeRawEntry[] = [];

      let idx = 0;
      let sawClaudeRecord = false;
      let sawForeignRecord = false;
      for (const line of rawLines) {
        if (line.trim().length === 0) continue;
        const parsed = parseClaudeRawLine(line, idx++);
        if (parsed.isClaudeRecord) sawClaudeRecord = true;
        if (parsed.isForeignRecord) sawForeignRecord = true;
        if (parsed.cwd !== null && cwd === null) cwd = parsed.cwd;
        if (parsed.branch !== null && branch === null) branch = parsed.branch;
        if (parsed.model !== null) model = parsed.model;
        if (parsed.sessionId !== null) rawSessionId = parsed.sessionId;
        if (parsed.timestamp !== null && headerTimestamp === null) headerTimestamp = parsed.timestamp;
        if (parsed.summaryTitle !== null && summaryTitle === null) summaryTitle = parsed.summaryTitle;
        if (parsed.entry !== null) {
          entries.push(parsed.entry);
        }
      }

      if (!sawClaudeRecord || sawForeignRecord) {
        return { metadata: null, warnings, diagnostics };
      }

      const nativeSessionId = normalizeSafeNativeSessionId(rawSessionId, item.filePath);
      const built = buildClaudeNodesAndBranches(entries);
      const activeNodes = built.nodesByBranch.get(built.activeBranchId) ?? [];
      const turnCount = activeNodes.filter((n) => n.role === 'user').length;
      const title = deriveSessionTitle(summaryTitle, activeNodes, nativeSessionId);
      const endReason = inferEndReason(activeNodes, {
        explicitStopReason: built.lastStopReason,
      });

      return {
        metadata: {
          source: 'claude-code',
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
          storageKind: 'jsonl',
          resumeCommandHint: `claude --resume ${nativeSessionId} --fork-session`,
          hasEncryptedReasoning: false,
          compactionFilteredCount: 0,
          hasBranching: built.branches.length > 1,
          filePath: item.filePath,
          fileMtimeMs: slice.mtimeMs,
          sizeBytes: slice.sizeBytes,
          headerTimestamp,
          transcriptExcerpt: buildExcerptFromNodes(activeNodes),
        },
        warnings,
        diagnostics,
      };
    } catch (err) {
      diagnostics.push({
        source: 'claude-code',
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
    options?: { readonly nativeSessionId?: string; readonly branchId?: string; readonly signal?: AbortSignal },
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

    const entries: ClaudeRawEntry[] = [];
    const warnings: string[] = [];
    let cwd: string | null = null;
    let branch: string | null = null;
    let model: string | null = null;
    let rawSessionId: string | null = options?.nativeSessionId ?? path.basename(filePath, '.jsonl');
    let headerTimestamp: string | null = null;
    let summaryTitle: string | null = null;
    let lineIdx = 0;

    const streamRes = await streamLinesBounded({
      filePath,
      isZstd: false,
      signal: options?.signal,
      onLine: (line) => {
        if (line.trim().length === 0) return;
        const parsed = parseClaudeRawLine(line, lineIdx++);
        if (parsed.cwd !== null && cwd === null) cwd = parsed.cwd;
        if (parsed.branch !== null && branch === null) branch = parsed.branch;
        if (parsed.model !== null) model = parsed.model;
        if (parsed.sessionId !== null) rawSessionId = parsed.sessionId;
        if (parsed.timestamp !== null && headerTimestamp === null) headerTimestamp = parsed.timestamp;
        if (parsed.summaryTitle !== null && summaryTitle === null) summaryTitle = parsed.summaryTitle;
        if (parsed.entry !== null) {
          entries.push(parsed.entry);
        }
      },
    });
    if (streamRes.truncatedByLimit) {
      warnings.push('Session file exceeded 64 MiB read limit and was truncated.');
    }

    const built = buildClaudeNodesAndBranches(entries);
    let activeBranchId = built.activeBranchId;
    if (options?.branchId !== undefined) {
      const matched = built.branches.find(
        (b) => b.branchId === options.branchId || b.leafNodeId === options.branchId,
      );
      if (matched !== undefined) {
        activeBranchId = matched.branchId;
      }
    }
    const activeNodes = built.nodesByBranch.get(activeBranchId) ?? [];
    const nativeSessionId = normalizeSafeNativeSessionId(rawSessionId, filePath);
    const title = deriveSessionTitle(summaryTitle, activeNodes, nativeSessionId);
    const turnCount = activeNodes.filter((n) => n.role === 'user').length;
    const endReason = inferEndReason(activeNodes, {
      explicitStopReason: built.lastStopReason,
    });

    const metadata: ParsedSessionMetadata = {
      source: 'claude-code',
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
      storageKind: 'jsonl',
      resumeCommandHint: `claude --resume ${nativeSessionId} --fork-session`,
      hasEncryptedReasoning: false,
      compactionFilteredCount: 0,
      hasBranching: built.branches.length > 1,
      filePath,
      fileMtimeMs: Math.trunc(lst.mtimeMs),
      sizeBytes: lst.size,
      headerTimestamp,
    };

    return {
      metadata,
      branches: built.branches,
      activeBranchId,
      nodesByBranch: built.nodesByBranch,
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings,
      transcriptExcerpt: buildExcerptFromNodes(activeNodes),
    };
  }
}
