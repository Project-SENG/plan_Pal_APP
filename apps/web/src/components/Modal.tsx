import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Icon } from './Icons';

export type ModalVariant = 'dialog' | 'drawer';

interface ModalProps {
  open: boolean;
  title: string;
  variant?: ModalVariant;
  onClose: () => void;
  /** Return false to skip restoring focus to the opener (e.g. when the user navigated away and the page heading takes focus). */
  shouldReturnFocus?: () => boolean;
  children: ReactNode;
}

/**
 * Modal surface built on the native <dialog> element: focus is trapped and the rest of the page is inert while
 * open, Escape closes it, and focus is explicitly returned to the element that opened it.
 * "drawer" is a right-hand panel on wide screens and a bottom sheet on narrow ones (see shell.css).
 */
export function Modal({ open, title, variant = 'dialog', onClose, shouldReturnFocus, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      el.showModal();
      el.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  const handleClose = () => {
    const target = opener.current;
    opener.current = null;
    onClose();
    if (target && target.isConnected && (shouldReturnFocus ? shouldReturnFocus() : true)) target.focus();
  };

  return (
    <dialog
      ref={ref}
      className={variant === 'drawer' ? 'pp-drawer pp-drawer--modal sh-modal sh-drawer' : 'pp-dialog sh-modal'}
      aria-labelledby={titleId}
      onClose={handleClose}
      onClick={variant === 'drawer' ? (e) => { if (e.target === e.currentTarget) ref.current?.close(); } : undefined}
    >
      {open && (
        <div className="sh-modal-body">
          <div className="sh-modal-head">
            <h2 id={titleId}>{title}</h2>
            <button type="button" className="pp-icon-btn" aria-label={`Close ${title}`} onClick={() => ref.current?.close()}>
              <Icon name="close" />
            </button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}
