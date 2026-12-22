import fs from 'node:fs';
import path from 'node:path';
import {
  type AdapterDoctorStatus,
  type AdapterId,
  type DoctorReport,
  getEngineAvailability,
  type Message,
  type RequirementCardExtractionFailureReason,
  type RequirementCardExtractionMeta,
} from '@agent-delegate/shared';
import { z } from 'zod/v4';
import {
  DEFAULT_L1_ADAPTER_PREFERENCE,
  parseJsonObjectFromText,
  resolveL1RouterModel,
} from './group-router.js';

export const DEFAULT_REQUIREMENT_CARD_EXTRACTION_TIMEOUT_MS = 60_000;
export const MAX_EXTRACTION_MESSAGE_CHARS = 4_000;
export const MAX_EXTRACTION_TRANSCRIPT_CHARS = 60_000;
export const MAX_EXTRACTED_TITLE_CHARS = 120;
export const MAX_EXTRACTED_LIST_ITEMS = 50;
export const MAX_EXTRACTION_ERROR_CHARS = 240;

const RECOGNIZED_CARD_FIELDS = [
  'title',
  'backgroundGoal',
  'agreedDecisions',
  'excludedScope',
  'unresolved',
  'relatedCodePaths',
] as const;

export const ExtractedRequirementCardPayloadSchema = z.object({
  title: z.string().optional(),
  backgroundGoal: z.string().optional(),
  agreedDecisions: z.array(z.string()).optional(),
  excludedScope: z.array(z.string()).optional(),
  unresolved: z.array(z.string()).optional(),
  relatedCodePaths: z.array(z.string()).optional(),
});

export type ExtractedRequirementCardPayload = z.infer<typeof ExtractedRequirementCardPayloadSchema>;

export interface ExtractionMemberInfo {
  readonly rosterAgentId: string;
  readonly displayName: string;
  readonly adapterId: AdapterId;
  readonly model: string | null;
  readonly enabled: boolean;
}

export interface BuiltExtractionPrompt {
  readonly prompt: string;
  readonly includedMessageIds: readonly number[];
  readonly omittedMessageCount: number;
}

export type ParsedExtractionOutput =
  | { readonly ok: true; readonly data: ExtractedRequirementCardPayload }
  | { readonly ok: false; readonly reason: string };

/** Truncates and sanitizes an error description before storing or returning it. */
export function sanitizeExtractionError(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  if (cleaned.length <= MAX_EXTRACTION_ERROR_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_EXTRACTION_ERROR_CHARS - 1)}…`;
}

/** Formats a concise human-readable reason for fallback extraction status banners and handoff markdown. */
export function formatExtractionFallbackReason(extraction: RequirementCardExtractionMeta): string {
  switch (extraction.reasonCode) {
    case 'no_engine':
      return '本机无可用 CLI 引擎';
    case 'timeout':
      return '提取超时';
    case 'aborted':
      return '提取已中断';
    case 'invalid_output':
      return '模型输出未通过结构化校验';
    case 'cli_error':
      return 'CLI 引擎执行失败';
    default:
      return extraction.error ?? '提取未完成';
  }
}

/** Selects the best read-only CLI adapter: explicit > enabled room member adapters > default preference. */
export function selectExtractionAdapter(input: {
  readonly explicitAdapterId?: AdapterId;
  readonly roomMembers: readonly ExtractionMemberInfo[];
  readonly doctorReport: DoctorReport | null;
  readonly preference?: readonly AdapterId[];
}): AdapterId | null {
  const candidates: AdapterId[] = [];
  const seen = new Set<AdapterId>();
  const push = (id: AdapterId | undefined): void => {
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      candidates.push(id);
    }
  };

  push(input.explicitAdapterId);
  for (const member of input.roomMembers) {
    if (member.enabled) {
      push(member.adapterId);
    }
  }
  for (const id of input.preference ?? DEFAULT_L1_ADAPTER_PREFERENCE) {
    push(id);
  }

  if (candidates.length === 0) {
    return null;
  }

  // Before startup doctor scan completes, let the top candidate run and surface honest ADAPTER_UNAVAILABLE if missing.
  if (input.doctorReport === null) {
    return candidates[0] ?? null;
  }

  const byId = new Map<AdapterId, AdapterDoctorStatus>(
    input.doctorReport.adapters.map((entry) => [entry.adapterId, entry]),
  );

  // Pass 1: strictly usable engines (installed + authenticated + not quota_blocked).
  for (const id of candidates) {
    const status = byId.get(id);
    if (status !== undefined && getEngineAvailability(status).usable) {
      return id;
    }
  }

  // Pass 2: installed engines whose auth status could not be probed locally (auth_unknown).
  for (const id of candidates) {
    const status = byId.get(id);
    if (status !== undefined && status.installed && getEngineAvailability(status).reason === 'auth_unknown') {
      return id;
    }
  }

  return null;
}

/** Resolves the model for a requirement card extraction turn using existing L1 fast-model rules. */
export function resolveExtractionModel(input: {
  readonly adapterId: AdapterId;
  readonly doctorReport: DoctorReport | null;
  readonly explicitModel?: string;
  readonly roomMembers: readonly ExtractionMemberInfo[];
}): string | undefined {
  const memberFallbackModel =
    input.roomMembers.find(
      (m) =>
        m.enabled &&
        m.adapterId === input.adapterId &&
        typeof m.model === 'string' &&
        m.model.trim().length > 0,
    )?.model ?? undefined;

  return resolveL1RouterModel({
    adapterId: input.adapterId,
    doctorReport: input.doctorReport,
    explicitL1Model: input.explicitModel,
    memberFallbackModel,
  });
}

function truncateMessageContent(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= MAX_EXTRACTION_MESSAGE_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_EXTRACTION_MESSAGE_CHARS - 14)}…[truncated]`;
}

