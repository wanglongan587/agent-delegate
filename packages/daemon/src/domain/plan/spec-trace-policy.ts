import crypto from 'node:crypto';
import type * as C from '@agent-delegate/contracts';

const TAG_RE = /(?:\[|\()?#(\d+)(?:\]|\))?/g;
const STRIP_RE = /\s*(?:\[|\()?#\d+(?:[\s,、]+#\d+)*(?:\]|\))?/g;
const PFX = { acceptance: 'acc', invariant: 'inv', excluded: 'exc' } as const;
const ESC_RE = /[.*+?^${}()|[\]\\]/g;
const idRe = (id: string) =>
  new RegExp(`(?:^|[^a-z0-9_])${id.replace(ESC_RE, '\\$&')}(?:$|[^a-z0-9_])`, 'i');
const normIds = (ids: readonly number[]) => [
  ...new Set(ids.filter((n) => Number.isSafeInteger(n) && n > 0)),
];
const normText = (s: string) =>
  s
    .replace(STRIP_RE, '')
    .toLowerCase()
    .replace(/[\s`"'.,:;!?()[\]{}，。；：！？（）【】]+/g, ' ')
    .trim();

export function extractClauseMessageIds(text: string, fallback: readonly number[] = []): number[] {
  const ids = normIds([...text.matchAll(TAG_RE)].map((m) => Number(m[1])));
  return ids.length > 0 ? ids : normIds(fallback);
}

export function buildRequirementClauses(input: {
  readonly agreedDecisions: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly excludedScope: readonly string[];
  readonly clauses?: readonly C.RequirementClause[];
  readonly defaultMessageIds: readonly number[];
}): C.RequirementClause[] {
  const fb = normIds(input.defaultMessageIds);
  const mk = (kind: C.RequirementClause['kind'], list: readonly string[] = []) =>
    list.map((text) => ({ kind, text }));
  const src: readonly Partial<C.RequirementClause>[] = input.clauses?.length
    ? input.clauses
    : [
        ...mk('acceptance', input.acceptanceCriteria),
        ...mk('invariant', input.agreedDecisions),
        ...mk('excluded', input.excludedScope),
      ];
  const usedIds = new Set<string>();
  const out: C.RequirementClause[] = [];
  for (const it of src) {
    const text = it.text?.trim() ?? '';
    const kind = it.kind!;
    if (!text) continue;
    const rawId = it.id?.trim() ?? '';
    let id = rawId;
    if (!id || usedIds.has(id)) {
      let n = 1;
      while (usedIds.has(`cl_${PFX[kind]}_${n}`)) n += 1;
      id = `cl_${PFX[kind]}_${n}`;
    }
    usedIds.add(id);
    const sourceMessageIds = it.sourceMessageIds?.length
      ? normIds(it.sourceMessageIds)
      : extractClauseMessageIds(text, fb);
    out.push({ id, kind, text, sourceMessageIds });
  }
  return out;
}

export function evaluateClauseTraceMatrix(input: {
  readonly card: C.RequirementCard | null;
  readonly subtasks: readonly C.Subtask[];
  readonly runs: readonly C.SubtaskRun[];
  readonly evaluatedAt?: string;
}): C.ClauseTraceMatrix | null {
  const { card, subtasks, runs } = input;
  if (!card) return null;
  const clauses = buildRequirementClauses({ ...card, defaultMessageIds: card.sourceMessageIds });
  const latest = new Map<string, C.SubtaskRun>();
  for (const r of runs) {
    if ((latest.get(r.subtaskId)?.attemptNumber ?? -1) <= r.attemptNumber)
      latest.set(r.subtaskId, r);
  }
  const rows: C.ClauseTraceRow[] = [];
  const inv: string[] = [];
  const acc: string[] = [];
  const exc: string[] = [];
  for (const cl of clauses) {
    if (cl.kind === 'excluded') {
      exc.push(cl.text);
      continue;
    }
    (cl.kind === 'invariant' ? inv : acc).push(cl.text);
    const needle = normText(cl.text);
    const re = idRe(cl.id);
    const matched = subtasks.filter((st) => {
      const exp = st.clauseIds ?? [];
      if (exp.length > 0) return exp.includes(cl.id);
      const hay = `${st.title} ${st.prompt}`;
      return re.test(hay) || (needle.length >= 4 && normText(hay).includes(needle));
    });
    const subtaskIds = matched.map((st) => st.id);
    const verifiedBySubtaskIds = matched
      .filter(
        (st) =>
          st.status === 'merged' ||
          (latest.get(st.id)?.status === 'completed' && latest.get(st.id)?.verifyExitCode === 0),
      )
      .map((st) => st.id);
    rows.push({
      clauseId: cl.id,
      kind: cl.kind,
      text: cl.text,
      sourceMessageIds: cl.sourceMessageIds,
      subtaskIds,
      verifiedBySubtaskIds,
      covered: subtaskIds.length > 0,
    });
  }
  const unmappedClauseIds = rows.filter((r) => !r.covered).map((r) => r.clauseId);
  const cmds = [...new Set(subtasks.map((s) => s.verifyCommand?.trim() ?? '').filter(Boolean))];
  return {
    requirementCardId: card.id,
    rows,
    unmappedClauseIds,
    coverageRatio: rows.length ? (rows.length - unmappedClauseIds.length) / rows.length : 1,
    restatement: {
      coreInvariants: inv,
      acceptanceCriteria: acc,
      excludedScope: exc,
      mechanicalOracle: cmds.join(' && ') || '人工复核 + 现有测试套件',
    },
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
  };
}

export function formatDeliberateDecisionsPromptBlock(decisions?: readonly C.DeliberateDecision[]) {
  const active = decisions?.filter((d) => d.status === 'active') ?? [];
  if (!active.length) return '';
  const fmt = (d: C.DeliberateDecision) =>
    [
      `- [${d.decisionKey}] ${d.title}`,
      d.rationale.trim() && `Rationale: ${d.rationale.trim()}`,
      d.rejectedAlternatives.length &&
        `Excluded alternatives: ${d.rejectedAlternatives.join('; ')}`,
      d.sourceMessageIds.length && `Refs: ${d.sourceMessageIds.map((id) => `#${id}`).join(', ')}`,
    ]
      .filter((x): x is string => Boolean(x))
      .join(' | ');
  return ['### Deliberate Decisions (Do Not Reverse)', ...active.map(fmt)].join('\n');
}

export function buildDeliberateDecisionKey(
  p: 'card_inv' | 'card_exc' | 'tournament_alt',
  t: string,
) {
  return `${p}_${crypto.createHash('sha256').update(t.trim(), 'utf8').digest('hex').slice(0, 10)}`;
}
