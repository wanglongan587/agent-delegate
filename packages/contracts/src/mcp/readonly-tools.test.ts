import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as m from './index.js';

describe('Read-Only MCP Tool Contracts', () => {
  it('validates read_review_file schema strictly', () => {
    assert.deepEqual(m.READONLY_MCP_TOOL_NAMES, ['read_review_file']);
    assert.equal(m.ReadonlyMcpToolNameSchema.parse('read_review_file'), 'read_review_file');
    assert.equal(m.ReadonlyMcpToolNameSchema.safeParse('bash').success, false);

    const readParsed = m.ReadReviewFileInputSchema.parse({ path: 'src/app.ts' });
    assert.equal(readParsed.startLine, 1);
    assert.equal(readParsed.endLine, undefined);
    assert.equal(
      m.ReadReviewFileInputSchema.safeParse({ path: 'a.ts', cwd: '/etc' }).success,
      false,
    );
    assert.equal(
      m.ReadReviewFileInputSchema.safeParse({ path: 'a.ts', startLine: 0 }).success,
      false,
    );

    const readOut = m.ReadReviewFileOutputSchema.parse({
      path: 'src/app.ts',
      startLine: 1,
      endLine: 20,
      totalLines: 100,
      totalBytes: 4200,
      hasMore: true,
      truncatedByCharBudget: false,
      content: '1| export const x = 1;',
      reviewDigestVerified: true,
    });
    assert.equal(readOut.hasMore, true);
  });
});
