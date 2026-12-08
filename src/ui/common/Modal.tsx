'use client';

import { useEffect, useRef, type ReactNode } from 'react';

export function Modal({
  ariaLabel,
  onClose,
  children,
  headerTitle,
  headerActions,
  closeLabel = 'Zamknij',
}: {
  ariaLabel: string;
  onClose: () => void;
  children: ReactNode;
  headerTitle?: ReactNode;
  headerActions?: ReactNode;
  closeLabel?: string;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);

  // Keep the latest onClose in a ref so the mount effect below never re-runs
  // (re-running would steal focus on every parent re-render — e.g. each keystroke
  // in a controlled input rendered inside the modal).
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-2"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-md max-h-[85vh] overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 p-3 flex flex-col gap-3">
        <header className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{headerTitle}</h2>
          <div className="flex items-center gap-2">
            {headerActions}
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              className="text-xs text-neutral-400 hover:text-neutral-200 px-2 py-1 rounded border border-neutral-800"
            >
              {closeLabel}
            </button>
          </div>
        </header>
        {children}
      </div>
    </div>
  );
}
