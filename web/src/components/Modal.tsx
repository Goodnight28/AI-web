import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function Modal({ title, onClose, wide, dismissible = true, children }: {
  title: string; onClose: () => void; wide?: boolean; dismissible?: boolean; children: ReactNode;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && dismissible && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose, dismissible]);
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => dismissible && e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <h3 className="modal-title">{title}</h3>
        {children}
      </div>
    </div>,
    document.body,
  );
}
