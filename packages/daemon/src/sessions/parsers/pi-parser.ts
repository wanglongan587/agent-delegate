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

export interface PiSessionHeader {
  readonly type: 'session';
  readonly version?: number;
  readonly id: string;
  readonly timestamp?: string;
  readonly cwd?: string;
  readonly parentSession?: string;
}

export interface PiTreeEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly timestamp: string | null;
  readonly raw: Record<string, unknown>;
  readonly rawLine: string;
  readonly orderIndex: number;
}

function extractPiMessageContent(content: unknown): {
  readonly textParts: string[];
  readonly toolCalls: Array<{ readonly id: string; readonly name: string; readonly input: unknown }>;
} {
  const textParts: string[] = [];
  const toolCalls: Array<{ readonly id: string; readonly name: string; readonly input: unknown }> = [];

  if (typeof content === 'string') {
    if (content.trim().length > 0) {
      textParts.push(content);
    }
    return { textParts, toolCalls };
  }
  if (!Array.isArray(content)) {
    return { textParts, toolCalls };
  }
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) textParts.push(item);
      continue;
    }
    if (typeof item !== 'object' || item === null) continue;
    const block = item as Record<string, unknown>;
    const bType = typeof block['type'] === 'string' ? block['type'] : '';
    if (bType === 'text' && typeof block['text'] === 'string' && block['text'].trim().length > 0) {
      textParts.push(block['text']);
    } else if (bType === 'toolCall' || bType === 'tool_use') {
      const id = typeof block['id'] === 'string' ? block['id'] : '';
      const name = typeof block['name'] === 'string' ? block['name'] : 'tool';
      const input = block['arguments'] ?? block['input'];
      toolCalls.push({ id, name, input });
    }
  }
  return { textParts, toolCalls };
}

