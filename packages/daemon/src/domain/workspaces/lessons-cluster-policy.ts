import * as C from '@agent-delegate/contracts';

export const SEEN_3X_DISTINCT_DAYS_THRESHOLD = 3;

export interface RawCorrectionSignal {
  readonly source: C.LessonSignalSource;
  readonly refId: string;
  readonly observedAt: string;
  readonly filePath?: string | null;
  readonly category?: string | null;
  readonly summary: string;
}

const SPECS = [
  'unref_timer|runtime_timer|Keep async wait timers refd until completion|Never call .unref() on bounded timeout timers awaiting Promises.|Remove .unref() on bounded timeout timers and clearTimeout in finally.|.unref(,unref_timer,event loop exited',
  'git_env_leak|git_isolation|Scrub repo-binding GIT_* env vars before nested git calls|Delete GIT_DIR, GIT_WORK_TREE, and GIT_INDEX_FILE in worktrees.|Scrub repo-binding GIT_* variables before spawning git in worktrees.|git_index_file,git_dir,git_work_tree,git_env_leak',
  'allow_paths_violation|scope_guardrail|Enforce allowPaths and readonlyPaths boundaries|Restrict edits to allowPaths and never modify locked readonlyPaths.|Keep edits inside allowPaths or update DAG scope via planner.|allow_paths,out-of-scope,readonly_path_locked',
  'layer_boundary_violation|architecture_boundary|Preserve hexagonal layer dependency direction|Keep domain/ and application/ free of Node I/O and upward imports.|Define a port interface in ports/ and inject adapter from composition/.|depcruise,daemon-application-no-node-io,layer boundary',
].map((row) => {
  const [key, cat, title, rule, fix, kws] = row.split('|') as string[];
  return { key: key!, cat: cat!, title: title!, rule: rule!, fix: fix!, kws: kws!.split(',') };
});

export const extractCalendarDay = (iso: string): string | null =>
  C.IsoTimestampSchema.safeParse(iso).success
    ? new Date(Date.parse(iso)).toISOString().slice(0, 10)
    : null;

function normPath(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || null;
}

const slug = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, 'hex')
    .replace(/\d+/g, 'n')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'general';

export function normalizeCorrectionSignal(raw: RawCorrectionSignal) {
  const [refId, summary] = [raw.refId.trim(), raw.summary.trim()];
  const day = refId && summary ? extractCalendarDay(raw.observedAt) : null;
  if (!day) return null;
  const filePath = normPath(raw.filePath);
  const text = `${raw.category ?? ''} ${summary} ${filePath ?? ''}`.toLowerCase();
  const hit = SPECS.find((sp) => sp.kws.some((kw) => text.includes(kw)));
  const category = hit ? hit.cat : raw.category?.trim() ? slug(raw.category) : raw.source;
  const patternKey = hit
    ? hit.key
    : `${raw.source}:${category}:${slug(filePath ?? summary)}`.slice(0, 96);
  const title = hit
    ? hit.title
    : `Recurring ${raw.source} on ${filePath ?? category}`.slice(0, 120);
  const ruleSummary = hit ? hit.rule : `Avoid ${category} corrections: ${summary.slice(0, 100)}`;
  const rootCause = hit ? hit.rule : summary.slice(0, 240);
  const sample: C.LessonSample = {
    source: raw.source,
    day,
    refId,
    filePath,
    summary,
    observedAt: raw.observedAt,
  };
  return { sample, patternKey, category, title, ruleSummary, rootCause };
}

export function buildDeterministicCheckScriptDraft(input: {
  readonly patternKey: string;
  readonly category: string;
  readonly title: string;
  readonly ruleSummary: string;
  readonly filePaths: readonly string[];
}) {
  const hit = SPECS.find((s) => s.key === input.patternKey);
  const howToFix = hit
    ? hit.fix
    : `Fix ${input.filePaths[0] ?? 'affected module'} to satisfy: ${input.ruleSummary}`;
  const target = input.filePaths[0] ?? 'packages/daemon/src';
  const suggestedCheckScript = [
    `// Check "${input.patternKey}" (${input.category})`,
    "import fs from 'node:fs';",
    `if (!fs.existsSync(${JSON.stringify(target)})) process.exit(0);`,
    `// Problem: ${input.title} — ${input.ruleSummary}`,
    `// How to fix: ${howToFix}`,
  ].join('\n');
  return { suggestedCheckScript, howToFix };
}

