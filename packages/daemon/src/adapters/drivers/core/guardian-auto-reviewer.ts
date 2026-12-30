import { z } from 'zod/v4';
import type * as C from '@agent-delegate/contracts';
import { GuardianReviewVerdictSchema } from '@agent-delegate/contracts';
import * as P from '../../../domain/runs/quota-governor-policy.js';
import type * as QG from '../../../ports/quota-governor.js';

export const MAX_GUARDIAN_TIMEOUT_MS = 3000;
const VerdictPayload = z.object({
  verdict: GuardianReviewVerdictSchema,
  reason: z.string().trim().min(1),
});
type ReviewerOpts = { invoker: QG.GuardianModelInvoker; timeoutMs?: number; nowMs?: () => number };

function parseVerdict(raw: string) {
  let c = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(raw.trim())?.[1]?.trim() ?? raw.trim();
  const [s, e] = [c.indexOf('{'), c.lastIndexOf('}')];
  if (!(c.startsWith('{') && c.endsWith('}')) && s >= 0 && e > s) c = c.slice(s, e + 1);
  return VerdictPayload.parse(JSON.parse(c) as unknown);
}

export class GuardianAutoReviewer implements QG.GuardianAutoReviewerPort {
  private readonly timeoutMs: number;
  constructor(private readonly opts: ReviewerOpts) {
    this.timeoutMs = Math.min(MAX_GUARDIAN_TIMEOUT_MS, Math.max(50, opts.timeoutMs ?? 3000));
  }

  async review(
    inp: QG.GuardianReviewInput,
    signal?: AbortSignal,
  ): Promise<C.GuardianReviewDecision> {
    const now = this.opts.nowMs ?? (() => Date.now());
    const t0 = now();
    const out = (
      verdict: C.GuardianReviewVerdict,
      reason: string,
      id: C.AdapterId | null = null,
      model: string | null = null,
    ): C.GuardianReviewDecision => ({
      verdict,
      reason,
      latencyMs: Math.max(0, Math.trunc(now() - t0)),
      reviewerAdapterId: id,
      reviewerModel: model,
    });
    if (signal?.aborted) return out('uncertain', 'Guardian review aborted.');
    const ctl = new AbortController();
    const onExt = () => ctl.abort(new Error('Aborted.'));
    signal?.addEventListener('abort', onExt, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      const paths = inp.targetPaths.slice(0, 12).join(', ') || '(none)';
      const prompt = `[GuardianAutoReviewer] Output ONLY JSON {"verdict":"allow"|"deny"|"uncertain","reason":"..."}.\nTool: ${inp.toolName} (${inp.category}) CWD: ${inp.cwd ?? '(none)'}\nDesc: ${inp.description.slice(0, 300)}\nPaths: ${paths}\nCmd: ${inp.command?.slice(0, 400) ?? '(none)'}`;
      const abortP = new Promise<never>((_r, rej) => {
        const fire = () => ctl.abort(new Error(`Timed out after ${this.timeoutMs}ms.`));
        timer = setTimeout(fire, this.timeoutMs);
        timer.unref?.();
        ctl.signal.addEventListener('abort', () => rej(ctl.signal.reason), { once: true });
      });
      const res = await Promise.race([
        this.opts.invoker({ prompt, timeoutMs: this.timeoutMs, signal: ctl.signal }),
        abortP,
      ]);
      const p = parseVerdict(res.rawText);
      return out(p.verdict, p.reason, res.adapterId ?? null, res.model ?? null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return out('uncertain', `GuardianAutoReviewer fallback: ${msg.slice(0, 180)}`);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onExt);
    }
  }
}

export interface GuardianInflightHandle {
  abort: AbortController;
  timer: NodeJS.Timeout;
  runId: string;
  sessionId: string;
}

export function launchGuardianAutoReview(p: {
  reviewer: QG.GuardianAutoReviewerPort;
  req: QG.GuardianReviewInput & P.GuardianAutoReviewEligibilityInput;
  hasPending: (id: string) => boolean;
  inflightMap: Map<string, GuardianInflightHandle>;
  onCancel: (id: string) => void;
  onAllowOnce: (id: string, reason: string) => void;
}): void {
  const { req } = p;
  if (!p.hasPending(req.requestId) || !P.isGuardianAutoReviewEligible(req).eligible) return;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('Timed out.')), MAX_GUARDIAN_TIMEOUT_MS);
  timer.unref?.();
  p.inflightMap.set(req.requestId, { abort, timer, runId: req.runId, sessionId: req.sessionId });
  void p.reviewer
    .review(req, abort.signal)
    .then((d) => {
      if (!abort.signal.aborted && p.hasPending(req.requestId) && d.verdict === 'allow')
        p.onAllowOnce(req.requestId, `[GuardianAutoReviewer] ${d.reason} (${d.latencyMs}ms)`);
    })
    .catch(() => {})
    .finally(() => p.onCancel(req.requestId));
}
