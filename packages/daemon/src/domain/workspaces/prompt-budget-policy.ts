import { getUtf8ByteLength } from '@agent-delegate/contracts';

export const MIN_PROMPT_SOFT_BUDGET_BYTES = 4096;
export const DEFAULT_PROMPT_SOFT_BUDGET_BYTES = 6144;
export const MAX_PROMPT_SOFT_BUDGET_BYTES = 8192;
export const DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES = 512;

const OFFLOADABLE_SECTION_PRIORITY = ['scenarioMemory', 'workspaceMemory', 'agentMemo'] as const;

const ESTIMATED_OFFLOADED_SECTION_BYTES = DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES + 128;

const TRUNCATION_NOTICE =
  '[Truncated above prompt budget; read full content via On-Demand Reference Index.]';

interface PromptBudgetSkillEntry {
  readonly name: string;
  readonly sandboxSkillMdPath: string;
  readonly sandboxSkillDir?: string;
  readonly skillMdPath?: string;
  readonly sourceDir?: string;
}

type OnDemandRoutingEntryKind = 'workspace_memory' | 'agent_memo' | 'repo_doc' | 'skill';

interface OnDemandRoutingEntry {
  readonly kind: OnDemandRoutingEntryKind;
  readonly label: string;
  readonly path: string;
}

interface BuildOnDemandRoutingIndexInput {
  readonly workspaceMemoryPath?: string | undefined;
  readonly agentMemoPath?: string | undefined;
  readonly onDemandDocs?: readonly string[] | undefined;
  readonly mountedSkills?: readonly PromptBudgetSkillEntry[] | undefined;
}

interface EvaluatePromptBudgetInput {
  readonly sectionBytes: Readonly<Record<string, number>>;
  readonly softBudgetBytes?: number;
  readonly mountedSkills?: readonly PromptBudgetSkillEntry[];
  readonly onDemandDocs?: readonly string[];
  readonly workspaceMemoryPath?: string;
  readonly agentMemoPath?: string;
}

export interface PromptBudgetReport {
  readonly systemPromptBytes: number;
  readonly rawSectionBytes: number;
  readonly softBudgetBytes: number;
  readonly overBudget: boolean;
  readonly excessBytes: number;
  readonly offloadedSections: readonly string[];
  readonly routingIndexEntries: readonly OnDemandRoutingEntry[];
  readonly mountedSkillNames: readonly string[];
  readonly mountedSkillPaths: readonly string[];
  readonly onDemandDocPaths: readonly string[];
}

interface SkillReadHitRateEntry {
  readonly name: string;
  readonly hitCount: number;
  readonly matchedPaths: readonly string[];
  readonly unused: boolean;
}

interface SkillReadHitRateSummary {
  readonly mountCount: number;
  readonly hitSkillCount: number;
  readonly totalReadHits: number;
  readonly hitRate: number;
  readonly unusedSkillNames: readonly string[];
  readonly skills: readonly SkillReadHitRateEntry[];
}

export function clampPromptSoftBudgetBytes(raw?: number): number {
  if (!Number.isFinite(raw)) {
    return DEFAULT_PROMPT_SOFT_BUDGET_BYTES;
  }
  return Math.min(
    MAX_PROMPT_SOFT_BUDGET_BYTES,
    Math.max(MIN_PROMPT_SOFT_BUDGET_BYTES, Math.trunc(raw as number)),
  );
}

