import type { McpServerRef, RosterAgent } from '@agent-delegate/contracts';
import { usePaletteStore } from '../../shared/state/palette-store.js';

export interface DocEntry {
  readonly key: string;
  readonly kind: 'workspace' | 'memo';
  readonly agentId?: string;
  readonly monogram?: string;
  readonly agentDisabled?: boolean;
  readonly title: string;
  readonly sourceLabel: string;
  readonly usedByLabel: string;
  readonly content: string;
  readonly updatedAt: string;
  readonly filePath: string;
  readonly save: (content: string) => Promise<void>;
}

export interface EditingSnapshot {
  readonly key: string;
  readonly workspaceId: string;
  readonly baseContent: string;
  readonly baseUpdatedAt: string;
  readonly baseRevision: number;
}

export interface ExternalConflict {
  readonly key: string;
  readonly latestContent: string;
  readonly latestUpdatedAt: string;
}

export interface AggregatedMcpRef {
  readonly key: string;
  readonly id: string;
  readonly transport: McpServerRef['transport'];
  readonly endpoint: string;
  readonly agentNames: readonly string[];
}

export function formatShortDocPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/');
  const memoriesMarker = '/memories/';
  const idx = normalized.lastIndexOf(memoriesMarker);
  if (idx >= 0) {
    return normalized.slice(idx + memoriesMarker.length);
  }
  const parts = normalized.split('/').filter((p) => p.length > 0);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] ?? rawPath;
}

export function editorDomId(key: string): string {
  return `assets-editor-${key.replace(/:/g, '-')}`;
}

function sanitizeMcpEndpoint(ref: McpServerRef): string {
  if (ref.transport === 'streamable_http') {
    try {
      const url = new URL(ref.url);
      return `${url.origin}${url.pathname}`;
    } catch {
      return ref.url;
    }
  }
  return ref.command.replace(/\\/g, '/').split('/').pop() ?? ref.command;
}

export function isModalOrPaletteOpen(): boolean {
  if (usePaletteStore.getState().open) {
    return true;
  }
  if (typeof globalThis.document === 'undefined') {
    return false;
  }
  return (
    globalThis.document.querySelector('[aria-modal="true"]') !== null ||
    globalThis.document.querySelector('dialog[open]') !== null
  );
}

export function collectUniqueMcpRefs(
  rosterAgents: readonly RosterAgent[],
): readonly AggregatedMcpRef[] {
  const byKey = new Map<
    string,
    {
      readonly key: string;
      readonly id: string;
      readonly transport: McpServerRef['transport'];
      readonly endpoint: string;
      readonly agentNames: string[];
    }
  >();
  for (const agent of rosterAgents) {
    for (const ref of agent.mcpRefs ?? []) {
      const endpoint = sanitizeMcpEndpoint(ref);
      const dedupeKey = `${ref.id}:${ref.transport}:${endpoint}`;
      const existing = byKey.get(dedupeKey);
      if (existing !== undefined) {
        if (!existing.agentNames.includes(agent.displayName)) {
          existing.agentNames.push(agent.displayName);
        }
      } else {
        byKey.set(dedupeKey, {
          key: dedupeKey,
          id: ref.id,
          transport: ref.transport,
          endpoint,
          agentNames: [agent.displayName],
        });
      }
    }
  }
  return Array.from(byKey.values());
}
