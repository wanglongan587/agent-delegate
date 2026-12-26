import {
  Fragment,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ComposerOverflowMenu } from './ComposerOverflowMenu.js';
import {
  computeComposerShellLayout,
  DEFAULT_MAX_PERSISTENT_ANCHORS,
} from './composer-shell-budget.js';
import type {
  ComposerActionItem,
  ComposerActionPriority,
  ComposerOverflowReport,
  ComposerShellProps,
} from './composer-shell-types.js';

export type {
  ComposerActionItem,
  ComposerActionPriority,
  ComposerOverflowReport,
  ComposerShellProps,
};

export function ComposerShell({
  banner,
  autocomplete,
  actions,
  overflowActions,
  primaryAction,
  readonlyMeta,
  primaryAnchorsLeft,
  primaryAnchorsRight,
  maxPersistentActions = DEFAULT_MAX_PERSISTENT_ANCHORS,
  overflowLabel = '更多',
  overflowAriaLabel = '更多操作',
  overflowIcon,
  overflowBadge,
  overflowPosition = 'end',
  overflowTriggerTitle,
  onBudgetOverflow,
  overflowOpen: controlledOverflowOpen,
  onOverflowOpenChange,
  streaming = false,
  disabled = false,
  className,
  children,
  ...rest
}: ComposerShellProps): ReactElement {
  const [uncontrolledOverflowOpen, setUncontrolledOverflowOpen] = useState(false);
  const onBudgetOverflowRef = useRef(onBudgetOverflow);
  onBudgetOverflowRef.current = onBudgetOverflow;
  const onOverflowOpenChangeRef = useRef(onOverflowOpenChange);
  onOverflowOpenChangeRef.current = onOverflowOpenChange;
  const isControlledOverflow = controlledOverflowOpen !== undefined;
  const overflowOpen = isControlledOverflow ? controlledOverflowOpen : uncontrolledOverflowOpen;
  const setOverflowOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      const resolved = typeof next === 'function' ? next(overflowOpen) : next;
      if (!isControlledOverflow) {
        setUncontrolledOverflowOpen(resolved);
      }
      onOverflowOpenChangeRef.current?.(resolved);
    },
    [isControlledOverflow, overflowOpen],
  );

  const budget = Number.isFinite(maxPersistentActions)
    ? Math.max(2, Math.floor(maxPersistentActions))
    : DEFAULT_MAX_PERSISTENT_ANCHORS;

  const structuredMode = actions !== undefined || overflowActions !== undefined;

  const layout = useMemo(
    () =>
      computeComposerShellLayout({
        actions,
        overflowActions,
        primaryAction,
        primaryAnchorsLeft,
        primaryAnchorsRight,
        budget,
        structuredMode,
      }),
    [
      actions,
      budget,
      overflowActions,
      primaryAction,
      primaryAnchorsLeft,
      primaryAnchorsRight,
      structuredMode,
    ],
  );

  const hasOverflow =
    layout.structuredOverflow.length > 0 || layout.legacyOverflow.length > 0;

  useEffect(() => {
    if ((!hasOverflow || disabled) && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [disabled, hasOverflow, overflowOpen, setOverflowOpen]);

  const overflowedIdsRef = useRef<readonly string[]>(layout.overflowedIds);
  overflowedIdsRef.current = layout.overflowedIds;
  const lastReportedSignatureRef = useRef<string | null>(null);
  const overflowSignature = layout.overflowedIds.join(',');

  useEffect(() => {
    if (!layout.budgetExceeded) {
      lastReportedSignatureRef.current = null;
      return;
    }
    const reportKey = `${budget}|${layout.mode}|${layout.totalActions}|${layout.visiblePersistentActions}|${layout.demotedOverflowCount}|${overflowSignature}`;
    if (lastReportedSignatureRef.current === reportKey) {
      return;
    }
    lastReportedSignatureRef.current = reportKey;

    const report: ComposerOverflowReport = {
      budget,
      totalActions: layout.totalActions,
      visiblePersistentActions: layout.visiblePersistentActions,
      overflowedCount: layout.demotedOverflowCount,
      overflowedIds: [...overflowedIdsRef.current],
      mode: layout.mode,
    };
    const runtimeProcess = (
      globalThis as {
        readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> };
      }
    ).process;
    if (onBudgetOverflowRef.current !== undefined) {
      onBudgetOverflowRef.current(report);
    } else if (
      runtimeProcess !== undefined &&
      runtimeProcess.env?.NODE_ENV !== 'production' &&
      typeof console !== 'undefined' &&
      typeof console.warn === 'function'
    ) {
      console.warn(
        `[ComposerShell] Persistent action budget (${budget}) exceeded (${layout.totalActions} actions); moved ${layout.demotedOverflowCount} action(s) into the overflow menu.`,
      );
    }
  }, [
    budget,
    layout.budgetExceeded,
    layout.demotedOverflowCount,
    layout.mode,
    layout.totalActions,
    layout.visiblePersistentActions,
    overflowSignature,
  ]);

  const shellClasses = ['ui-composer-shell'];
  if (streaming) {
    shellClasses.push('is-streaming');
  }
  if (disabled) {
    shellClasses.push('is-disabled');
  }
  if (className) {
    shellClasses.push(className);
  }

  const overflowNode = hasOverflow ? (
    <ComposerOverflowMenu
      overflowOpen={overflowOpen}
      setOverflowOpen={setOverflowOpen}
      disabled={disabled}
      overflowLabel={overflowLabel}
      overflowAriaLabel={overflowAriaLabel}
      overflowIcon={overflowIcon}
      overflowBadge={overflowBadge}
      overflowTriggerTitle={overflowTriggerTitle}
      structuredOverflow={layout.structuredOverflow}
      legacyOverflow={layout.legacyOverflow}
    />
  ) : null;

  return (
    <div className="ui-composer-shell-wrap">
      {autocomplete !== undefined && autocomplete !== null ? (
        <div className="ui-composer-shell__autocomplete">{autocomplete}</div>
      ) : null}
      {banner !== undefined && banner !== null ? (
        <div className="ui-composer-shell__banner">{banner}</div>
      ) : null}
      <div
        className={shellClasses.join(' ')}
        data-streaming={streaming ? 'true' : 'false'}
        data-anchor-count={layout.visiblePersistentActions}
        data-total-action-count={layout.totalActions}
        data-overflow-count={layout.overflowCount}
        data-budget-exceeded={layout.budgetExceeded ? 'true' : 'false'}
        aria-disabled={disabled || undefined}
        {...rest}
      >
        <div className="ui-composer-shell__editor">{children}</div>
        <div className="ui-composer-shell__footer">
          <div className="ui-composer-shell__anchors-left">
            {overflowPosition === 'start' ? overflowNode : null}

            {layout.visibleActions.map(({ item, inlineNode }) =>
              inlineNode !== undefined ? (
                <Fragment key={item.id}>{inlineNode}</Fragment>
              ) : (
                <button
                  key={item.id}
                  type="button"
                  className="ui-composer-shell__action-btn"
                  data-composer-action-id={item.id}
                  disabled={disabled || item.disabled}
                  title={item.title ?? item.label}
                  aria-label={item.ariaLabel}
                  onClick={() => {
                    if (!disabled && !item.disabled) {
                      item.onSelect?.();
                    }
                  }}
                >
                  {item.icon !== undefined ? (
                    <span className="ui-composer-shell__action-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                  ) : null}
                  <span className="ui-composer-shell__action-label">{item.label}</span>
                </button>
              ),
            )}

            {layout.visibleLegacyLeft.map((entry) => (
              <Fragment key={entry.id}>{entry.node}</Fragment>
            ))}

            {overflowPosition !== 'start' ? overflowNode : null}

            {readonlyMeta !== undefined && readonlyMeta !== null ? (
              <div className="ui-composer-shell__readonly-meta" data-composer-readonly="true">
                {readonlyMeta}
              </div>
            ) : null}
          </div>

          <div className="ui-composer-shell__anchors-right">
            {layout.pinnedRightEntries.map((entry) => (
              <Fragment key={entry.id}>{entry.node}</Fragment>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
