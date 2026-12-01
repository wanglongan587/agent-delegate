import {
  type ExecutionPlan,
  getUtf8ByteLength,
  MAX_MEMORY_MARKDOWN_BYTES,
  type RequirementCard,
  type WorkspaceMemory,
} from '@agent-delegate/shared';

export interface AppendWorkspaceMemoryParams {
  readonly workspaceId: string;
  readonly sectionMarkdown: string;
  readonly loadWorkspaceMemory: (workspaceId: string) => Promise<WorkspaceMemory>;
  readonly saveWorkspaceMemory: (
    workspaceId: string,
    body: { readonly contentMarkdown: string },
  ) => Promise<WorkspaceMemory>;
}

export async function appendWorkspaceMemoryConclusion(
  params: AppendWorkspaceMemoryParams,
): Promise<WorkspaceMemory> {
  const trimmedSection = params.sectionMarkdown.trim();
  if (trimmedSection.length === 0) {
    return params.loadWorkspaceMemory(params.workspaceId);
  }
  const existing = await params.loadWorkspaceMemory(params.workspaceId);
  const trimmedExisting = existing.contentMarkdown.trimEnd();
  const nextContent =
    trimmedExisting.length > 0
      ? `${trimmedExisting}\n\n${trimmedSection}\n`
      : `${trimmedSection}\n`;

  if (getUtf8ByteLength(nextContent) > MAX_MEMORY_MARKDOWN_BYTES) {
    throw new Error(
      `追加结论将超出工作空间记忆的 ${MAX_MEMORY_MARKDOWN_BYTES} 字节上限。`,
    );
  }

  return params.saveWorkspaceMemory(params.workspaceId, {
    contentMarkdown: nextContent,
  });
}

export function formatRequirementCardMemoryMarkdown(input: {
  readonly card: RequirementCard;
  readonly plannerChannelTitle?: string;
}): string {
  const lines: string[] = [
    `## 需求结论：${input.card.title}`,
    '',
    `- **目标**：${input.card.backgroundGoal}`,
  ];
  if (input.plannerChannelTitle) {
    lines.push(`- **目标规划频道**：${input.plannerChannelTitle}`);
  }
  if (input.card.agreedDecisions.length > 0) {
    lines.push('- **已达成共识**：');
    for (const item of input.card.agreedDecisions) {
      lines.push(`  - ${item}`);
    }
  }
  if (input.card.excludedScope.length > 0) {
    lines.push('- **排除范围**：');
    for (const item of input.card.excludedScope) {
      lines.push(`  - ${item}`);
    }
  }
  if (input.card.relatedCodePaths.length > 0) {
    lines.push(`- **相关代码路径**：${input.card.relatedCodePaths.map((p) => `\`${p}\``).join(', ')}`);
  }
  return lines.join('\n');
}

export function formatPlanMergeMemoryMarkdown(input: {
  readonly plan: ExecutionPlan;
  readonly targetBranch: string;
  readonly mergedCommit: string;
  readonly mergeMessage?: string;
}): string {
  const lines: string[] = [
    `## 计划已合并：${input.plan.title}`,
    '',
    `- **目标分支**：\`${input.targetBranch}\``,
    `- **合并提交**：\`${input.mergedCommit}\``,
    `- **摘要**：${input.plan.summary}`,
  ];
  if (input.plan.deliverySummary) {
    lines.push(`- **交付摘要**：${input.plan.deliverySummary}`);
  }
  if (input.plan.verificationNotes) {
    lines.push(`- **验证说明**：${input.plan.verificationNotes}`);
  }
  if (input.mergeMessage && input.mergeMessage.trim().length > 0) {
    lines.push(`- **提交说明**：${input.mergeMessage.trim()}`);
  }
  return lines.join('\n');
}

export function formatPlanPrMemoryMarkdown(input: {
  readonly plan: ExecutionPlan;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly prTitle?: string;
  readonly prBody?: string;
}): string {
  const heading = input.prTitle && input.prTitle.trim().length > 0
    ? input.prTitle.trim()
    : input.plan.title;
  const prRef =
    input.prUrl !== null
      ? input.prNumber !== null
        ? `${input.prUrl} (#${input.prNumber})`
        : input.prUrl
      : input.prNumber !== null
        ? `#${input.prNumber}`
        : '已创建';
  const lines: string[] = [
    `## 计划已创建 PR：${heading}`,
    '',
    `- **分支**：\`${input.headBranch}\` -> \`${input.baseBranch}\``,
    `- **Pull Request**：${prRef}`,
    `- **摘要**：${input.plan.summary}`,
  ];
  if (input.plan.deliverySummary) {
    lines.push(`- **交付摘要**：${input.plan.deliverySummary}`);
  }
  if (input.plan.verificationNotes) {
    lines.push(`- **验证说明**：${input.plan.verificationNotes}`);
  }
  if (input.prBody && input.prBody.trim().length > 0 && input.prBody.trim() !== input.plan.summary) {
    lines.push(`- **PR 说明**：${input.prBody.trim()}`);
  }
  return lines.join('\n');
}
