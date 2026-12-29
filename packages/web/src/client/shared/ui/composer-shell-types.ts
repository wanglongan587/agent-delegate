import type { HTMLAttributes, ReactNode } from 'react';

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
  /** Removable choices for the pending message, separate from persistent actions. */
  readonly draftChips?: ReactNode;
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
  /** Optional custom icon for the overflow trigger button. Defaults to MoreHorizontal. */
  readonly overflowIcon?: ReactNode;
  /** Optional compact badge displayed beside the overflow trigger icon. */
  readonly overflowBadge?: ReactNode;
  /** Controls whether the overflow trigger renders before ('start') or after ('end') visible actions. Default: 'end'. */
  readonly overflowPosition?: 'start' | 'end';
  /** Optional native title tooltip on the overflow trigger button. */
  readonly overflowTriggerTitle?: string;
  /** Contract notification fired when caller-supplied persistent actions exceed the budget. */
  readonly onBudgetOverflow?: (report: ComposerOverflowReport) => void;
  readonly overflowOpen?: boolean;
  readonly onOverflowOpenChange?: (open: boolean) => void;
  readonly streaming?: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export interface StructuredOverflowEntry {
  readonly item: ComposerActionItem;
  readonly fallbackInlineNode?: ReactNode;
  readonly cost: number;
}

export interface LegacySlotEntry {
  readonly id: string;
  readonly node: ReactNode;
  readonly cost: number;
  readonly pinned?: boolean;
}

export interface ComposerShellLayoutResult {
  readonly mode: 'actions' | 'legacy-slots';
  readonly visibleActions: ReadonlyArray<{
    readonly item: ComposerActionItem;
    readonly inlineNode: ReactNode | undefined;
  }>;
  readonly structuredOverflow: readonly StructuredOverflowEntry[];
  readonly visibleLegacyLeft: readonly LegacySlotEntry[];
  readonly legacyOverflow: readonly LegacySlotEntry[];
  readonly pinnedRightEntries: readonly LegacySlotEntry[];
  readonly totalActions: number;
  readonly visiblePersistentActions: number;
  readonly overflowCount: number;
  readonly demotedOverflowCount: number;
  readonly budgetExceeded: boolean;
  readonly overflowedIds: readonly string[];
}
