// A side sheet (a bottom sheet on narrow screens) on a modal <dialog>: Escape and a click on the backdrop close it, focus returns
// to what opened it, and the page behind is inert while it is open.
import { useEffect, useRef, type ReactNode } from 'react';

export function Drawer({ open, onClose, title, children, testId, wide = false }: { open: boolean; onClose(): void; title: ReactNode; children: ReactNode; testId?: string; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropDown = useRef(false);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  const onBackdrop = (e: { target: EventTarget | null; clientX: number; clientY: number }) => {
    const r = ref.current?.getBoundingClientRect();
    return e.target === ref.current && !!r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  return (
    <dialog
      ref={ref}
      className={`drawer${wide ? ' drawer-wide' : ''}`}
      aria-labelledby={testId ? `${testId}-title` : undefined}
      onClose={onClose}
      onPointerDown={(e) => {
        backdropDown.current = onBackdrop(e);
      }}
      onMouseDown={(e) => {
        backdropDown.current = onBackdrop(e);
      }}
      onClick={(e) => {
        // only a click that both started and ended on the backdrop (dragging text out past the sheet's edge never closes it)
        const started = backdropDown.current;
        backdropDown.current = false;
        if (started && onBackdrop(e)) onClose();
      }}
      data-testid={testId}
    >
      {open && (
        <div className="drawer-body">
          <header className="drawer-head">
            <h2 id={testId ? `${testId}-title` : undefined}>{title}</h2>
            <button type="button" className="icon-btn dh-btn dh-btn--quiet dh-btn--icon" onClick={onClose} aria-label="Close">
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <path d="m4.5 4.5 9 9m0-9-9 9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
              </svg>
            </button>
          </header>
          {children}
        </div>
      )}
    </dialog>
  );
}
