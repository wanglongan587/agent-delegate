import { Children, Fragment, isValidElement, type ReactNode } from 'react';
import type {
  ComposerActionItem,
  ComposerActionPriority,
  ComposerShellLayoutResult,
  LegacySlotEntry,
  StructuredOverflowEntry,
} from './composer-shell-types.js';

export const DEFAULT_MAX_PERSISTENT_ANCHORS = 4;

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

interface ComputeComposerShellLayoutInput {
  readonly actions?: readonly ComposerActionItem[];
  readonly overflowActions?: readonly ComposerActionItem[];
  readonly primaryAction?: ReactNode;
  readonly primaryAnchorsLeft?: ReactNode;
  readonly primaryAnchorsRight?: ReactNode;
  readonly budget: number;
  readonly structuredMode: boolean;
}

export function computeComposerShellLayout(
  input: ComputeComposerShellLayoutInput,
): ComposerShellLayoutResult {
  const {
    actions,
    overflowActions,
    primaryAction,
    primaryAnchorsLeft,
    primaryAnchorsRight,
    budget,
    structuredMode,
  } = input;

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
      usedStructuredCost + usedLegacy + pinnedRightCost + (overflowCount > 0 ? 1 : 0);

    const overflowedIds = [
      ...demotedActions.map((e) => e.item.id),
      ...overflowedLegacyLeft.map((e) => e.id),
      ...overflowedRight.map((e) => e.id),
    ];

    return {
      mode: 'actions',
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

  const leftInteractiveCost = rawLeftInteractiveCost;
  const rightOverflowCost = overflowedRight.reduce((sum, e) => sum + e.cost, 0);
  const totalActions = leftInteractiveCost + pinnedRightCost + rightOverflowCost;
  const budgetExceeded = totalActions > budget || overflowedRight.length > 0;

  if (!budgetExceeded) {
    return {
      mode: 'legacy-slots',
      visibleActions: [],
      structuredOverflow: [],
      visibleLegacyLeft: legacyLeftEntries,
      legacyOverflow: [],
      pinnedRightEntries: [...rightReadonly, ...pinnedRight],
      totalActions,
      visiblePersistentActions: totalActions,
      overflowCount: 0,
      demotedOverflowCount: 0,
      budgetExceeded: false,
      overflowedIds: [],
    };
  }

  const remainingLeftBudget = Math.max(0, budget - pinnedRightCost - 1);
  const visibleLegacyLeft: LegacySlotEntry[] = [];
  const overflowedLeft: LegacySlotEntry[] = [];
  let usedLeftCost = 0;

  for (const entry of legacyLeftEntries) {
    if (entry.cost === 0) {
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
  const visiblePersistentActions = usedLeftCost + pinnedRightCost + (overflowCount > 0 ? 1 : 0);

  return {
    mode: 'legacy-slots',
    visibleActions: [],
    structuredOverflow: [],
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
}
