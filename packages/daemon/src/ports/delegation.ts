import type { MessageChangedFileRef, TaskRoutingReceipt } from '@agent-delegate/contracts';

export interface DelegationStep {
  slot: string;
  channelId: string;
  workspaceId: string;
  attempt: string;
  revision: number;
  receipt: TaskRoutingReceipt;
  cwd: string;
  phase: 'writing' | 'verifying' | 'verified' | 'interrupted' | 'blocked' | 'repair';
  driverRunId?: string;
  processId?: string;
  planId?: string;
  subtaskId?: string;
  verifyCommand?: string | null;
  files?: MessageChangedFileRef[];
  digest?: string;
  exitCode?: number | null;
  reason?: string;
}
export interface DelegationLedger {
  list(channelId?: string): DelegationStep[];
  start(step: DelegationStep): boolean;
  advance(step: DelegationStep, patch: Partial<DelegationStep>): boolean;
  finish(step: DelegationStep): boolean;
}
