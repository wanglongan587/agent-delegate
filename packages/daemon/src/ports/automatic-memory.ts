import type {
  AutomaticMemoryEntry,
  AutomaticMemoryResponse,
  AutomaticMemorySettings,
} from '@agent-delegate/contracts';

export type MemorySource = AutomaticMemoryResponse['sources'][number];
export type MemoryInput = {
  seq: number;
  ref: number;
  kind: 'user' | 'agent' | 'plan' | 'verification' | 'lesson';
  text: string;
};
export type MemoryRecord = AutomaticMemoryEntry & {
  seq: number;
  topic: string;
  manual: boolean;
  priorVersion: number | null;
};
export type MemoryState = {
  settings: AutomaticMemorySettings;
  binding: string | null;
  learned: number;
  cursor: number;
  nextRunAt: string;
  lastRun: AutomaticMemoryResponse['lastRun'];
};
export type MemoryProposal = { seq: number; content: string; scope: 'workspace' | 'global' };
export interface MemoryBatch {
  first: number;
  last: number;
  at: string;
  binding: string;
  status: 'running' | 'saved' | 'uncertain' | 'completed' | 'failed' | 'skipped';
  result: MemoryProposal[];
}
export type MemoryVersion = {
  id: string;
  version: number;
  status: 'supplied' | 'omitted' | 'indexed';
};
export interface MemoryRepository {
  lastDelivery(ws: string): MemoryVersion[];
  findMessage(ws: string, messageId: number): MemoryInput | null;
  conflicts(): { workspaceId: string; entryId: string }[];
  atomic<T>(run: () => T): T;
  inputs(workspaceId: string, after: number, limit: number): MemoryInput[];
  latest(workspaceId: string, includeShared?: boolean): MemoryRecord[];
  previous(workspaceId: string, id: string, version: number): MemoryRecord | null;
  append(workspaceId: string, entry: MemoryRecord): void;
  state(workspaceId: string): MemoryState | null;
  saveState(workspaceId: string, state: MemoryState): void;
  pending(workspaceId: string): MemoryBatch | null;
  saveBatch(workspaceId: string, batch: MemoryBatch): void;
  delivered(workspaceId: string, sessionId: string, runId: string, versions: MemoryVersion[]): void;
  stale(sessionId: string, workspaceId: string): boolean;
}
export interface MemoryPrompt {
  blocks: { name: string; contentMd: string }[];
  freshSession: boolean;
  receipt: (runId: string, systemPrompt: string) => void;
}
export type MemoryExtractor = (
  source: MemorySource,
  prompt: string,
  signal: AbortSignal,
  authorize: () => boolean,
) => Promise<string | null>;
