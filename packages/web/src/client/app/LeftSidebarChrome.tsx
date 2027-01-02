import type { Channel } from '@agent-delegate/contracts';
import {
  AlertCircle,
  BookOpen,
  Workflow,
  Check,
  Inbox,
  Monitor,
  PanelLeftClose,
  Search,
  Settings,
  Users,
} from 'lucide-react';
import { type ReactElement, useEffect } from 'react';
import type { BriefFact, InboxModel } from '../shared/lib/inbox-model.js';
import { formatModShortcut } from '../shared/lib/platform.js';
import { isNarrowViewportNow, restoreFocusToVisibleTarget } from '../shared/lib/viewport-focus.js';
import { useAppStore } from '../shared/state/app-store.js';
import { rememberNavigationOrigin } from '../shared/state/navigation-origin.js';
import { usePaletteStore } from '../shared/state/palette-store.js';
import { isElementFocusable, isNodeLike, registerOverlayLayer } from '../shared/ui/dialog-a11y.js';
import { BrandMark } from '../shared/ui/index.js';
import { PresenceMark } from '../shared/ui/PresenceMark.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { switchSurface } from './ui-actions.js';

export function useSidebarOverlayMenus(
  openMenuWsId: string | null,
  openRowActionsId: string | null,
  setOpenMenuWsId: (id: string | null) => void,
  setOpenRowActionsId: (id: string | null) => void,
): void {
  useEffect(() => {
    if (
      (openMenuWsId === null && openRowActionsId === null) ||
      typeof globalThis.window === 'undefined'
    ) {
      return;
    }
    const doc = globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () =>
        doc?.querySelector<HTMLElement>(
          openRowActionsId !== null ? '.thread-row-actions' : '[role="menu"]',
        ) ?? null,
      baseZIndex: 45,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229 || !layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (openRowActionsId !== null) {
          const closedId = openRowActionsId;
          setOpenRowActionsId(null);
          const trigger = doc?.querySelector<HTMLElement>(`[data-row-more-for="${closedId}"]`);
          if (isElementFocusable(trigger)) trigger.focus();
          return;
        }
        const closedWsId = openMenuWsId;
        setOpenMenuWsId(null);
        if (closedWsId !== null) {
          const trigger = doc?.querySelector<HTMLElement>(`[data-ws-add-for="${closedWsId}"]`);
          if (isElementFocusable(trigger)) trigger.focus();
        }
        return;
      }
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        const menuRoot = doc?.querySelector<HTMLElement>(
          openRowActionsId !== null ? '.thread-row-actions' : '[role="menu"]',
        );
        const items = Array.from(
          menuRoot?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const cur = items.indexOf(doc.activeElement as HTMLElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : cur < 0
                ? event.key === 'ArrowUp'
                  ? items.length - 1
                  : 0
                : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent | MouseEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = isNodeLike(event.target) ? (event.target as HTMLElement) : null;
      if (openMenuWsId !== null && target?.closest('[role="menu"], .ws-hover-actions') === null) {
        setOpenMenuWsId(null);
      }
      if (
        openRowActionsId !== null &&
        target?.closest('.thread-row-actions, .thread-more-btn') === null
      ) {
        setOpenRowActionsId(null);
      }
    };
    const keyTarget = doc.defaultView ?? globalThis.window ?? doc;
    keyTarget.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('pointerdown', onPointerDown);
    return () => {
      keyTarget.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('pointerdown', onPointerDown);
      layer.dispose();
    };
  }, [openMenuWsId, openRowActionsId, setOpenMenuWsId, setOpenRowActionsId]);
}

