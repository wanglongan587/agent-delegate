import type {
  DeliberateDecision,
  ExecutionPlan,
  Message,
  PlannerChannel,
  PlannerWakeupTrigger,
  RequirementCard,
  RosterAgent,
  Subtask,
  SubtaskRun,
  SubtaskStatus,
  TaskRoutingGroup,
} from '@agent-delegate/contracts';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type { SubtaskRunsRepositoryPort as SubtaskRunsRepository } from '../../ports/repositories.js';
import { formatDeliberateDecisionsPromptBlock } from '../../domain/plan/spec-trace-policy.js';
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
    readonly deliberateDecisions?: readonly DeliberateDecision[];
    readonly staleSessionRecovery?: boolean;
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
        s.status === 'blocked_escalated' ||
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

    if (input.staleSessionRecovery) {
      const p = input.plan;
      lines.push(
        '',
        '### Compact Plan State Snapshot (Stale-Session Recovery)',
        `Plan: ${p.id} | title="${p.title}" | status=${p.status} | targetBranch=${p.targetBranch ?? 'local'} | integrationBranch=${p.integrationBranch ?? 'local'}${p.baseRef ? ` | baseRef=${p.baseRef}` : ''}`,
      );
      for (const st of input.subtasks) {
        const lr = subtaskRunsRepo.listBySubtask(st.id).at(-1);
        const runPart = lr
          ? `attempt=${lr.attemptNumber}:${lr.status}${lr.verifyExitCode !== null ? `(exit=${lr.verifyExitCode})` : ''}`
          : 'unrun';
        lines.push(
          `- [${st.status}] ${st.id} ("${st.title}") | deps=[${st.dependsOn.join(',') || 'none'}] | allowPaths=[${st.allowPaths.join(',') || '*'}] | ${runPart}`,
        );
      }
    }
  } else {
    lines.push('Active Plan: none');
    if (input.staleSessionRecovery) {
      lines.push(
        '### Compact Plan State Snapshot (Stale-Session Recovery)',
        'No active execution plan.',
      );
    }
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
      if (input.routingGroup.classifierConfig.sources) {
        const workers = input.routingGroup.rules.filter(
          (r) => r.enabled && ['team_execute', 'team_test'].includes(r.id),
        );
        lines.push(
          '### 委派范围',
          '只把开发和测试交给对应列表中的角色，禁止创建临时执行角色。请按用户原话交接限制、选定方案、已有修改与验证证据。疑难问题由你定位，执行与验证分别交给对应角色。在已授权范围内持续推进，只有目标歧义、架构取舍或需要额外授权才询问用户。',
          ...workers.map((r) => r.name + ' → ' + r.targetRoleIds.join(' / ')),
        );
      }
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

  const decisionsBlock = formatDeliberateDecisionsPromptBlock(input.deliberateDecisions);
  if (decisionsBlock.length > 0) {
    lines.push('', decisionsBlock);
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

export function buildSubtaskExecutorPrompt(input: {
  readonly subtask: Subtask;
  readonly requirementCard?: RequirementCard | null;
  readonly deliberateDecisions?: readonly DeliberateDecision[];
  readonly isFreshContextReset?: boolean;
  readonly diffStatLines?: readonly string[];
  readonly latestPriorRun?: SubtaskRun | null;
}): string {
  const { subtask: st, requirementCard: rc = null, isFreshContextReset: reset = false } = input;
  const scope = st.allowPaths.length
    ? `- You MUST only create, modify, or delete files within allowPaths: ${st.allowPaths.join(', ')}. Any edit outside these paths will fail verification.`
    : `- No allowPaths restriction is set; keep all edits confined to ${st.subtaskWorktreePath ? 'this subtask worktree.' : 'the workspace directory.'}`;
  const out = [
    `Subtask ID: ${st.id}`,
    `Title: ${st.title}`,
    '',
    '### Task Instructions',
    st.prompt,
    '',
    '### Scope & Verification Constraints',
    scope,
  ];
  if (st.verifyCommand) out.push(`- Verification command: \`${st.verifyCommand}\``);
  if (rc && (rc.agreedDecisions.length || rc.excludedScope.length)) {
    out.push('', `### Linked Requirement Card Constraints (${rc.title})`);
    for (const [hdr, items] of [
      ['Agreed decisions (must preserve):', rc.agreedDecisions],
      ['Excluded scope (do NOT implement or expand into):', rc.excludedScope],
    ] as const) {
      if (items.length) out.push(hdr, ...items.map((x) => `- ${x}`));
    }
  }
  const decisionsBlock = formatDeliberateDecisionsPromptBlock(input.deliberateDecisions);
  if (decisionsBlock.length > 0) {
    out.push('', decisionsBlock);
  }
  if (input.diffStatLines?.length)
    out.push('', '### Current Diff Stat (git diff --stat)', ...input.diffStatLines);
  const p = input.latestPriorRun;
  if (
    reset &&
    p &&
    ((p.verifyExitCode !== null && p.verifyExitCode !== 0) ||
      p.status === 'failed' ||
      p.status === 'timed_out')
  ) {
    const raw = (p.verifyOutputTail ?? p.errorMessage ?? '').trim();
    out.push(
      '',
      '### Prior Verification Failure Signature',
      p.verifyExitCode !== null
        ? `- Previous verifyExitCode: ${p.verifyExitCode}`
        : `- Previous status: ${p.status}`,
      ...(raw ? [raw.slice(-1500)] : []),
    );
  }
  if (st.latestReviewFeedback?.trim())
    out.push('', '### Reviewer Feedback to Address', st.latestReviewFeedback.trim());
  if (reset)
    out.push(
      '',
      'Fresh-context retry: prior CLI session was reset; rely on the contract, diff stat, failure signature, and feedback above.',
    );
  return out.join('\n');
}