function formatTranscriptLine(
  message: Message,
  displayName: (agentId: string) => string,
): string {
  const body =
    message.senderType === 'agent' && message.metadata.toolOnlyTurn === true
      ? '（本轮仅执行了工具操作，无自然语言输出）'
      : truncateMessageContent(message.content);
  switch (message.senderType) {
    case 'user':
      return `[User #${message.id}]: ${body}`;
    case 'agent': {
      const label = message.senderAgentId !== null ? displayName(message.senderAgentId) : 'Agent';
      return `[${label} #${message.id}]: ${body}`;
    }
    case 'director':
      return `[Director #${message.id}]: ${body}`;
    case 'system':
      return `[System #${message.id}]: ${body}`;
  }
}

/**
 * Builds a bounded, anti-hallucination structured extraction prompt from the room transcript.
 * Always preserves the first user message plus the most recent messages fitting the char budget.
 */
export function buildRequirementCardExtractionPrompt(input: {
  readonly roomTitle: string;
  readonly firstUserMessage: Message;
  readonly messages: readonly Message[];
  readonly memberNamesById: ReadonlyMap<string, string>;
  readonly metadataPaths: readonly string[];
  readonly deterministicUnresolved: readonly string[];
}): BuiltExtractionPrompt {
  const displayName = (agentId: string): string => input.memberNamesById.get(agentId) ?? agentId;
  const formatted = input.messages.map((msg) => ({
    id: msg.id,
    line: formatTranscriptLine(msg, displayName),
  }));

  let selected: Array<{ readonly id: number; readonly line: string }> = [];
  let omittedMessageCount = 0;

  const totalChars = formatted.reduce((sum, entry) => sum + entry.line.length + 2, 0);
  if (totalChars <= MAX_EXTRACTION_TRANSCRIPT_CHARS) {
    selected = formatted;
  } else {
    const firstIdx = Math.max(
      0,
      input.messages.findIndex((m) => m.id === input.firstUserMessage.id),
    );
    const anchor = formatted[firstIdx]!;
    let remaining = MAX_EXTRACTION_TRANSCRIPT_CHARS - anchor.line.length - 120;
    const tail: Array<{ readonly id: number; readonly line: string }> = [];

    for (let i = formatted.length - 1; i > firstIdx; i -= 1) {
      const entry = formatted[i]!;
      if (remaining - (entry.line.length + 2) < 0) {
        break;
      }
      remaining -= entry.line.length + 2;
      tail.push(entry);
    }
    tail.reverse();

    const head: Array<{ readonly id: number; readonly line: string }> = [];
    for (let i = 0; i < firstIdx; i += 1) {
      const entry = formatted[i]!;
      if (remaining - (entry.line.length + 2) < 0) {
        break;
      }
      remaining -= entry.line.length + 2;
      head.push(entry);
    }

    selected = [...head, anchor, ...tail];
    omittedMessageCount = Math.max(0, formatted.length - selected.length);
  }

  const transcriptLines =
    omittedMessageCount > 0
      ? (() => {
          const anchorPos = selected.findIndex((e) => e.id === input.firstUserMessage.id);
          const before = selected.slice(0, anchorPos + 1).map((e) => e.line);
          const after = selected.slice(anchorPos + 1).map((e) => e.line);
          return [
            ...before,
            `（已省略 ${omittedMessageCount} 条较早发言以控制上下文长度）`,
            ...after,
          ];
        })()
      : selected.map((e) => e.line);

  const lines: string[] = [
    '你是一个严格、只读的需求卡结构化提取器。不要调用任何工具，不要修改任何文件。',
    '请仅基于下方圆桌讨论记录，提炼一份真实、无编造的结构化需求卡 JSON。',
    '',
    '严格规则：',
    '1. 只输出一个合法 JSON 对象，不要输出额外解释文字。',
    '2. 使用与讨论相同的语言（中文讨论请用中文输出）。',
    '3. title：简洁概括本轮讨论主题。',
    '4. backgroundGoal：凝练准确的背景与目标，去掉无意义的 @用户名 点名原文。',
    '5. agreedDecisions：仅列出对话中明确达成共识/敲定的决策；若无明确共识或仍在争论，必须返回 []，严禁编造。',
    '6. excludedScope：仅列出对话中明确声明排除/延后/不在本期范围的事项；若未明确排除，必须返回 []，严禁编造。',
    '7. unresolved：仅列出对话中明确提出但仍未解决的分歧、疑问或待确认项；没有则返回 []。',
    '8. relatedCodePaths：仅列出对话正文或已知工具路径中明确出现过的相对代码路径；严禁猜测或虚构路径。',
    '',
    '输出 JSON 对象字段说明（不要输出任何模板示例或额外字段说明）：',
    '- title: 字符串（简洁概括主题）',
    '- backgroundGoal: 字符串（凝练背景与目标）',
    '- agreedDecisions: 字符串数组（无共识时必须为 []）',
    '- excludedScope: 字符串数组（无明确排除时必须为 []）',
    '- unresolved: 字符串数组（无未决项时为 []）',
    '- relatedCodePaths: 字符串数组（无相关路径时为 []）',
    '',
    `圆桌标题：${input.roomTitle}`,
  ];

  if (input.metadataPaths.length > 0) {
    lines.push(`已知工具访问/修改路径：${input.metadataPaths.join(', ')}`);
  }
  if (input.deterministicUnresolved.length > 0) {
    lines.push(`已知未回应点名：${input.deterministicUnresolved.join('；')}`);
  }

  lines.push('', '讨论记录：', ...transcriptLines);

  return {
    prompt: lines.join('\n'),
    includedMessageIds: selected.map((e) => e.id),
    omittedMessageCount,
  };
}

