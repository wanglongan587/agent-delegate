import { type ReactElement, type ReactNode, useEffect, useMemo, useRef } from 'react';
import {
  isHtmlElementLike,
  type OverlayLayerHandle,
  registerOverlayLayer,
  restoreFocusAfterOverlayClose,
} from './dialog-a11y.js';

export interface CommandItem {
  readonly id: string;
  readonly dataId?: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly meta?: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
}

export interface CommandGroup {
  readonly id?: string;
  readonly heading: string;
  readonly items: readonly CommandItem[];
}

export interface CommandDialogProps {
  readonly open: boolean;
  readonly query: string;
  readonly placeholder?: string;
  readonly groups: readonly CommandGroup[];
  readonly activeItemId: string | null;
  readonly emptyText?: string;
  readonly dialogId?: string;
  readonly inputId?: string;
  readonly listId?: string;
  readonly ariaLabel?: string;
  readonly onQueryChange: (query: string) => void;
  readonly onActiveItemChange: (id: string) => void;
  readonly onSelectItem: (id: string) => void;
  readonly onClose: () => void;
}

export function CommandDialog({
  open,
  query,
  placeholder = '搜索会话、文件、角色或动作…',
  groups,
  activeItemId,
  emptyText = '没有匹配项：换个关键词，或清空搜索看全部。',
  dialogId = 'cmd-palette',
  inputId = 'cmd-palette-input',
  listId = 'cmd-palette-list',
  ariaLabel = '命令面板',
  onQueryChange,
  onActiveItemChange,
  onSelectItem,
  onClose,
}: CommandDialogProps): ReactElement | null {
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const layerRef = useRef<OverlayLayerHandle | null>(null);
  const pressedOnBackdropRef = useRef<boolean | null>(null);
  const lastNavKeyboardRef = useRef(false);
  const flatItems = useMemo(
    () => groups.flatMap((g) => g.items),
    [groups],
  );

  const flatItemsRef = useRef(flatItems);
  flatItemsRef.current = flatItems;
  const activeItemIdRef = useRef(activeItemId);
  activeItemIdRef.current = activeItemId;
  const onActiveItemChangeRef = useRef(onActiveItemChange);
  onActiveItemChangeRef.current = onActiveItemChange;
  const onSelectItemRef = useRef(onSelectItem);
  onSelectItemRef.current = onSelectItem;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }
    const dialogEl = dialogRef.current;
    const doc = dialogEl?.ownerDocument ?? globalThis.document;
    const win = doc.defaultView ?? globalThis.window;
    const rawActive = doc.activeElement;
    const previouslyFocused =
      isHtmlElementLike(rawActive) && rawActive !== doc.body && rawActive !== doc.documentElement
        ? rawActive
        : null;

    const layer = registerOverlayLayer(doc, {
      kind: 'command',
      getRootElement: () => dialogRef.current,
      getStackElement: () => backdropRef.current ?? dialogRef.current,
      baseZIndex: 80,
    });
    layerRef.current = layer;

    inputRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        inputRef.current?.focus();
        return;
      }

      // Navigation and Enter must only fire when activeElement is inside this CommandDialog
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      const currentDialogEl = dialogRef.current;
      const activeEl = doc.activeElement;
      if (currentDialogEl === null || activeEl === null || !currentDialogEl.contains(activeEl)) {
        return;
      }

      const list = flatItemsRef.current;
      if (list.length === 0) {
        return;
      }
      const currentIdx = list.findIndex((it) => it.id === activeItemIdRef.current);

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        const nextIdx = currentIdx < 0 ? 0 : Math.min(list.length - 1, currentIdx + 1);
        const nextItem = list[nextIdx];
        if (nextItem !== undefined) {
          lastNavKeyboardRef.current = true;
          onActiveItemChangeRef.current(nextItem.id);
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const prevIdx = currentIdx < 0 ? 0 : Math.max(0, currentIdx - 1);
        const prevItem = list[prevIdx];
        if (prevItem !== undefined) {
          lastNavKeyboardRef.current = true;
          onActiveItemChangeRef.current(prevItem.id);
        }
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        const first = list[0];
        if (first !== undefined) {
          lastNavKeyboardRef.current = true;
          onActiveItemChangeRef.current(first.id);
        }
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        const last = list[list.length - 1];
        if (last !== undefined) {
          lastNavKeyboardRef.current = true;
          onActiveItemChangeRef.current(last.id);
        }
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        const resolvedIdx = currentIdx >= 0 ? currentIdx : 0;
        const current = list[resolvedIdx];
        if (current !== undefined && !current.disabled) {
          onSelectItemRef.current(current.id);
        }
      }
    };

    win?.addEventListener('keydown', onKeyDown, true);

    return () => {
      win?.removeEventListener('keydown', onKeyDown, true);
      layer.dispose();
      layerRef.current = null;
      restoreFocusAfterOverlayClose(doc, dialogEl, previouslyFocused);
    };
  }, [open]);

  const activeIndex = flatItems.findIndex((it) => it.id === activeItemId);

  useEffect(() => {
    if (!open || !lastNavKeyboardRef.current || activeIndex < 0) {
      return;
    }
    lastNavKeyboardRef.current = false;
    const itemEl = globalThis.document?.getElementById(`${dialogId}-item-${activeIndex}`);
    if (itemEl !== null && itemEl !== undefined && typeof itemEl.scrollIntoView === 'function') {
      itemEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, dialogId, open]);

  if (!open) {
    return null;
  }

  let runningIndex = -1;

  return (
    <div
      ref={backdropRef}
      className="ui-command-backdrop palette-overlay"
      data-act="palette-close"
      onMouseDown={(ev) => {
        if (!layerRef.current?.isTopmost()) {
          pressedOnBackdropRef.current = false;
          return;
        }
        pressedOnBackdropRef.current = ev.target === ev.currentTarget;
      }}
      onClick={(ev) => {
        const startedOnBackdrop = pressedOnBackdropRef.current !== false;
        pressedOnBackdropRef.current = null;
        if (startedOnBackdrop && ev.target === ev.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        id={dialogId}
        className="ui-command-dialog palette"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
      >
        <input
          id={inputId}
          ref={inputRef}
          className="ui-command-input palette-input"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            activeIndex >= 0 ? `${dialogId}-item-${activeIndex}` : undefined
          }
          placeholder={placeholder}
          autoComplete="off"
          value={query}
          onChange={(ev) => onQueryChange(ev.target.value)}
        />
        <div
          id={listId}
          className="ui-command-list palette-list scroller"
          role="listbox"
          aria-label="命令与跳转"
        >
          {flatItems.length === 0 ? (
            <div className="ui-command-empty palette-empty">{emptyText}</div>
          ) : (
            groups.map((group) =>
              group.items.length === 0 ? null : (
                <div key={group.id ?? group.heading} className="palette-group-wrap">
                  <div
                    className="ui-command-group-heading palette-group"
                    role="presentation"
                  >
                    {group.heading}
                  </div>
                  {group.items.map((item) => {
                    runningIndex += 1;
                    const index = runningIndex;
                    const active = item.id === activeItemId;
                    const disabled = item.disabled === true;
                    const itemClasses = ['ui-command-item', 'palette-item'];
                    if (active) {
                      itemClasses.push('is-active');
                    }
                    if (disabled) {
                      itemClasses.push('is-disabled');
                    }

                    return (
                      <button
                        key={`${group.id ?? group.heading}-${item.id}`}
                        id={`${dialogId}-item-${index}`}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        className={itemClasses.join(' ')}
                        data-palette-id={item.dataId ?? item.id}
                        data-active={active ? 'true' : 'false'}
                        aria-selected={active}
                        aria-disabled={disabled ? 'true' : 'false'}
                        title={disabled ? item.disabledReason : item.label}
                        onMouseEnter={() => onActiveItemChange(item.id)}
                        onClick={() => {
                          if (!disabled) {
                            onSelectItem(item.id);
                          }
                        }}
                      >
                        <span className="ui-command-item__main">
                          {item.icon !== undefined ? (
                            <span aria-hidden="true">{item.icon}</span>
                          ) : null}
                          <span className="ui-command-item__label palette-item__label">
                            {item.label}
                          </span>
                        </span>
                        <span className="ui-command-item__meta palette-item__meta">
                          {disabled && item.disabledReason ? (
                            <span className="ui-command-item__reason palette-item__reason">
                              {item.disabledReason}
                            </span>
                          ) : null}
                          {!disabled && item.meta ? (
                            <span className="ui-command-shortcut">{item.meta}</span>
                          ) : null}
                          {item.shortcut !== undefined ? (
                            <span className="ui-command-shortcut">{item.shortcut}</span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ),
            )
          )}
        </div>
      </div>
    </div>
  );
}
