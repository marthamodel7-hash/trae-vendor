'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { Button } from './primitives';

/** Selective glass: overlays and floating controls only. */
export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title?: string; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className={clsx('border border-signal/20 bg-black relative max-h-[85vh] w-full overflow-y-auto rounded-none bg-black/90 p-6 shadow-2xl', wide ? 'max-w-2xl' : 'max-w-md')}>
        {title && <p className="font-display text-lg uppercase tracking-tight text-white uppercase tracking-tight text-white mb-4 text-white">{title}</p>}
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = 'Confirm',
  danger,
  loading,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  body?: string;
  confirmLabel?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal open={open} onClose={onCancel} title={title}>
      {body && <p className="mb-6 text-sm text-white/60">{body}</p>}
      <div className="flex justify-end gap-3">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={loading}>
          Cancel
        </Button>
        <Button variant={danger ? 'danger' : 'primary'} size="sm" onClick={onConfirm} loading={loading}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

/* ---------- Toasts ---------- */

type Toast = { id: number; kind: 'success' | 'error' | 'info'; message: string };
let toasts: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();
let nextId = 1;

function emit() {
  for (const l of listeners) l([...toasts]);
}

export function toast(kind: Toast['kind'], message: string) {
  const t = { id: nextId++, kind, message };
  toasts = [...toasts, t];
  emit();
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    emit();
  }, 4200);
}

export function ToastViewport() {
  const [items, setItems] = useState<Toast[]>([]);
  useEffect(() => {
    listeners.add(setItems);
    return () => {
      listeners.delete(setItems);
    };
  }, []);
  return (
    <div className="pointer-events-none fixed bottom-6 right-6 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
      {items.map((t) => (
        <div
          key={t.id}
          className={clsx(
            'border border-signal/20 bg-black pointer-events-auto animate-fade-up rounded-none px-4 py-3 text-sm shadow-lg',
            t.kind === 'success' && 'border-l-2 border-l-success',
            t.kind === 'error' && 'border-l-2 border-l-danger',
            t.kind === 'info' && 'border-l-2 border-l-info',
          )}
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
