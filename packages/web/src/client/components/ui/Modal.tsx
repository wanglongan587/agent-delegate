import { X } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect, useId } from 'react';
import { Button } from './Button.js';

export interface ModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string;
  readonly footer?: ReactNode;
  readonly maxWidth?: number;
  readonly closeOnBackdrop?: boolean;
  readonly children?: ReactNode;
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  footer,
  maxWidth = 680,
  closeOnBackdrop = true,
  children,
}: ModalProps): ReactElement | null {
  const headingId = useId();

  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => {
      globalThis.document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(event) => {
        if (closeOnBackdrop && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        style={{ maxWidth }}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <h2 id={headingId} style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>
              {title}
            </h2>
            {subtitle ? (
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{subtitle}</span>
            ) : null}
          </div>
          <Button variant="ghost" size="sm" aria-label="Close modal" onClick={onClose}>
            <X size={16} />
          </Button>
        </div>
        <div className="modal-body">{children}</div>
        {footer !== undefined ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}
