import type { ChannelTasksResponse, TaskRoutingGroup } from '@agent-delegate/contracts';
export interface TaskRequest {
  channelId: string;
  requestId: string;
  fingerprint: string;
  targetId: number | null;
  group: TaskRoutingGroup | null;
  bindingVersion: number;
  selectionVersion: number;
  messageId: number | null;
  queueId: string | null;
}
export interface TaskBindingsPort {
  running(channelId: string, runId: string): number | null;
  list(channelId: string): ChannelTasksResponse;
  request(channelId: string, key: string, queued?: boolean): TaskRequest | null;
  retarget(request: TaskRequest, version: number): void;
  record(request: TaskRequest): void;
  bind(
    channelId: string,
    taskId: number,
    version: number,
    group: TaskRoutingGroup,
    selectionVersion: number,
  ): void;
  correct(channelId: string, messageId: number, taskId: number, targetId: number | null): void;
}
