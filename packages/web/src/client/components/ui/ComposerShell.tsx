import { MoreHorizontal } from 'lucide-react';
import {
  Children,
  Fragment,
  type HTMLAttributes,
  isValidElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Popover } from './Popover.js';

export type ComposerActionPriority = 'high' | 'normal' | 'low' | 'overflow';

export interface ComposerActionItem {
  readonly id: string;
  readonly label: string;
  /** Controls which actions remain visible in the footer when the budget is exceeded. Default: 'normal'. */
  readonly priority?: ComposerActionPriority;
  readonly icon?: ReactNode;
  readonly meta?: string;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly onSelect?: () => void;
  /** Optional custom inline control (e.g. PillSelect) rendered when this action stays in the footer. */
  readonly renderInline?: () => ReactNode;
  /** Optional custom control rendered when this action lives in the overflow Popover menu. */
  readonly renderOverflow?: (ctx: { readonly close: () => void }) => ReactNode;
}

export interface ComposerOverflowReport {
  readonly budget: number;
  readonly totalActions: number;
  readonly visiblePersistentActions: number;
  readonly overflowedCount: number;
  readonly overflowedIds: readonly string[];
  readonly mode: 'actions' | 'legacy-slots';
}

export interface ComposerShellProps extends HTMLAttributes<HTMLDivElement> {
  readonly banner?: ReactNode;
  readonly autocomplete?: ReactNode;
  /** Structured secondary actions with explicit priority and accessible overflow fallback. */
  readonly actions?: readonly ComposerActionItem[];
  /** Explicit overflow items that always appear inside the "More" Popover menu. */
  readonly overflowActions?: readonly ComposerActionItem[];
  /** Pinned primary CTA on the right (always kept visible, counts as 1 persistent action). */
  readonly primaryAction?: ReactNode;
  /** Read-only status/metadata (e.g. branch tag); never counts toward the action budget. */
  readonly readonlyMeta?: ReactNode;
  /** Legacy left slot; remains backward-compatible and overflows excess interactive items instead of slicing. */
  readonly primaryAnchorsLeft?: ReactNode;
  /** Legacy right slot; remains backward-compatible and keeps primary CTA pinned. */
  readonly primaryAnchorsRight?: ReactNode;
  /** Maximum visible persistent interactive targets across the footer (default 4, minimum 2). */
  readonly maxPersistentActions?: number;
  /** Label for the overflow trigger button. Default: '更多'. */
  readonly overflowLabel?: string;
  /** Accessible label for the overflow trigger button. Default: '更多操作'. */
  readonly overflowAriaLabel?: string;
  /** Contract notification fired when caller-supplied persistent actions exceed the budget. */
  readonly onBudgetOverflow?: (report: ComposerOverflowReport) => void;
  readonly overflowOpen?: boolean;
  readonly onOverflowOpenChange?: (open: boolean) => void;
  readonly streaming?: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

const DEFAULT_MAX_PERSISTENT_ANCHORS = 4;

const INTERACTIVE_HTML_TAGS = new Set(['button', 'select', 'textarea', 'summary']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'tab',
  'switch',
  'checkbox',
  'radio',
  'link',
  'slider',
]);
const INTERACTIVE_COMPONENT_NAMES = new Set(['Button', 'PillSelect', 'SegmentedTabs', 'Popover']);
const PRIORITY_RANK: Readonly<Record<Exclude<ComposerActionPriority, 'overflow'>, number>> = {
  high: 0,
  normal: 1,
  low: 2,
};

const OVERFLOW_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [role="menuitem"]:not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LEGACY_ACTIVATABLE_ROLES = new Set([
  'button',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
]);

const LEGACY_ACTIVATABLE_SELECTOR =
  'button, a[href], [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

interface StructuredOverflowEntry {
  readonly item: ComposerActionItem;
  readonly fallbackInlineNode?: ReactNode;
  readonly cost: number;
}

interface LegacySlotEntry {
  readonly id: string;
  readonly node: ReactNode;
  readonly cost: number;
  readonly pinned?: boolean;
}

