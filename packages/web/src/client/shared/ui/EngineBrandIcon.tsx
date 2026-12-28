import type { AdapterId } from '@agent-delegate/contracts';
import type { ReactElement } from 'react';

interface EngineBrandIconProps {
  readonly adapterId: AdapterId | null | undefined;
  readonly size?: number;
  readonly className?: string;
}

/**
 * Low-saturation geometric micro-badge for the four local CLI execution engines.
 * Colors come exclusively from CSS variables (no gradients, no emoji, never uses --sig-attend*).
 */
export function EngineBrandIcon({
  adapterId,
  size = 18,
  className,
}: EngineBrandIconProps): ReactElement {
  const classes = className === undefined ? 'engine-brand-icon' : `engine-brand-icon ${className}`;
  const iconKey = adapterId ?? 'none';

  switch (adapterId) {
    case 'claude-code':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
          className={classes}
          data-engine-icon={iconKey}
        >
          <rect width="20" height="20" rx="5" fill="var(--engine-claude-bg)" />
          <path
            d="M10 4.2v11.6M4.2 10h11.6M5.9 5.9l8.2 8.2M14.1 5.9l-8.2 8.2"
            stroke="var(--engine-claude-fg)"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <circle cx="10" cy="10" r="1.4" fill="var(--engine-claude-fg)" />
        </svg>
      );

    case 'codex':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
          className={classes}
          data-engine-icon={iconKey}
        >
          <rect width="20" height="20" rx="5" fill="var(--engine-codex-bg)" />
          <path
            d="M10 4.6 14.6 7.3v5.4L10 15.4l-4.6-2.7V7.3Z"
            fill="none"
            stroke="var(--engine-codex-fg)"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <path
            d="M10 7.6 12.1 8.8v2.4L10 12.4l-2.1-1.2V8.8Z"
            fill="none"
            stroke="var(--engine-codex-fg)"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
          <circle cx="10" cy="10" r="1" fill="var(--engine-codex-fg)" />
        </svg>
      );

    case 'opencode':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
          className={classes}
          data-engine-icon={iconKey}
        >
          <rect width="20" height="20" rx="5" fill="var(--engine-opencode-bg)" />
          <path
            d="M7.6 6.8 4.4 10l3.2 3.2M12.4 6.8 15.6 10l-3.2 3.2M11 6.2 9 13.8"
            fill="none"
            stroke="var(--engine-opencode-fg)"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'pi':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
          className={classes}
          data-engine-icon={iconKey}
        >
          <rect width="20" height="20" rx="5" fill="var(--engine-pi-bg)" />
          <path
            d="M5 7h10M7.8 7v7.3M12.2 7v6c0 .9.5 1.3 1.2 1.3h.6"
            fill="none"
            stroke="var(--engine-pi-fg)"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'antigravity':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
          className={classes}
          data-engine-icon={iconKey}
        >
          <rect width="20" height="20" rx="5" fill="var(--engine-antigravity-bg)" />
          <path
            d="M10 4.6 14.4 14.8l-2-.9L10 8.5 7.6 13.9l-2 .9Z"
            fill="var(--engine-antigravity-fg)"
          />
          <circle cx="10" cy="14.2" r="1.25" fill="var(--engine-antigravity-fg)" />
        </svg>
      );

    default:
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
          className={classes}
          data-engine-icon="none"
        >
          <rect
            x="0.5"
            y="0.5"
            width="19"
            height="19"
            rx="4.5"
            fill="var(--bg-sunken)"
            stroke="var(--border-subtle-emphasis)"
            strokeWidth="1"
          />
          <circle
            cx="10"
            cy="10"
            r="2.6"
            fill="none"
            stroke="var(--text-muted)"
            strokeWidth="1.5"
          />
        </svg>
      );
  }
}
