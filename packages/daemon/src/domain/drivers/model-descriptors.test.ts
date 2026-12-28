import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CLAUDE_CODE_KNOWN_MODELS, splitOpenCodeModelVariant } from './model-descriptors.js';

describe('domain/drivers/model-descriptors', () => {
  it('exposes known Claude Code fallback models in priority order', () => {
    assert.deepEqual(CLAUDE_CODE_KNOWN_MODELS, [
      'claude-sonnet-4-5',
      'claude-opus-4-1',
      'claude-haiku-4-5',
    ]);
  });

  it('splits explicit OpenCode model variants and handles whitespace/empty/edge inputs', () => {
    assert.deepEqual(splitOpenCodeModelVariant('openai/o3#high', 'low'), {
      baseModel: 'openai/o3',
      variant: 'high',
    });
    assert.deepEqual(splitOpenCodeModelVariant('  openai/o3 #  max  ', 'low'), {
      baseModel: 'openai/o3',
      variant: 'max',
    });
    assert.deepEqual(splitOpenCodeModelVariant('openai/o3#', 'medium'), {
      baseModel: 'openai/o3',
      variant: 'medium',
    });
    assert.deepEqual(splitOpenCodeModelVariant('openai/o3#   ', 'high'), {
      baseModel: 'openai/o3',
      variant: 'high',
    });
    assert.deepEqual(splitOpenCodeModelVariant('a#b#xhigh'), {
      baseModel: 'a#b',
      variant: 'xhigh',
    });
    assert.deepEqual(splitOpenCodeModelVariant('#high'), {
      baseModel: '#high',
      variant: undefined,
    });
    assert.deepEqual(splitOpenCodeModelVariant('   ', 'low'), {
      baseModel: undefined,
      variant: 'low',
    });
    assert.deepEqual(splitOpenCodeModelVariant(''), {
      baseModel: undefined,
      variant: undefined,
    });
    assert.deepEqual(splitOpenCodeModelVariant(undefined, 'xhigh'), {
      baseModel: undefined,
      variant: 'high',
    });
    assert.deepEqual(splitOpenCodeModelVariant(undefined, 'ultra'), {
      baseModel: undefined,
      variant: 'max',
    });
    assert.deepEqual(splitOpenCodeModelVariant(undefined, 'max'), {
      baseModel: undefined,
      variant: 'max',
    });
    assert.deepEqual(splitOpenCodeModelVariant('anthropic/claude-sonnet-4'), {
      baseModel: 'anthropic/claude-sonnet-4',
      variant: undefined,
    });
  });
});
