import type * as C from '@agent-delegate/contracts';

type Hdr = Readonly<Record<string, string | readonly string[] | undefined>> | Headers;
type ProbeOpts = { timeoutMs?: number; signal?: AbortSignal };

export interface MultiEngineQuotaProbePort {
  probeAllEngines(opts?: ProbeOpts): Promise<readonly C.EngineQuotaStatus[]>;
  probeEngine(id: C.AdapterId, opts?: ProbeOpts): Promise<C.EngineQuotaStatus>;
}

export interface EvaluateQuotaGovernorPortInput {
  primaryAdapters?: readonly C.AdapterId[];
  enabledAdapters?: readonly C.AdapterId[];
  requestedMode?: C.QuotaGovernorMode;
  requestedMaxParallel?: number;
  highRiskOrCoreTask?: boolean;
  forceRefresh?: boolean;
}

type BaseSig = { adapterId: C.AdapterId; timestampMs?: number };

export interface QuotaGovernorPort {
  recordTurnUsage(i: BaseSig & { inputTokens: number; outputTokens: number }): void;
  recordRateLimitSignal(
    i: BaseSig & { resetsAt?: string | null; usedPercent5h?: number; blocked?: boolean },
  ): void;
  recordGatewayHeaders(i: BaseSig & { headers: Hdr }): void;
  getEngineStatuses(o?: { forceRefresh?: boolean }): Promise<readonly C.EngineQuotaStatus[]>;
  evaluateDecision(input?: EvaluateQuotaGovernorPortInput): Promise<C.QuotaGovernorDecision>;
  invalidateCache(): void;
}

export type GuardianModelInvoker = (req: {
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<{ rawText: string; adapterId?: C.AdapterId; model?: string | null }>;

export interface GuardianReviewInput {
  requestId: string;
  runId: string;
  sessionId: string;
  adapterId: C.AdapterId;
  toolName: string;
  category: C.ToolCategory;
  description: string;
  targetPaths: readonly string[];
  cwdPaths?: readonly string[];
  command: string | null;
  cwd?: string;
  rawInput?: unknown;
}

export interface GuardianAutoReviewerPort {
  review(input: GuardianReviewInput, signal?: AbortSignal): Promise<C.GuardianReviewDecision>;
}
