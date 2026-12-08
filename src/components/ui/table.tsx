import clsx from 'clsx';
import type { ReactNode } from 'react';

export function Table({ head, children, className }: { head: ReactNode[]; children: ReactNode; className?: string }) {
  return (
    <div className="overflow-x-auto rounded-none border-signal/20 bg-white/[0.02]">
      <table className={clsx('w-full text-left text-sm', className)}>
        <thead>
          <tr className="border-b border-signal/20 text-xs font-bold uppercase tracking-wideststr text-white/40">
            {head.map((h, i) => (
              <th key={i} className="px-4 py-3 font-bold">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-white/5">{children}</tbody>
      </table>
    </div>
  );
}

export function Tr({ children, className }: { children: ReactNode; className?: string }) {
  return <tr className={clsx('transition-colors hover:bg-white/[0.03]', className)}>{children}</tr>;
}

export function Td({ children, className }: { children: ReactNode; className?: string }) {
  return <td className={clsx('px-4 py-3 text-white/60', className)}>{children}</td>;
}

export function Th({ children }: { children: ReactNode }) {
  return <th className="px-4 py-3 font-bold text-white">{children}</th>;
}

/** Reusable filter/search bar row for data pages. */
export function Toolbar({ children }: { children: ReactNode }) {
  return <div className="mb-4 flex flex-wrap items-center gap-3">{children}</div>;
}