export function LeftSidebarBrandAndSearch({
  inboxModel,
  inboxBrief,
}: {
  readonly inboxModel: InboxModel;
  readonly inboxBrief: BriefFact | null;
}): ReactElement {
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);

  return (
    <>
      <div className="v6-brand">
        <BrandMark size={32} className="v6-brand-logo" />
        <span className="v6-brand-name">Agent Delegate</span>
        <button
          type="button"
          className="btn btn--ghost btn--icon sidebar-collapse-btn"
          aria-label="收起左侧导航栏"
          title={`收起左侧导航栏 (${formatModShortcut('B')})`}
          onClick={() => {
            if (isNarrowViewportNow()) {
              setMobileDrawerOpen(false);
            } else {
              setSidebarCollapsed(true);
            }
            restoreFocusToVisibleTarget(
              null,
              '#center-header #btn-toggle-sidebar, #stage-header #btn-toggle-sidebar, .desk-head #btn-toggle-sidebar',
            );
          }}
        >
          <PanelLeftClose size={14} strokeWidth={1.5} />
        </button>
      </div>

      <div id="sidebar-top" className="sidebar-top sidebar-top--row">
        <button
          type="button"
          id="btn-sidebar-search"
          className="sidebar-action-btn"
          aria-label="搜索待办、线程、文件、动作"
          onClick={() => usePaletteStore.getState().openPalette()}
        >
          <span className="sidebar-action-left">
            <Search size={14} strokeWidth={1.5} />
            <span>搜索或跳转</span>
          </span>
          <kbd className="kbd">{formatModShortcut('K')}</kbd>
        </button>
        {inboxModel.attentionCount > 0 ? (
          <button
            type="button"
            id="btn-sidebar-attend"
            className="sidebar-attend-pill"
            data-testid="sidebar-attend-pill"
            aria-label={`待你处理 ${inboxModel.attentionCount} 项，打开待办详情`}
            title={`查看待你处理的 ${inboxModel.attentionCount} 项阻塞待办`}
            onClick={() => useInboxStore.getState().openTodoDrawer(null)}
          >
            <span className="mark mark--attend" aria-hidden="true" />
            <span>待处理</span>
            <span className="mono">{inboxModel.attentionCount}</span>
          </button>
        ) : null}
        {inboxModel.running.length > 0 || inboxModel.later.length > 0 || inboxBrief !== null ? (
          <button
            type="button"
            id="btn-sidebar-activity"
            className="sidebar-activity-pill"
            data-testid="sidebar-activity-pill"
            aria-label="打开后台运行与待办详情"
            title={`后台运行 ${inboxModel.running.length} · 稍后查看 ${inboxModel.later.length}${inboxBrief !== null ? ' · 有返回简报' : ''}`}
            onClick={() => useInboxStore.getState().openTodoDrawer(null)}
          >
            {inboxModel.running.length > 0 ? (
              <span className="sidebar-activity-seg">
                <PresenceMark state="run" />
                <span>运行</span>
                <span className="mono">{inboxModel.running.length}</span>
              </span>
            ) : null}
            {inboxBrief !== null ? <span className="sidebar-activity-seg">简报</span> : null}
            {inboxModel.later.length > 0 ? (
              <span className="sidebar-activity-seg">
                <span>稍后</span>
                <span className="mono">{inboxModel.later.length}</span>
              </span>
            ) : null}
          </button>
        ) : null}
      </div>
    </>
  );
}

