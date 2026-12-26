import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from 'react';

export interface ResizableSplitProps {
  readonly side: 'left' | 'right';
  readonly size: number;
  readonly minSize: number;
  readonly maxSize: number;
  readonly collapsed?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onResize: (nextSize: number) => void;
  readonly onDoubleClickReset?: () => void;
}

export function clampSplitSize(next: number, minSize: number, maxSize: number): number {
  const safeMin = Number.isFinite(minSize) ? minSize : 0;
  const safeMax = Number.isFinite(maxSize) ? maxSize : safeMin;
  const low = Math.min(safeMin, safeMax);
  const high = Math.max(safeMin, safeMax);
  if (!Number.isFinite(next)) {
    return Math.round(low);
  }
  return Math.round(Math.min(high, Math.max(low, next)));
}

export function ResizableSplit({
  side,
  size,
  minSize,
  maxSize,
  collapsed = false,
  ariaLabel = '调整分栏宽度',
  className,
  onResize,
  onDoubleClickReset,
}: ResizableSplitProps): ReactElement {
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<{
    startX: number;
    startSize: number;
    mode: 'pointer' | 'mouse';
  } | null>(null);
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  useEffect(() => {
    if (!dragging || typeof globalThis.window === 'undefined') {
      return;
    }
    const mode = dragStateRef.current?.mode ?? 'pointer';
    const body = globalThis.document?.body;
    const prevCursor = body?.style.cursor ?? '';
    const prevUserSelect = body?.style.userSelect ?? '';
    if (body !== undefined && body !== null) {
      body.style.cursor = 'col-resize';
      body.style.userSelect = 'none';
    }

    const restoreBodyStyle = (): void => {
      if (body !== undefined && body !== null) {
        body.style.cursor = prevCursor;
        body.style.userSelect = prevUserSelect;
      }
    };

    const handleMove = (ev: PointerEvent | MouseEvent): void => {
      const st = dragStateRef.current;
      if (st === null) {
        return;
      }
      const deltaX = ev.clientX - st.startX;
      const rawNext = side === 'left' ? st.startSize + deltaX : st.startSize - deltaX;
      onResizeRef.current(clampSplitSize(rawNext, minSize, maxSize));
    };

    const handleUp = (): void => {
      dragStateRef.current = null;
      setDragging(false);
    };

    if (mode === 'pointer') {
      globalThis.window.addEventListener('pointermove', handleMove);
      globalThis.window.addEventListener('pointerup', handleUp);
      globalThis.window.addEventListener('pointercancel', handleUp);
      return () => {
        restoreBodyStyle();
        globalThis.window.removeEventListener('pointermove', handleMove);
        globalThis.window.removeEventListener('pointerup', handleUp);
        globalThis.window.removeEventListener('pointercancel', handleUp);
      };
    }

    globalThis.window.addEventListener('mousemove', handleMove);
    globalThis.window.addEventListener('mouseup', handleUp);
    return () => {
      restoreBodyStyle();
      globalThis.window.removeEventListener('mousemove', handleMove);
      globalThis.window.removeEventListener('mouseup', handleUp);
    };
  }, [dragging, minSize, maxSize, side]);

  function startDrag(clientX: number, mode: 'pointer' | 'mouse'): void {
    if (collapsed) {
      return;
    }
    dragStateRef.current = { startX: clientX, startSize: size, mode };
    setDragging(true);
  }

  function handlePointerDown(ev: ReactPointerEvent<HTMLDivElement>): void {
    if (collapsed || ev.button !== 0) {
      return;
    }
    ev.preventDefault();
    try {
      ev.currentTarget.setPointerCapture?.(ev.pointerId);
    } catch {
      // Synthetic pointer events in unit tests may lack an active pointerId
    }
    startDrag(ev.clientX, 'pointer');
  }

  function handleMouseDown(ev: ReactMouseEvent<HTMLDivElement>): void {
    if (collapsed || ev.button !== 0 || dragStateRef.current !== null) {
      return;
    }
    ev.preventDefault();
    startDrag(ev.clientX, 'mouse');
  }

  function handleKeyDown(ev: KeyboardEvent<HTMLDivElement>): void {
    if (collapsed) {
      return;
    }
    const step = ev.shiftKey ? 48 : 16;
    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      const delta = side === 'left' ? step : -step;
      onResize(clampSplitSize(size + delta, minSize, maxSize));
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      const delta = side === 'left' ? -step : step;
      onResize(clampSplitSize(size + delta, minSize, maxSize));
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      onResize(clampSplitSize(minSize, minSize, maxSize));
    } else if (ev.key === 'End') {
      ev.preventDefault();
      onResize(clampSplitSize(maxSize, minSize, maxSize));
    } else if (ev.key === 'Enter' && onDoubleClickReset !== undefined) {
      ev.preventDefault();
      onDoubleClickReset();
    }
  }

  const classes = ['ui-resizable-split'];
  if (dragging) {
    classes.push('is-dragging');
  }
  if (collapsed) {
    classes.push('is-collapsed');
  }
  if (className) {
    classes.push(className);
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuemin={Math.min(minSize, maxSize)}
      aria-valuemax={Math.max(minSize, maxSize)}
      aria-valuenow={clampSplitSize(size, minSize, maxSize)}
      aria-hidden={collapsed || undefined}
      tabIndex={collapsed ? -1 : 0}
      data-side={side}
      className={classes.join(' ')}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
      onDoubleClick={() => {
        if (!collapsed) {
          onDoubleClickReset?.();
        }
      }}
      onKeyDown={handleKeyDown}
    />
  );
}
