'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';

/** Portal sign-out: kills the session server-side, then returns to this app's login. */
export function PortalSignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const signOut = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      router.push('/auth/login');
      router.refresh();
    }
  };

  return (
    <button
      type="button"
      onClick={() => void signOut()}
      disabled={busy}
      title="Sign out"
      className="flex shrink-0 items-center gap-1 rounded-none border border-white/15 px-2 py-1 text-[11px] text-white/60 transition-colors hover:border-signal/50 hover:text-white disabled:opacity-50"
    >
      <LogOut className="size-3.5" />
      {busy ? '…' : 'Sign out'}
    </button>
  );
}
