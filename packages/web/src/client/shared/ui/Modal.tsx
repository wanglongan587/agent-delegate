import { X } from 'lucide-react';
import { type CSSProperties, type ReactElement, type ReactNode, useId, useRef } from 'react';
import { Button } from './Button.js';
import { useDialogAccessibility } from './dialog-a11y.js';

interface ModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string;
  readonly headerActions?: ReactNode;
  readonly footer?: ReactNode;
  readonly maxWidth?: number;
  readonly className?: string;
  readonly closeOnBackdrop?: boolean;
  readonly children?: ReactNode;
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  headerActions,
  footer,
  maxWidth = 680,
  className,
  closeOnBackdrop = true,
  children,
}: ModalProps): ReactElement | null {
  const headingId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const pressedOnBackdropRef = useRef<boolean | null>(null);

  const { isTopmost } = useDialogAccessibility(open, dialogRef, onClose);

  if (!open) {
    return null;
  }

  const widthStyle = { '--modal-max-width': `${maxWidth}px` } as CSSProperties;

  return (
    <div
      className="modal-backdrop"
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
        if (
          closeOnBackdrop &&
          isTopmost() &&
          startedOnBackdrop &&
          event.target === event.currentTarget
        ) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className={`modal-dialog ui-surface ui-surface--overlay${className ? ` ${className}` : ''}`}
        data-elevation="overlay"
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
          {headerActions}
          <Button
            variant="ghost"
            size="sm"
            aria-label="关闭弹窗"
            data-dialog-close="true"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </Button>
        </div>
        <div className="modal-body">{children}</div>
        {footer !== undefined ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}
