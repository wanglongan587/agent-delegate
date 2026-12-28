import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COMMAND_INPUT_KEYS, CWD_INPUT_KEYS, PATH_INPUT_KEYS } from './tool-categorizer.js';
import { MAX_TOOL_INPUT_EVENT_BYTES, projectToolInputForEvent } from './tool-input-projector.js';

describe('domain/tools/tool-input-projector', () => {
  it('passes small inputs through with circular/bigint/Date/non-finite sanitization and drops non-JSON roots', () => {
    assert.deepEqual(projectToolInputForEvent('Read', undefined), { input: undefined });
    assert.deepEqual(
      projectToolInputForEvent('Read', () => {}),
      { input: undefined },
    );
    assert.deepEqual(projectToolInputForEvent('Read', Symbol('s')), { input: undefined });

    const circular: Record<string, unknown> = {
      file_path: 'src/app.ts',
      count: 42,
      ok: true,
      nil: null,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      big: 99n,
      validDate: new Date('2026-01-01T00:00:00.000Z'),
      badDate: new Date('invalid'),
      fn: () => {},
      sym: Symbol('k'),
      undef: undefined,
      arr: [1, undefined, () => {}, 'x'],
    };
    circular['self'] = circular;

    const res = projectToolInputForEvent('Read', circular);
    assert.equal(res.inputTruncated, undefined);
    assert.deepEqual(res.input, {
      file_path: 'src/app.ts',
      count: 42,
      ok: true,
      nil: null,
      nan: 'NaN',
      inf: 'Infinity',
      big: '99',
      validDate: '2026-01-01T00:00:00.000Z',
      badDate: null,
      arr: [1, null, null, 'x'],
      self: '[Circular]',
    });

    // Exact boundary: <= 65536 is untouched, 65537 is truncated
    const exactStr = 'a'.repeat(MAX_TOOL_INPUT_EVENT_BYTES - 2); // JSON quotes add 2 bytes
    assert.equal(projectToolInputForEvent('Read', exactStr).inputTruncated, undefined);
    assert.equal(projectToolInputForEvent('Read', `${exactStr}b`).inputTruncated, true);
  });

  it('truncates oversized string diff inputs on UTF-8 multi-byte boundaries and trims excess extracted paths', () => {
    const emojiTail = '🚀'.repeat(20_000);
    const diffInput = `*** Update File: src/feature.ts\n+${emojiTail}`;
    const res = projectToolInputForEvent('apply_patch', diffInput);
    assert.equal(res.inputTruncated, true);
    const projected = res.input as Record<string, unknown>;
    assert.equal(projected['__truncated'], true);
    assert.deepEqual(projected['paths'], ['src/feature.ts']);
    assert.equal(String(projected['head']).includes('\uFFFD'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(res.input), 'utf8') <= MAX_TOOL_INPUT_EVENT_BYTES);

    // Plain oversized string with 1-byte offset forces byte 2048 right inside a 4-byte UTF-8 emoji
    const plainGiant = `a${'🚀'.repeat(20_000)}`;
    const plainRes = projectToolInputForEvent('Bash', plainGiant);
    const plainProj = plainRes.input as Record<string, unknown>;
    assert.equal('paths' in plainProj, false);
    assert.equal(String(plainProj['head']).includes('\uFFFD'), false);
    assert.equal(Buffer.byteLength(String(plainProj['head']), 'utf8'), 2045);
    assert.equal(plainProj['originalBytes'], Buffer.byteLength(plainGiant, 'utf8'));

    // 70 short diff paths caps extractedPaths at 64
    const seventyShortPaths = `${Array.from(
      { length: 70 },
      (_, i) => `*** Update File: short_${i}.ts`,
    ).join('\n')}\n${'x'.repeat(70_000)}`;
    const cappedRes = projectToolInputForEvent('apply_patch', seventyShortPaths);
    assert.equal(((cappedRes.input as Record<string, unknown>)['paths'] as unknown[]).length, 64);

    // 64 huge paths (>64 KiB total) exercises the while-loop popping paths down into budget
    const manyHugePaths = Array.from(
      { length: 70 },
      (_, i) => `*** Update File: dir_${i}/${'p'.repeat(1_200)}.ts`,
    ).join('\n');
    const hugePathsRes = projectToolInputForEvent('apply_patch', manyHugePaths);
    const hugeProj = hugePathsRes.input as Record<string, unknown>;
    assert.ok(Array.isArray(hugeProj['paths']));
    assert.ok((hugeProj['paths'] as unknown[]).length < 64);
    assert.ok(Buffer.byteLength(JSON.stringify(hugeProj), 'utf8') <= MAX_TOOL_INPUT_EVENT_BYTES);
  });

  it('truncates oversized array inputs with itemCount, accurate UTF-8 originalBytes, and safe head preview', () => {
    const hugeArr = Array.from({ length: 2000 }, (_, i) => `🚀-${i}-${'x'.repeat(40)}`);
    const res = projectToolInputForEvent('Custom', hugeArr);
    assert.equal(res.inputTruncated, true);
    const projected = res.input as Record<string, unknown>;
    assert.equal(projected['__truncated'], true);
    assert.equal(projected['itemCount'], 2000);
    assert.equal(projected['originalBytes'], Buffer.byteLength(JSON.stringify(hugeArr), 'utf8'));
    assert.ok(Buffer.byteLength(JSON.stringify(res.input), 'utf8') <= MAX_TOOL_INPUT_EVENT_BYTES);
  });

  it('truncates all LARGE_TEXT_INPUT_KEYS, preserves whitelisted keys, and scales down whitelisted budgets when needed', () => {
    const largeTextKeys = [
      'old_string',
      'new_string',
      'oldString',
      'newString',
      'content',
      'newContent',
      'oldContent',
      'patch',
      'diff',
      'changes',
      'input',
      'text',
      'body',
      'code',
      'rawPartialJson',
    ];
    for (const key of largeTextKeys) {
      const payload: Record<string, unknown> = {
        [key]:
          key === 'patch' ? `*** Update File: src/from-p.ts\n${'x'.repeat(70_000)}` : 'short-val',
        filler: 'z'.repeat(70_000),
        keepSmall: 123,
      };
      const out = projectToolInputForEvent('Edit', payload);
      assert.equal(out.inputTruncated, true);
      const proj = out.input as Record<string, unknown>;
      assert.equal((proj[key] as Record<string, unknown>)['__truncated'], true, key);
      assert.equal(proj['keepSmall'], 123);
    }

    // Oversized object WITHOUT path keys or extracted diff paths does NOT synthesize empty `paths`
    const noPathsObj = projectToolInputForEvent('Bash', {
      command: 'echo hello',
      fillerA: 'a'.repeat(45_000),
      fillerB: 'b'.repeat(45_000),
      smallKeep: 'yes',
    });
    const noPathsProj = noPathsObj.input as Record<string, unknown>;
    assert.equal('paths' in noPathsProj, false);
    assert.equal(noPathsProj['command'], 'echo hello');
    assert.equal(noPathsProj['smallKeep'], 'yes');

    // Patch without explicit path key injects extracted `paths` even when `cwd` whitelist key IS present
    const patchWithCwd = projectToolInputForEvent('apply_patch', {
      cwd: '/repo',
      patch: `*** Update File: src/extracted-only.ts\n+${'a'.repeat(70_000)}`,
    });
    assert.deepEqual((patchWithCwd.input as Record<string, unknown>)['paths'], [
      'src/extracted-only.ts',
    ]);

    // Patch WITH explicit `file_path` does NOT synthesize redundant `paths`
    const patchWithExplicitPath = projectToolInputForEvent('apply_patch', {
      file_path: 'src/explicit.ts',
      patch: `*** Update File: src/extracted.ts\n+${'a'.repeat(70_000)}`,
    });
    assert.equal('paths' in (patchWithExplicitPath.input as Record<string, unknown>), false);

    // Non-whitelist key pruning deletes multiple largest non-whitelist keys until <= 64KiB while keeping smaller ones
    const pruneOrderObj: Record<string, unknown> = {
      file_path: 'src/keep-wl.ts',
      smallCustom: 'survives',
    };
    for (let i = 0; i < 34; i += 1) {
      pruneOrderObj[`med_${i}`] = { blob: 'm'.repeat(1_950) }; // JSON bytes ~1962 <= 2048 so NOT pre-truncated!
    }
    pruneOrderObj['bigNonWl1'] = { blob: 'B'.repeat(2_020) };
    pruneOrderObj['bigNonWl2'] = { blob: 'C'.repeat(2_010) };
    const prunedRes = projectToolInputForEvent('Edit', pruneOrderObj);
    const prunedProj = prunedRes.input as Record<string, unknown>;
    assert.equal(prunedProj['file_path'], 'src/keep-wl.ts');
    assert.equal(prunedProj['smallCustom'], 'survives');
    assert.equal('bigNonWl1' in prunedProj, false);
    assert.equal('bigNonWl2' in prunedProj, false);
    assert.ok(Buffer.byteLength(JSON.stringify(prunedProj), 'utf8') <= MAX_TOOL_INPUT_EVENT_BYTES);

    // Whitelisted object value <= maxFieldBytes vs > maxFieldBytes, and whitelisted array truncation
    const wlMixed = projectToolInputForEvent('Edit', {
      source: { nested: 'small' } as unknown,
      destination: { nested: 'y'.repeat(20_000) } as unknown,
      paths: ['a'.repeat(10_000), 'b'.repeat(10_000)],
      extraBig1: '1'.repeat(40_000),
      extraBig2: '2'.repeat(40_000),
      extraSmall: 'keep',
    });
    const wlProj = wlMixed.input as Record<string, unknown>;
    assert.deepEqual(wlProj['source'], { nested: 'small' });
    assert.equal((wlProj['destination'] as Record<string, unknown>)['__truncated'], true);
    const wlPaths = wlProj['paths'] as string[];
    assert.equal(wlPaths.length, 1);
    assert.equal(wlPaths[0]?.length, 10_000);
    assert.ok(Buffer.byteLength(JSON.stringify(wlProj), 'utf8') <= MAX_TOOL_INPUT_EVENT_BYTES);

    // Force Pass 2 progressive whitelist down-scaling ([4096, 1024, 256]): populate ALL 45 whitelisted keys with 10KB each
    const allWhitelist: Record<string, unknown> = {};
    for (const k of [...PATH_INPUT_KEYS, ...CWD_INPUT_KEYS, ...COMMAND_INPUT_KEYS]) {
      allWhitelist[k] = 'v'.repeat(10_000);
    }
    const scaled = projectToolInputForEvent('Edit', allWhitelist);
    assert.equal(scaled.inputTruncated, true);
    const scaledBytes = Buffer.byteLength(JSON.stringify(scaled.input), 'utf8');
    assert.ok(scaledBytes <= MAX_TOOL_INPUT_EVENT_BYTES, `expected <= 65536, got ${scaledBytes}`);
    // Every whitelisted key survives at <= 1024 chars (45 * 1024 ~ 46KB <= 65536, whereas 45 * 4096 ~ 184KB > 65536)
    const sampleVal = (scaled.input as Record<string, unknown>)['file_path'] as string;
    assert.equal(sampleVal.length, 1024);
  });
});