export function buildOnDemandRoutingIndex(
  input: BuildOnDemandRoutingIndexInput,
): readonly OnDemandRoutingEntry[] {
  const entries: OnDemandRoutingEntry[] = [];
  const seen = new Set<string>();

  const pushUnique = (kind: OnDemandRoutingEntryKind, label: string, rawPath?: string): void => {
    if (rawPath === undefined) {
      return;
    }
    const cleanPath = rawPath.trim();
    const cleanLabel = label.trim();
    if (cleanPath.length === 0 || cleanLabel.length === 0) {
      return;
    }
    const dedupeKey = `${kind}:${cleanPath}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    entries.push({ kind, label: cleanLabel, path: cleanPath });
  };

  pushUnique('workspace_memory', 'workspace-memory', input.workspaceMemoryPath);
  pushUnique('agent_memo', 'agent-memo', input.agentMemoPath);

  for (const docPath of input.onDemandDocs ?? []) {
    pushUnique('repo_doc', docPath, docPath);
  }

  for (const skill of input.mountedSkills ?? []) {
    pushUnique('skill', skill.name, skill.sandboxSkillMdPath);
  }

  return entries;
}

export function formatOnDemandRoutingIndexMarkdown(
  entries: readonly OnDemandRoutingEntry[],
  fallbackNote?: string,
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'skill') {
      lines.push(`- [skill:${entry.label}] ${entry.path}`);
    } else {
      lines.push(`- [${entry.label}] ${entry.path}`);
    }
  }
  if (lines.length === 0 && fallbackNote !== undefined && fallbackNote.trim().length > 0) {
    lines.push(`- [budget-guardrail] ${fallbackNote.trim()}`);
  }
  if (lines.length === 0) {
    return '';
  }
  return `## On-Demand Reference Index\n\n${lines.join('\n')}`;
}

function sliceUtf8Prefix(text: string, safeMax: number): string {
  let usedBytes = 0;
  let out = '';
  for (const ch of text) {
    const chBytes = getUtf8ByteLength(ch);
    if (usedBytes + chBytes > safeMax) {
      break;
    }
    out += ch;
    usedBytes += chBytes;
  }
  const lastNewline = out.lastIndexOf('\n');
  if (lastNewline > Math.floor(out.length / 2)) {
    return out.slice(0, lastNewline).trimEnd();
  }
  return out.trimEnd();
}

export function capInlineMarkdownProse(
  markdown: string,
  maxBytes: number = DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES,
): string {
  const trimmed = markdown.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const safeMax = Math.max(0, Math.trunc(maxBytes));
  if (getUtf8ByteLength(trimmed) <= safeMax) {
    return trimmed;
  }
  if (safeMax === 0) {
    return TRUNCATION_NOTICE;
  }
  const prefix = sliceUtf8Prefix(trimmed, safeMax);
  return prefix.length > 0 ? `${prefix}\n\n${TRUNCATION_NOTICE}` : TRUNCATION_NOTICE;
}

export function evaluatePromptBudget(input: EvaluatePromptBudgetInput): PromptBudgetReport {
  const softBudgetBytes = clampPromptSoftBudgetBytes(input.softBudgetBytes);
  let rawSectionBytes = 0;
  for (const value of Object.values(input.sectionBytes)) {
    if (Number.isFinite(value) && value > 0) {
      rawSectionBytes += Math.trunc(value);
    }
  }

  const routingIndexEntries = buildOnDemandRoutingIndex({
    workspaceMemoryPath: input.workspaceMemoryPath,
    agentMemoPath: input.agentMemoPath,
    onDemandDocs: input.onDemandDocs,
    mountedSkills: input.mountedSkills,
  });

  const overBudget = rawSectionBytes > softBudgetBytes;
  const excessBytes = overBudget ? rawSectionBytes - softBudgetBytes : 0;

  const offloadedSections: string[] = [];
  if (overBudget) {
    const routingIndexBytes = getUtf8ByteLength(
      formatOnDemandRoutingIndexMarkdown(routingIndexEntries),
    );
    const targetSectionBudget = Math.max(0, softBudgetBytes - routingIndexBytes);
    const candidates = OFFLOADABLE_SECTION_PRIORITY.map((key, priority) => {
      const raw = input.sectionBytes[key];
      const bytes = raw !== undefined && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
      return { key, priority, bytes };
    })
      .filter((entry) => entry.bytes > ESTIMATED_OFFLOADED_SECTION_BYTES)
      .sort((a, b) => b.bytes - a.bytes || a.priority - b.priority);

    let projectedBytes = rawSectionBytes;
    for (const candidate of candidates) {
      if (projectedBytes <= targetSectionBudget) {
        break;
      }
      offloadedSections.push(candidate.key);
      projectedBytes -= candidate.bytes - ESTIMATED_OFFLOADED_SECTION_BYTES;
    }
  }

  const mountedSkillNames: string[] = [];
  const mountedSkillPaths: string[] = [];
  const seenSkillNames = new Set<string>();
  const seenSkillPaths = new Set<string>();
  for (const skill of input.mountedSkills ?? []) {
    const cleanName = skill.name.trim();
    const cleanPath = skill.sandboxSkillMdPath.trim();
    if (cleanName.length > 0 && !seenSkillNames.has(cleanName)) {
      seenSkillNames.add(cleanName);
      mountedSkillNames.push(cleanName);
    }
    if (cleanPath.length > 0 && !seenSkillPaths.has(cleanPath)) {
      seenSkillPaths.add(cleanPath);
      mountedSkillPaths.push(cleanPath);
    }
  }

  const onDemandDocPaths: string[] = [];
  const seenDocs = new Set<string>();
  for (const docPath of input.onDemandDocs ?? []) {
    const cleanDoc = docPath.trim();
    if (cleanDoc.length > 0 && !seenDocs.has(cleanDoc)) {
      seenDocs.add(cleanDoc);
      onDemandDocPaths.push(cleanDoc);
    }
  }

  return {
    systemPromptBytes: rawSectionBytes,
    rawSectionBytes,
    softBudgetBytes,
    overBudget,
    excessBytes,
    offloadedSections,
    routingIndexEntries,
    mountedSkillNames,
    mountedSkillPaths,
    onDemandDocPaths,
  };
}

function normalizeMatchPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const withoutExtendedPrefix = trimmed.startsWith('\\\\?\\') ? trimmed.slice(4) : trimmed;
  let normalized = withoutExtendedPrefix.replace(/\\/g, '/');
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function parentDirOf(normalizedPath: string): string {
  const idx = normalizedPath.lastIndexOf('/');
  return idx > 0 ? normalizedPath.slice(0, idx) : '';
}

export function computeSkillReadHitRates(
  mounts: readonly PromptBudgetSkillEntry[],
  readToolPaths: readonly string[],
): SkillReadHitRateSummary {
  const dedupedMounts: PromptBudgetSkillEntry[] = [];
  const seenNames = new Set<string>();
  for (const mount of mounts) {
    const cleanName = mount.name.trim();
    if (cleanName.length === 0 || seenNames.has(cleanName)) {
      continue;
    }
    seenNames.add(cleanName);
    dedupedMounts.push({ ...mount, name: cleanName });
  }

  const normalizedReads: Array<{ readonly raw: string; readonly norm: string }> = [];
  for (const rawRead of readToolPaths) {
    const rawTrimmed = rawRead.trim();
    const norm = normalizeMatchPath(rawTrimmed);
    if (norm.length > 0) {
      normalizedReads.push({ raw: rawTrimmed, norm });
    }
  }

  const skills: SkillReadHitRateEntry[] = [];
  let hitSkillCount = 0;
  let totalReadHits = 0;
  const unusedSkillNames: string[] = [];

  for (const mount of dedupedMounts) {
    const exactFiles = new Set<string>();
    const dirPrefixes = new Set<string>();

    for (const candidateFile of [mount.sandboxSkillMdPath, mount.skillMdPath]) {
      if (candidateFile !== undefined) {
        const normFile = normalizeMatchPath(candidateFile);
        if (normFile.length > 0) {
          exactFiles.add(normFile);
          const parent = parentDirOf(normFile);
          if (parent.length > 0) {
            dirPrefixes.add(parent);
          }
        }
      }
    }

    for (const candidateDir of [mount.sandboxSkillDir, mount.sourceDir]) {
      if (candidateDir !== undefined) {
        const normDir = normalizeMatchPath(candidateDir);
        if (normDir.length > 0) {
          dirPrefixes.add(normDir);
        }
      }
    }

    let hitCount = 0;
    const matchedPaths: string[] = [];
    const seenMatched = new Set<string>();

    for (const read of normalizedReads) {
      let matched = exactFiles.has(read.norm);
      if (!matched) {
        for (const dir of dirPrefixes) {
          if (read.norm === dir || read.norm.startsWith(`${dir}/`)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) {
        hitCount += 1;
        if (!seenMatched.has(read.raw)) {
          seenMatched.add(read.raw);
          matchedPaths.push(read.raw);
        }
      }
    }

    const unused = hitCount === 0;
    if (unused) {
      unusedSkillNames.push(mount.name);
    } else {
      hitSkillCount += 1;
      totalReadHits += hitCount;
    }

    skills.push({
      name: mount.name,
      hitCount,
      matchedPaths,
      unused,
    });
  }

  const mountCount = skills.length;
  const hitRate = mountCount === 0 ? 0 : hitSkillCount / mountCount;

  return {
    mountCount,
    hitSkillCount,
    totalReadHits,
    hitRate,
    unusedSkillNames,
    skills,
  };
}
