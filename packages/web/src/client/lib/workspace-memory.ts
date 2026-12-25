import {
  type ExecutionPlan,
  getUtf8ByteLength,
  MAX_MEMORY_MARKDOWN_BYTES,
  type WorkspaceMemory,
} from '@agent-delegate/contracts';

export interface MemoryMarkdownValidation {
  readonly bytes: number;
  readonly maxBytes: number;
  readonly exceedsLimit: boolean;
  readonly isBlank: boolean;
}

export function validateMemoryMarkdown(content: string): MemoryMarkdownValidation {
  const bytes = getUtf8ByteLength(content);
  return {
    bytes,
    maxBytes: MAX_MEMORY_MARKDOWN_BYTES,
    exceedsLimit: bytes > MAX_MEMORY_MARKDOWN_BYTES,
    isBlank: content.trim().length === 0,
  };
}

export function formatMemoryByteCount(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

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
