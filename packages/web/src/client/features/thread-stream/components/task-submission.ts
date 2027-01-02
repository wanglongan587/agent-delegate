import type { Channel } from '@agent-delegate/contracts';
import type { PendingChannelSubmission } from '../model/chat-store-types.js';

const pending = new Map<string, { key: string; requestId: string }>();

// Keep the identity of an unacknowledged draft while switching views. A fresh
// draft gets a new identity even when its text is identical.
export function submissionIdentity(
  channel: Channel,
  submission: PendingChannelSubmission,
  targetTaskId: number | null | undefined,
  options: unknown[],
): { requestId?: string; targetTaskId?: number | null } {
  if (channel.type !== 'planner') return {};
  const key = JSON.stringify([
    submission.submittedVersion,
    submission.kind,
    targetTaskId === undefined ? 'auto' : targetTaskId,
    options,
  ]);
  const previous = pending.get(channel.id);
  const requestId = previous?.key === key ? previous.requestId : crypto.randomUUID();
  pending.set(channel.id, { key, requestId });
  return { requestId, ...(targetTaskId !== undefined ? { targetTaskId } : {}) };
}

export function acknowledgeSubmission(channelId: string, id: string | undefined) {
  if (pending.get(channelId)?.requestId === id) pending.delete(channelId);
}
