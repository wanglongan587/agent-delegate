import path from 'node:path';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import { extractToolTargets } from '../tools/tool-categorizer.js';

function normalizeInspectedPath(rawTarget: string, repoPath: string | null): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (repoPath !== null) {
    const resolvedRepo = path.resolve(repoPath);
    const resolvedTarget = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(resolvedRepo, trimmed);
    const rel = path.relative(resolvedRepo, resolvedTarget);
    if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const posix = rel === '' ? '.' : rel.split(path.sep).join('/');
      const normalized = posix.length > 1 && posix.endsWith('/') ? posix.slice(0, -1) : posix;
      return normalized.length > 0 ? normalized : null;
    }
  }

  const fallback = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const normalizedFallback =
    fallback.length > 1 && fallback.endsWith('/') ? fallback.slice(0, -1) : fallback;
  return normalizedFallback.length > 0 ? normalizedFallback : null;
}

/**
 * Collapses `tool_call_started`, `tool_call_updated`, and `tool_call_finished` (`read` | `search`)
 * events into a deduplicated list of inspected file/directory paths, normalized relative to `repoPath`.
 */
export function extractInspectedFiles(
  events: readonly CanonicalAgentEvent[],
  repoPath: string | null,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const ev of events) {
    if (
      ev.type !== 'tool_call_started' &&
      ev.type !== 'tool_call_updated' &&
      ev.type !== 'tool_call_finished'
    ) {
      continue;
    }
    if (ev.category !== 'read' && ev.category !== 'search') {
      continue;
    }

    const payload = ev.type === 'tool_call_finished' ? ev.output : ev.input;
    if (payload === undefined) {
      continue;
    }

    const targets = extractToolTargets(ev.toolName ?? 'tool', payload).targetPaths;
    for (const rawTarget of targets) {
      const normalized = normalizeInspectedPath(rawTarget, repoPath);
      if (normalized !== null && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
  }

  return out;
}

export const MAX_PERSISTED_THINKING_CHARS = 65_536;

/**
 * Extracts and concatenates `thinking_delta` canonical events from a completed turn for
 * persistence in `Message.metadata.thinking`. Returns `undefined` if no non-empty thinking text.
 */
export function extractThinkingText(events: readonly CanonicalAgentEvent[]): string | undefined {
  let acc = '';
  for (const ev of events) {
    if (ev.type === 'thinking_delta' && ev.delta.length > 0) {
      acc += ev.delta;
      if (acc.length > MAX_PERSISTED_THINKING_CHARS) {
        acc = `${acc.slice(0, MAX_PERSISTED_THINKING_CHARS - 12)}\n...[truncated]`;
        break;
      }
    }
  }
  const trimmed = acc.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const NON_RETRYABLE_POLICY_ERROR_RE =
  /out-of-scope\s+(?:edits|paths)|allow[_-]paths verification failed|git_metadata_protected|read_only_violation|permission denied/i;

export function isPolicyFailureCompletion(completion: {
  readonly policyFailureKind?: string | null;
  readonly error: string | null;
}): boolean {
  if (completion.policyFailureKind != null) {
    return true;
  }
  return completion.error !== null && NON_RETRYABLE_POLICY_ERROR_RE.test(completion.error);
}
