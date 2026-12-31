import type {
  ExecutionPlan,
  PlanDetailResponse,
  RequirementCard,
  VerificationGateStatus,
} from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import { deriveClauseTraceSummary, deriveHonestEvidenceGates } from './evidence-bundle-summary.js';

const chipCls = (s: VerificationGateStatus): string =>
  s === 'passed'
    ? 'chip chip--add'
    : s === 'failed'
      ? 'chip chip--del'
      : s === 'skipped'
        ? 'chip'
        : 'chip chip--attend';

export function HonestEvidenceBundlePanel({
  plan,
  detail,
  latestCard,
}: {
  readonly plan: ExecutionPlan;
  readonly detail: PlanDetailResponse | undefined;
  readonly latestCard: RequirementCard | null;
}): ReactElement {
  const gates = deriveHonestEvidenceGates(plan, detail);
  const trace = deriveClauseTraceSummary(plan, detail, latestCard);
  const taskKind = plan.verificationEvidence?.taskKind ?? null;

  return (
    <div className="v6-artifact v6-honest-bundle" data-testid="honest-evidence-bundle">
      <div className="v6-honest-bundle__head">
        <div className="v6-artifact-title">机器验证证据包 · {plan.title}</div>
        {taskKind !== null ? <span className="chip mono">{taskKind}</span> : null}
      </div>
      <ul className="v6-evidence-gates" aria-label="机器验证证据（含可选浏览器回执）">
        {gates.map((gate) => (
          <li key={gate.id} className="v6-evidence-gate" data-gate-id={gate.id}>
            <div className="v6-evidence-gate__row">
              <span className="v6-evidence-gate__label">{gate.label}</span>
              <span className={`${chipCls(gate.status)} mono`}>{gate.statusLabel}</span>
            </div>
            <div className="v6-evidence-gate__detail muted">{gate.detail}</div>
          </li>
        ))}
      </ul>
      {trace !== null ? (
        <div className="v6-clause-trace" data-testid="clause-trace-matrix">
          <div className="v6-clause-trace__head">
            <span>条款追踪矩阵</span>
            <span className="chip mono">覆盖率 {trace.coveragePercent}%</span>
          </div>
          {trace.unmappedClauseIds.length > 0 ? (
            <div className="v6-clause-trace__warn" role="status">
              未映射条款：{trace.unmappedClauseIds.join('、')}
            </div>
          ) : null}
          {trace.rows.length > 0 ? (
            <ul className="v6-clause-trace__list">
              {trace.rows.map((row) => (
                <li key={row.clauseId} className="v6-clause-trace__row">
                  <div className="v6-clause-trace__top">
                    <span className="mono">{row.clauseId}</span>
                    {row.sourceMessageIds.map((mid) => (
                      <span key={mid} className="chip mono">
                        #{mid}
                      </span>
                    ))}
                    <span
                      className={`chip mono${row.verifiedBySubtaskIds.length > 0 ? ' chip--add' : row.covered ? '' : ' chip--attend'}`}
                    >
                      {row.verifiedBySubtaskIds.length > 0
                        ? `已验证 (${row.verifiedBySubtaskIds.join(', ')})`
                        : row.covered
                          ? `已映射 (${row.subtaskIds.join(', ')})`
                          : '未映射'}
                    </span>
                  </div>
                  <div className="v6-artifact-desc">{row.text}</div>
                </li>
              ))}
            </ul>
          ) : null}
          {trace.excludedScope.length > 0 ? (
            <div className="v6-artifact-desc muted">排除范围：{trace.excludedScope.join('；')}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
