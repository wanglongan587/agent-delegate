import fs from 'node:fs';
import {
  assertValidPathInput,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  resolveAgentMemoryPath,
  resolveWorkspaceMemoryPath,
  type StatePaths,
  writePrivateFileAtomic,
} from '../../config/index.js';
import {
  capInlineMarkdownProse,
  DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES,
  evaluatePromptBudget,
  formatOnDemandRoutingIndexMarkdown,
  type PromptBudgetReport,
} from '../../domain/workspaces/prompt-budget-policy.js';
import { type MountedSkill, type OverlayMemoryBlock, SandboxError } from './types.js';

const MAX_MEMORY_FILE_BYTES = 1 * 1024 * 1024; // 1 MiB

interface AssembleSystemPromptOptions {
  readonly statePaths: StatePaths;
  readonly systemPromptPath: string;
  readonly personaPrompt?: string;
  readonly systemPrompt?: string;
  readonly workspaceId?: string;
  readonly workspaceMemory?: string;
  readonly workspaceMemoryPath?: string;
  readonly rosterAgentId?: string;
  readonly agentMemo?: string;
  readonly agentMemoPath?: string;
  readonly memoryBlocks?: readonly OverlayMemoryBlock[];
  readonly extraInstructions?: readonly string[];
  readonly mountedSkills: readonly MountedSkill[];
  readonly softBudgetBytes?: number;
  readonly onDemandDocs?: readonly string[];
}

interface AssembledSystemPromptResult {
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly systemPromptBytes: number;
  readonly budgetReport: PromptBudgetReport;
}

/**
 * Safely reads a markdown memory file using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, rejecting
 * symlinks, FIFOs/sockets/dirs, foreign-UID files, and oversized files (`> MAX_MEMORY_FILE_BYTES`).
 * Returns `''` when the file does not exist (`ENOENT`).
 */
function readMemoryFileSafely(filePath: string): string {
  assertValidPathInput(filePath, 'memoryFilePath');
  const opened = openExistingRegularFileNoFollow(filePath);
  if (opened === null) {
    return '';
  }
  try {
    if (opened.stat.size > MAX_MEMORY_FILE_BYTES) {
      throw new SandboxError(
        'MEMORY_FILE_TOO_LARGE',
        `Memory file exceeds maximum allowed size (${MAX_MEMORY_FILE_BYTES} bytes): ${filePath}`,
        { targetPath: filePath },
      );
    }
    return readFileFromFdUtf8(opened.fd);
  } finally {
    fs.closeSync(opened.fd);
  }
}

function joinNonEmptyBlocks(parts: readonly (string | undefined)[]): string {
  const cleaned: string[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        cleaned.push(trimmed);
      }
    }
  }
  return cleaned.join('\n\n');
}

function sectionText(heading: string, body: string): string {
  return body.length > 0 ? `## ${heading}\n\n${body}` : '';
}

/**
 * Assembles persona/system prompt, workspace memory, agent memo, scenario memory blocks,
 * mounted skills manifest, session constraints, soft-budget guardrails, and on-demand
 * reference index deterministically into `<overlayDir>/system-prompt.md` (`0600`).
 */
