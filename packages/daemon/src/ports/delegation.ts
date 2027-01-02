import type { MessageChangedFileRef, TaskRoutingReceipt } from '@agent-delegate/contracts';

export interface DelegationStep {
  slot: string;
  channelId: string;
  workspaceId: string;
  attempt: string;
  revision: number;
  receipt: TaskRoutingReceipt;
  cwd: string;
  phase:
    'writing' | 'verify_ready' | 'verifying' | 'verified' | 'interrupted' | 'blocked' | 'repair';
  driverRunId?: string;
  processId?: string;
  verifyPid?: number;
  baseCommit?: string | null;
  allowPaths?: string[];
  unresolvedCalls?: string[];
  awaitingReceipt?: boolean;
  confirmedCalls?: string[];
  planId?: string;
  subtaskId?: string;
  verifyCommand?: string | null;
  files?: MessageChangedFileRef[];
  digest?: string;
  exitCode?: number | null;
  reason?: string;
}
export interface DelegationLedger {
  previous?(channelId: string, slot: string, attempt: string): DelegationStep | undefined;
  list(channelId?: string): DelegationStep[];
  start(step: DelegationStep): boolean;
  advance(step: DelegationStep, patch: Partial<DelegationStep>): boolean;
  finish(step: DelegationStep): boolean;
}