export function clusterCorrectionSignals(
  signals: readonly RawCorrectionSignal[],
  existing: readonly C.WorkspaceLesson[],
  options?: { readonly nowIso?: string; readonly maxSamplesPerLesson?: number },
) {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const maxSamples = Math.max(1, options?.maxSamplesPerLesson ?? 16);
  const byKey = new Map(existing.map((l) => [l.patternKey, l]));
  const grouped = new Map<string, NonNullable<ReturnType<typeof normalizeCorrectionSignal>>[]>();
  let normalizedCount = 0;
  for (const raw of signals) {
    const n = normalizeCorrectionSignal(raw);
    if (!n) continue;
    normalizedCount += 1;
    grouped.set(n.patternKey, [...(grouped.get(n.patternKey) ?? []), n]);
  }
  const drafts = [];
  const newlyPromotionReadyKeys: string[] = [];
  for (const [patternKey, list] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const ex = byKey.get(patternKey);
    const sMap = new Map((ex?.samples ?? []).map((p) => [`${p.source}:${p.refId}`, p]));
    for (const s of list) sMap.set(`${s.sample.source}:${s.sample.refId}`, s.sample);
    const samples = [...sMap.values()].sort(
      (a, b) => b.observedAt.localeCompare(a.observedAt) || a.refId.localeCompare(b.refId),
    );
    const days = new Set(ex?.distinctDays ?? []);
    const filePaths: string[] = [];
    for (const s of samples) {
      days.add(s.day);
      if (s.filePath !== null && !filePaths.includes(s.filePath)) filePaths.push(s.filePath);
    }
    const distinctDays = [...days].sort();
    let status: C.WorkspaceLessonStatus = 'observed';
    let promotedAt = ex?.promotedAt ?? null;
    let newlyPromoted = false;
    if (ex?.status === 'hardened' || ex?.status === 'dismissed') status = ex.status;
    else if (distinctDays.length >= SEEN_3X_DISTINCT_DAYS_THRESHOLD) {
      status = 'promotion_ready';
      if (ex?.status !== 'promotion_ready') {
        newlyPromoted = true;
        newlyPromotionReadyKeys.push(patternKey);
      }
      promotedAt = promotedAt ?? nowIso;
    }
    const rep = list[0]!;
    const title = ex?.title ?? rep.title;
    const category = ex?.category ?? rep.category;
    const ruleSummary = ex?.ruleSummary ?? rep.ruleSummary;
    const rootCause = ex && ex.rootCause.length > 0 ? ex.rootCause : rep.rootCause;
    const chk = buildDeterministicCheckScriptDraft({
      patternKey,
      category,
      title,
      ruleSummary,
      filePaths,
    });
    drafts.push({
      patternKey,
      title,
      category,
      ruleSummary,
      rootCause,
      ...chk,
      distinctDays,
      observationCount: Math.max(ex?.observationCount ?? 0, samples.length),
      status,
      samples: samples.slice(0, maxSamples),
      promotedAt,
      hardenedAt: ex?.hardenedAt ?? null,
      newlyPromoted,
    });
  }
  return { drafts, newlyPromotionReadyKeys, normalizedCount };
}

export function summarizePromptTelemetry(
  workspaceId: string,
  rows: readonly C.WorkspaceSkillTelemetry[],
): C.WorkspacePromptTelemetryResponse {
  let [totalMounts, totalReadHits] = [0, 0];
  const zombieSkillNames: string[] = [];
  for (const r of rows) {
    totalMounts += r.mountCount;
    totalReadHits += r.readHitCount;
    if (r.mountCount > 0 && r.readHitCount === 0) zombieSkillNames.push(r.skillName);
  }
  return {
    workspaceId,
    skills: [...rows],
    zombieSkillNames,
    totalMounts,
    totalReadHits,
    overallHitRate: totalMounts === 0 ? 0 : totalReadHits / totalMounts,
  };
}
