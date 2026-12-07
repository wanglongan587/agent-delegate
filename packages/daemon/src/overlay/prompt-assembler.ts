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
} from '../config/index.js';
import {
  type MountedSkill,
  type OverlayMemoryBlock,
  SandboxError,
} from './types.js';

export const MAX_MEMORY_FILE_BYTES = 1 * 1024 * 1024; // 1 MiB

export interface AssembleSystemPromptOptions {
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
}

export interface AssembledSystemPromptResult {
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly systemPromptBytes: number;
}

/**
 * Safely reads a markdown memory file using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, rejecting
 * symlinks, FIFOs/sockets/dirs, foreign-UID files, and oversized files (`> MAX_MEMORY_FILE_BYTES`).
 * Returns `''` when the file does not exist (`ENOENT`).
 */
export function readMemoryFileSafely(filePath: string): string {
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

/**
 * Assembles persona/system prompt, workspace memory, agent memo, scenario memory blocks,
 * mounted skills manifest, and session constraints deterministically into
 * `<overlayDir>/system-prompt.md` (`0600`).
 */
export function assembleSystemPrompt(
  options: AssembleSystemPromptOptions,
): AssembledSystemPromptResult {
  const sections: string[] = [];

  const roleSection = joinNonEmptyBlocks([options.personaPrompt, options.systemPrompt]);
  if (roleSection.length > 0) {
    sections.push(`## Role & Persona\n\n${roleSection}`);
  }

  const wsDiskPaths: string[] = [];
  if (options.workspaceMemoryPath !== undefined) {
    wsDiskPaths.push(options.workspaceMemoryPath);
  } else if (options.workspaceId !== undefined) {
    wsDiskPaths.push(resolveWorkspaceMemoryPath(options.statePaths, options.workspaceId));
  }
  const wsDiskContent = wsDiskPaths.map((p) => readMemoryFileSafely(p));
  const workspaceSection = joinNonEmptyBlocks([...wsDiskContent, options.workspaceMemory]);
  if (workspaceSection.length > 0) {
    sections.push(`## Workspace Memory\n\n${workspaceSection}`);
  }

  const agentDiskPaths: string[] = [];
  if (options.agentMemoPath !== undefined) {
    agentDiskPaths.push(options.agentMemoPath);
  } else if (options.rosterAgentId !== undefined) {
    agentDiskPaths.push(resolveAgentMemoryPath(options.statePaths, options.rosterAgentId));
  }
  const agentDiskContent = agentDiskPaths.map((p) => readMemoryFileSafely(p));
  const agentSection = joinNonEmptyBlocks([...agentDiskContent, options.agentMemo]);
  if (agentSection.length > 0) {
    sections.push(`## Agent Memo\n\n${agentSection}`);
  }

  const memoryBlockEntries: string[] = [];
  for (const block of options.memoryBlocks ?? []) {
    const body = block.contentMd.trim();
    if (body.length > 0) {
      const heading = (block.name.trim().length > 0 ? block.name : (block.title ?? '')).trim();
      memoryBlockEntries.push(heading.length > 0 ? `### ${heading}\n\n${body}` : body);
    }
  }
  if (memoryBlockEntries.length > 0) {
    sections.push(`## Scenario Memory\n\n${memoryBlockEntries.join('\n\n')}`);
  }

  if (options.mountedSkills.length > 0) {
    const skillLines = options.mountedSkills.map(
      (skill) => `- ${skill.name}: ${skill.sandboxSkillMdPath}`,
    );
    sections.push(`## Mounted Skills\n\n${skillLines.join('\n')}`);
  }

  const constraints = (options.extraInstructions ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (constraints.length > 0) {
    const constraintLines = constraints.map((item) => `- ${item}`);
    sections.push(`## Session Constraints\n\n${constraintLines.join('\n')}`);
  }

  const content = sections.length > 0 ? `${sections.join('\n\n')}\n` : '';
  writePrivateFileAtomic(options.systemPromptPath, content, { mode: PRIVATE_FILE_MODE });

  return {
    systemPromptPath: options.systemPromptPath,
    systemPromptContent: content,
    systemPromptBytes: Buffer.byteLength(content, 'utf8'),
  };
}