/** Parses and validates raw CLI/LLM text into a structured extraction payload. */
export function parseExtractedRequirementCardOutput(rawText: string): ParsedExtractionOutput {
  const parsed = parseJsonObjectFromText(rawText);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'Output did not contain a valid JSON object.' };
  }

  const record = parsed as Record<string, unknown>;
  const hasRecognizedField = RECOGNIZED_CARD_FIELDS.some((key) => key in record);
  if (!hasRecognizedField) {
    return { ok: false, reason: 'JSON object contained no recognized requirement card fields.' };
  }

  const validated = ExtractedRequirementCardPayloadSchema.safeParse(record);
  if (!validated.success) {
    const firstIssue = validated.error.issues[0];
    const issuePath = firstIssue?.path.join('.') || 'payload';
    return {
      ok: false,
      reason: `Schema validation failed at ${issuePath}: ${firstIssue?.message ?? 'invalid value'}`,
    };
  }

  // Reject literal schema placeholder echo (e.g. an echoed prompt template).
  const isAllTypePlaceholders =
    (validated.data.title === undefined || validated.data.title.trim().toLowerCase() === 'string') &&
    (validated.data.backgroundGoal === undefined ||
      validated.data.backgroundGoal.trim().toLowerCase() === 'string') &&
    [
      validated.data.agreedDecisions,
      validated.data.excludedScope,
      validated.data.unresolved,
      validated.data.relatedCodePaths,
    ].every(
      (arr) =>
        arr === undefined ||
        (arr.length === 1 && arr[0]!.trim().toLowerCase() === 'string'),
    );
  if (isAllTypePlaceholders) {
    return { ok: false, reason: 'JSON object contained only schema placeholder strings.' };
  }

  return { ok: true, data: validated.data };
}

/** Trims, drops empties, deduplicates (preserving order), and caps string lists. */
export function dedupeTrimmedStrings(
  items: readonly string[],
  maxEntries: number,
  overflowLabel?: (extra: number) => string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const key = trimmed.replace(/\s+/g, ' ');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(trimmed);
  }
  if (out.length <= maxEntries) {
    return out;
  }
  const capped = out.slice(0, maxEntries);
  if (overflowLabel !== undefined) {
    capped.push(overflowLabel(out.length - maxEntries));
  }
  return capped;
}

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const BARE_FILENAME_WITH_EXT_RE = /^[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12}$/;

