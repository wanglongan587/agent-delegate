import path from 'node:path';
import type * as C from '@agent-delegate/contracts';
import { isGitMetadataPath } from '../allow-paths/path-policy.js';
import { evaluateHighRiskDiffFuse } from '../plans/high-risk-diff-fuse.js';

export const SLIDING_WINDOW_5H_MS = 5 * 60 * 60 * 1000;
export const ECO_USAGE_THRESHOLD_PERCENT = 80;
export const DEFAULT_5H_TURN_BUDGET = 100;
export const DEFAULT_5H_TOKEN_BUDGET = 1_000_000;
export interface SlidingWindowTurnSample {
  timestampMs: number;
  inputTokens: number;
  outputTokens: number;
}

export function estimateSlidingWindowUsagePercent(
  turns: readonly SlidingWindowTurnSample[],
  o: { nowMs?: number; windowMs?: number; turnBudget?: number; tokenBudget?: number } = {},
): number {
  const now = o.nowMs ?? Date.now();
  const cut = now - Math.max(1, o.windowMs ?? SLIDING_WINDOW_5H_MS);
  let [cnt, tok] = [0, 0];
  const nn = (v: number) => (Number.isFinite(v) ? Math.max(0, v) : 0);
  for (const s of turns) {
    if (!Number.isFinite(s.timestampMs) || s.timestampMs < cut || s.timestampMs > now) continue;
    cnt += 1;
    tok += nn(s.inputTokens) + nn(s.outputTokens);
  }
  const tb = Math.max(1, o.turnBudget ?? DEFAULT_5H_TURN_BUDGET);
  const kb = Math.max(1, o.tokenBudget ?? DEFAULT_5H_TOKEN_BUDGET);
  return Math.round(Math.min(100, Math.max(0, Math.max(cnt / tb, tok / kb) * 100)) * 100) / 100;
}

export function evaluateQuotaGovernorDecision(i: {
  engineStatuses: readonly C.EngineQuotaStatus[];
  primaryAdapters?: readonly C.AdapterId[];
  enabledAdapters?: readonly C.AdapterId[];
  requestedMode?: C.QuotaGovernorMode;
  requestedMaxParallel?: number;
  highRiskOrCoreTask?: boolean;
  evaluatedAt?: string;
}): C.QuotaGovernorDecision {
  const cap = Math.max(1, Math.trunc(i.requestedMaxParallel ?? 4));
  const evaluatedAt = i.evaluatedAt ?? new Date().toISOString();
  const sts = i.engineStatuses;
  const pri = new Set(i.primaryAdapters?.length ? i.primaryAdapters : sts.map((s) => s.adapterId));
  const en = i.enabledAdapters ? new Set(i.enabledAdapters) : null;
  const hot = (s: C.EngineQuotaStatus) =>
    s.blocked || s.usedPercent5h >= ECO_USAGE_THRESHOLD_PERCENT;
  const trig = [
    ...new Set(sts.filter((s) => pri.has(s.adapterId) && hot(s)).map((s) => s.adapterId)),
  ];
  const fly = i.requestedMode === 'max_flywheel';
  if (trig.length === 0 && i.requestedMode !== 'eco') {
    return {
      mode: fly ? 'max_flywheel' : 'balanced',
      maxParallel: cap,
      allowMultiVoteReview: fly || i.highRiskOrCoreTask === true,
      offloadReadOnlyReviewTo: null,
      triggeredByAdapters: [],
      reason: fly ? 'Max-Flywheel.' : 'Balanced.',
      evaluatedAt,
    };
  }
  const rel = sts.filter((s) => !en || en.has(s.adapterId));
  const cmp = (a: C.EngineQuotaStatus, b: C.EngineQuotaStatus) =>
    +pri.has(a.adapterId) - +pri.has(b.adapterId) ||
    a.usedPercent5h - b.usedPercent5h ||
    a.adapterId.localeCompare(b.adapterId);
  const off = rel.filter((s) => !trig.includes(s.adapterId) && !hot(s)).sort(cmp);
  const maxParallel = rel.length > 0 && rel.every((s) => s.blocked) ? 0 : Math.min(cap, 2);
  const reason = trig.length ? `Eco: ${trig.join(', ')} >=80% 5h or blocked.` : 'Eco requested.';
  return {
    mode: 'eco',
    maxParallel,
    allowMultiVoteReview: false,
    offloadReadOnlyReviewTo: off[0]?.adapterId ?? null,
    triggeredByAdapters: trig,
    reason,
    evaluatedAt,
  };
}

export function computeGovernorAdapterParallelLimit(i: {
  adapterId: C.AdapterId;
  requestedCap: number;
  decision: C.QuotaGovernorDecision;
  engineStatuses: readonly C.EngineQuotaStatus[];
}): number {
  const s = i.engineStatuses.find((e) => e.adapterId === i.adapterId);
  if (s?.blocked) return 0;
  const cap = Math.max(0, Math.min(i.requestedCap, i.decision.maxParallel));
  return !s || s.usedPercent5h < ECO_USAGE_THRESHOLD_PERCENT
    ? cap
    : Math.min(cap, s.usedPercent5h >= 85 ? 1 : 2);
}

export interface GuardianAutoReviewEligibilityInput {
  trustMode?: C.TrustMode;
  bypassSessionCache?: boolean;
  readOnly?: boolean;
  disableAllTools?: boolean;
  workspaceBound?: boolean;
  category: C.ToolCategory;
  toolName: string;
  cwd?: string;
  targetPaths?: readonly string[];
  cwdPaths?: readonly string[];
  command?: string | null;
  rawInput?: unknown;
}

