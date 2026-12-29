import type { HighRiskDiffFuseReport } from '@agent-delegate/contracts';

export interface WorktreeSlotEnv {
  readonly slot: number;
  readonly portOffset: number;
  readonly tmpDir: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface WorktreeSlotIsolationPort {
  getWorktreeSlotEnv(worktreePath: string): WorktreeSlotEnv;
  acquireWorkspaceCompileLock(workspaceId: string): Promise<() => void>;
}

export interface RunIntegrationVerifyGateInput {
  readonly planId: string;
  readonly workspaceId?: string;
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly integrationBranch: string;
  readonly integrationWorktreePath: string;
  readonly integrationVerifyCommand?: string | null;
  readonly commandTimeoutMs?: number;
}

export type RunIntegrationVerifyGateResult =
  | {
      readonly outcome: 'passed';
      readonly newBaseCommit: string;
      readonly integrationHeadSha: string;
      readonly mainMerged: boolean;
      readonly verifyExitCode: number | null;
      readonly verifyOutputTail: string;
    }
  | {
      readonly outcome: 'merge_conflict';
      readonly conflictFiles: readonly string[];
      readonly conflictDetails: string;
    }
  | {
      readonly outcome: 'high_risk_blocked';
      readonly newBaseCommit: string;
      readonly integrationHeadSha: string;
      readonly fuseReport: HighRiskDiffFuseReport;
    }
  | {
      readonly outcome: 'verify_failed';
      readonly newBaseCommit: string;
      readonly integrationHeadSha: string;
      readonly exitCode: number;
      readonly outputTail: string;
    };

export interface IntegrationVerifyGatePort {
  runIntegrationVerifyGate(
    input: RunIntegrationVerifyGateInput,
  ): Promise<RunIntegrationVerifyGateResult>;
}