export function assembleSystemPrompt(
  options: AssembleSystemPromptOptions,
): AssembledSystemPromptResult {
  const roleBody = joinNonEmptyBlocks([options.personaPrompt, options.systemPrompt]);

  const wsDiskPath =
    options.workspaceMemoryPath !== undefined
      ? options.workspaceMemoryPath
      : options.workspaceId !== undefined
        ? resolveWorkspaceMemoryPath(options.statePaths, options.workspaceId)
        : undefined;
  const wsDiskContent = wsDiskPath !== undefined ? readMemoryFileSafely(wsDiskPath) : '';
  const rawWorkspaceBody = joinNonEmptyBlocks([wsDiskContent, options.workspaceMemory]);

  const agentDiskPath =
    options.agentMemoPath !== undefined
      ? options.agentMemoPath
      : options.rosterAgentId !== undefined
        ? resolveAgentMemoryPath(options.statePaths, options.rosterAgentId)
        : undefined;
  const agentDiskContent = agentDiskPath !== undefined ? readMemoryFileSafely(agentDiskPath) : '';
  const rawAgentBody = joinNonEmptyBlocks([agentDiskContent, options.agentMemo]);

  const memoryBlockEntries: string[] = [];
  for (const block of options.memoryBlocks ?? []) {
    const body = block.contentMd.trim();
    if (body.length > 0) {
      const heading = (block.name.trim().length > 0 ? block.name : (block.title ?? '')).trim();
      memoryBlockEntries.push(heading.length > 0 ? `### ${heading}\n\n${body}` : body);
    }
  }
  const rawScenarioBody = memoryBlockEntries.join('\n\n');

  const mountedSkillsBody =
    options.mountedSkills.length > 0
      ? options.mountedSkills
          .map((skill) => `- ${skill.name}: ${skill.sandboxSkillMdPath}`)
          .join('\n')
      : '';

  const constraints = (options.extraInstructions ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const constraintsBody =
    constraints.length > 0 ? constraints.map((item) => `- ${item}`).join('\n') : '';

  const rawRoleSection = sectionText('Role & Persona', roleBody);
  const rawWorkspaceSection = sectionText('Workspace Memory', rawWorkspaceBody);
  const rawAgentSection = sectionText('Agent Memo', rawAgentBody);
  const rawScenarioSection = sectionText('Scenario Memory', rawScenarioBody);
  const rawMountedSkillsSection = sectionText('Mounted Skills', mountedSkillsBody);
  const rawConstraintsSection = sectionText('Session Constraints', constraintsBody);

  const initialBudget = evaluatePromptBudget({
    sectionBytes: {
      role: Buffer.byteLength(rawRoleSection, 'utf8'),
      workspaceMemory: Buffer.byteLength(rawWorkspaceSection, 'utf8'),
      agentMemo: Buffer.byteLength(rawAgentSection, 'utf8'),
      scenarioMemory: Buffer.byteLength(rawScenarioSection, 'utf8'),
      mountedSkills: Buffer.byteLength(rawMountedSkillsSection, 'utf8'),
      sessionConstraints: Buffer.byteLength(rawConstraintsSection, 'utf8'),
    },
    ...(options.softBudgetBytes !== undefined ? { softBudgetBytes: options.softBudgetBytes } : {}),
    mountedSkills: options.mountedSkills,
    ...(options.onDemandDocs !== undefined ? { onDemandDocs: options.onDemandDocs } : {}),
    ...(wsDiskPath !== undefined && wsDiskContent.trim().length > 0
      ? { workspaceMemoryPath: wsDiskPath }
      : {}),
    ...(agentDiskPath !== undefined && agentDiskContent.trim().length > 0
      ? { agentMemoPath: agentDiskPath }
      : {}),
  });

  const offloadedSet = new Set(initialBudget.offloadedSections);
  const finalWorkspaceBody = offloadedSet.has('workspaceMemory')
    ? capInlineMarkdownProse(rawWorkspaceBody)
    : rawWorkspaceBody;
  const finalAgentBody = offloadedSet.has('agentMemo')
    ? capInlineMarkdownProse(rawAgentBody)
    : rawAgentBody;
  const finalScenarioBody = offloadedSet.has('scenarioMemory')
    ? options.memoryBlocks?.some((block) => block.atomic)
      ? memoryBlockEntries.reduce((prefix, block) => {
          const joined = joinNonEmptyBlocks([prefix, block]);
          return Buffer.byteLength(joined) <= DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES
            ? joined
            : prefix;
        }, '')
      : capInlineMarkdownProse(rawScenarioBody)
    : rawScenarioBody;

  const sections: string[] = [];
  if (rawRoleSection.length > 0) {
    sections.push(rawRoleSection);
  }
  const finalWorkspaceSection = sectionText('Workspace Memory', finalWorkspaceBody);
  if (finalWorkspaceSection.length > 0) {
    sections.push(finalWorkspaceSection);
  }
  const finalAgentSection = sectionText('Agent Memo', finalAgentBody);
  if (finalAgentSection.length > 0) {
    sections.push(finalAgentSection);
  }
  const finalScenarioSection = sectionText('Scenario Memory', finalScenarioBody);
  if (finalScenarioSection.length > 0) {
    sections.push(finalScenarioSection);
  }
  if (rawMountedSkillsSection.length > 0) {
    sections.push(rawMountedSkillsSection);
  }
  if (rawConstraintsSection.length > 0) {
    sections.push(rawConstraintsSection);
  }

  const shouldAppendRoutingIndex =
    initialBudget.overBudget ||
    initialBudget.onDemandDocPaths.length > 0 ||
    options.mountedSkills.length > 0;
  if (shouldAppendRoutingIndex) {
    const fallbackNote = initialBudget.overBudget
      ? `Prompt exceeded soft budget (${initialBudget.softBudgetBytes} bytes); offloaded sections: ${initialBudget.offloadedSections.join(', ') || 'none'}`
      : undefined;
    const routingSection = formatOnDemandRoutingIndexMarkdown(
      initialBudget.routingIndexEntries,
      fallbackNote,
    );
    if (routingSection.length > 0) {
      sections.push(routingSection);
    }
  }

  const content = sections.length > 0 ? `${sections.join('\n\n')}\n` : '';
  writePrivateFileAtomic(options.systemPromptPath, content, { mode: PRIVATE_FILE_MODE });
  const systemPromptBytes = Buffer.byteLength(content, 'utf8');

  return {
    systemPromptPath: options.systemPromptPath,
    systemPromptContent: content,
    systemPromptBytes,
    budgetReport: {
      ...initialBudget,
      systemPromptBytes,
    },
  };
}
