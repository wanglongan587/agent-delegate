import type { AdapterId } from '@agent-delegate/contracts';

export type ModelFamily = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'qwen' | 'xai' | 'other';

const MODEL_FAMILY_RULES: ReadonlyArray<readonly [ModelFamily, RegExp]> = [
  ['anthropic', /(?:^|[/:_-])(?:claude|anthropic)(?:$|[/:_-]|[0-9])/i],
  ['openai', /(?:^|[/:_-])(?:gpt|codex|openai|o[134])(?:$|[/:_-]|[0-9])/i],
  ['google', /(?:^|[/:_-])(?:gemini|google)(?:$|[/:_-]|[0-9])/i],
  ['deepseek', /(?:^|[/:_-])deepseek(?:$|[/:_-]|[0-9])/i],
  ['qwen', /(?:^|[/:_-])(?:qwen|qwq)(?:$|[/:_-]|[0-9])/i],
  ['xai', /(?:^|[/:_-])(?:grok|xai|x-ai)(?:$|[/:_-]|[0-9])/i],
];

const ADAPTER_DEFAULT_FAMILY = new Map<string, ModelFamily>([
  ['claude-code', 'anthropic'],
  ['codex', 'openai'],
  ['antigravity', 'google'],
]);

/**
 * Normalizes true underlying model family from `effectiveModel` first,
 * falling back to `adapterId` defaults only when the model is null, empty, or unrecognized.
 */
export function inferModelFamily(
  adapterId: AdapterId | string | null | undefined,
  effectiveModel?: string | null,
): ModelFamily {
  const model = typeof effectiveModel === 'string' ? effectiveModel.trim() : '';
  if (!model.startsWith('group/')) {
    for (const [family, pattern] of MODEL_FAMILY_RULES) {
      if (pattern.test(model)) {
        return family;
      }
    }
  }
  return ADAPTER_DEFAULT_FAMILY.get(adapterId ?? '') ?? 'other';
}
