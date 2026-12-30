import type {
  CharacterizationReceipt,
  HoldoutSuiteReceipt,
  RedCheckReceipt,
  VerificationTaskKind,
} from '@agent-delegate/contracts';

export interface VerifyReadonlyPathsOptions {
  readonly readonlyPaths?: readonly string[];
}

export interface RunRedCheckInput {
  readonly planId: string;
  readonly title: string;
  readonly summary: string;
  readonly repoPath: string;
  readonly integrationWorktreePath?: string | null;
  readonly baseRef: string;
  readonly headRef: string;
  readonly changedPaths: readonly string[];
  readonly verifyCommand: string | null;
  readonly worktreeInclude?: readonly string[];
  readonly workspaceId?: string;
  readonly hasCharacterizationBaseline?: boolean;
  readonly hasHoldoutSuite?: boolean;
  readonly commandTimeoutMs?: number;
}

export interface RunHoldoutSuiteInput {
  readonly planId: string;
  readonly workspaceId: string;
  readonly integrationWorktreePath: string;
  readonly commandTimeoutMs?: number;
}

export interface RunCharacterizationInput {
  readonly planId: string;
  readonly workspaceId: string;
  readonly integrationWorktreePath: string;
  readonly commandTimeoutMs?: number;
}

export interface VerificationRunnerPort {
  runRedCheck(input: RunRedCheckInput): Promise<{
    readonly taskKind: VerificationTaskKind;
    readonly receipt: RedCheckReceipt;
  }>;
  runHoldoutSuite(input: RunHoldoutSuiteInput): Promise<HoldoutSuiteReceipt>;
  runCharacterization(input: RunCharacterizationInput): Promise<CharacterizationReceipt>;
}
