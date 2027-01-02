import { createHash, randomUUID } from 'node:crypto';
import type {
  ChangeChannelTaskRequest,
  Channel,
  PlannerChannel,
  PostChannelMessageRequest,
  QueueChannelMessageRequest,
  Message,
} from '@agent-delegate/contracts';
import type { TaskRoutingGroupsRepositoryPort } from '../../ports/repositories-plans.js';
import type { TaskRequest } from '../../ports/task-bindings.js';
import type { ChannelsRepositoryPort } from '../../ports/repositories-channels.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { taskTarget } from '../../domain/routing/task-target.js';
import type { TaskClassifier } from './task-classifier.js';

function conflict(message: string): never {
  throw new DaemonServiceError(409, 'TASK_CONFLICT', message);
}
type Submission = PostChannelMessageRequest | QueueChannelMessageRequest;
export class ChannelTasks {
  constructor(
    private repo: TaskRoutingGroupsRepositoryPort,
    private channels: Pick<ChannelsRepositoryPort, 'findById'>,
    private classify?: TaskClassifier,
  ) {}
  private channel(id: string) {
    const c = this.channels.findById(id);
    if (!c) throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', '找不到此对话。');
    return c;
  }
  running(channelId: string, runId: string) {
    return this.repo.tasks.running(channelId, runId);
  }
  list(channelId: string) {
    return this.repo.tasks.list(this.channel(channelId).id);
  }
  change(id: string, input: ChangeChannelTaskRequest) {
    const c = this.channel(id);
    return this.repo.atomic(() => {
      const current = this.repo.tasks.list(id);
      if (c.type !== 'planner' && input.action !== 'retarget')
        return conflict('群聊不支持切换任务。');
      if (input.action === 'retarget') {
        const item = current.queued?.find((q) => q.queueItemId === input.queueItemId);
        if (!item || item.version !== input.expectedVersion) return conflict('排队请求已更新。');
        if (c.type !== 'planner' && (!item.legacyUnconfirmed || input.targetTaskId !== null))
          return conflict('只能核对升级前的群聊请求。');
        if (item.legacyUnconfirmed && !input.confirmReviewed)
          return conflict('请先核对旧请求尚未执行。');
        if (
          input.targetTaskId !== null &&
          !current.tasks.some((t) => t.taskId === input.targetTaskId)
        )
          return conflict('目标任务不在本对话。');
        const old = this.repo.tasks.request(id, input.queueItemId, true);
        const group =
          c.type !== 'planner'
            ? null
            : input.targetTaskId === null
              ? this.repo.findActive(c.workspaceId).group
              : this.repo.forTask(c.workspaceId, input.targetTaskId);
        if (!group && !item.legacyUnconfirmed) return conflict('请先确认分工。');
        this.repo.tasks.retarget(
          {
            channelId: id,
            requestId: old?.requestId ?? randomUUID(),
            fingerprint: old?.fingerprint ?? randomUUID(),
            targetId: input.targetTaskId,
            bindingVersion:
              current.tasks.find((t) => t.taskId === input.targetTaskId)?.version ?? 1,
            group,
            selectionVersion: this.repo.library(c.workspaceId).version,
            messageId: null,
            queueId: input.queueItemId,
          },
          item.version,
        );
        return this.list(id);
      }
      const task = current.tasks.find((t) => t.taskId === input.taskId);
      if (task?.version !== input.expectedVersion) return conflict('任务已更新，请核对最新进度。');
      const ws = c.workspaceId;
      const group =
        input.action === 'switch'
          ? this.repo.findActive(ws).group
          : this.repo.forTask(ws, input.taskId);
      if (!group) return conflict('请先确认分工。');
      if (input.action === 'correct') {
        if (
          input.targetTaskId !== null &&
          !current.tasks.some((t) => t.taskId === input.targetTaskId)
        )
          return conflict('目标任务不在本对话。');
        if (
          input.targetTaskId === null &&
          !current.tasks.some((t) => t.taskId === input.messageId)
        ) {
          const active = this.repo.findActive(ws).group;
          if (!active) return conflict('请先确认分工。');
          this.repo.tasks.bind(id, input.messageId, 1, active, this.repo.library(ws).version);
        }
        this.repo.tasks.correct(id, input.messageId, input.taskId, input.targetTaskId);
      }
      this.repo.tasks.bind(
        id,
        input.taskId,
        task.version + 1,
        group,
        this.repo.library(ws).version,
      );
      return this.list(id);
    });
  }
  async prepare(c: PlannerChannel, input: Submission, queueId?: string): Promise<TaskRequest> {
    const channelId = c.id;
    const requestId = input.requestId ?? randomUUID();
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const old = this.repo.tasks.request(channelId, queueId ?? requestId, !!queueId);
    if (old) {
      if (!queueId && old.fingerprint !== fingerprint)
        return conflict('同一提交编号不能用于不同输入。');
      return old;
    }
    const active = this.repo.findActive(c.workspaceId).group;
    const selectionVersion = this.repo.library(c.workspaceId).version;
    const { tasks, corrections } = this.repo.tasks.list(channelId);
    let targetId = input.targetTaskId;
    if (targetId === undefined) {
      targetId = active?.classifierConfig.sources ? taskTarget(input.content.trim(), tasks) : null;
      if (targetId === undefined) {
        const corrected = corrections.at(-1);
        if (
          corrected &&
          corrected.messageId >= (tasks[0]?.taskId ?? 0) &&
          /^(继续|接着|再|上一步|按这个|改成)/.test(input.content.trim())
        )
          targetId = corrected.targetTaskId;
        else targetId = await this.classify?.(c.workspaceId, input.content, tasks.slice(0, 8));
      }
    }
    if (targetId === undefined)
      throw new DaemonServiceError(
        409,
        'TASK_AMBIGUOUS',
        '请选择要接续的任务，或作为新任务发送。',
        { details: { tasks } },
      );
    if (targetId !== null && !tasks.some((t) => t.taskId === targetId))
      return conflict('无法核对目标任务的归属与原方案。');
    const group = targetId === null ? active : this.repo.forTask(c.workspaceId, targetId);
    return {
      channelId,
      requestId,
      fingerprint,
      targetId,
      group,
      selectionVersion,
      bindingVersion: tasks.find((t) => t.taskId === targetId)?.version ?? 1,
      messageId: null,
      queueId: queueId ?? null,
    };
  }
  async enqueue<T extends { queueItemId: string }>(
    channel: Channel,
    input: QueueChannelMessageRequest,
    enqueue: () => T,
  ) {
    if (channel.type !== 'planner') return enqueue();
    const req = await this.prepare(channel, input);
    return this.repo.atomic(() => {
      if (this.repo.tasks.request(channel.id, req.requestId))
        return conflict('该请求已提交，不会重复排队。');
      const result = enqueue();
      this.repo.tasks.record({ ...req, queueId: result.queueItemId });
      return result;
    });
  }
  record(req: TaskRequest, message: Message) {
    if (req.group && req.targetId === null)
      this.repo.tasks.bind(req.channelId, message.id, 1, req.group, req.selectionVersion);
    this.repo.tasks.record({ ...req, messageId: message.id });
  }
}
