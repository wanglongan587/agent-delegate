import type {
  ExecutionPlan,
  Message,
  PlannerChannel,
  PlannerWakeupTrigger,
  RosterAgent,
  Subtask,
  SubtaskStatus,
  TaskRoutingGroup,
} from '@agent-delegate/contracts';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type { SubtaskRunsRepositoryPort as SubtaskRunsRepository } from '../../ports/repositories.js';
import { buildDeltaTranscript } from '../../domain/room/room-turn-prompt.js';
import type { DriverImageAttachment } from '../../ports/agent-driver.js';
import { maybeAutoGenerateChannelTitle } from '../workspaces/auto-title.js';
import type { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';

export function loadMessagesAfter(
  messagesRepo: MessagesRepository,
  channelId: string,
  afterMsgId: number,
): Message[] {
  const all: Message[] = [];
  let cursor = afterMsgId;
  for (;;) {
    const page = messagesRepo.listAfterId(channelId, cursor, 500, { fields: 'content_only' });
    if (page.length === 0) {
      break;
    }
    all.push(...page);
    if (page.length < 500) {
      break;
    }
    cursor = page[page.length - 1]!.id;
  }
  return all;
}

export function resolveTurnImagesFromAttachments(
  channelAttachments: Pick<ChannelAttachmentService, 'getAttachment'> | undefined,
  channelId: string,
  messages: readonly Message[],
): DriverImageAttachment[] {
  if (channelAttachments === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const images: DriverImageAttachment[] = [];
  for (const msg of messages) {
    const atts = msg.metadata.attachments;
    if (!atts || atts.length === 0) {
      continue;
    }
    for (const att of atts) {
      if (seen.has(att.id)) {
        continue;
      }
      const resolved = channelAttachments.getAttachment(channelId, att.id);
      if (resolved !== null) {
        seen.add(att.id);
        images.push({
          id: resolved.id,
          name: resolved.name,
          mimeType: resolved.mimeType,
          filePath: resolved.filePath,
          sizeBytes: resolved.sizeBytes,
        });
      }
    }
  }
  return images;
}

export function maybeAutoTitlePlannerChannel(
  ctx: Pick<
    DagOrchestratorContext,
    'channelsRepo' | 'workspacesRepo' | 'messagesRepo' | 'now' | 'safePublish'
  >,
  channelId: string,
): void {
  try {
    const current = ctx.channelsRepo.findById(channelId);
    const workspaceName =
      current !== null ? (ctx.workspacesRepo.findById(current.workspaceId)?.name ?? null) : null;
    maybeAutoGenerateChannelTitle({
      channelsRepo: ctx.channelsRepo,
      messagesRepo: ctx.messagesRepo,
      channelId,
      now: ctx.now,
      workspaceName,
      publish: (channel) => {
        ctx.safePublish({
          event_type: 'channel.updated',
          workspace_id: channel.workspaceId,
          channel_id: channel.id,
          created_at: channel.updatedAt,
          payload: { channel },
        });
      },
    });
  } catch {
    // Auto-title is best-effort and must never fail a completed turn.
  }
}

export function buildPlannerWakeupPrompt(
  subtaskRunsRepo: SubtaskRunsRepository,
  input: {
    readonly channel: PlannerChannel;
    readonly plan: ExecutionPlan | null;
    readonly subtasks: readonly Subtask[];
    readonly triggers: readonly PlannerWakeupTrigger[];
    readonly changedSubtaskIds: readonly string[];
    readonly notes: readonly string[];
    readonly unseenMessages: readonly Message[];
    readonly agentNamesById: ReadonlyMap<string, string>;
    readonly hasPlannerMcp?: boolean;
    readonly effectiveCwd?: string | null;
    readonly orchestratorReadOnly?: boolean;
    readonly routingGroup?: TaskRoutingGroup | null;
    readonly rosterAgents?: readonly RosterAgent[];
  },
): string {
  const lines: string[] = [
    `[Planner Wakeup] Triggers: ${input.triggers.join(', ')}`,
    `Channel: "${input.channel.title}" (${input.channel.id})`,
  ];
  if (input.effectiveCwd !== undefined && input.effectiveCwd !== null) {
    lines.push(`Working Directory: ${input.effectiveCwd}`);
  }

  if (input.plan !== null) {
    const counts = new Map<SubtaskStatus, number>();
    for (const st of input.subtasks) {
      counts.set(st.status, (counts.get(st.status) ?? 0) + 1);
    }
    const countsSummary = [...counts.entries()].map(([k, v]) => `${k}=${v}`).join(', ');
    lines.push(
      `Active Plan: "${input.plan.title}" (${input.plan.id}) | status=${input.plan.status}${countsSummary.length > 0 ? ` | subtasks: ${countsSummary}` : ''}`,
    );
    if (input.plan.integrationWorktreePath !== null) {
      lines.push(`Integration Worktree: ${input.plan.integrationWorktreePath}`);
    }

    const changedSet = new Set(input.changedSubtaskIds);
    const changedSubtasks = input.subtasks.filter(
      (s) =>
        changedSet.has(s.id) ||
        s.status === 'awaiting_review' ||
        s.status === 'merge_conflict' ||
        s.status === 'failed' ||
        s.status === 'rate_limited',
    );
    if (changedSubtasks.length > 0) {
      lines.push('', '### Subtask Attention Delta');
      for (const st of changedSubtasks) {
        const runs = subtaskRunsRepo.listBySubtask(st.id);
        const latestRun = runs[runs.length - 1] ?? null;
        const parts = [`- [${st.status}] ${st.id} ("${st.title}")`];
        if (latestRun?.verifyExitCode !== null && latestRun?.verifyExitCode !== undefined) {
          parts.push(`verifyExitCode=${latestRun.verifyExitCode}`);
        }
        if (latestRun && latestRun.outOfScopePaths.length > 0) {
          parts.push(`outOfScope=[${latestRun.outOfScopePaths.join(', ')}]`);
        }
        if (st.latestSummary !== null && st.latestSummary.trim().length > 0) {
          const firstLine = st.latestSummary.trim().split(/\r?\n/)[0]!.slice(0, 180);
          parts.push(`summary="${firstLine}"`);
        }
        lines.push(parts.join(' | '));
      }
    }
  } else {
    lines.push('Active Plan: none');
  }

  if (input.orchestratorReadOnly === true && input.hasPlannerMcp !== false) {
    const specialists = (input.rosterAgents ?? []).filter((a) => a.enabled && !a.canDelegate);
    if (specialists.length > 0) {
      lines.push('', '### Available Team Specialists');
      for (const sp of specialists) {
        const perm =
          (sp.permissionMode ?? 'workspace_write') === 'readonly_review'
            ? 'readonly_review'
            : 'workspace_write';
        const modelLabel = sp.model ? `${sp.adapterId}/${sp.model}` : sp.adapterId;
        const when = sp.specialtySummary.trim() || sp.displayName;
        lines.push(
          `- \`${sp.id}\` | ${sp.monogram ?? 'SP'} ${sp.displayName} | ${modelLabel} | ${perm} | whenToUse: ${when}`,
        );
      }
    }

    if (input.routingGroup !== undefined && input.routingGroup !== null) {
      const activeRules = input.routingGroup.rules
        .filter((r) => r.enabled)
        .sort((a, b) => a.priority - b.priority);
      if (activeRules.length > 0) {
        lines.push('', `### Active Task Routing Group ("${input.routingGroup.name}")`);
        activeRules.forEach((rule, idx) => {
          const targets = rule.targetRoleIds
            .map((id) => input.agentNamesById.get(id) ?? id)
            .join(' -> ');
          const reviewer = rule.verifyReviewerRoleId
            ? ` | post-verify=${input.agentNamesById.get(rule.verifyReviewerRoleId) ?? rule.verifyReviewerRoleId}`
            : '';
          lines.push(
            `- #${idx + 1} "${rule.name}": targets=[${targets}] | mode=${rule.executionMode}${reviewer}`,
          );
        });
      }
    }
  }

  if (input.notes.length > 0) {
    lines.push('', '### Wakeup Notes');
    for (const note of input.notes) {
      lines.push(`- ${note}`);
    }
  }

  if (input.unseenMessages.length > 0) {
    lines.push('', '### Unseen Channel Messages');
    lines.push(buildDeltaTranscript(input.unseenMessages, input.agentNamesById));
  }

  lines.push(
    '',
    '### Instructions',
    input.orchestratorReadOnly === true && input.hasPlannerMcp !== false
      ? 'You are the Main Planner running in STRICT READ-ONLY ORCHESTRATION MODE (`readOnly: true`). You may inspect code with read-only tools (Read/Grep/Glob), and you MUST NOT edit or write files directly. Break down multi-module work and delegate every implementation or review task to the matching specialist above via Planner MCP tools (`delegate_subtask` with non-overlapping `allowPaths` for parallel lightweight tasks—use `isolationPreference: "local"` for small scoped changes when a separate integration branch is unnecessary—or `propose_plan` for structured multi-step DAGs; use `inspect_subtask`, `review_subtask`, `submit_final_delivery` to complete delivery).'
      : input.hasPlannerMcp !== false
        ? 'Handle reads, edits, and commands directly in the working directory (`cwd`) as your primary workflow. For multi-specialty parallel work or structured DAG execution, you may optionally use Planner MCP tools (`list_roster_agents`, `delegate_subtask`, `propose_plan`, `update_plan_dag`, `inspect_subtask`, `review_subtask`, `submit_final_delivery`).'
        : 'Handle reads, edits, and commands directly in the working directory (`cwd`) and reply concisely with your findings or completed changes.',
  );

  return lines.join('\n');
}
