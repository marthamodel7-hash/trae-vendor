import Link from 'next/link';
import clsx from 'clsx';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { formatUSD, discountPercent } from '@/lib/money';

/* ---------- Button ---------- */

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'glass';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
};

export function Button({ variant = 'primary', size = 'md', loading, className, children, disabled, ...rest }: ButtonProps) {
  return (
    <button
      disabled={disabled || loading}
      className={clsx(
        'inline-flex items-center justify-center gap-2 rounded-none font-bold uppercase tracking-widest transition-colors duration-150 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-signal/80 focus-visible:outline-offset-2',
        size === 'sm' && 'h-9 px-4 text-[11px]',
        size === 'md' && 'h-10 px-6 text-xs',
        size === 'lg' && 'h-14 px-10 text-xs',
        variant === 'primary' && 'bg-signal text-white hover:bg-brand-bright',
        variant === 'secondary' && 'border border-signal/40 bg-transparent text-white hover:bg-signal hover:text-white',
        variant === 'ghost' && 'bg-transparent text-white/60 hover:text-white',
        variant === 'danger' && 'border border-danger/40 bg-danger/10 text-danger hover:bg-danger hover:text-white',
        variant === 'glass' && 'border border-signal/20 bg-white/5 text-white hover:bg-white/10',
        className,
      )}
      {...rest}
    >
      {loading && <Spinner className="size-4" />}
      {children}
    </button>
  );
}

/* ---------- Inputs ---------- */

const fieldBase =
  'w-full rounded-none border border-signal/30 bg-black px-4 h-12 text-base text-white placeholder:text-white/60 focus:outline-none focus:border-signal transition-colors';

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={clsx(fieldBase, className)} {...rest} />;
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={clsx(fieldBase, 'min-h-24', className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={clsx(fieldBase, 'appearance-none', className)} {...rest}>
      {children}
    </select>
  );
}

export function Field({ label, error, hint, children, required }: { label: string; error?: string; hint?: string; children: ReactNode; required?: boolean }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-bold uppercase tracking-widest text-white/60">
        {label}
        {required && <span className="text-danger"> *</span>}
      </span>
      {children}
      {hint && !error && <span className="block text-xs text-white/65">{hint}</span>}
      {error && <span className="block text-xs font-bold uppercase tracking-wider text-danger">{error}</span>}
    </label>
  );
}

/* ---------- Display ---------- */

export function Badge({ tone = 'neutral', children, className }: { tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'signal'; children: ReactNode; className?: string }) {
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1 rounded-none px-2.5 py-1 text-[11px] font-bold uppercase tracking-widest',
        tone === 'neutral' && 'bg-white/10 text-white/70',
        tone === 'success' && 'bg-success/15 text-success',
        tone === 'warning' && 'bg-warning/15 text-warning',
        tone === 'danger' && 'bg-danger/15 text-danger',
        tone === 'info' && 'bg-info/15 text-info',
        tone === 'signal' && 'bg-signal/20 text-signal',
        className,
      )}
    >
      {children}
    </span>
  );
}

const STATUS_TONES: Record<string, 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'signal'> = {
  PUBLISHED: 'success', APPROVED: 'success', DELIVERED: 'success', PAID: 'success', COMPLETED: 'success', RECONCILED: 'success', ACTIVE: 'success',
  PENDING: 'warning', REQUESTED: 'warning', AWAITING_VERIFICATION: 'warning', AWAITING: 'warning', PACKED: 'warning', CORRECTIONS_REQUESTED: 'warning', UNDER_REVIEW: 'warning',
  REJECTED: 'danger', FAILED: 'danger', CANCELLED: 'danger', SUSPENDED: 'danger', DISPUTED: 'danger', EXCEPTION: 'danger', UNPAID: 'danger',
  DISPATCHED: 'info', IN_TRANSIT: 'info', PROCESSING: 'info', CONFIRMED: 'info', COLLECTED: 'info', REMITTED: 'info',
  DRAFT: 'neutral', ARCHIVED: 'neutral', SUPERSEDED: 'neutral',
};

export function StatusPill({ status }: { status: string }) {
  const tone = STATUS_TONES[status] ?? 'neutral';
  const label = status.replace(/_/g, ' ').toLowerCase();
  return (
    <Badge tone={tone}>
      <span className="capitalize">{label}</span>
    </Badge>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={clsx('animate-pulse rounded-none bg-white/10', className)} />;
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={clsx('animate-spin', className ?? 'size-5')} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2.5" opacity="0.25" />
      <path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: { label: string; href: string } | ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-none border border-signal/15 bg-white/[0.02] px-8 py-16 text-center">
      <p className="font-display text-xl uppercase tracking-tight text-white">{title}</p>
      {body && <p className="mt-2 max-w-sm text-sm text-white/60">{body}</p>}
      {action && (
        <div className="mt-6">
          {typeof action === 'object' && 'href' in action ? (
            <Link href={action.href}>
              <Button size="sm">{action.label}</Button>
            </Link>
          ) : (
            action
          )}
        </div>
      )}
    </div>
  );
}

/** Price display — compareAt only rendered when a genuine discount exists. */
export function Price({ paisa, compareAtPaisa, size = 'md' }: { paisa: number; compareAtPaisa?: number | null; size?: 'sm' | 'md' | 'lg' }) {
  const off = discountPercent(paisa, compareAtPaisa);
  return (
    <span className="inline-flex items-baseline gap-2">
      <span
        className={clsx(
          'font-bold text-white tabular-nums',
          size === 'sm' && 'text-[13px]',
          size === 'md' && 'text-sm',
          size === 'lg' && 'text-xl tracking-tight',
        )}
      >
        {formatUSD(paisa)}
      </span>
      {off !== null && compareAtPaisa && (
        <span className="text-xs text-white/65 line-through tabular-nums">{formatUSD(compareAtPaisa)}</span>
      )}
      {off !== null && <span className="text-[11px] font-bold text-white">−{off}%</span>}
    </span>
  );
}
