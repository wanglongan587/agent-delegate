import type { ReasoningEffort } from '@agent-delegate/contracts';

export const CLAUDE_CODE_KNOWN_MODELS: readonly string[] = [
  'claude-sonnet-4-5',
  'claude-opus-4-1',
  'claude-haiku-4-5',
];

interface OpenCodeSplitModelVariant {
  readonly baseModel: string | undefined;
  readonly variant: string | undefined;
}

const OPENCODE_EFFORT_TO_VARIANT: Readonly<Partial<Record<ReasoningEffort, string>>> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'max',
  ultra: 'max',
};

function mapReasoningEffortToOpenCodeVariant(effort?: ReasoningEffort): string | undefined {
  return effort === undefined ? undefined : OPENCODE_EFFORT_TO_VARIANT[effort];
}

export function splitOpenCodeModelVariant(
  model?: string,
  reasoningEffort?: ReasoningEffort,
): OpenCodeSplitModelVariant {
  let baseModel: string | undefined;
  let explicitVariant: string | undefined;
  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (trimmed.length > 0) {
      const hashIdx = trimmed.lastIndexOf('#');
      if (hashIdx > 0) {
        const prefix = trimmed.slice(0, hashIdx).trim();
        const suffix = trimmed.slice(hashIdx + 1).trim();
        baseModel = prefix.length > 0 ? prefix : undefined;
        if (suffix.length > 0) {
          explicitVariant = suffix;
        }
      } else {
        baseModel = trimmed;
      }
    }
  }
  const variant = explicitVariant ?? mapReasoningEffortToOpenCodeVariant(reasoningEffort);
  return { baseModel, variant };
}