const SENSITIVE_RE =
  /daemon_token|AGENT_DELEGATE_STATE_DIR|(?:^|[\\/'"`\s])(?:holdout-suites|holdout-sandboxes|characterization)(?:[\\/'"`\s]|$)/i;
const PATH_KEY_RE =
  /^(?:file_?path|paths?|target_?(?:file|path)|absolute_?path|directory_?path|search_?path|notebook_?path|(?:old|new)_?path|source|dest(?:ination)?|dir(?:ectory)?|cwd|workdir|working_?directory)$/i;
const BASH_RISKS = [
  /\b(?:curl|wget)\b[^|\r\n]*\|\s*(?:sh|bash|zsh|dash|pwsh|powershell|python|python3|node|perl|ruby)\b/i,
  /(?:^|[\s"'`/\\>])(?:\.github\/|\.env(?=$|[\s.'"`/\\])|(?:package\.json|pnpm-lock\.yaml|Dockerfile|CODEOWNERS)\b)|\bnpm\s+pkg\s+set\b/i,
  /\bchmod\s+(?:[ugoa]*\+x|[0-7]*[1357][0-7]{0,2})\b|\bgit\s+push\b[^\r\n]*(?:--force|-f)\b|\brm\s+-[rRfF]*[rR][rRfF]*\s+(?:\/|~\/|\$HOME\b)/,
  /(?:>|>>)\s*[^\s]*(?:\.env|\.git)\b|\$\([^)]*(?:\.env|\.git)[^)]*\)|`[^`]*(?:\.env|\.git)[^`]*`/i,
];
const GIT_CMD_RE = /(?:^|[\\/'"`\s])\.git(?:[\\/$:'"`\s]|$)/i;
const isWin = (v: string) => /^[A-Za-z]:(?:[\\/]|$)/.test(v) || v.startsWith('\\\\');
const badSeg = (p: string) =>
  p === '~' || /^~[\\/]/.test(p) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p);
const badTxt = (s: string) =>
  s.includes('\0') || s.trim() !== s || badSeg(s) || SENSITIVE_RE.test(s);

function relPosix(cwd: string, tgt: string): { ok: boolean; rel: string } {
  const ops = isWin(cwd) || isWin(tgt) ? path.win32 : path.posix;
  const ac = ops.resolve(cwd);
  const abs = ops.isAbsolute(tgt) || isWin(tgt) ? ops.resolve(tgt) : ops.resolve(ac, tgt);
  const r = ops.relative(ac, abs);
  const ok = r === '' || (r !== '..' && !r.startsWith(`..${ops.sep}`) && !ops.isAbsolute(r));
  return { ok, rel: r.split(ops.sep).join('/') };
}

const badCmdTok = (cmd: string, cwd: string) =>
  cmd.split(/[\s|;&<>()'"`=]+/).some((t) => badSeg(t) || !relPosix(cwd, t).ok);

function inspectRaw(val: unknown, depth = 0): string | null {
  if (depth > 4) return null;
  if (typeof val === 'string')
    return val.includes('\0') ? 'NUL.' : SENSITIVE_RE.test(val) ? 'Sensitive.' : null;
  if (typeof val !== 'object' || val === null) return null;
  for (const [k, fv] of Object.entries(val as Record<string, unknown>)) {
    if (PATH_KEY_RE.test(k)) {
      for (const s of typeof fv === 'string' ? [fv] : Array.isArray(fv) ? fv : []) {
        if (typeof s === 'string' && (badTxt(s) || isGitMetadataPath(s))) return 'Unsafe raw path.';
      }
    }
    const err = inspectRaw(fv, depth + 1);
    if (err !== null) return err;
  }
  return null;
}

const deny = (rejectReason: string) => ({ eligible: false as const, rejectReason });

export function isGuardianAutoReviewEligible(i: GuardianAutoReviewEligibilityInput): {
  eligible: boolean;
  rejectReason?: string;
} {
  if (i.trustMode !== 'strict') return deny('Requires strict mode.');
  if (i.bypassSessionCache || i.readOnly || i.disableAllTools || i.workspaceBound === false)
    return deny('Ineligible session.');
  const rawErr = inspectRaw(i.rawInput);
  if (rawErr !== null) return deny(rawErr);
  const { cwd } = i;
  if (cwd !== undefined ? badTxt(cwd) : i.category !== 'mcp' && i.category !== 'other')
    return deny('Invalid cwd.');
  const tps = i.targetPaths ?? [];
  for (const p of [...tps, ...(i.cwdPaths ?? [])]) {
    if (!p.length || badTxt(p) || isGitMetadataPath(p)) return deny('Unsafe path.');
    if (cwd !== undefined && !relPosix(cwd, p).ok) return deny('Path outside cwd.');
  }
  const cmd = i.command ?? null;
  if (cmd !== null && (cmd.includes('\0') || SENSITIVE_RE.test(cmd) || GIT_CMD_RE.test(cmd)))
    return deny('Protected command.');
  if (
    i.category === 'bash' &&
    (!tps.length || !cmd?.trim() || BASH_RISKS.some((r) => r.test(cmd)) || badCmdTok(cmd, cwd!))
  )
    return deny('Ineligible bash.');
  if (i.category === 'edit') {
    const ef = tps.flatMap((p) => [
      { path: p.replace(/\\/g, '/') },
      { path: relPosix(cwd!, p).rel },
    ]);
    if (
      !tps.length ||
      ef.some((f) => /(?:^|\/)codeowners$/i.test(f.path)) ||
      evaluateHighRiskDiffFuse({ diffRevisionKey: 'g', files: ef }).triggered
    )
      return deny('Ineligible edit.');
  }
  return { eligible: true };
}
