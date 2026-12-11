// M4 命令面板（07 §5.7 / §13 ① / §11.1 #16）
// 最近使用置顶 · 分组 · 键盘全导航（↑↓/Home/End/Enter/Esc）· disabled 有视觉样式且理由可读。
// 文件组只列当前线程计划触碰的文件（无计划不渲染该组）。
import { type ReactElement, useEffect, useMemo, useRef } from 'react';
import { adapterDisplayName } from '../../lib/engine-availability.js';
import {
  applyRecents,
  buildPaletteItems,
  filterPaletteItems,
  groupPaletteItems,
  isActivatable,
  moveActiveIndex,
  type PaletteItem,
  type PaletteSource,
} from '../../lib/palette-model.js';
import { makeScopedDiffKey, useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePaletteStore } from '../../stores/palette-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import { useSystemLogStore } from '../../stores/system-log-store.js';
import {
  createNewRoom,
  createNewThread,
  openFullReview,
  resolveCurrentPlan,
  toggleEvidencePane,
} from '../../stores/ui-actions.js';

export function CommandPalette(): ReactElement | null {
  const open = usePaletteStore((s) => s.open);
  const query = usePaletteStore((s) => s.query);
  const activeIndex = usePaletteStore((s) => s.activeIndex);
  const recentIds = usePaletteStore((s) => s.recentIds);
  const setQuery = usePaletteStore((s) => s.setQuery);
  const setActiveIndex = usePaletteStore((s) => s.setActiveIndex);
  const closePalette = usePaletteStore((s) => s.closePalette);
  const pushRecent = usePaletteStore((s) => s.pushRecent);

  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewDiff = useReviewStore((s) => s.diff);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemsRef = useRef<readonly PaletteItem[]>([]);

  const source = useMemo<PaletteSource>(() => {
    const { planId, workspaceId, channelId } = resolveCurrentPlan();
    const channels =
      selectedWorkspaceId !== null
        ? (channelsByWorkspace[selectedWorkspaceId] ?? [])
        : workspaces.flatMap((ws) => channelsByWorkspace[ws.id] ?? []);
    const planFiles: string[] = [];
    if (planId !== null) {
      if (reviewPlanId === planId && reviewDiff !== null) {
        for (const file of reviewDiff.files) {
          planFiles.push(file.filePath);
        }
      } else if (workspaceId !== null && channelId !== null) {
        const cached = scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'all_plan', channelId)];
        if (cached !== undefined && Array.isArray(cached.files)) {
          for (const file of cached.files) {
            planFiles.push(file.filePath);
          }
        }
      }
    }
    return {
      hasPlan: planId !== null,
      planFiles,
      threads: channels
        .filter((c) => c.type !== 'group')
        .map((c) => ({ id: c.id, title: c.title })),
      rooms: channels
        .filter((c) => c.type === 'group')
        .map((c) => ({ id: c.id, title: c.title })),
      roles: rosterAgents.map((a) => ({
        id: a.id,
        name: a.displayName,
        engine: adapterDisplayName(a.adapterId),
      })),
      evidenceOpen: !diffPaneCollapsed,
      canCreateThread: selectedWorkspaceId !== null || workspaces.length > 0,
    };
  }, [
    channelsByWorkspace,
    diffPaneCollapsed,
    reviewDiff,
    reviewPlanId,
    rosterAgents,
    scopedDiffsByKey,
    selectedChannelId,
    selectedWorkspaceId,
    workspaces,
  ]);

  const items = useMemo(() => {
    const base = buildPaletteItems(source);
    const filtered = filterPaletteItems(base, query);
    return query.trim().length === 0 ? applyRecents(filtered, recentIds) : filtered;
  }, [source, query, recentIds]);

  itemsRef.current = items;

  const groups = useMemo(() => groupPaletteItems(items), [items]);

  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  function runItem(item: PaletteItem): void {
    if (!isActivatable(item)) {
      return;
    }
    pushRecent(item.id);
    closePalette();
    const app = useAppStore.getState();
    const chat = useChatStore.getState();
    switch (item.action) {
      case 'new-thread':
        createNewThread();
        return;
      case 'new-room':
        createNewRoom();
        return;
      case 'toggle-evidence':
        app.setActiveView('workspaces');
        toggleEvidencePane();
        return;
      case 'open-review':
        openFullReview();
        return;
      case 'toggle-syslog':
        app.setActiveView('workspaces');
        useSystemLogStore.getState().toggleDock();
        return;
      case 'toggle-theme':
        app.cycleThemePreference();
        return;
      case 'open-thread':
        if (item.arg !== undefined) {
          app.setActiveView('workspaces');
          void chat.selectChannel(item.arg).catch(() => {});
        }
        return;
      case 'open-file': {
        const { planId, workspaceId, channelId } = resolveCurrentPlan();
        if (planId === null || workspaceId === null || item.arg === undefined) {
          return;
        }
        void useReviewStore
          .getState()
          .openReview(planId, workspaceId, channelId)
          .then(() => {
            const escaped =
              typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                ? CSS.escape(item.arg ?? '')
                : (item.arg ?? '').replace(/["\\]/g, '\\$&');
            const target = document.querySelector(`.review-outline-item[data-path="${escaped}"]`);
            if (target instanceof HTMLElement) {
              target.click();
            }
          })
          .catch(() => {});
        return;
      }
      case 'open-role':
        app.openSettings('roster');
        return;
      default:
        return;
    }
  }

  useEffect(() => {
    if (!open || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const list = itemsRef.current;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePalette();
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex(moveActiveIndex(list, usePaletteStore.getState().activeIndex, 1));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex(moveActiveIndex(list, usePaletteStore.getState().activeIndex, -1));
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        setActiveIndex(0);
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        setActiveIndex(Math.max(0, list.length - 1));
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const current = list[usePaletteStore.getState().activeIndex];
        if (current !== undefined) {
          runItem(current);
        }
      }
    };
    globalThis.window.addEventListener('keydown', onKeyDown, true);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown, true);
    };
  });

  if (!open) {
    return null;
  }

  let flatIndex = -1;

  return (
    <div
      className="palette-overlay"
      data-act="palette-close"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closePalette();
        }
      }}
    >
      <div id="cmd-palette" className="palette" role="dialog" aria-modal="true" aria-label="命令面板">
        <input
          id="cmd-palette-input"
          ref={inputRef}
          className="palette-input"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="cmd-palette-list"
          aria-autocomplete="list"
          aria-activedescendant={
            flatItems[activeIndex] !== undefined ? `cmd-palette-item-${activeIndex}` : undefined
          }
          placeholder="搜索线程、文件、角色或动作…"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div id="cmd-palette-list" className="palette-list scroller" role="listbox" aria-label="命令与跳转">
          {groups.length === 0 ? (
            <div className="palette-empty">没有匹配项：换个关键词，或清空搜索看全部。</div>
          ) : (
            groups.map((group) => (
              <div key={group.group} className="palette-group-wrap">
                <div className="palette-group" role="presentation">
                  {group.group}
                </div>
                {group.items.map((item) => {
                  flatIndex += 1;
                  const index = flatIndex;
                  const active = index === activeIndex;
                  const disabled = item.disabled === true;
                  return (
                    <button
                      key={`${item.group}-${item.id}`}
                      id={`cmd-palette-item-${index}`}
                      type="button"
                      role="option"
                      className={`palette-item${active ? ' is-active' : ''}${disabled ? ' is-disabled' : ''}`}
                      data-palette-id={item.id}
                      data-active={active ? 'true' : 'false'}
                      aria-selected={active}
                      aria-disabled={disabled ? 'true' : 'false'}
                      title={disabled ? item.disabledReason : undefined}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => runItem(item)}
                    >
                      <span className="palette-item__label">{item.label}</span>
                      <span className="palette-item__meta">
                        {disabled && active ? (
                          <span className="palette-item__reason">{item.disabledReason}</span>
                        ) : null}
                        {item.shortcut !== undefined ? (
                          <span className="kbd">{item.shortcut}</span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