function buildPiBranchesFromTree(entries: readonly PiTreeEntry[]): {
  readonly branches: NativeSessionBranch[];
  readonly activeBranchId: string;
  readonly nodesByBranch: Map<string, NormalizedSessionNode[]>;
  readonly rawEntriesByBranch: Map<string, PiTreeEntry[]>;
  readonly lastStopReason: string | null;
  readonly latestModel: string | null;
  readonly compactionCount: number;
} {
  if (entries.length === 0) {
    return {
      branches: [{ branchId: 'main', label: 'main', leafNodeId: 'root', nodeCount: 0, isDefault: true }],
      activeBranchId: 'main',
      nodesByBranch: new Map([['main', []]]),
      rawEntriesByBranch: new Map([['main', []]]),
      lastStopReason: null,
      latestModel: null,
      compactionCount: 0,
    };
  }

  const byId = new Map<string, PiTreeEntry>();
  for (const e of entries) {
    byId.set(e.id, e);
  }

  const parentIds = new Set<string>();
  for (const e of entries) {
    if (e.parentId !== null && byId.has(e.parentId)) {
      parentIds.add(e.parentId);
    }
  }

  const leaves = entries.filter((e) => !parentIds.has(e.id));
  const orderedLeaves =
    leaves.length > 0
      ? [...leaves].sort((a, b) => b.orderIndex - a.orderIndex)
      : [entries[entries.length - 1]!];

  let latestModel: string | null = null;
  let lastStopReason: string | null = null;
  let compactionCount = 0;

  for (const e of entries) {
    if (e.type === 'compaction') {
      compactionCount += 1;
    }
    if (e.type === 'model_change') {
      const provider = typeof e.raw['provider'] === 'string' ? e.raw['provider'].trim() : '';
      const modelId = typeof e.raw['modelId'] === 'string' ? e.raw['modelId'].trim() : '';
      if (modelId.length > 0) {
        latestModel = provider.length > 0 ? `${provider}/${modelId}` : modelId;
      }
    } else if (e.type === 'message' && typeof e.raw['message'] === 'object' && e.raw['message'] !== null) {
      const msg = e.raw['message'] as Record<string, unknown>;
      if (typeof msg['model'] === 'string' && msg['model'].trim().length > 0) {
        const prov = typeof msg['provider'] === 'string' && msg['provider'].trim().length > 0 ? `${msg['provider'].trim()}/` : '';
        latestModel = `${prov}${msg['model'].trim()}`;
      }
    }
  }

  const expandLeaf = (leaf: PiTreeEntry): { nodes: NormalizedSessionNode[]; chain: PiTreeEntry[]; lastStop: string | null } => {
    const chain: PiTreeEntry[] = [];
    const seen = new Set<string>();
    let cursor: PiTreeEntry | undefined = leaf;
    while (cursor !== undefined && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = cursor.parentId !== null ? byId.get(cursor.parentId) : undefined;
    }
    chain.reverse();

    // Collect toolResult entries keyed by toolCallId
    const toolResults = new Map<string, { text: string; isError: boolean }>();
    for (const item of chain) {
      if (item.type !== 'message') continue;
      const msg =
        typeof item.raw['message'] === 'object' && item.raw['message'] !== null
          ? (item.raw['message'] as Record<string, unknown>)
          : null;
      if (msg === null) continue;
      const role = typeof msg['role'] === 'string' ? msg['role'] : '';
      if (role === 'toolResult' || role === 'tool') {
        const callId = typeof msg['toolCallId'] === 'string' ? msg['toolCallId'] : '';
        if (callId.length > 0) {
          const parsed = extractPiMessageContent(msg['content']);
          toolResults.set(callId, {
            text: parsed.textParts.join('\n').trim(),
            isError: msg['isError'] === true,
          });
        }
      }
    }

    const nodes: NormalizedSessionNode[] = [];
    let prevNodeId: string | null = null;
    let leafStop: string | null = null;

    for (const item of chain) {
      const isLeaf = item.id === leaf.id;
      if (item.type === 'branch_summary') {
        const sumText = typeof item.raw['summary'] === 'string' ? item.raw['summary'].trim() : '';
        if (sumText.length > 0) {
          const nodeId = item.id;
          nodes.push({
            nodeId,
            parentNodeId: prevNodeId,
            role: 'system',
            text: `[分支摘要] ${sumText}`,
            toolName: null,
            toolCategory: null,
            timestamp: item.timestamp,
            isBranchHead: isLeaf,
            redactedZdr: false,
            interrupted: false,
            rawToolCommand: null,
          });
          prevNodeId = nodeId;
        }
        continue;
      }

      if (item.type !== 'message') {
        continue;
      }
      const msg =
        typeof item.raw['message'] === 'object' && item.raw['message'] !== null
          ? (item.raw['message'] as Record<string, unknown>)
          : null;
      if (msg === null) continue;
      const rawRole = typeof msg['role'] === 'string' ? msg['role'] : '';
      if (rawRole === 'toolResult' || rawRole === 'tool') {
        continue;
      }
      const role: 'user' | 'assistant' | 'system' =
        rawRole === 'user' ? 'user' : rawRole === 'system' ? 'system' : 'assistant';
      if (typeof msg['stopReason'] === 'string') {
        leafStop = msg['stopReason'];
      }
      const parsed = extractPiMessageContent(msg['content']);
      const text = parsed.textParts.join('\n').trim();

      if (text.length > 0) {
        const nodeId = `${item.id}_msg`;
        nodes.push({
          nodeId,
          parentNodeId: prevNodeId,
          role,
          text,
          toolName: null,
          toolCategory: null,
          timestamp: item.timestamp,
          isBranchHead: isLeaf && parsed.toolCalls.length === 0,
          redactedZdr: false,
          interrupted: msg['stopReason'] === 'aborted',
          rawToolCommand: null,
        });
        prevNodeId = nodeId;
      }

      for (let ti = 0; ti < parsed.toolCalls.length; ti += 1) {
        const tc = parsed.toolCalls[ti]!;
        const matched = tc.id.length > 0 ? toolResults.get(tc.id) : undefined;
        const rawCmd = formatToolInputCommand(tc.input);
        const summary = rawCmd !== null ? `${tc.name}: ${rawCmd}` : tc.name;
        const preview =
          matched && matched.text.length > 0
            ? `\n→ ${sliceUtf8ByByteLimit(matched.text, 1024)}`
            : '';
        const nodeId = tc.id.length > 0 ? tc.id : `${item.id}_tc_${ti}`;
        nodes.push({
          nodeId,
          parentNodeId: prevNodeId,
          role: 'tool',
          text: `${summary}${preview}`,
          toolName: tc.name,
          toolCategory: categorizeTool(tc.name),
          timestamp: item.timestamp,
          isBranchHead: isLeaf && ti === parsed.toolCalls.length - 1,
          redactedZdr: false,
          interrupted: matched === undefined,
          rawToolCommand: rawCmd,
        });
        prevNodeId = nodeId;
      }
    }

    return { nodes, chain, lastStop: leafStop };
  };

  const branches: NativeSessionBranch[] = [];
  const nodesByBranch = new Map<string, NormalizedSessionNode[]>();
  const rawEntriesByBranch = new Map<string, PiTreeEntry[]>();

  for (let i = 0; i < orderedLeaves.length; i += 1) {
    const leaf = orderedLeaves[i]!;
    const branchId = i === 0 ? 'main' : leaf.id;
    const expanded = expandLeaf(leaf);
    if (i === 0) {
      lastStopReason = expanded.lastStop;
    }
    const timeLabel = leaf.timestamp ? leaf.timestamp.slice(11, 16) : `#${i + 1}`;
    const label = i === 0 ? 'main' : `分支 ${i + 1} · ${timeLabel}`;
    branches.push({
      branchId,
      label,
      leafNodeId: leaf.id,
      nodeCount: expanded.nodes.length,
      isDefault: i === 0,
    });
    nodesByBranch.set(branchId, expanded.nodes);
    rawEntriesByBranch.set(branchId, expanded.chain);
  }

  return {
    branches,
    activeBranchId: 'main',
    nodesByBranch,
    rawEntriesByBranch,
    lastStopReason,
    latestModel,
    compactionCount,
  };
}

