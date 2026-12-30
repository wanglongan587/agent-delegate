import type { Message, ExecutionPlan } from '@agent-delegate/contracts';
import type { MessagesRepositoryPort } from '../../ports/repositories.js';
import type { DriverImageAttachment } from '../../ports/agent-driver.js';
import { taskHistory } from './delegation-record.js';

export function activity(
  repo: MessagesRepositoryPort,
  channelId: string,
  filter: { taskId?: number; planId?: string; latestUser?: boolean } = {},
): Message[] {
  return (
    repo.listDelegation?.(channelId, filter) ??
    repo.listByChannel?.(channelId) ??
    repo.listRecent(channelId, 500)
  );
}
export function taskMessagesFor(repo: MessagesRepositoryPort, channelId: string, taskId: number) {
  return taskHistory(activity(repo, channelId, { taskId }), channelId, taskId).filter(
    (m) => m.senderType === 'agent' || m.senderType === 'user',
  );
}
export function planTask(repo: MessagesRepositoryPort, plan: ExecutionPlan) {
  return activity(repo, plan.plannerChannelId, { planId: plan.id }).find(
    (m) =>
      m.channelId === plan.plannerChannelId &&
      m.senderType === 'system' &&
      m.metadata.planId === plan.id &&
      m.metadata.sourceTaskId,
  );
}
export function latestTask(repo: MessagesRepositoryPort, channelId: string) {
  const user = activity(repo, channelId, { latestUser: true }).findLast(
    (m) => m.senderType === 'user' && !m.metadata.offstage,
  );
  return user?.metadata.routingReceipt?.taskMessageId ?? user?.id;
}

export function materials(messages: readonly Message[], images: readonly DriverImageAttachment[]) {
  const expected = new Map(
    messages.flatMap((m) => (m.metadata.attachments ?? []).map((a) => [a.id, a.name] as const)),
  );
  const missing = [...expected]
    .filter(([id]) => !images.some((i) => i.id === id))
    .map(([, name]) => name);
  return missing.length
    ? '\n【附件缺失】' +
        missing.join('、') +
        '。无法查看这些原图。不可假定其内容，依赖原图的步骤须等待补齐。'
    : '';
}

export function taskBrief(messages: readonly Message[], lookup = false) {
  const lines = [
    '当前任务。请以用户最新限制为准，历史答复和检查结果仅作为资料。' +
      (lookup
        ? '可通过 read_task_record({messageId}) 回查原文，includeVerification 可读取上次验证日志。'
        : ''),
  ];
  for (const m of messages) {
    const r = m.metadata.routingReceipt;
    const files = m.metadata.changedFiles?.map((f) => f.status + ' ' + f.path);
    lines.push(
      '#' +
        m.id +
        ' ' +
        m.senderType +
        ' ' +
        (m.senderType === 'user' ? m.content : m.content.slice(0, 2400)),
    );
    if (files?.length) lines.push('变更 ' + files.join('、'));
    if (r?.reviewState)
      lines.push(
        '复核 ' +
          r.reviewState +
          '，验证 ' +
          (r.verification ?? 'unknown') +
          '，版本 ' +
          (r.changeDigest ?? '待核对'),
      );
  }
  return lines.join('\n');
}