function stripWrappingDelimiters(raw: string): string {
  let out = raw.trim();
  while (
    out.length >= 2 &&
    ((out.startsWith('`') && out.endsWith('`')) ||
      (out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("'") && out.endsWith("'")))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function stripLineAnchor(raw: string): string {
  let out = raw.replace(/#L\d+(?:-L?\d+)?$/i, '');
  if (!WINDOWS_DRIVE_RE.test(out)) {
    out = out.replace(/:\d+(?::\d+)?$/, '');
  }
  return out;
}

function isContainedInRealRoot(realRoot: string, candidatePath: string): boolean {
  let realCandidate: string;
  try {
    const st = fs.lstatSync(candidatePath);
    if (!st.isFile() && !st.isDirectory() && !st.isSymbolicLink()) {
      return false;
    }
    realCandidate = fs.realpathSync(candidatePath);
  } catch {
    return false;
  }
  const rel = path.relative(realRoot, realCandidate);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Normalizes and validates an LLM-extracted code path against safety, transcript presence,
 * and (when the workspace is bound to a local directory) contained filesystem existence.
 */
export function validateExtractedCodePath(input: {
  readonly rawPath: string;
  readonly repoPath: string | null;
  readonly realRepoPath: string | null;
  readonly metadataPathSet: ReadonlySet<string>;
  readonly normalizedTranscriptCorpus: string;
}): string | null {
  const cleaned = stripLineAnchor(stripWrappingDelimiters(input.rawPath));
  if (cleaned.length === 0 || cleaned.includes('\0') || /[\r\n\t]/.test(cleaned)) {
    return null;
  }
  if (cleaned.startsWith('@') || URL_SCHEME_RE.test(cleaned)) {
    return null;
  }

  let normalized: string;
  const isAbs = path.isAbsolute(cleaned) || WINDOWS_DRIVE_RE.test(cleaned);
  if (isAbs) {
    if (input.repoPath === null) {
      return null;
    }
    const resolvedRepo = path.resolve(input.repoPath);
    const resolvedCandidate = path.resolve(cleaned);
    const rel = path.relative(resolvedRepo, resolvedCandidate);
    if (rel === '' || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    normalized = rel.split(path.sep).join('/');
  } else {
    normalized = cleaned.replace(/\\/g, '/').replace(/\/+/g, '/');
    while (normalized.startsWith('./')) {
      normalized = normalized.slice(2);
    }
    if (normalized.length > 1 && normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1);
    }
  }

  if (normalized.length === 0 || normalized === '.' || normalized === '..') {
    return null;
  }

  const segments = normalized.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '..' || seg === '.')) {
    return null;
  }

  // Exact metadata path already came from real tool calls / git diffs.
  if (input.metadataPathSet.has(normalized)) {
    return normalized;
  }

  // Require plausible path syntax.
  const looksLikePath =
    (segments.length >= 2 && segments.every((seg) => seg.length > 0)) ||
    BARE_FILENAME_WITH_EXT_RE.test(normalized);
  if (!looksLikePath || /\s/.test(normalized)) {
    return null;
  }

  // Must actually be referenced in the room transcript or metadata.
  if (!input.normalizedTranscriptCorpus.includes(normalized)) {
    return null;
  }

  // For repo-bound workspaces, require real contained existence on disk (no hallucinated or escaping paths).
  if (input.repoPath !== null) {
    if (input.realRepoPath === null) {
      return null;
    }
    const candidateAbs = path.resolve(input.realRepoPath, normalized);
    if (!isContainedInRealRoot(input.realRepoPath, candidateAbs)) {
      return null;
    }
  }

  return normalized;
}

/** Resolves the realpath of a workspace repo directory when available. */
export function resolveRealRepoPath(repoPath: string | null): string | null {
  if (repoPath === null || repoPath.trim().length === 0) {
    return null;
  }
  try {
    const st = fs.statSync(repoPath);
    if (!st.isDirectory()) {
      return null;
    }
    return fs.realpathSync(repoPath);
  } catch {
    return null;
  }
}

/** Builds a normalized forward-slash transcript corpus for verifying path mentions. */
export function buildNormalizedTranscriptCorpus(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    parts.push(msg.content.replace(/\\/g, '/'));
    for (const p of msg.metadata.inspectedFiles ?? []) {
      parts.push(p.replace(/\\/g, '/'));
    }
    for (const c of msg.metadata.changedFiles ?? []) {
      parts.push(c.path.replace(/\\/g, '/'));
    }
  }
  return parts.join('\n');
}

export function buildFallbackExtractionMeta(input: {
  readonly reasonCode: RequirementCardExtractionFailureReason;
  readonly error: string;
  readonly extractedAt: string;
  readonly adapterId?: AdapterId | null;
  readonly model?: string;
}): RequirementCardExtractionMeta {
  return {
    mode: 'fallback',
    ...(input.adapterId !== undefined ? { adapterId: input.adapterId } : {}),
    ...(input.model !== undefined && input.model.trim().length > 0 ? { model: input.model.trim() } : {}),
    reasonCode: input.reasonCode,
    error: sanitizeExtractionError(input.error, '需求卡结构化提取失败，已保留确定性基线。'),
    extractedAt: input.extractedAt,
  };
}
