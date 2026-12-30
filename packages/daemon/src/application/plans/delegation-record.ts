import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Message, MessageChangedFileRef, TaskRoutingReceipt } from '@agent-delegate/contracts';
import type { LocalFsPort } from '../../ports/local-fs.js';
import { assertPathContained } from '../../config/index.js';

export function continuingTask(history: readonly Message[], channelId: string, prompt: string) {
  const text = prompt.trim();
  const continuation =
    /^(?:按|照|继续|接着|就用|用第|改成|再|上面|刚才|这个|那就|补上|please continue|go ahead|use the)/i;
  const reference =
    /^(?:请\s*)?(?:帮我\s*)?(?:针对|为|给|对)\s*(?:上面|上述|刚才|前面|上一轮|上一步|这个|这份|这段)(?:的)?(?:函数|方法|模块|代码|实现|方案|改动|修改|需求|任务|设计|组件|接口|测试|结果|问题|补丁|用例|文件)/;
  if (!continuation.test(text) && !reference.test(text)) return;
  const last = history.findLast(
    (m) => m.channelId === channelId && m.senderType === 'user' && !m.metadata.offstage,
  );
  return last?.metadata.routingReceipt?.taskMessageId ?? last?.id;
}
export function missingDesign(history: readonly Message[], channelId: string, taskId: number) {
  const design = taskHistory(history, channelId, taskId).findLast(
    (m) => m.metadata.routingReceipt?.matchedRuleId === 'team_design',
  );
  return (
    !!design &&
    (design.senderType !== 'agent' ||
      design.metadata.toolOnlyTurn === true ||
      !design.content.trim())
  );
}
export function taskHistory(history: readonly Message[], channelId: string, taskId: number) {
  return history.filter(
    (m) =>
      m.channelId === channelId &&
      !m.metadata.offstage &&
      m.senderType !== 'director' &&
      (m.id === taskId ||
        m.metadata.routingReceipt?.taskMessageId === taskId ||
        (m.senderType === 'agent' && m.metadata.sourceTaskId === taskId)),
  );
}

export function changeDigest(
  fs: LocalFsPort,
  root: string | undefined,
  files: readonly MessageChangedFileRef[],
) {
  if (!root || !files.length) return;
  try {
    const dir = fs.realpath(root);
    const digest = createHash('sha256');
    for (const f of files) {
      const file = path.resolve(dir, f.path);
      assertPathContained(dir, file);
      digest.update(JSON.stringify([f.path, f.status]));
      if (f.status === 'deleted') {
        if (fs.exists(file)) return;
        continue;
      }
      const real = fs.realpath(file);
      assertPathContained(dir, real);
      if (!fs.stat(real).isFile) return;
      digest.update(createHash('sha256').update(fs.readFileBuffer(real)).digest());
    }
    return digest.digest('hex');
  } catch {
    return;
  }
}
export function reviewResult(
  text: string,
  expected: string | undefined,
  actual: string | undefined,
): TaskRoutingReceipt['reviewState'] {
  if (!expected || actual !== expected) return 'pending';
  const verdict = text.trim().split(/\r?\n/).at(-1)?.trim();
  if (verdict === 'REVIEW: CHANGES_REQUESTED') return 'changes_requested';
  return verdict === 'REVIEW: APPROVED' ? 'approved' : 'pending';
}