export function LeftSidebarSurfaceNav({
  activeChannelObj,
  roomCount,
  inboxModel,
}: {
  readonly activeChannelObj: Channel | null;
  readonly roomCount: number;
  readonly inboxModel: InboxModel;
}): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const tab = useAppStore((s) => s.assetsInitialTab);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);

  return (
    <nav className="v6-surfaces" aria-label="主工作区导航">
      <button
        type="button"
        id="nav-surface-inbox"
        data-surface-nav="inbox"
        className={`sidebar-nav-item v6-surface-btn${activeView === 'inbox' ? ' is-active' : ''}`}
        aria-current={activeView === 'inbox' ? 'page' : undefined}
        onClick={() => {
          requestGuardedAction(() => {
            setActiveView('inbox');
            setMobileDrawerOpen(false);
          });
        }}
      >
        <Inbox size={16} strokeWidth={1.6} className="shrink-0" />
        <span>收件箱</span>
        {inboxModel.running.length > 0 ? (
          <span
            className="v6-surface-run"
            title={`后台运行 ${inboxModel.running.length} 项`}
            aria-label={`后台运行 ${inboxModel.running.length} 项`}
          >
            <PresenceMark state="run" />
            <span className="mono">{inboxModel.running.length}</span>
          </span>
        ) : null}
        {inboxModel.attentionCount > 0 ? (
          <span className="attend-count" aria-label={`${inboxModel.attentionCount} 项需要你处理`}>
            {inboxModel.attentionCount}
          </span>
        ) : null}
      </button>

      <button
        type="button"
        id="nav-surface-rooms"
        data-surface-nav="rooms"
        className={`sidebar-nav-item v6-surface-btn${activeView === 'workspaces' && activeChannelObj?.type === 'group' ? ' is-active' : ''}`}
        aria-current={
          activeView === 'workspaces' && activeChannelObj?.type === 'group' ? 'page' : undefined
        }
        onClick={() => {
          setMobileDrawerOpen(false);
          switchSurface(2);
        }}
      >
        <Users size={16} strokeWidth={1.6} className="shrink-0" />
        <span>圆桌</span>
        <span className="v6-surface-count mono">{roomCount}</span>
      </button>

      {(['routing', 'memory'] as const).map((view) => {
        const selected = activeView === 'assets' && tab === view;
        const Icon = view === 'routing' ? Workflow : BookOpen;
        return (
          <button
            type="button"
            key={view}
            id={view === 'routing' ? 'sidebar-assets' : 'sidebar-memory'}
            className={'sidebar-nav-item v6-surface-btn' + (selected ? ' is-active' : '')}
            aria-current={selected ? 'page' : undefined}
            onClick={() => switchSurface(view === 'routing' ? 3 : 4)}
          >
            <Icon size={16} strokeWidth={1.6} className="shrink-0" />
            <span>{view === 'routing' ? '委派' : '记忆'}</span>
          </button>
        );
      })}
    </nav>
  );
}

export function LeftSidebarFooter({
  engineReadiness,
}: {
  readonly engineReadiness: { readonly ready: number; readonly total: number } | null;
}): ReactElement {
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const openSettings = useAppStore((s) => s.openSettings);

  return (
    <footer id="sidebar-footer" className="sidebar-footer v6-sidebar-footer">
      <div className="v6-sidebar-footer-row">
        <button
          type="button"
          id="btn-sidebar-settings"
          className="sidebar-settings-trigger"
          onClick={() => {
            requestGuardedAction(() => {
              rememberNavigationOrigin();
              openSettings('engines');
            });
          }}
        >
          <Settings size={15} strokeWidth={1.6} />
          <span>设置</span>
        </button>
        {engineReadiness !== null ? (
          <button
            type="button"
            className="v6-engine-pill"
            data-ready={
              engineReadiness.ready === 0
                ? 'none'
                : engineReadiness.ready < engineReadiness.total
                  ? 'partial'
                  : 'all'
            }
            title={`已就绪 ${engineReadiness.ready}/${engineReadiness.total} 个本地引擎，点击检查引擎状态`}
            onClick={() => {
              requestGuardedAction(() => {
                rememberNavigationOrigin();
                openSettings('engines');
              });
            }}
          >
            {engineReadiness.ready === 0 ? (
              <AlertCircle
                size={14}
                strokeWidth={1.8}
                className="v6-engine-pill-ic is-none"
                aria-hidden="true"
              />
            ) : (
              <Check size={14} strokeWidth={2} className="v6-engine-pill-ic" aria-hidden="true" />
            )}
            <span className="mono">
              {engineReadiness.ready}/{engineReadiness.total}
            </span>
            <span>引擎可用</span>
          </button>
        ) : null}
      </div>
      <div
        className="v6-trust-foot"
        title="工作区文件、会话与状态均保存在本机；仅在向外部 CLI 引擎发起推理时由对应 CLI 联网处理"
      >
        <Monitor size={13} strokeWidth={1.6} aria-hidden="true" />
        <span>本地工作区 · 状态存本机</span>
      </div>
    </footer>
  );
}
