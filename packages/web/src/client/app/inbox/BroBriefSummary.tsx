import type { ReactElement } from 'react';
import { type BroMorningBrief, hasBroBriefContent } from '../../shared/lib/inbox-model.js';

export function BroBriefSummary({
  bro,
  onOpenLessons,
}: {
  readonly bro: BroMorningBrief | null | undefined;
  readonly onOpenLessons?: (workspaceId: string, lessonId: string) => void;
}): ReactElement | null {
  if (!hasBroBriefContent(bro) || !bro) {
    return null;
  }

  return (
    <div className="bro-brief" data-testid="bro-morning-brief">
      <div className="bro-brief__pills">
        {bro.collapsedGreenSubtaskCount > 0 ? (
          <span className="chip mono bro-brief__pill">
            已折叠 {bro.collapsedGreenSubtaskCount} 个全绿常规子任务
          </span>
        ) : null}
        {bro.highRiskFuses.length > 0 ? (
          <span className="chip mono bro-brief__pill bro-brief__pill--del">
            高危熔断 {bro.highRiskFuses.length}：{bro.highRiskFuses.map((f) => f.title).join('、')}
          </span>
        ) : null}
        {bro.crossFamilyDisagreements.length > 0 ? (
          <span className="chip mono bro-brief__pill bro-brief__pill--attend">
            跨家族分歧 {bro.crossFamilyDisagreements.length}：
            {bro.crossFamilyDisagreements.map((d) => d.title).join('、')}
          </span>
        ) : null}
        {bro.highNetChurn.length > 0 ? (
          <span className="chip mono bro-brief__pill bro-brief__pill--attend">
            大净改动 {bro.highNetChurn.length}：
            {bro.highNetChurn.map((c) => `${c.title}(+${c.netChurn})`).join('、')}
          </span>
        ) : null}
        {bro.notRunItems.length > 0 ? (
          <span className="chip mono bro-brief__pill bro-brief__pill--attend">
            Not run {bro.notRunItems.length}：{bro.notRunItems.map((n) => n.title).join('、')}
          </span>
        ) : null}
        {bro.seen3xLessons.map((lesson) => (
          <span key={lesson.lessonId} className="chip mono bro-brief__pill bro-brief__pill--attend">
            <span>
              Seen 3x ({lesson.distinctDaysCount}天/{lesson.observationCount}次)：{lesson.title}
            </span>
            {onOpenLessons !== undefined ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-act="bro-open-lessons"
                onClick={() => onOpenLessons(lesson.workspaceId, lesson.lessonId)}
              >
                查看经验
              </button>
            ) : null}
          </span>
        ))}
      </div>
    </div>
  );
}
