import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { TaskRoutingReceiptSchema, type Message } from '@agent-delegate/contracts';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';
import { changeDigest } from './delegation-record.js';
import { independentReview } from './independent-review.js';
import { reviewEvidence } from './review-evidence.js';

function makeReceipt(overrides: Record<string, unknown> = {}) {
  return TaskRoutingReceiptSchema.parse({
    taskMessageId: 1,
    routingRevision: 1,
    reviewedRunId: 'run_1',
    routingGroupId: 'grp_1',
    tier: 'L1',
    matchedRuleId: 'team_dev',
    matchedRuleIndex: 1,
    matchedRuleName: '开发',
    executionMode: 'direct_specialist',
    selectedRoleId: 'worker',
    selectedRoleName: '开发',
    selectedAdapterId: 'pi',
    selectedModel: 'test',
    readOnly: false,
    isVerificationTurn: true,
    isCrossDomainMultiStep: false,
    reason: 'test',
    latencyMs: 0,
    ...overrides,
  });
}

describe('application/plans/review-evidence dynamic budget and truncation honesty', () => {
  it('allocates full remaining budget dynamically (beyond old 12KB/14KB cap) and marks complete snapshots honestly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-rev-dyn-'));
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      const bigBody =
        Array.from({ length: 400 }, (_, i) => `export const value_${i + 1} = ${i + 1};`).join(
          '\n',
        ) + '\n';
      const depBody = 'export const helper = () => 1;\n';
      fs.writeFileSync(path.join(ws, 'src', 'helper.ts'), depBody, 'utf8');
      fs.writeFileSync(
        path.join(ws, 'src', 'big.ts'),
        `import { helper } from './helper.js';\nexport const call = helper;\n${bigBody}`,
        'utf8',
      );
      const changedFiles = [
        { path: 'src/big.ts', status: 'modified' as const, added: 400, removed: 0 },
      ];
      const digest = changeDigest(nodeLocalFs, ws, changedFiles)!;
      const receipt = makeReceipt({ changeDigest: digest });
      const output = {
        id: 2,
        channelId: 'ch_1',
        senderType: 'agent',
        senderAgentId: 'worker',
        content: 'done',
        createdAt: new Date().toISOString(),
        metadata: {
          runId: 'run_1',
          adapterId: 'pi',
          routingReceipt: { ...receipt, isVerificationTurn: false },
          changedFiles,
        },
      } as Message;
      const ctx = {
        localFs: nodeLocalFs,
        reviewDiff: async () => ({
          workspaceId: 'ws_1',
          truncated: false,
          files: [
            {
              filePath: 'src/big.ts',
              hunks: [
                {
                  header: '@@ -1 +1 @@',
                  lines: [{ kind: 'add', content: 'export const call = helper;' }],
                },
              ],
            },
          ],
        }),
      } as unknown as DagOrchestratorContext;

      const text = await reviewEvidence(ctx, 'ws_1', 'ch_1', ws, receipt, [output], 'review', {
        hasReadReviewFileTool: true,
      });
      assert.match(text, /完整文件快照/);
      assert.match(text, /402\| export const value_400 = 400;/);
      assert.match(text, /1跳导入源码快照 src\/helper\.ts/);
      assert.match(text, /已完整附上（未截断）/);
      assert.doesNotMatch(text, /已截断/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reports explicit line ranges and read_review_file guidance when truncated, never claiming complete attachment', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-rev-trunc-'));
    try {
      const ws = path.join(tmp, 'ws');
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      const lines = Array.from(
        { length: 600 },
        (_, i) => `export const assertLine_${i + 1} = "${'a'.repeat(40)}";`,
      );
      const content = lines.join('\n') + '\n';
      fs.writeFileSync(path.join(ws, 'src', 'huge.test.ts'), content, 'utf8');
      const changedFiles = [
        { path: 'src/huge.test.ts', status: 'modified' as const, added: 600, removed: 0 },
      ];
      const digest = changeDigest(nodeLocalFs, ws, changedFiles)!;
      const receipt = makeReceipt({ changeDigest: digest });
      const output = {
        id: 2,
        channelId: 'ch_1',
        senderType: 'agent',
        senderAgentId: 'worker',
        content: 'done',
        createdAt: new Date().toISOString(),
        metadata: {
          runId: 'run_1',
          adapterId: 'pi',
          routingReceipt: { ...receipt, isVerificationTurn: false },
          changedFiles,
        },
      } as Message;
      const ctx = {
        localFs: nodeLocalFs,
        reviewDiff: async () => ({
          workspaceId: 'ws_1',
          truncated: false,
          files: [
            {
              filePath: 'src/huge.test.ts',
              hunks: [{ header: '@@ -1 +1 @@', lines: [{ kind: 'add', content: 'changed' }] }],
            },
          ],
        }),
      } as unknown as DagOrchestratorContext;

      const text = await reviewEvidence(ctx, 'ws_1', 'ch_1', ws, receipt, [output], 'review', {
        hasReadReviewFileTool: true,
        totalBudgetChars: 6_000,
      });
      assert.match(text, /已截断：仅展示第 1–\d+ 行，共 600 行/);
      assert.match(
        text,
        /read_review_file\(\{ path: "src\/huge\.test\.ts", startLine: \d+, endLine: \d+ \}\)/,
      );
      assert.doesNotMatch(text, /已完整附上/);

      const reviewTurn = independentReview(
        { id: 'ch_1', workspaceId: 'ws_1', type: 'planner' } as never,
        {
          id: 'rev',
          displayName: '复核',
          adapterId: 'codex',
          model: 'gpt-6.3-astra',
          enabled: true,
        } as never,
        output,
        undefined,
        [output],
        true,
      );
      assert.match(reviewTurn.overridePrompt ?? '', /read_review_file/);
      assert.match(reviewTurn.overridePrompt ?? '', /禁止运行任何 Shell\/终端命令/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