/**
 * Reads a Pi v3 JSONL file read-only and extracts the header + linearized raw entries for `branchId`.
 * Used by `SafeForkService` to clone an isolated branch without mutating the source file.
 */
export async function extractPiBranchRawForFork(
  filePath: string,
  branchId?: string,
): Promise<{
  readonly header: PiSessionHeader | null;
  readonly entries: readonly PiTreeEntry[];
}> {
  let header: PiSessionHeader | null = null;
  const entries: PiTreeEntry[] = [];
  let idx = 0;

  await streamLinesBounded({
    filePath,
    isZstd: false,
    onLine: (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      const parsed = safeJsonParse(trimmed);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      const rec = parsed as Record<string, unknown>;
      if (rec['type'] === 'session' && header === null) {
        header = {
          type: 'session',
          ...(typeof rec['version'] === 'number' ? { version: rec['version'] } : {}),
          id: typeof rec['id'] === 'string' ? rec['id'] : path.basename(filePath, '.jsonl'),
          ...(typeof rec['timestamp'] === 'string' ? { timestamp: rec['timestamp'] } : {}),
          ...(typeof rec['cwd'] === 'string' ? { cwd: rec['cwd'] } : {}),
          ...(typeof rec['parentSession'] === 'string' ? { parentSession: rec['parentSession'] } : {}),
        };
        return;
      }
      const id = typeof rec['id'] === 'string' && rec['id'].trim().length > 0 ? rec['id'].trim() : `pi_${idx}`;
      const parentId = typeof rec['parentId'] === 'string' && rec['parentId'].trim().length > 0 ? rec['parentId'].trim() : null;
      entries.push({
        id,
        parentId,
        type: typeof rec['type'] === 'string' ? rec['type'] : 'unknown',
        timestamp: normalizeIsoTimestamp(rec['timestamp']),
        raw: rec,
        rawLine: trimmed,
        orderIndex: idx++,
      });
    },
  });

  const built = buildPiBranchesFromTree(entries);
  let targetBranch = built.activeBranchId;
  if (branchId !== undefined) {
    const matched = built.branches.find((b) => b.branchId === branchId || b.leafNodeId === branchId);
    if (matched) targetBranch = matched.branchId;
  }
  return {
    header,
    entries: built.rawEntriesByBranch.get(targetBranch) ?? entries,
  };
}

export class PiSessionParser implements NativeSessionParser {
  readonly source = 'pi' as const;

