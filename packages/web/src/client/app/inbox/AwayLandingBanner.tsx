import type { ReactElement } from 'react';
import { hasBroBriefContent } from '../../shared/lib/inbox-model.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';
import { BroBriefSummary } from './BroBriefSummary.js';
import { useInboxStore } from './inbox-store.js';

export function AwayLandingBanner(): ReactElement | null {
  const awayBannerOpen = useInboxStore((s) => s.awayBannerOpen);
  const attentionCount = useInboxStore((s) => s.model.attentionCount);
  const awaySince = useInboxStore((s) => s.awaySince);
  const brief = useInboxStore((s) => s.brief);
  const openTodoDrawer = useInboxStore((s) => s.openTodoDrawer);
  const dismissAwayBanner = useInboxStore((s) => s.dismissAwayBanner);
  const dismissBrief = useInboxStore((s) => s.dismissBrief);

  if (!awayBannerOpen || (attentionCount <= 0 && brief === null)) {
    return null;
  }

  const hasBro = hasBroBriefContent(brief?.bro);
  const hasNewBrief = brief !== null && (brief.lines.length > 0 || hasBro);
  const headingText =
    brief !== null ? `离开 ${brief.awayMinutes} 分钟后返回` : '仍有待处理的阻塞事项';
  const summaryText =
    brief !== null && brief.lines.length > 0
      ? brief.lines.map((line) => line.text).join(' · ')
      : hasNewBrief
        ? '/bro 晨会简报有需要关注的异常摘要'
        : awaySince !== null
          ? `离开期间没有新增变化，当前仍有 ${attentionCount} 项阻塞待办正在等你处理`
          : `当前有 ${attentionCount} 项阻塞待办正在等你处理`;

  return (
    <section
      id="away-landing-banner"
      className="away-landing-banner"
      role="region"
      aria-label="离开返回摘要"
    >
      <div className="away-landing-banner__body">
        <span className="mark mark--attend" aria-hidden="true" />
        <strong>{headingText}</strong>
        <span className="muted">{summaryText}</span>
        {hasBro ? (
          <BroBriefSummary
            bro={brief?.bro}
            onOpenLessons={(wsId) => {
              useAppStore.getState().requestGuardedAction(() => {
                dismissAwayBanner();
                useAppStore.getState().selectWorkspace(wsId);
                useAppStore.getState().setAssetsInitialTab('lessons');
                useAppStore.getState().setActiveView('assets');
              });
            }}
          />
        ) : null}
      </div>
      <div className="away-landing-banner__actions">
        <Button
          size="sm"
          variant="primary"
          data-act="away-open-inbox"
          onClick={() => {
            useAppStore.getState().requestGuardedAction(() => {
              dismissAwayBanner();
              useAppStore.getState().setActiveView('inbox');
            });
          }}
        >
          打开收件箱
        </Button>
        <Button
          size="sm"
          data-act="away-open-todos"
          onClick={() => {
            dismissAwayBanner();
            openTodoDrawer(null);
          }}
        >
          查看待办
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-act="away-dismiss"
          onClick={() => {
            dismissBrief();
          }}
        >
          知道了
        </Button>
      </div>
    </section>
  );
}
