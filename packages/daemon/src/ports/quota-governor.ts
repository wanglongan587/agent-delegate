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

type TurnUsage = {
  adapterId: C.AdapterId;
  inputTokens: number;
  outputTokens: number;
  timestampMs?: number;
};
type RlSignal = {
  adapterId: C.AdapterId;
  resetsAt?: string | null;
  usedPercent5h?: number;
  blocked?: boolean;
  timestampMs?: number;
};

export interface QuotaGovernorPort {
  recordTurnUsage(i: TurnUsage): void;
  recordRateLimitSignal(i: RlSignal): void;
  recordGatewayHeaders(i: { adapterId: C.AdapterId; headers: Hdr; timestampMs?: number }): void;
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