function flattenSlotChildren(slot: ReactNode): ReactNode[] {
  const result: ReactNode[] = [];
  for (const child of Children.toArray(slot)) {
    if (child === null || child === undefined || typeof child === 'boolean') {
      continue;
    }
    if (isValidElement(child) && child.type === Fragment) {
      const fragProps = child.props as { readonly children?: ReactNode };
      result.push(...flattenSlotChildren(fragProps.children));
    } else {
      result.push(child);
    }
  }
  return result;
}

function getComponentName(type: unknown): string {
  if (typeof type === 'function') {
    const fn = type as { readonly displayName?: string; readonly name?: string };
    return fn.displayName ?? fn.name ?? '';
  }
  if (typeof type === 'object' && type !== null) {
    const obj = type as {
      readonly displayName?: string;
      readonly render?: unknown;
      readonly type?: unknown;
    };
    if (typeof obj.displayName === 'string' && obj.displayName.length > 0) {
      return obj.displayName;
    }
    if (obj.render !== undefined) {
      return getComponentName(obj.render);
    }
    if (obj.type !== undefined) {
      return getComponentName(obj.type);
    }
  }
  return '';
}

function countInteractiveNodes(node: ReactNode): number {
  if (
    node === null ||
    node === undefined ||
    typeof node === 'boolean' ||
    typeof node === 'string' ||
    typeof node === 'number'
  ) {
    return 0;
  }
  if (Array.isArray(node)) {
    let total = 0;
    for (const item of node) {
      total += countInteractiveNodes(item);
    }
    return total;
  }
  if (!isValidElement(node)) {
    return 0;
  }
  const props = node.props as Record<string, unknown>;
  if (
    props['data-composer-readonly'] === true ||
    props['data-composer-readonly'] === 'true' ||
    props.hidden === true
  ) {
    return 0;
  }
  if (node.type === Fragment) {
    return countInteractiveNodes(props.children as ReactNode);
  }

  if (typeof node.type === 'string') {
    const nestedCount = countInteractiveNodes(props.children as ReactNode);
    const tag = node.type.toLowerCase();
    const isInteractiveTag =
      INTERACTIVE_HTML_TAGS.has(tag) ||
      (tag === 'input' && props.type !== 'hidden') ||
      (tag === 'a' && typeof props.href === 'string' && props.href.length > 0);
    const hasInteractiveRole =
      typeof props.role === 'string' && INTERACTIVE_ROLES.has(props.role);
    const hasInteractiveProps =
      typeof props.onClick === 'function' ||
      (typeof props.tabIndex === 'number' && props.tabIndex >= 0);

    if (isInteractiveTag || hasInteractiveRole || hasInteractiveProps) {
      return Math.max(1, nestedCount);
    }
    return nestedCount;
  }

  const compName = getComponentName(node.type);
  // Popover children render inside a floating portal when open; only its trigger occupies persistent footer budget.
  if (compName === 'Popover' || props.trigger !== undefined) {
    return Math.max(1, countInteractiveNodes(props.trigger as ReactNode));
  }

  const nestedCount = countInteractiveNodes(props.children as ReactNode);
  const hasComponentInteractivity =
    INTERACTIVE_COMPONENT_NAMES.has(compName) ||
    typeof props.onClick === 'function' ||
    typeof props.onChange === 'function' ||
    typeof props.onSelect === 'function' ||
    typeof props.onOpenChange === 'function' ||
    typeof props.onToggle === 'function';

  if (hasComponentInteractivity) {
    return Math.max(1, nestedCount);
  }
  return nestedCount;
}

function getLegacyEntryId(node: ReactNode, prefix: string, index: number): string {
  if (isValidElement(node)) {
    if (node.key !== null && node.key !== undefined && String(node.key).length > 0) {
      return `${prefix}:${String(node.key)}`;
    }
    const props = node.props as Record<string, unknown>;
    if (typeof props.id === 'string' && props.id.length > 0) {
      return `${prefix}:${props.id}`;
    }
  }
  return `${prefix}:${index}`;
}

