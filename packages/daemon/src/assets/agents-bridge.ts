import fs from 'node:fs';
import path from 'node:path';
import {
  type AssetTargetCliId,
  type MemoryAssetBlock,
  type MemoryGuardrailWarning,
  MemoryGuardrailWarningSchema,
} from '@agent-delegate/shared';
import {
  assertValidPathInput,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
} from '../config/index.js';
import { writeTempThenRenameWithRetry } from './backup-manager.js';

export const AGENTS_BRIDGE_START = '<!-- agent-delegate:agents-bridge:start -->';
export const AGENTS_BRIDGE_END = '<!-- agent-delegate:agents-bridge:end -->';
export const AGENTS_BRIDGE_BLOCK = `${AGENTS_BRIDGE_START}\n@AGENTS.md\n${AGENTS_BRIDGE_END}`;

export const MEMORY_MANAGED_START = '<!-- agent-delegate:managed:start -->';
export const MEMORY_MANAGED_END = '<!-- agent-delegate:managed:end -->';

export const CODEX_MEMORY_BYTE_LIMIT = 32 * 1024; // 32768
export const CLAUDE_MEMORY_LINE_LIMIT = 200;

const FRONTMATTER_BLOCK_REGEX = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const EMPTY_FRONTMATTER_BLOCK_REGEX = /^---\r?\n---(?:\r?\n|$)/;
const STANDALONE_AGENTS_REF_REGEX = /(?:^|\r?\n)[ \t]*@AGENTS\.md[ \t]*(?:\r?\n|$)/;

function hasYamlFrontmatter(content: string): boolean {
  const normalized = content.replace(/^\ufeff/, '');
  return FRONTMATTER_BLOCK_REGEX.test(normalized) || EMPTY_FRONTMATTER_BLOCK_REGEX.test(normalized);
}

