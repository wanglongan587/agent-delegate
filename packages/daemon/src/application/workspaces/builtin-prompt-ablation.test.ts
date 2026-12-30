import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUILTIN_ROSTER_PRESETS,
  buildPresetPromptVariant,
  measurePromptTokenFootprint,
  PROMPT_ABLATION_VARIANTS,
  type PromptAblationVariant,
  type PromptFootprintMetrics,
} from './builtin-presets.js';

describe('application/workspaces/builtin-prompt-ablation (offline scaffold)', () => {
  it('exposes the 3 canonical ablation variants and measures empty & non-empty prompt footprints deterministically', () => {
    assert.deepEqual(PROMPT_ABLATION_VARIANTS, ['full', 'minimal_contract', 'zero_prose']);

    const empty: PromptFootprintMetrics = measurePromptTokenFootprint('');
    assert.deepEqual(empty, { chars: 0, bytes: 0, lines: 0, estimatedTokens: 0 });

    const unicode = measurePromptTokenFootprint('line1\r\n中文');
    assert.equal(unicode.chars, 9);
    assert.equal(unicode.bytes, 13);
    assert.equal(unicode.lines, 2);
    assert.equal(unicode.estimatedTokens, 3);
  });

  it('produces monotonically decreasing token footprints across full -> minimal_contract -> zero_prose for every builtin preset', () => {
    assert.ok(BUILTIN_ROSTER_PRESETS.length >= 7);

    const summaryByVariant: Record<PromptAblationVariant, number> = {
      full: 0,
      minimal_contract: 0,
      zero_prose: 0,
    };

    for (const preset of BUILTIN_ROSTER_PRESETS) {
      const fullPrompt = buildPresetPromptVariant(preset, 'full');
      const minPrompt = buildPresetPromptVariant(preset, 'minimal_contract');
      const zeroPrompt = buildPresetPromptVariant(preset, 'zero_prose');

      assert.ok(fullPrompt.includes(preset.personaPrompt));
      assert.ok(fullPrompt.includes(preset.specialtySummary));
      assert.equal(minPrompt.includes(preset.personaPrompt), false);
      assert.equal(zeroPrompt.includes(preset.personaPrompt), false);
      assert.ok(zeroPrompt.includes(`role=${preset.id}`));

      const fullMetrics = measurePromptTokenFootprint(fullPrompt);
      const minMetrics = measurePromptTokenFootprint(minPrompt);
      const zeroMetrics = measurePromptTokenFootprint(zeroPrompt);

      assert.ok(
        zeroMetrics.estimatedTokens < minMetrics.estimatedTokens,
        `${preset.id}: zero_prose (${zeroMetrics.estimatedTokens}) should be smaller than minimal_contract (${minMetrics.estimatedTokens})`,
      );
      assert.ok(
        minMetrics.estimatedTokens < fullMetrics.estimatedTokens,
        `${preset.id}: minimal_contract (${minMetrics.estimatedTokens}) should be smaller than full (${fullMetrics.estimatedTokens})`,
      );

      summaryByVariant.full += fullMetrics.estimatedTokens;
      summaryByVariant.minimal_contract += minMetrics.estimatedTokens;
      summaryByVariant.zero_prose += zeroMetrics.estimatedTokens;
    }

    assert.ok(summaryByVariant.zero_prose < summaryByVariant.minimal_contract);
    assert.ok(summaryByVariant.minimal_contract < summaryByVariant.full);
  });
});
