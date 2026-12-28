import { getUtf8ByteLength, MAX_MEMORY_MARKDOWN_BYTES } from '@agent-delegate/contracts';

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
