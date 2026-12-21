import { X } from 'lucide-react';
import { type CSSProperties, type ReactElement, type ReactNode, useId, useRef } from 'react';
import { Button } from './Button.js';
import { useDialogAccessibility } from './dialog-a11y.js';

export interface DrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string;
  readonly footer?: ReactNode;
  readonly width?: number;
  readonly children?: ReactNode;
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  footer,
  width = 620,
  children,
}: DrawerProps): ReactElement | null {
  const headingId = useId();
  const drawerRef = useRef<HTMLElement | null>(null);
  const pressedOnBackdropRef = useRef<boolean | null>(null);

  const { isTopmost } = useDialogAccessibility(open, drawerRef, onClose);

  if (!open) {
    return null;
  }

  const widthStyle =
    width !== 620 ? ({ '--drawer-width': `${width}px` } as CSSProperties) : undefined;

  return (
    <div
      className="drawer-backdrop"
      onMouseDown={(event) => {
        if (!isTopmost()) {
          pressedOnBackdropRef.current = false;
          return;
        }
        pressedOnBackdropRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const startedOnBackdrop = pressedOnBackdropRef.current !== false;
        pressedOnBackdropRef.current = null;
        if (isTopmost() && startedOnBackdrop && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        ref={drawerRef}
        className="drawer-slide ui-surface ui-surface--surface"
        data-elevation="surface"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        style={widthStyle}
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <h2 id={headingId} className="modal-title">
              {title}
            </h2>
            {subtitle ? <span className="modal-subtitle">{subtitle}</span> : null}
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-label="关闭抽屉"
            data-dialog-close="true"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </Button>
        </div>
        <div className="modal-body">{children}</div>
        {footer !== undefined ? <div className="modal-footer">{footer}</div> : null}
      </aside>
    </div>
  );
}
