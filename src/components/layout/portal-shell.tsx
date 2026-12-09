import Link from 'next/link';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { PortalSignOutButton } from './portal-sign-out-button';

export type NavItem = { href: string; label: string; icon?: ReactNode; badge?: number };
export type NavSection = { heading: string; items: NavItem[] };

/**
 * Shared side-navigation shell for vendor & admin portals.
 * Portals stay distinct through their own nav items and accents, not separate designs.
 */
export function PortalShell({
  sections,
  brand,
  accent = 'signal',
  user,
  actions,
  children,
}: {
  sections: NavSection[];
  brand: { label: string; sub: string; href: string };
  accent?: 'signal' | 'info';
  user: { name: string; email: string };
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-hairline bg-white/[0.04] lg:flex">
        <Link href={brand.href} className="flex flex-col px-6 py-6">
          <span className={clsx('font-display text-lg uppercase tracking-tight text-white tracking-tight', accent === 'signal' ? 'text-white' : 'text-white')}>{brand.label}</span>
          <span className={clsx('text-xs font-bold uppercase tracking-[0.4em]', accent === 'signal' ? 'text-white/80' : 'text-white/80')}>{brand.sub}</span>
        </Link>
        <nav className="flex-1 space-y-6 overflow-y-auto px-3 pb-6">
          {sections.map((s) => (
            <div key={s.heading}>
              <p className="px-3 pb-1.5 text-[10px] font-medium uppercase tracking-[0.4em] text-white/65">{s.heading}</p>
              <div className="space-y-0.5">
                {s.items.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="group flex items-center gap-2.5 rounded-none px-3 py-2 text-[13px] text-white/60 transition-colors hover:bg-white/[0.04] hover:text-white"
                  >
                    {item.icon && <span className="text-white/65 group-hover:text-white [&>svg]:size-4">{item.icon}</span>}
                    <span className="flex-1">{item.label}</span>
                    {!!item.badge && item.badge > 0 && (
                      <span className={clsx('rounded-none px-1.5 py-0.5 text-[10px] font-semibold tabular-nums', accent === 'signal' ? 'bg-white/15 text-white' : 'bg-white/15 text-white')}>
                        {item.badge > 99 ? '99+' : item.badge}
                      </span>
                    )}
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </nav>
        <div className="border-t border-hairline px-6 py-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-[13px] text-white">{user.name}</p>
              <p className="truncate text-xs text-white/65">{user.email}</p>
            </div>
            <PortalSignOutButton />
          </div>
        </div>
      </aside>

      <div className="min-w-0 flex-1">
        <header className="glass sticky top-0 z-30 flex h-14 items-center justify-between px-5 lg:hidden">
          <Link href={brand.href} className="font-display text-sm uppercase tracking-tight text-white">
            {brand.label} <span className="text-white/65">/ {brand.sub}</span>
          </Link>
          <div className="flex gap-2">{actions}</div>
        </header>
        {actions && (
          <div className="hidden lg:flex justify-end gap-2 px-8 pt-5">{actions}</div>
        )}
        <main className="animate-fade-up px-5 py-6 lg:px-8 lg:py-8">{children}</main>
      </div>
    </div>
  );
}

export function PageHeader({ title, body, actions }: { title: string; body?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-display text-2xl uppercase tracking-tight text-white tracking-tight text-white">{title}</h1>
        {body && <p className="mt-1 text-sm text-white/60">{body}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function StatCard({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'up' | 'down' | 'neutral' }) {
  return (
    <div className="rounded-card hairline bg-black/70 p-5">
      <p className="text-xs font-bold uppercase tracking-widestst text-white/65">{label}</p>
      <p className="mt-2 font-display text-[22px] tabular-nums text-white">{value}</p>
      {sub && <p className={clsx('mt-1 text-xs', tone === 'up' ? 'text-success' : tone === 'down' ? 'text-danger' : 'text-white/60')}>{sub}</p>}
    </div>
  );
}
