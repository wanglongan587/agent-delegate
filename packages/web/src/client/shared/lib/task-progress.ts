import type { TaskRoutingReceipt } from '@agent-delegate/contracts';

type State = 'running' | 'failed' | 'completed' | 'dryrun';

export function taskProgress(receipt: TaskRoutingReceipt, status: State = 'completed') {
  const waiting = (label: string) => ({ label, variant: 'warning' as const, done: false });
  const running = (label: string) => ({ label, variant: 'info' as const, done: false });
  const failed = (label: string) => ({ label, variant: 'danger' as const, done: false });
  const done = (label: string) => ({ label, variant: 'success' as const, done: true });
  if (status === 'dryrun') return running('试算预览');
  if (receipt.waitingReason) return waiting(receipt.waitingReason);
  if (status === 'failed') return failed(receipt.isVerificationTurn ? '复核未完成' : '执行失败');
  if (status === 'running') {
    if (receipt.diagnosisOf) return running('正在只读核查');
    if (receipt.isVerificationTurn) return running('正在独立复核');
    if (receipt.testOf || receipt.matchedRuleId === 'team_test') return running('正在测试');
    if (receipt.repairOf) return running('正在返修并验证');
    return running(receipt.matchedRuleId === 'team_design' ? '正在分析' : '执行中');
  }
  if (receipt.reviewState === 'changes_requested') return failed('复核要求修改');
  if (receipt.verification === 'failed') return failed('验证未通过');
  if (receipt.requiresTests && receipt.verification !== 'passed') return waiting('测试尚未确认');
  if (receipt.reviewState === 'approved') return done('独立复核通过');
  if (receipt.reviewState === 'exempt') return done('已完成 · 免审');
  if (receipt.reviewState === 'running') return running('正在独立复核');
  if (
    receipt.reviewState === 'pending' ||
    receipt.isVerificationTurn ||
    receipt.verifyReviewerRoleId
  )
    return waiting('等待独立复核');
  if (receipt.verification === 'pending' || receipt.verification === 'unknown')
    return waiting('验证尚未确认');
  if (receipt.diagnosisOf) return waiting('只读核查结束 · 待核对结果');
  return done(receipt.verification === 'passed' ? '验证通过' : '执行结束');
}
