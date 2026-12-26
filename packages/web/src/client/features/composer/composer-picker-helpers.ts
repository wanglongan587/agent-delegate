import type {
  AdapterId,
  ReasoningEffort,
  RosterAgent,
  TrustMode,
} from '@agent-delegate/contracts';
import { shortModelLabel } from '../../shared/lib/composer-parser.js';

export function effortDisplayLabel(effort: ReasoningEffort | null | undefined): string {
  switch (effort) {
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    case 'xhigh':
      return '极高';
    case 'max':
      return '最高';
    case 'ultra':
      return '极限';
    default:
      return '';
  }
}

export function trustModeDisplayLabel(mode: TrustMode): string {
  switch (mode) {
    case 'strict':
      return '严格';
    case 'sandbox_smart':
      return '工作区内放行';
    case 'full_trust':
      return '完全信任';
  }
}

export function shortEngineTabLabel(adapterId: AdapterId): string {
  switch (adapterId) {
    case 'claude-code':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi';
    case 'antigravity':
      return 'Antigravity';
  }
}

export function computeSharedProviderPrefix(models: readonly string[]): string | null {
  if (models.length === 0) {
    return null;
  }
  let shared: string | null = null;
  for (const modelId of models) {
    const slashIdx = modelId.indexOf('/');
    if (slashIdx <= 0 || slashIdx >= modelId.length - 1) {
      return null;
    }
    const prefix = modelId.slice(0, slashIdx);
    if (shared === null) {
      shared = prefix;
    } else if (shared !== prefix) {
      return null;
    }
  }
  return shared;
}

export function formatModelRowDisplay(
  modelId: string,
  sharedProviderPrefix: string | null,
): {
  readonly primary: string;
  readonly routeMeta: string | null;
} {
  const segments = modelId.split('/').filter((segment) => segment.length > 0);
  if (segments.length <= 1) {
    return {
      primary: shortModelLabel(modelId) ?? modelId,
      routeMeta: null,
    };
  }
  const leaf = segments[segments.length - 1] ?? modelId;
  const routeSegments = segments.slice(0, -1);
  if (sharedProviderPrefix !== null && routeSegments[0] === sharedProviderPrefix) {
    routeSegments.shift();
  }
  return {
    primary: shortModelLabel(leaf) ?? leaf,
    routeMeta: routeSegments.length > 0 ? routeSegments.join('/') : null,
  };
}

export function roleMonogram(agent: RosterAgent): string {
  const custom = agent.monogram?.trim();
  if (custom && custom.length > 0) {
    return custom;
  }
  return agent.displayName.trim().slice(0, 2).toUpperCase();
}
