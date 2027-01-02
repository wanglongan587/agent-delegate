import type { Message, RequirementClause } from '@agent-delegate/contracts';
import { buildRequirementClauses } from '../../domain/plan/spec-trace-policy.js';

interface DeterministicStructuredExtraction {
  readonly backgroundGoal?: string;
  readonly agreedDecisions: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly excludedScope: readonly string[];
  readonly relatedCodePaths: readonly string[];
  readonly sourceMessageIds: readonly number[];
  readonly clauses: readonly RequirementClause[];
}

const GOAL_LABELS = [
  '收敛需求',
  '最终需求',
  '需求目标',
  '背景目标',
  '最终目标',
  '收敛结论',
  '最终结论',
  '最终方案',
  'goal',
  'background',
] as const;

const AGREED_LABELS = [
  '已决',
  '已敲定决策',
  '已决事项',
  '达成一致',
  '共识决策',
  '核心不变量',
  'agreed',
  'agreed decisions',
] as const;

const ACCEPTANCE_LABELS = [
  '验收标准',
  '验收条件',
  '验收条款',
  'acceptance criteria',
  'acceptance',
] as const;

const VERIFY_CMD_LABELS = ['验收命令', '验证命令', 'verify command', 'oracle'] as const;

const EXCLUDED_LABELS = [
  '不做范围',
  '排除范围',
  '明确排除',
  '不修改范围',
  '不做',
  'excluded scope',
  'out of scope',
  'excluded',
] as const;

type SectionKind = 'goal' | 'agreed' | 'acceptance' | 'verify_cmd' | 'excluded';

const LABEL_MAP: ReadonlyArray<{ readonly kind: SectionKind; readonly labels: readonly string[] }> =
  [
    { kind: 'goal', labels: GOAL_LABELS },
    { kind: 'agreed', labels: AGREED_LABELS },
    { kind: 'acceptance', labels: ACCEPTANCE_LABELS },
    { kind: 'verify_cmd', labels: VERIFY_CMD_LABELS },
    { kind: 'excluded', labels: EXCLUDED_LABELS },
  ];

const ALL_LABELS_ESCAPED = LABEL_MAP.flatMap((g) => g.labels)
  .sort((a, b) => b.length - a.length)
  .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const SECTION_HEADER_RE = new RegExp(
  `(?:^|[\\n；;]|[-*•]\\s*|\\d+[.、)]\\s*)(${ALL_LABELS_ESCAPED.join('|')})\\s*[：:]\\s*`,
  'gi',
);

const PATH_TOKEN_RE =
  /(?:^|[\s`'"(（:：,，;；])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|css|rs|py|go|md|yml|yaml|sql))(?=$|[\s`'")），。；：,;])/g;

function classifyLabel(rawLabel: string): SectionKind | null {
  const lower = rawLabel.trim().toLowerCase();
  for (const group of LABEL_MAP) {
    if (group.labels.some((l) => l.toLowerCase() === lower)) {
      return group.kind;
    }
  }
  return null;
}

function cleanItemText(raw: string): string {
  return raw
    .trim()
    .replace(/^[-*•\d.)、\s]+/, '')
    .replace(/[。.;；]+$/, '')
    .trim();
}

function splitClauseItems(raw: string, kind: SectionKind): string[] {
  const trimmed = raw
    .trim()
    .replace(/[。.;；]+$/, '')
    .trim();
  if (trimmed.length === 0) return [];
  if (kind === 'verify_cmd') {
    return [`验收命令：${trimmed}`];
  }
  const byLines = trimmed
    .split(/\r?\n/)
    .map(cleanItemText)
    .filter((s) => s.length > 0);
  if (byLines.length > 1) {
    return byLines;
  }
  if (kind === 'goal') {
    return [trimmed];
  }
  // Keep comma-separated clauses intact when parentheses contain commas (e.g. applyDiscount(100, 20))
  const parts: string[] = [];
  let buf = '';
  let parenDepth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '(' || ch === '（') parenDepth += 1;
    else if ((ch === ')' || ch === '）') && parenDepth > 0) parenDepth -= 1;
    if (parenDepth === 0 && (ch === '；' || ch === ';' || ch === '，')) {
      const cleaned = cleanItemText(buf);
      if (cleaned.length > 0) parts.push(cleaned);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tail = cleanItemText(buf);
  if (tail.length > 0) parts.push(tail);
  return parts.length > 0 ? parts : [trimmed];
}

function appendMsgTag(text: string, msgId: number): string {
  if (new RegExp(`#${msgId}(?!\\d)`).test(text)) {
    return text;
  }
  return `${text} [#${msgId}]`;
}

function extractPaths(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(PATH_TOKEN_RE)) {
    const candidate = m[1]?.trim();
    if (!candidate || candidate.startsWith('http:') || candidate.startsWith('https:')) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

/**
 * Deterministically extracts explicit structured convergence fields (goal, acceptance criteria,
 * verify commands, excluded scope, agreed decisions, and `#msgId` attributions) from room messages.
 * Returns empty fields when messages contain only unstructured casual discussion.
 */
export function extractDeterministicStructuredFields(
  messages: readonly Message[],
): DeterministicStructuredExtraction {
  let latestGoal: string | undefined;
  const agreedDecisions: string[] = [];
  const acceptanceCriteria: string[] = [];
  const excludedScope: string[] = [];
  const relatedCodePaths: string[] = [];
  const sourceMessageIds = new Set<number>();

  const pushUnique = (target: string[], item: string): void => {
    if (item.length > 0 && !target.includes(item)) {
      target.push(item);
    }
  };

  for (const message of messages) {
    if (message.senderType === 'system') continue;
    const content = message.content;
    SECTION_HEADER_RE.lastIndex = 0;
    const matches: Array<{ kind: SectionKind; contentStart: number; matchStart: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = SECTION_HEADER_RE.exec(content)) !== null) {
      const kind = classifyLabel(m[1] ?? '');
      if (kind !== null) {
        matches.push({
          kind,
          matchStart: m.index,
          contentStart: m.index + m[0].length,
        });
      }
    }
    if (matches.length === 0) continue;

    sourceMessageIds.add(message.id);
    for (const p of extractPaths(content)) {
      pushUnique(relatedCodePaths, p);
    }

    for (let i = 0; i < matches.length; i += 1) {
      const cur = matches[i]!;
      const nextStart = matches[i + 1]?.matchStart ?? content.length;
      const rawValue = content.slice(cur.contentStart, nextStart);
      const items = splitClauseItems(rawValue, cur.kind);
      if (items.length === 0) continue;

      if (cur.kind === 'goal') {
        latestGoal = items.join('；');
      } else if (cur.kind === 'agreed') {
        for (const it of items) pushUnique(agreedDecisions, appendMsgTag(it, message.id));
      } else if (cur.kind === 'acceptance' || cur.kind === 'verify_cmd') {
        for (const it of items) pushUnique(acceptanceCriteria, appendMsgTag(it, message.id));
      } else if (cur.kind === 'excluded') {
        for (const it of items) pushUnique(excludedScope, appendMsgTag(it, message.id));
      }
    }
  }

  const orderedSourceIds = [...sourceMessageIds].sort((a, b) => a - b);
  const clauses = buildRequirementClauses({
    agreedDecisions,
    acceptanceCriteria,
    excludedScope,
    defaultMessageIds: orderedSourceIds,
  });

  return {
    ...(latestGoal !== undefined ? { backgroundGoal: latestGoal } : {}),
    agreedDecisions,
    acceptanceCriteria,
    excludedScope,
    relatedCodePaths,
    sourceMessageIds: orderedSourceIds,
    clauses,
  };
}