  discover(ctx: ParserDiscoveryContext): ParserDiscoveryResult {
    const candidateRoots: Array<{ readonly dir: string; readonly explicit: boolean }> = [];
    if (ctx.includeDefaultWindowsRoots) {
      const piAgentDir =
        typeof ctx.env['PI_CODING_AGENT_DIR'] === 'string' && ctx.env['PI_CODING_AGENT_DIR'].trim().length > 0
          ? ctx.env['PI_CODING_AGENT_DIR'].trim()
          : path.join(ctx.userHomeDir, '.pi', 'agent');
      candidateRoots.push({ dir: path.join(piAgentDir, 'sessions'), explicit: false });
    }
    for (const extra of ctx.extraRoots) {
      const sessionsSub = path.join(extra, 'sessions');
      if (fs.existsSync(sessionsSub)) {
        candidateRoots.push({ dir: sessionsSub, explicit: true });
      } else {
        candidateRoots.push({ dir: extra, explicit: true });
      }
    }

    const items: DiscoveredSessionSource[] = [];
    const diagnostics: NativeSessionScanDiagnostic[] = [];
    const accessibleRoots: string[] = [];
    const inaccessibleRoots: string[] = [];
    const seen = new Set<string>();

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
        if (access.diagnostic) diagnostics.push(access.diagnostic);
        continue;
      }
      accessibleRoots.push(cand.dir);
      const files = walkRegularFilesSafe(cand.dir, {
        maxDepth: 6,
        filterFile: (_fullPath, name) => name.endsWith('.jsonl'),
        onError: (targetPath, code, err) => {
          diagnostics.push({
            source: this.source,
            level: 'warning',
            path: targetPath,
            code,
            message: err instanceof Error ? err.message : String(err),
          });
        },
      });
      for (const f of files) {
        if (seen.has(f.filePath)) continue;
        seen.add(f.filePath);
        items.push({
          filePath: f.filePath,
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
          nativeSessionIdHint: path.basename(f.filePath, '.jsonl'),
          rootDir: cand.dir,
        });
      }
    }

    return { items, diagnostics, accessibleRoots, inaccessibleRoots };
  }

  private parseLineList(
    lines: readonly string[],
    filePath: string,
    hintId?: string,
  ): {
    readonly headerId: string | null;
    readonly cwd: string | null;
    readonly headerTimestamp: string | null;
    readonly entries: PiTreeEntry[];
    readonly sawPiMarker: boolean;
    readonly sawForeignMarker: boolean;
  } {
    let headerId: string | null = null;
    let cwd: string | null = null;
    let headerTimestamp: string | null = null;
    const entries: PiTreeEntry[] = [];
    let sawPiMarker = false;
    let sawForeignMarker = false;
    let idx = 0;

    const PI_TREE_TYPES = new Set([
      'message',
      'model_change',
      'compaction',
      'branch_summary',
      'thinking_level_change',
      'custom',
      'custom_message',
      'label',
      'session_info',
    ]);
    const FOREIGN_TYPES = new Set([
      'user',
      'assistant',
      'summary',
      'file-history-snapshot',
      'queue-operation',
      'progress',
      'session_meta',
      'turn_context',
      'response_item',
      'event_msg',
      'thread.started',
      'item.completed',
    ]);

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const parsed = safeJsonParse(trimmed);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const recType = typeof rec['type'] === 'string' ? rec['type'] : '';
      if (FOREIGN_TYPES.has(recType)) {
        sawForeignMarker = true;
      }
      if (recType === 'session' && headerId === null) {
        if (typeof rec['id'] === 'string' && rec['id'].trim().length > 0) {
          headerId = rec['id'].trim();
          sawPiMarker = true;
        }
        cwd = normalizeRealCwd(rec['cwd']);
        headerTimestamp = normalizeIsoTimestamp(rec['timestamp']);
        continue;
      }
      if (
        PI_TREE_TYPES.has(recType) &&
        (typeof rec['id'] === 'string' ||
          (recType === 'message' && typeof rec['message'] === 'object' && rec['message'] !== null))
      ) {
        sawPiMarker = true;
      }
      const id =
        typeof rec['id'] === 'string' && rec['id'].trim().length > 0
          ? rec['id'].trim()
          : `pi_${idx}`;
      const parentId =
        typeof rec['parentId'] === 'string' && rec['parentId'].trim().length > 0
          ? rec['parentId'].trim()
          : null;
      entries.push({
        id,
        parentId,
        type: recType || 'unknown',
        timestamp: normalizeIsoTimestamp(rec['timestamp']),
        raw: rec,
        rawLine: trimmed,
        orderIndex: idx++,
      });
    }

    if (headerId === null && hintId) {
      headerId = hintId;
    }
    if (headerId === null) {
      headerId = path.basename(filePath, '.jsonl');
    }
    return { headerId, cwd, headerTimestamp, entries, sawPiMarker, sawForeignMarker };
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
      const lines =
        slice.head === slice.tail
          ? slice.head.split(/\r?\n/)
          : [...slice.head.split(/\r?\n/), ...slice.tail.split(/\r?\n/)];
      const parsed = this.parseLineList(lines, item.filePath, item.nativeSessionIdHint);
      if (!parsed.sawPiMarker || parsed.sawForeignMarker) {
        return { metadata: null, warnings, diagnostics };
      }
      const built = buildPiBranchesFromTree(parsed.entries);
      const activeNodes = built.nodesByBranch.get(built.activeBranchId) ?? [];
      const nativeSessionId = normalizeSafeNativeSessionId(parsed.headerId, item.filePath);
      const title = deriveSessionTitle(undefined, activeNodes, nativeSessionId);
      const turnCount = activeNodes.filter((n) => n.role === 'user').length;
      const endReason = inferEndReason(activeNodes, {
        explicitStopReason: built.lastStopReason,
      });

      return {
        metadata: {
          source: 'pi',
          nativeSessionId,
          title,
          cwd: parsed.cwd,
          projectName: deriveProjectNameFromCwd(parsed.cwd),
          branch: null,
          model: built.latestModel,
          turnCount,
          endReason,
          supportsNativeResume: true,
          resumeDisabledReason: null,
          storageKind: 'tree_jsonl',
          resumeCommandHint: 'pi --session <cloned>',
          hasEncryptedReasoning: false,
          compactionFilteredCount: built.compactionCount,
          hasBranching: built.branches.length > 1,
          filePath: item.filePath,
          fileMtimeMs: slice.mtimeMs,
          sizeBytes: slice.sizeBytes,
          headerTimestamp: parsed.headerTimestamp,
          transcriptExcerpt: buildExcerptFromNodes(activeNodes),
        },
        warnings,
        diagnostics,
      };
    } catch (err) {
      diagnostics.push({
        source: 'pi',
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
      warnings.push('Pi session file exceeded 64 MiB limit and was truncated.');
    }

    const parsed = this.parseLineList(lines, filePath, options?.nativeSessionId);
    const built = buildPiBranchesFromTree(parsed.entries);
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
    const nativeSessionId = normalizeSafeNativeSessionId(parsed.headerId, filePath);
    const title = deriveSessionTitle(undefined, activeNodes, nativeSessionId);
    const turnCount = activeNodes.filter((n) => n.role === 'user').length;
    const endReason = inferEndReason(activeNodes, {
      explicitStopReason: built.lastStopReason,
    });

    const metadata: ParsedSessionMetadata = {
      source: 'pi',
      nativeSessionId,
      title,
      cwd: parsed.cwd,
      projectName: deriveProjectNameFromCwd(parsed.cwd),
      branch: null,
      model: built.latestModel,
      turnCount,
      endReason,
      supportsNativeResume: true,
      resumeDisabledReason: null,
      storageKind: 'tree_jsonl',
      resumeCommandHint: 'pi --session <cloned>',
      hasEncryptedReasoning: false,
      compactionFilteredCount: built.compactionCount,
      hasBranching: built.branches.length > 1,
      filePath,
      fileMtimeMs: Math.trunc(lst.mtimeMs),
      sizeBytes: lst.size,
      headerTimestamp: parsed.headerTimestamp,
    };

    return {
      metadata,
      branches: built.branches,
      activeBranchId,
      nodesByBranch: built.nodesByBranch,
      redactedZdrCount: 0,
      compactionFilteredCount: built.compactionCount,
      warnings,
      transcriptExcerpt: buildExcerptFromNodes(activeNodes),
    };
  }
}
