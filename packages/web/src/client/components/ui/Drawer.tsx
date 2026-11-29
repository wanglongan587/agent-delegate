import { X } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect, useId } from 'react';
import { Button } from './Button.js';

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
      className="drawer-backdrop"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'var(--bg-overlay)',
        display: 'flex',
        justifyContent: 'flex-end',
        zIndex: 60,
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        className="drawer-slide"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        style={{
          width: '100%',
          maxWidth: width,
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg-surface)',
          borderLeft: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
          overflow: 'hidden',
        }}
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
          <Button variant="ghost" size="sm" aria-label="Close drawer" onClick={onClose}>
            <X size={16} />
          </Button>
        </div>
        <div className="modal-body" style={{ flex: 1 }}>
          {children}
        </div>
        {footer !== undefined ? <div className="modal-footer">{footer}</div> : null}
      </aside>
    </div>
  );
}