function getOverflowFocusables(root: HTMLElement | null): HTMLElement[] {
  if (root === null) {
    return [];
  }
  return Array.from(root.querySelectorAll<HTMLElement>(OVERFLOW_FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
  );
}

function isNestedTriggerElement(el: HTMLElement, menuRoot: HTMLElement | null): boolean {
  if (el.getAttribute('role') === 'combobox' || el.getAttribute('aria-haspopup') !== null) {
    return true;
  }
  const popAnchor = el.closest<HTMLElement>('.ui-popover-anchor');
  return popAnchor !== null && menuRoot !== null && menuRoot.contains(popAnchor);
}

function isNestedOverlayActive(menuEl: HTMLElement | null): boolean {
  if (menuEl === null || typeof globalThis.document === 'undefined') {
    return false;
  }
  const selfPanel = menuEl.closest<HTMLElement>('[data-floating-overlay="true"]');
  if (selfPanel === null) {
    return false;
  }
  const floating = Array.from(
    globalThis.document.querySelectorAll<HTMLElement>('[data-floating-overlay="true"]'),
  );
  return floating.length > 0 && floating[floating.length - 1] !== selfPanel;
}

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
  onBudgetOverflow,
  overflowOpen: controlledOverflowOpen,
  onOverflowOpenChange,
  streaming = false,
  disabled = false,
  className,
  children,
  ...rest
}: ComposerShellProps): ReactElement {
  const menuId = useId();
  const [uncontrolledOverflowOpen, setUncontrolledOverflowOpen] = useState(false);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const overflowMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusEdgeRef = useRef<'first' | 'last' | null>(null);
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

  const layout = useMemo(() => {
    const legacyRightNodes = flattenSlotChildren(primaryAnchorsRight);
    const rightEntries: LegacySlotEntry[] = [
      ...legacyRightNodes.map((node, idx) => ({
        id: getLegacyEntryId(node, 'right', idx),
        node,
        cost: countInteractiveNodes(node),
      })),
      ...(primaryAction !== undefined && primaryAction !== null
        ? [
            {
              id: getLegacyEntryId(primaryAction, 'primary', 0),
              node: primaryAction,
              // Pinned primaryAction always counts as at least 1 persistent interactive target
              cost: Math.max(1, countInteractiveNodes(primaryAction)),
              pinned: true,
            },
          ]
        : []),
    ];

    const rightInteractive = rightEntries.filter((e) => e.cost > 0);
    const rightReadonly = rightEntries.filter((e) => e.cost === 0);
    const rightInteractiveTotalCost = rightInteractive.reduce((sum, e) => sum + e.cost, 0);

    const legacyLeftNodes = flattenSlotChildren(primaryAnchorsLeft);
    const legacyLeftEntries: LegacySlotEntry[] = legacyLeftNodes.map((node, idx) => ({
      id: getLegacyEntryId(node, 'left', idx),
      node,
      cost: countInteractiveNodes(node),
    }));

    const allActions = structuredMode ? (actions ?? []) : [];
    const inlineCandidates = structuredMode
      ? allActions
          .filter((a) => a.priority !== 'overflow')
          .map((item) => {
            const inlineNode = item.renderInline !== undefined ? item.renderInline() : undefined;
            const cost =
              inlineNode !== undefined ? Math.max(1, countInteractiveNodes(inlineNode)) : 1;
            return { item, inlineNode, cost };
          })
      : [];
    const explicitOverflowEntries: StructuredOverflowEntry[] = structuredMode
      ? [
          ...allActions.filter((a) => a.priority === 'overflow'),
          ...(overflowActions ?? []),
        ].map((item) => {
          const fallbackInlineNode =
            item.renderOverflow === undefined &&
            item.onSelect === undefined &&
            item.renderInline !== undefined
              ? item.renderInline()
              : undefined;
          const cost =
            fallbackInlineNode !== undefined
              ? Math.max(1, countInteractiveNodes(fallbackInlineNode))
              : 1;
          return { item, fallbackInlineNode, cost };
        })
      : [];

    const legacyLeftReadonly = legacyLeftEntries.filter((e) => e.cost === 0);
    const legacyLeftInteractive = legacyLeftEntries.filter((e) => e.cost > 0);
    const rawLeftInteractiveCost = structuredMode
      ? inlineCandidates.reduce((sum, entry) => sum + entry.cost, 0) +
        legacyLeftInteractive.reduce((sum, e) => sum + e.cost, 0)
      : legacyLeftInteractive.reduce((sum, e) => sum + e.cost, 0);

    const hasExplicitOverflow = explicitOverflowEntries.length > 0;
    const willNeedOverflowTrigger =
      hasExplicitOverflow || rawLeftInteractiveCost + rightInteractiveTotalCost > budget;

    // Pin the rightmost primary CTA(s); only reserve 1 slot for the overflow trigger when overflow is actually needed
    const pinnedRight: LegacySlotEntry[] = [];
    const overflowedRight: LegacySlotEntry[] = [];
    let pinnedRightCost = 0;
    const maxPinnedRightCost = willNeedOverflowTrigger ? Math.max(1, budget - 1) : budget;

    for (let i = rightInteractive.length - 1; i >= 0; i -= 1) {
      const entry = rightInteractive[i];
      if (entry === undefined) {
        continue;
      }
      if (
        entry.pinned === true ||
        pinnedRight.length === 0 ||
        pinnedRightCost + entry.cost <= maxPinnedRightCost
      ) {
        pinnedRight.unshift(entry);
        pinnedRightCost += entry.cost;
      } else {
        overflowedRight.unshift(entry);
      }
    }

    if (structuredMode) {
      const inlineCost = rawLeftInteractiveCost;
      const explicitOverflowCost = explicitOverflowEntries.reduce((sum, e) => sum + e.cost, 0);
      const totalActions =
        inlineCost +
        explicitOverflowCost +
        pinnedRightCost +
        overflowedRight.reduce((sum, e) => sum + e.cost, 0);

      const needsOverflowTrigger =
        hasExplicitOverflow || overflowedRight.length > 0 || inlineCost + pinnedRightCost > budget;

      const availableInlineSlots = needsOverflowTrigger
        ? Math.max(0, budget - pinnedRightCost - 1)
        : Math.max(0, budget - pinnedRightCost);

      const budgetExceeded =
        inlineCost + pinnedRightCost > (needsOverflowTrigger ? budget - 1 : budget) ||
        overflowedRight.length > 0;

      // Rank inline candidates by priority (high -> normal -> low), preserving original order on ties
      const ranked = inlineCandidates
        .map((entry, idx) => ({
          ...entry,
          idx,
          rank:
            PRIORITY_RANK[
              entry.item.priority === 'overflow' ? 'low' : (entry.item.priority ?? 'normal')
            ],
        }))
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx));

      const keptIndices = new Set<number>();
      let usedStructuredCost = 0;
      for (const entry of ranked) {
        if (usedStructuredCost + entry.cost <= availableInlineSlots) {
          keptIndices.add(entry.idx);
          usedStructuredCost += entry.cost;
        }
      }

      const visibleActions: Array<{
        readonly item: ComposerActionItem;
        readonly inlineNode: ReactNode | undefined;
      }> = [];
      const demotedActions: StructuredOverflowEntry[] = [];
      for (let i = 0; i < inlineCandidates.length; i += 1) {
        const entry = inlineCandidates[i];
        if (entry === undefined) {
          continue;
        }
        if (keptIndices.has(i)) {
          visibleActions.push({ item: entry.item, inlineNode: entry.inlineNode });
        } else {
          demotedActions.push({
            item: entry.item,
            fallbackInlineNode: entry.inlineNode,
            cost: entry.cost,
          });
        }
      }

      const remainingAfterStructured = Math.max(0, availableInlineSlots - usedStructuredCost);
      const keptLegacyLeft: LegacySlotEntry[] = [];
      const overflowedLegacyLeft: LegacySlotEntry[] = [];
      let usedLegacy = 0;
      for (const entry of legacyLeftInteractive) {
        if (usedLegacy + entry.cost <= remainingAfterStructured) {
          keptLegacyLeft.push(entry);
          usedLegacy += entry.cost;
        } else {
          overflowedLegacyLeft.push(entry);
        }
      }

      const structuredOverflow = [...demotedActions, ...explicitOverflowEntries];
      const legacyOverflow = [...overflowedLegacyLeft, ...overflowedRight];
      const demotedOverflowCount =
        demotedActions.reduce((sum, e) => sum + e.cost, 0) +
        legacyOverflow.reduce((sum, e) => sum + e.cost, 0);
      const overflowCount =
        structuredOverflow.reduce((sum, e) => sum + e.cost, 0) +
        legacyOverflow.reduce((sum, e) => sum + e.cost, 0);
      const visiblePersistentActions =
        usedStructuredCost +
        usedLegacy +
        pinnedRightCost +
        (overflowCount > 0 ? 1 : 0);

      const overflowedIds = [
        ...demotedActions.map((e) => e.item.id),
        ...overflowedLegacyLeft.map((e) => e.id),
        ...overflowedRight.map((e) => e.id),
      ];

      return {
        mode: 'actions' as const,
        visibleActions,
        structuredOverflow,
        visibleLegacyLeft: [...keptLegacyLeft, ...legacyLeftReadonly],
        legacyOverflow,
        pinnedRightEntries: [...rightReadonly, ...pinnedRight],
        totalActions,
        visiblePersistentActions,
        overflowCount,
        demotedOverflowCount,
        budgetExceeded,
        overflowedIds,
      };
    }

    // Legacy slot mode (primaryAnchorsLeft / primaryAnchorsRight): never silently slice away items
    const leftInteractiveCost = rawLeftInteractiveCost;
    const rightOverflowCost = overflowedRight.reduce((sum, e) => sum + e.cost, 0);
    const totalActions = leftInteractiveCost + pinnedRightCost + rightOverflowCost;
    const budgetExceeded = totalActions > budget || overflowedRight.length > 0;

    if (!budgetExceeded) {
      return {
        mode: 'legacy-slots' as const,
        visibleActions: [] as Array<{
          readonly item: ComposerActionItem;
          readonly inlineNode: ReactNode | undefined;
        }>,
        structuredOverflow: [] as StructuredOverflowEntry[],
        visibleLegacyLeft: legacyLeftEntries,
        legacyOverflow: [] as LegacySlotEntry[],
        pinnedRightEntries: [...rightReadonly, ...pinnedRight],
        totalActions,
        visiblePersistentActions: totalActions,
        overflowCount: 0,
        demotedOverflowCount: 0,
        budgetExceeded: false,
        overflowedIds: [] as string[],
      };
    }

    const remainingLeftBudget = Math.max(0, budget - pinnedRightCost - 1);
    const visibleLegacyLeft: LegacySlotEntry[] = [];
    const overflowedLeft: LegacySlotEntry[] = [];
    let usedLeftCost = 0;

    for (const entry of legacyLeftEntries) {
      if (entry.cost === 0) {
        // Read-only metadata stays inline and does not consume action budget
        visibleLegacyLeft.push(entry);
        continue;
      }
      if (usedLeftCost + entry.cost <= remainingLeftBudget) {
        visibleLegacyLeft.push(entry);
        usedLeftCost += entry.cost;
      } else {
        overflowedLeft.push(entry);
      }
    }

    const legacyOverflow = [...overflowedLeft, ...overflowedRight];
    const overflowCount = legacyOverflow.reduce((sum, e) => sum + e.cost, 0);
    const visiblePersistentActions =
      usedLeftCost + pinnedRightCost + (overflowCount > 0 ? 1 : 0);

    return {
      mode: 'legacy-slots' as const,
      visibleActions: [] as Array<{
        readonly item: ComposerActionItem;
        readonly inlineNode: ReactNode | undefined;
      }>,
      structuredOverflow: [] as StructuredOverflowEntry[],
      visibleLegacyLeft,
      legacyOverflow,
      pinnedRightEntries: [...rightReadonly, ...pinnedRight],
      totalActions,
      visiblePersistentActions,
      overflowCount,
      demotedOverflowCount: overflowCount,
      budgetExceeded: true,
      overflowedIds: legacyOverflow.map((e) => e.id),
    };
  }, [
    actions,
    budget,
    overflowActions,
    primaryAction,
    primaryAnchorsLeft,
    primaryAnchorsRight,
    structuredMode,
  ]);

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

  useEffect(() => {
    if (!overflowOpen || pendingFocusEdgeRef.current === null) {
      return;
    }
    const edge = pendingFocusEdgeRef.current;
    pendingFocusEdgeRef.current = null;
    const focusables = getOverflowFocusables(overflowMenuRef.current);
    if (focusables.length === 0) {
      return;
    }
    const target = edge === 'last' ? focusables[focusables.length - 1] : focusables[0];
    target?.focus();
  }, [overflowOpen]);

  const closeOverflow = useCallback(
    (preferRestoreTrigger = false): void => {
      setOverflowOpen(false);
      if (!preferRestoreTrigger || typeof globalThis.document === 'undefined') {
        return;
      }
      const active = globalThis.document.activeElement;
      const insideMenu = active !== null && overflowMenuRef.current?.contains(active);
      if (insideMenu || active === globalThis.document.body || active === null) {
        overflowTriggerRef.current?.focus();
      }
    },
    [setOverflowOpen],
  );

  const activateStructuredOverflowItem = useCallback(
    (item: ComposerActionItem, restoreFocus: boolean): void => {
      if (item.disabled) {
        return;
      }
      item.onSelect?.();
      closeOverflow(restoreFocus);
    },
    [closeOverflow],
  );

  function handleTriggerKeyDown(ev: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (disabled || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      if (overflowOpen) {
        closeOverflow(true);
      } else {
        pendingFocusEdgeRef.current = 'first';
        setOverflowOpen(true);
      }
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (!overflowOpen) {
        pendingFocusEdgeRef.current = 'first';
        setOverflowOpen(true);
      } else {
        const focusables = getOverflowFocusables(overflowMenuRef.current);
        focusables[0]?.focus();
      }
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!overflowOpen) {
        pendingFocusEdgeRef.current = 'last';
        setOverflowOpen(true);
      } else {
        const focusables = getOverflowFocusables(overflowMenuRef.current);
        focusables[focusables.length - 1]?.focus();
      }
    }
  }

  function handleOverflowMenuKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>): void {
    if (ev.defaultPrevented || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    const target = ev.target instanceof globalThis.HTMLElement ? ev.target : null;
    if (target !== null && !overflowMenuRef.current?.contains(target)) {
      return;
    }
    if (isNestedOverlayActive(overflowMenuRef.current)) {
      return;
    }
    if (target?.getAttribute('role') === 'combobox' && target.getAttribute('aria-expanded') === 'true') {
      return;
    }

    const focusables = getOverflowFocusables(overflowMenuRef.current);
    if (focusables.length === 0) {
      return;
    }

    const active = typeof globalThis.document !== 'undefined' ? globalThis.document.activeElement : null;
    const currentIndex =
      active instanceof globalThis.HTMLElement ? focusables.indexOf(active) : -1;
    const isTextEditable =
      target !== null &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const nextIdx = currentIndex < 0 ? 0 : (currentIndex + 1) % focusables.length;
      focusables[nextIdx]?.focus();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      const prevIdx =
        currentIndex <= 0 ? focusables.length - 1 : currentIndex - 1;
      focusables[prevIdx]?.focus();
    } else if (ev.key === 'Home' && !isTextEditable) {
      ev.preventDefault();
      focusables[0]?.focus();
    } else if (ev.key === 'End' && !isTextEditable) {
      ev.preventDefault();
      focusables[focusables.length - 1]?.focus();
    }
  }

  function handleLegacyOverflowKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>): void {
    if (ev.defaultPrevented || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    if (ev.key !== 'Enter' && ev.key !== ' ') {
      return;
    }
    const target = ev.target instanceof globalThis.HTMLElement ? ev.target : null;
    if (target === null || !overflowMenuRef.current?.contains(target)) {
      return;
    }
    if (isNestedOverlayActive(overflowMenuRef.current)) {
      return;
    }
    const role = target.getAttribute('role');
    const isActivatable =
      target.tagName === 'BUTTON' ||
      target.tagName === 'A' ||
      (role !== null && LEGACY_ACTIVATABLE_ROLES.has(role));
    const isDisabled =
      (target instanceof globalThis.HTMLButtonElement && target.disabled) ||
      target.hasAttribute('disabled') ||
      target.getAttribute('aria-disabled') === 'true';
    if (
      isActivatable &&
      !isDisabled &&
      !isNestedTriggerElement(target, overflowMenuRef.current)
    ) {
      ev.preventDefault();
      target.click();
    }
  }

  function handleLegacyOverflowClick(ev: ReactMouseEvent<HTMLDivElement>): void {
    const target = ev.target instanceof globalThis.HTMLElement ? ev.target : null;
    // Ignore clicks bubbling across React Portals from nested floating menus (e.g. PillSelect options / child Popover)
    if (target === null || !overflowMenuRef.current?.contains(target)) {
      return;
    }
    const interactive = target.closest<HTMLElement>(LEGACY_ACTIVATABLE_SELECTOR);
    if (
      interactive === null ||
      interactive === undefined ||
      !overflowMenuRef.current.contains(interactive)
    ) {
      return;
    }
    const isDisabled =
      (interactive instanceof globalThis.HTMLButtonElement && interactive.disabled) ||
      interactive.hasAttribute('disabled') ||
      interactive.getAttribute('aria-disabled') === 'true';
    if (!isDisabled && !isNestedTriggerElement(interactive, overflowMenuRef.current)) {
      closeOverflow(true);
    }
  }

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

            {hasOverflow ? (
              <Popover
                open={overflowOpen}
                onOpenChange={setOverflowOpen}
                side="top"
                align="start"
                width={236}
                className="ui-composer-shell__overflow-popover"
                trigger={
                  <button
                    ref={overflowTriggerRef}
                    type="button"
                    className="ui-composer-shell__more-trigger"
                    data-composer-overflow-trigger="true"
                    disabled={disabled}
                    aria-label={overflowAriaLabel}
                    aria-haspopup="menu"
                    aria-expanded={overflowOpen}
                    aria-controls={overflowOpen ? menuId : undefined}
                    onClick={() => {
                      if (!disabled) {
                        setOverflowOpen((prev) => !prev);
                      }
                    }}
                    onKeyDown={handleTriggerKeyDown}
                  >
                    <MoreHorizontal size={14} strokeWidth={1.6} aria-hidden="true" />
                    <span>{overflowLabel}</span>
                  </button>
                }
              >
                <div
                  ref={overflowMenuRef}
                  id={menuId}
                  role="menu"
                  aria-label={overflowAriaLabel}
                  className="ui-composer-shell__overflow-menu"
                  data-composer-overflow-menu="true"
                  onKeyDown={handleOverflowMenuKeyDown}
                >
                  {layout.structuredOverflow.map(({ item, fallbackInlineNode }) =>
                    item.renderOverflow !== undefined ? (
                      <div
                        key={item.id}
                        className="ui-composer-shell__overflow-custom-item"
                        data-composer-action-id={item.id}
                      >
                        {item.renderOverflow({ close: () => closeOverflow(true) })}
                      </div>
                    ) : fallbackInlineNode !== undefined && item.onSelect === undefined ? (
                      <div
                        key={item.id}
                        className="ui-composer-shell__overflow-legacy-item"
                        data-composer-action-id={item.id}
                        onKeyDown={handleLegacyOverflowKeyDown}
                        onClick={handleLegacyOverflowClick}
                      >
                        {fallbackInlineNode}
                      </div>
                    ) : (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        className="ui-composer-shell__overflow-item"
                        data-composer-action-id={item.id}
                        disabled={item.disabled}
                        aria-disabled={item.disabled || undefined}
                        title={item.title ?? item.label}
                        aria-label={item.ariaLabel}
                        onClick={() => activateStructuredOverflowItem(item, false)}
                        onKeyDown={(ev) => {
                          if (ev.nativeEvent.isComposing || ev.keyCode === 229) {
                            return;
                          }
                          if (ev.key === 'Enter' || ev.key === ' ') {
                            ev.preventDefault();
                            activateStructuredOverflowItem(item, true);
                          }
                        }}
                      >
                        <span className="ui-composer-shell__overflow-item-main">
                          {item.icon !== undefined ? (
                            <span className="ui-composer-shell__action-icon" aria-hidden="true">
                              {item.icon}
                            </span>
                          ) : null}
                          <span className="ui-composer-shell__overflow-item-label">
                            {item.label}
                          </span>
                        </span>
                        {item.meta !== undefined ? (
                          <span className="ui-composer-shell__overflow-item-meta">
                            {item.meta}
                          </span>
                        ) : null}
                      </button>
                    ),
                  )}

                  {layout.legacyOverflow.map((entry) => (
                    <div
                      key={entry.id}
                      className="ui-composer-shell__overflow-legacy-item"
                      onKeyDown={handleLegacyOverflowKeyDown}
                      onClick={handleLegacyOverflowClick}
                    >
                      {entry.node}
                    </div>
                  ))}
                </div>
              </Popover>
            ) : null}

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
