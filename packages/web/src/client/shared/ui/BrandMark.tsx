import type { ReactElement } from 'react';

export interface BrandMarkProps {
  /** Rendered edge length in CSS pixels. */
  readonly size?: number;
  readonly className?: string;
}

/**
 * Canonical "Delegate Seal" mark shared by the sidebar, empty states, and first run.
 *
 * Two-piece arrow-A (≥32px): the left staff and the right chevron are intentionally
 * separated — two parties, one authorized handoff — inside an ink squircle with an
 * achromatic rim so the tile boundary survives light and dark shells.
 *
 * Solid chevron-A (≤24px): the two-piece gap is below a safe pixel budget there, so
 * the mark collapses to one crisp optical master instead of being naively shrunk.
 *
 * Amber is NEVER part of this component: in Presence v6 it is reserved for live
 * "needs you" state rendered by adjacent UI, not baked into resting brand assets.
 */
export function BrandMark({ size = 32, className }: BrandMarkProps): ReactElement {
  const classes = className === undefined ? 'brand-mark-svg' : `brand-mark-svg ${className}`;

  if (size <= 24) {
    const rimWidth = Math.max(1, 32 / size);
    const rimInset = rimWidth / 2;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 32 32"
        aria-hidden="true"
        focusable="false"
        className={classes}
        data-brand-mark="micro"
      >
        <rect width="32" height="32" rx="8" fill="var(--brand-ink, #1B2029)" />
        <rect
          x={rimInset}
          y={rimInset}
          width={32 - rimWidth}
          height={32 - rimWidth}
          rx={8 - rimInset}
          fill="none"
          stroke="var(--brand-rim, #68717F)"
          strokeWidth={rimWidth}
        />
        <path
          fill="var(--brand-paper, #F9FAFB)"
          d="M5.2 23.2 14.9 7.6H17.1L26.8 23.2H21.6L16 15.6L10.4 23.2Z"
        />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      className={classes}
      data-brand-mark="canonical"
    >
      <rect x="2" y="2" width="28" height="28" rx="7" fill="var(--brand-ink, #1B2029)" />
      <rect
        x="2.5"
        y="2.5"
        width="27"
        height="27"
        rx="6.5"
        fill="none"
        stroke="var(--brand-rim, #68717F)"
        strokeWidth="1"
      />
      <path
        fill="var(--brand-paper, #F9FAFB)"
        transform="translate(2 2) scale(0.875)"
        d="M5 23 14 8h4L9 23zm7 0 7.5-12.5L27 23h-5l-2.5-4.5L17 23z"
      />
    </svg>
  );
}
