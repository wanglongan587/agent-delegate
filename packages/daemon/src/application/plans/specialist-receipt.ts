import type {
  Message,
  MessageChangedFileRef,
  TaskRoutingReceipt,
  TaskRoutingGroup,
} from '@agent-delegate/contracts';
import type {
  DagOrchestratorContext,
  DirectSpecialistTurnInput,
} from './dag-orchestrator-types.js';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DriverRunCompletion } from '../runs/index.js';
import { reviewCandidates } from '../routing/delegation-policy.js';
import { isDocumentTypo } from './review-evidence.js';
import { assessReview } from './review-repair.js';
import { combinedFiles } from './delegation-checkpoint.js';
import { isIndependent } from './independent-review.js';
import { changeDigest } from './delegation-record.js';
import { operationEvidence } from '../../domain/plan/operation-evidence.js';

export function specialistReceipt(
  ctx: DagOrchestratorContext,
  req: DirectSpecialistTurnInput,
  effectiveReceipt: TaskRoutingReceipt,
  step: DelegationStep | undefined,
  completion: DriverRunCompletion,
  changedFiles: readonly MessageChangedFileRef[],
  taskMessages: Message[],
  effectiveCwd: string | undefined,
  group: TaskRoutingGroup,
  workspaceId: string,
) {
  effectiveReceipt = { ...effectiveReceipt, evidenceIds: taskMessages.map((m) => m.id) };
  if (req.handoffFiles) changedFiles = combinedFiles(changedFiles, req.handoffFiles);
  if (effectiveReceipt.repairOf)
    changedFiles = combinedFiles(
      changedFiles,
      taskMessages.find((m) => m.metadata.runId === effectiveReceipt?.repairOf)?.metadata
        .changedFiles,
    );
  if (req.isVerificationTurn) {
    effectiveReceipt = assessReview(
      ctx,
      effectiveReceipt,
      taskMessages,
      completion.text.trim(),
      effectiveCwd,
    );
  } else if (!effectiveReceipt.readOnly) {
    const digest = changeDigest(ctx.localFs, effectiveCwd, changedFiles);
    const typo =
      !effectiveReceipt.requiresTests && isDocumentTypo(changedFiles, req.message?.content);
    const ops = operationEvidence(completion.events);
    const next = ctx.currentGroup?.(workspaceId, effectiveReceipt.taskMessageId);
    const author = effectiveReceipt;
    const available =
      next &&
      reviewCandidates(
        next,
        ctx.rosterAgentsRepo.list(),
        ctx.doctorSnapshot?.() ?? null,
        ctx.getRateLimitedRoleIds?.(),
      ).some((a) => isIndependent(a.id, author));
    const unchanged =
      !req.handoffFiles?.length ||
      ops.edited ||
      changeDigest(ctx.localFs, effectiveCwd, req.handoffFiles) === effectiveReceipt.changeDigest;
    const verification =
      ops.verification === 'failed'
        ? 'failed'
        : digest &&
            unchanged &&
            group.rules.some(
              (r) =>
                r.enabled &&
                r.id === 'team_test' &&
                r.targetRoleIds.includes(effectiveReceipt.selectedRoleId),
            )
          ? ops.verification
          : 'unknown';
    if (step)
      ctx.ledger?.advance(step, {
        files: [...changedFiles],
        digest,
        confirmedCalls: ops.confirmedCalls,
        unresolvedCalls: ops.unresolvedCalls,
      });
    effectiveReceipt = {
      ...effectiveReceipt,
      reviewState:
        typo && digest && verification !== 'failed' && !effectiveReceipt.repairOf
          ? 'exempt'
          : 'pending',
      verification,
      waitingReason: !digest
        ? '缺少可核实的改动版本。'
        : !typo && !available
          ? '独立审核备选已用尽。'
          : effectiveReceipt.requiresTests && verification !== 'passed'
            ? '等待测试证据。'
            : undefined,
      changeDigest: digest,
    };
  }

  return { receipt: effectiveReceipt, changedFiles };
}
