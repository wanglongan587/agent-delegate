import { type ReactElement } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';
import { Button } from '../../shared/ui/index.js';

/**
 * 离开 ≥30 分钟且存在阻塞项时的首次自动落地摘要条（契约 3.6）。
 * 渲染在主舞台流中，不弹模态、不调用 focus()，确保不抢占正在编辑的输入框焦点。
 */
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

  const hasNewBrief = brief !== null && brief.lines.length > 0;
  const headingText =
    brief !== null ? `离开 ${brief.awayMinutes} 分钟后返回` : '仍有待处理的阻塞事项';
  const summaryText = hasNewBrief
    ? brief.lines.map((line) => line.text).join(' · ')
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
