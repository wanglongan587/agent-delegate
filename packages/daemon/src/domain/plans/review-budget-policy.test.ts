import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  allocateDynamicInlineBudget,
  classifyReviewFilePriority,
  formatTruncationNotice,
  reviewPriorityWeight,
  sliceBoundedFileSnapshot,
} from './review-budget-policy.js';

describe('domain/plans/review-budget-policy', () => {
  it('classifies review priorities and orders changed_source > changed_test > imported_source > historical_diff', () => {
    assert.equal(classifyReviewFilePriority('src/index.ts', 'changed'), 'changed_source');
    assert.equal(classifyReviewFilePriority('src/index.test.ts', 'changed'), 'changed_test');
    assert.equal(classifyReviewFilePriority('tests/foo.mjs', 'changed'), 'changed_test');
    assert.equal(classifyReviewFilePriority('pkg/foo_test.go', 'changed'), 'changed_test');
    assert.equal(classifyReviewFilePriority('src/util.ts', 'imported'), 'imported_source');
    assert.equal(classifyReviewFilePriority('src/index.ts', 'historical'), 'historical_diff');

    assert.ok(
      reviewPriorityWeight('changed_source') > reviewPriorityWeight('changed_test') &&
        reviewPriorityWeight('changed_test') > reviewPriorityWeight('imported_source') &&
        reviewPriorityWeight('imported_source') > reviewPriorityWeight('historical_diff'),
    );
  });

  it('allocates dynamic inline budget proportionally without static 12KB/14KB caps', () => {
    // Single remaining test file gets the full 30 KB remaining budget!
    assert.equal(allocateDynamicInlineBudget(30_000, 3, 3), 30_000);
    // Changed source (weight 4) gets larger share than changed test (weight 3).
    assert.equal(allocateDynamicInlineBudget(36_000, 4, 7), Math.floor((36_000 * 4) / 7));
    assert.equal(allocateDynamicInlineBudget(36_000, 3, 7), Math.floor((36_000 * 3) / 7));
    // Exhausted budget returns 0.
    assert.equal(allocateDynamicInlineBudget(0, 4, 4), 0);
    assert.equal(allocateDynamicInlineBudget(5000, 4, 0), 0);
  });

  it('slices bounded file snapshots on line boundaries with accurate line counts and truncation flags', () => {
    const empty = sliceBoundedFileSnapshot('empty.ts', '', 0, 1000);
    assert.equal(empty.totalLines, 0);
    assert.equal(empty.shownStartLine, 1);
    assert.equal(empty.shownEndLine, 0);
    assert.equal(empty.truncated, false);
    assert.equal(empty.content, '');

    const full = sliceBoundedFileSnapshot('a.ts', 'line1\nline2\n', 12, 1000);
    assert.equal(full.totalLines, 2);
    assert.equal(full.shownStartLine, 1);
    assert.equal(full.shownEndLine, 2);
    assert.equal(full.truncated, false);
    assert.equal(full.content, '1| line1\n2| line2');

    const lines = Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const partial = sliceBoundedFileSnapshot('big.ts', lines, Buffer.byteLength(lines), 40);
    assert.equal(partial.totalLines, 10);
    assert.equal(partial.shownStartLine, 1);
    assert.ok(partial.shownEndLine >= 1 && partial.shownEndLine < 10);
    assert.equal(partial.truncated, true);
    assert.equal(partial.totalBytes, Buffer.byteLength(lines));

    const hugeSingleLine = 'x'.repeat(200);
    const slicedSingle = sliceBoundedFileSnapshot('min.js', hugeSingleLine, 200, 25);
    assert.equal(slicedSingle.totalLines, 1);
    assert.equal(slicedSingle.shownEndLine, 1);
    assert.equal(slicedSingle.truncated, true);
    assert.equal(slicedSingle.content.length, 25);
  });

  it('formats accurate non-truncated and truncated notices with read_review_file guidance', () => {
    const full = sliceBoundedFileSnapshot('a.ts', 'x\ny\n', 4, 100);
    assert.match(formatTruncationNotice(full, true), /完整文件快照/);
    assert.doesNotMatch(formatTruncationNotice(full, true), /已截断/);

    const trunc = sliceBoundedFileSnapshot(
      'big.test.ts',
      Array.from({ length: 50 }, (_, i) => `it('case ${i}', () => {});`).join('\n'),
      1300,
      120,
    );
    const withTool = formatTruncationNotice(trunc, true);
    assert.match(withTool, /已截断：仅展示第 1–\d+ 行，共 50 行 \/ 1300 字节/);
    assert.match(
      withTool,
      /read_review_file\(\{ path: "big\.test\.ts", startLine: \d+, endLine: \d+ \}\)/,
    );

    const withoutTool = formatTruncationNotice(trunc, false);
    assert.match(withoutTool, /未挂载 read_review_file/);
    assert.match(withoutTool, /REVIEW: PENDING/);
  });
});
