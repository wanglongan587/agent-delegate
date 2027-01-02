import { redactSecrets } from '../../domain/security/log-redaction.js';
import type {
  ExecutionPlan,
  Message,
  PlannerChannel,
  ReadTaskRecordInput,
  ReadTaskRecordOutput,
} from '@agent-delegate/contracts';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import type {
  MessagesRepositoryPort,
  ExecutionPlansRepositoryPort,
  SubtasksRepositoryPort,
  SubtaskRunsRepositoryPort,
} from '../../ports/repositories.js';
import { planTask, taskMessagesFor } from './task-context.js';

// Resolve once at the MCP boundary, before any awaited worktree setup or other
// channel activity. A later message must never take ownership of this run.
export function taskOrigin(
  repo: MessagesRepositoryPort,
  channel: PlannerChannel,
  session: ActiveMcpSessionPort,
): { sourceTaskId?: number } {
  const id = session.taskMessageId;
  if (id === undefined) return {};
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    session.mcpSessionRole !== 'planner' ||
    session.abortController.signal.aborted ||
    session.workspaceId !== channel.workspaceId ||
    session.channelId !== channel.id ||
    !taskMessagesFor(repo, channel.id, id).some(
      (m) =>
        m.id === id &&
        m.channelId === channel.id &&
        m.senderType === 'user' &&
        !m.metadata.offstage,
    )
  )
    throw new Error('当前规划会话与原始任务、频道或工作区不匹配。');
  return { sourceTaskId: id };
}

export function planReferences(repo: MessagesRepositoryPort, plan: ExecutionPlan): Message[] {
  const link = planTask(repo, plan);
  const taskId = link?.metadata.sourceTaskId;
  if (!link || !taskId) return [];
  return taskMessagesFor(repo, plan.plannerChannelId, taskId).filter(
    (m) => m.id < link.id && (m.senderType === 'user' || m.senderType === 'agent'),
  );
}
export function readTaskRecord(
  ctx: {
    messagesRepo: MessagesRepositoryPort;
    executionPlansRepo: ExecutionPlansRepositoryPort;
    subtasksRepo: SubtasksRepositoryPort;
    subtaskRunsRepo: SubtaskRunsRepositoryPort;
  },
  input: ReadTaskRecordInput,
  session: ActiveMcpSessionPort,
): ReadTaskRecordOutput {
  const subtask = session.subtaskId ? ctx.subtasksRepo.findById(session.subtaskId) : null;
  const runs = subtask ? ctx.subtaskRunsRepo.listBySubtask(subtask.id) : [];
  const run = runs.at(-1);
  const plan = subtask ? ctx.executionPlansRepo.findById(subtask.planId) : null;
  if (
    !subtask ||
    !plan ||
    run?.status !== 'running' ||
    !session.processRunId ||
    session.processRunId !== run.processRunId ||
    session.mcpSessionRole !== 'executor' ||
    session.abortController.signal.aborted ||
    subtask.status !== 'running' ||
    session.workspaceId !== plan.workspaceId ||
    session.channelId !== plan.plannerChannelId ||
    !session.agentId ||
    session.agentId !== subtask.assigneeRosterId
  )
    throw new Error('Task record unavailable for this execution.');
  const messages = planReferences(ctx.messagesRepo, plan).filter(
    (m) => input.messageId === undefined || m.id === input.messageId,
  );
  if (input.messageId !== undefined && !messages.length)
    throw new Error('Message is not part of the assigned task.');
  const prior = input.includeVerification
    ? runs
        .slice(0, -1)
        .findLast(
          (r) =>
            r.subtaskId === subtask.id &&
            r.status !== 'running' &&
            (r.verifyExitCode != null || r.verifyOutputTail),
        )
    : undefined;
  return {
    ...(prior
      ? {
          previousVerification: {
            runId: prior.id,
            exitCode: prior.verifyExitCode,
            output: redactSecrets(prior.verifyOutputTail ?? '', {
              secrets: [session.token],
              maxLength: 4096,
            }),
          },
        }
      : {}),
    planId: plan.id,
    subtaskId: subtask.id,
    assignment: subtask.prompt,
    allowPaths: [...subtask.allowPaths],
    verifyCommand: subtask.verifyCommand,
    messages: messages.map((m) => ({
      id: m.id,
      sender: m.senderType === 'user' ? 'user' : 'agent',
      content: input.messageId ? m.content : m.content.slice(0, 220),
      attachments: m.metadata.attachments?.map((a) => a.name) ?? [],
      changedPaths: m.metadata.changedFiles?.map((f) => f.path) ?? [],
      ...(input.messageId
        ? {
            evidence: {
              runId: m.metadata.runId,
              review: m.metadata.routingReceipt?.reviewState,
              digest: m.metadata.routingReceipt?.changeDigest,
              verification: m.metadata.routingReceipt?.verification,
              files: (m.metadata.changedFiles ?? []).map(({ path, status, added, removed }) => ({
                path,
                status,
                added,
                removed,
              })),
            },
          }
        : {}),
    })),
  };
}