function formatYamlScalar(value: string): string {
  if (value.length === 0) {
    return '""';
  }
  const hasUnsafeStart = /^[-?:,\[\]{}#&*!|>'"%@`]/.test(value);
  const hasUnsafeChars = /[\n\r\t\x00-\x1f\x7f"']|:\s|\s#/.test(value);
  const hasEdgeWhitespace = value.trim() !== value;
  if (hasUnsafeStart || hasUnsafeChars || hasEdgeWhitespace) {
    return JSON.stringify(value);
  }
  return value;
}

export interface BridgeTextResult {
  readonly content: string;
  readonly changed: boolean;
}

function findFencedRange(
  text: string,
  startMarker: string,
  endMarker: string,
): { readonly startIdx: number; readonly endIdx: number } | null {
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) {
    return null;
  }
  const endIdx = text.indexOf(endMarker, startIdx + startMarker.length);
  if (endIdx === -1) {
    return null;
  }
  return { startIdx, endIdx };
}

export function hasAgentsMdBridgeOrRef(text: string): boolean {
  const range = findFencedRange(text, AGENTS_BRIDGE_START, AGENTS_BRIDGE_END);
  if (range !== null) {
    const inside = text.slice(range.startIdx + AGENTS_BRIDGE_START.length, range.endIdx);
    if (STANDALONE_AGENTS_REF_REGEX.test(inside) || inside.trim() === '@AGENTS.md') {
      return true;
    }
  }
  return STANDALONE_AGENTS_REF_REGEX.test(text);
}

export function hasManagedMemoryBlock(text: string): boolean {
  return findFencedRange(text, MEMORY_MANAGED_START, MEMORY_MANAGED_END) !== null;
}

export function stripManagedMemoryBlock(text: string): string {
  const range = findFencedRange(text, MEMORY_MANAGED_START, MEMORY_MANAGED_END);
  if (range !== null) {
    return `${text.slice(0, range.startIdx)}${text.slice(range.endIdx + MEMORY_MANAGED_END.length)}`;
  }
  return text;
}

/**
 * Pure text helper that merges managed memory/rules content into `existingText` using
 * `MEMORY_MANAGED_START` / `MEMORY_MANAGED_END` fence markers.
 * - If markers exist, replaces ONLY the fenced range, preserving all bytes outside byte-for-byte.
 * - If markers do not exist in a non-empty file, appends the fenced block without altering any
 *   existing bytes (preserving CRLF, trailing spaces, and user prose byte-for-byte).
 */
export function mergeManagedMemoryBlockText(
  existingText: string,
  managedBody: string,
): BridgeTextResult {
  const eol = existingText.includes('\r\n')
    ? '\r\n'
    : existingText.length === 0 && managedBody.includes('\r\n')
      ? '\r\n'
      : '\n';
  const normalizedBody = managedBody.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const renderedBody = eol === '\r\n' ? normalizedBody.replace(/\n/g, '\r\n') : normalizedBody;
  const fencedBlock =
    renderedBody.length > 0
      ? `${MEMORY_MANAGED_START}${eol}${renderedBody}${eol}${MEMORY_MANAGED_END}`
      : `${MEMORY_MANAGED_START}${eol}${MEMORY_MANAGED_END}`;

  const range = findFencedRange(existingText, MEMORY_MANAGED_START, MEMORY_MANAGED_END);
  if (range !== null) {
    const before = existingText.slice(0, range.startIdx);
    const after = existingText.slice(range.endIdx + MEMORY_MANAGED_END.length);
    const next = `${before}${fencedBlock}${after}`;
    return { content: next, changed: next !== existingText };
  }

  if (existingText.length === 0) {
    return { content: `${fencedBlock}${eol}`, changed: true };
  }

  const separator =
    existingText.endsWith('\r\n\r\n') || existingText.endsWith('\n\n')
      ? ''
      : existingText.endsWith('\r\n') || existingText.endsWith('\n')
        ? eol
        : `${eol}${eol}`;

  return {
    content: `${existingText}${separator}${fencedBlock}${eol}`,
    changed: true,
  };
}

/**
 * Pure text helper that idempotently injects the fenced `@AGENTS.md` bridge block,
 * never duplicating `@AGENTS.md` whether already present inside or outside markers.
 */
export function insertAgentsMdBridgeText(existingText: string): BridgeTextResult {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const range = findFencedRange(existingText, AGENTS_BRIDGE_START, AGENTS_BRIDGE_END);

  if (range !== null) {
    const inside = existingText.slice(range.startIdx + AGENTS_BRIDGE_START.length, range.endIdx);
    if (STANDALONE_AGENTS_REF_REGEX.test(inside) || inside.trim() === '@AGENTS.md') {
      return { content: existingText, changed: false };
    }
    const before = existingText.slice(0, range.startIdx);
    const after = existingText.slice(range.endIdx + AGENTS_BRIDGE_END.length);
    const replacement = `${AGENTS_BRIDGE_START}${eol}@AGENTS.md${eol}${AGENTS_BRIDGE_END}`;
    return { content: `${before}${replacement}${after}`, changed: true };
  }

  if (STANDALONE_AGENTS_REF_REGEX.test(existingText)) {
    return { content: existingText, changed: false };
  }

  const block = `${AGENTS_BRIDGE_START}${eol}@AGENTS.md${eol}${AGENTS_BRIDGE_END}${eol}`;
  if (existingText.trim().length === 0) {
    return { content: block, changed: true };
  }

  const trimmedEnd = existingText.replace(/[\r\n]+$/, '');
  return {
    content: `${trimmedEnd}${eol}${eol}${block}`,
    changed: true,
  };
}

export interface InjectAgentsBridgeResult {
  readonly targetCli: AssetTargetCliId;
  readonly targetFilePath: string;
  readonly changed: boolean;
  readonly content: string;
}

/**
 * Idempotently injects the fenced `@AGENTS.md` bridge into `CLAUDE.md` / `GEMINI.md` / `AGENTS.md`.
 */
export function injectAgentsMdBridge(
  targetCli: AssetTargetCliId,
  targetFilePath: string,
): InjectAgentsBridgeResult {
  assertValidPathInput(targetFilePath, 'targetFilePath');
  const resolved = path.resolve(targetFilePath);

  let existingText = '';
  let fileExisted = false;
  const opened = openExistingRegularFileNoFollow(resolved);
  if (opened !== null) {
    fileExisted = true;
    try {
      existingText = readFileFromFdUtf8(opened.fd);
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  const result = insertAgentsMdBridgeText(existingText);
  if (result.changed || !fileExisted) {
    writeTempThenRenameWithRetry(resolved, result.content, { mode: PRIVATE_FILE_MODE });
  }

  return {
    targetCli,
    targetFilePath: resolved,
    changed: result.changed,
    content: result.content,
  };
}

/**
 * Converts a canonical `MemoryAssetBlock` into Cursor `.mdc` format by prepending
 * YAML frontmatter (`description` + `alwaysApply`) if not already present.
 */
export function toCursorMdc(
  block: Pick<MemoryAssetBlock, 'title' | 'scope' | 'contentMd'>,
): string {
  const normalized = block.contentMd.replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
  if (hasYamlFrontmatter(normalized)) {
    return normalized;
  }

  const alwaysApply = block.scope === 'global';
  const header = `---\ndescription: ${formatYamlScalar(block.title)}\nalwaysApply: ${String(alwaysApply)}\n---\n`;
  const body = normalized.replace(/^\n+/, '');
  return body.length > 0 ? `${header}${body}` : header;
}

/**
 * Strips Cursor `.mdc` YAML frontmatter when absorbing external rules back into
 * canonical `MemoryAssetBlock.contentMd`.
 */
export function fromCursorMdc(content: string): string {
  const normalized = content.replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
  const match = FRONTMATTER_BLOCK_REGEX.exec(normalized);
  if (match) {
    return normalized.slice(match[0].length).replace(/^\n+/, '');
  }
  const emptyMatch = EMPTY_FRONTMATTER_BLOCK_REGEX.exec(normalized);
  if (emptyMatch) {
    return normalized.slice(emptyMatch[0].length).replace(/^\n+/, '');
  }
  return normalized;
}

/**
 * Inspects rendered memory/rules content for platform-specific guardrails:
 * - Codex: > 32 KiB (32768 UTF-8 bytes)
 * - Claude Code: > 200 lines
 * - Cursor: missing YAML `---` frontmatter block
 */
export function inspectMemoryGuardrails(
  targetCli: AssetTargetCliId,
  renderedContent: string,
): MemoryGuardrailWarning[] {
  const warnings: MemoryGuardrailWarning[] = [];

  if (targetCli === 'codex') {
    const byteLength = Buffer.byteLength(renderedContent, 'utf8');
    if (byteLength > CODEX_MEMORY_BYTE_LIMIT) {
      warnings.push(
        MemoryGuardrailWarningSchema.parse({
          targetCli: 'codex',
          code: 'CODEX_32KIB_LIMIT',
          severity: 'warning',
          actualValue: byteLength,
          thresholdValue: CODEX_MEMORY_BYTE_LIMIT,
          message: `Codex AGENTS.md content (${byteLength} bytes) exceeds 32 KiB (${CODEX_MEMORY_BYTE_LIMIT} bytes) limit and may be truncated.`,
        }),
      );
    }
  }

  if (targetCli === 'claude-code') {
    const lineCount = renderedContent.length === 0 ? 0 : renderedContent.split(/\r?\n/).length;
    if (lineCount > CLAUDE_MEMORY_LINE_LIMIT) {
      warnings.push(
        MemoryGuardrailWarningSchema.parse({
          targetCli: 'claude-code',
          code: 'CLAUDE_200_LINES_LIMIT',
          severity: 'warning',
          actualValue: lineCount,
          thresholdValue: CLAUDE_MEMORY_LINE_LIMIT,
          message: `Claude Code CLAUDE.md content (${lineCount} lines) exceeds recommended ${CLAUDE_MEMORY_LINE_LIMIT}-line budget.`,
        }),
      );
    }
  }

  if (targetCli === 'cursor') {
    if (!hasYamlFrontmatter(renderedContent)) {
      warnings.push(
        MemoryGuardrailWarningSchema.parse({
          targetCli: 'cursor',
          code: 'CURSOR_MDC_FRONTMATTER',
          severity: 'info',
          actualValue: 0,
          thresholdValue: 1,
          message: 'Cursor .mdc rule is missing YAML frontmatter (--- description / alwaysApply ---).',
        }),
      );
    }
  }

  return warnings;
}
