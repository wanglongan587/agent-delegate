import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inferModelFamily } from './model-family.js';

describe('domain/routing/model-family', () => {
  it('infers family from effectiveModel first across prefixed, bare, and digit-suffixed model IDs', () => {
    assert.equal(inferModelFamily('codex', '  claude  '), 'anthropic');
    assert.equal(inferModelFamily('codex', 'claude3'), 'anthropic');
    assert.equal(inferModelFamily('codex', 'claude-sonnet-4-5'), 'anthropic');
    assert.equal(inferModelFamily('opencode', 'magpie/antigravity/claude-opus-4-1'), 'anthropic');
    assert.equal(inferModelFamily('pi', 'anthropic/sonnet-4'), 'anthropic');
    assert.equal(inferModelFamily('pi', 'claude/group/'), 'anthropic');

    assert.equal(inferModelFamily('opencode', 'gpt'), 'openai');
    assert.equal(inferModelFamily('opencode', 'gpt4'), 'openai');
    assert.equal(inferModelFamily('opencode', 'gpt-5.3-codex'), 'openai');
    assert.equal(inferModelFamily('pi', 'openai/gpt-4o-mini'), 'openai');
    assert.equal(inferModelFamily('claude-code', 'o3-mini'), 'openai');
    assert.equal(inferModelFamily('opencode', 'o1-preview'), 'openai');
    assert.equal(inferModelFamily('opencode', 'o4-mini'), 'openai');
    assert.equal(inferModelFamily('pi', 'codex-mini-latest'), 'openai');

    assert.equal(inferModelFamily('opencode', 'gemini'), 'google');
    assert.equal(inferModelFamily('opencode', 'gemini2'), 'google');
    assert.equal(inferModelFamily('opencode', 'magpie/antigravity/gemini-2.5-pro'), 'google');
    assert.equal(inferModelFamily('pi', 'google/gemini-2.0-flash'), 'google');

    assert.equal(inferModelFamily('pi', 'deepseek'), 'deepseek');
    assert.equal(inferModelFamily('pi', 'deepseek3'), 'deepseek');
    assert.equal(inferModelFamily('pi', 'magpie/blue/volcengine/deepseek-v4.1-flash'), 'deepseek');
    assert.equal(inferModelFamily('opencode', 'deepseek/deepseek-reasoner'), 'deepseek');

    assert.equal(inferModelFamily('opencode', 'qwen'), 'qwen');
    assert.equal(inferModelFamily('opencode', 'qwen3-coder-plus'), 'qwen');
    assert.equal(inferModelFamily('pi', 'qwen/qwq-32b'), 'qwen');

    assert.equal(inferModelFamily('opencode', 'grok'), 'xai');
    assert.equal(inferModelFamily('opencode', 'grok3'), 'xai');
    assert.equal(inferModelFamily('opencode', 'grok-3-beta'), 'xai');
    assert.equal(inferModelFamily('pi', 'xai/grok-2'), 'xai');
  });

  it('rejects partial non-token substrings and ignores routing group aliases before falling back to adapterId', () => {
    for (const nonMatching of [
      'myclaude',
      'claudex',
      'mygpt',
      'gptx',
      'mygemini',
      'geminix',
      'mydeepseek',
      'deepseekx',
      'myqwen',
      'qwenx',
      'mygrok',
      'grokx',
    ]) {
      assert.equal(inferModelFamily('pi', nonMatching), 'other', nonMatching);
    }

    assert.equal(inferModelFamily('codex', 'group/claude-sonnet'), 'openai');
    assert.equal(inferModelFamily('claude-code', 'group/dynamic'), 'anthropic');
    assert.equal(inferModelFamily('claude-code', null), 'anthropic');
    assert.equal(inferModelFamily('claude-code', '   '), 'anthropic');

    assert.equal(inferModelFamily('codex', null), 'openai');
    assert.equal(inferModelFamily('codex', 'custom-internal-model'), 'openai');

    assert.equal(inferModelFamily('antigravity', undefined), 'google');
    assert.equal(inferModelFamily('antigravity', ''), 'google');

    assert.equal(inferModelFamily('opencode', null), 'other');
    assert.equal(inferModelFamily('pi', 'unknown-custom-model'), 'other');
    assert.equal(inferModelFamily(null, null), 'other');
    assert.equal(inferModelFamily(undefined, 'mystery-model'), 'other');
  });
});
