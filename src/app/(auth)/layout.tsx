import type { ReactNode } from 'react';

const STOREFRONT_URL = process.env.NEXT_PUBLIC_STOREFRONT_URL ?? 'http://localhost:3000';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-black">
      <header className="border-b border-white/10 px-4 py-6 sm:px-6">
        <div className="flex w-fit flex-col leading-none">
          <span className="font-display text-xl tracking-tighter text-white">DIESEL DOLLS</span>
          <span className="text-xs font-bold tracking-[0.2em] text-white/50">VENDOR PORTAL</span>
        </div>
      </header>
      <main className="flex flex-1 items-center justify-center px-4 py-16 sm:px-6">
        <div className="w-full max-w-sm">
          <div className="border border-white/10 bg-black p-8">{children}</div>
        </div>
      </main>
      <footer className="px-4 pb-6 text-center text-xs text-white/40 sm:px-6">
        <a href={STOREFRONT_URL} className="transition-colors hover:text-white">
          ← Back to the storefront
        </a>
      </footer>
    </div>
  );
}
