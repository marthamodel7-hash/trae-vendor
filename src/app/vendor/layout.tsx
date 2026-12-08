import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { PortalShell, type NavSection } from '@/components/layout/portal-shell';
import { ROLE, VENDOR_STATUS } from '@/lib/enums';
import { OPEN_FULFILLMENT, VENDOR_WORKSPACE_STATUSES, loadVendorProfile } from '@/lib/services/vendor';

/**
 * Vendor portal shell. Distinct identity (brand sub "VENDOR", brass signal accent) inside the
 * shared PortalShell. Zone gating mirrors the page guards — the guards below are the real
 * enforcement, this is the honest presentation.
 */
export default async function VendorLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();

  // Unauthenticated: no chrome. Only the application wizard renders here; every other page
  // guards itself and redirects to login.
  if (!user) {
    return <div className="min-h-screen bg-black">{children}</div>;
  }
  if (user.role === ROLE.ADMIN || user.role === ROLE.SUPER_ADMIN) redirect('/admin');

  const profile = await loadVendorProfile(user.id);
  const unread = await prisma.notification.count({ where: { userId: user.id, readAt: null } });

  const suspended = profile?.status === VENDOR_STATUS.SUSPENDED;
  const workspace = !!profile && VENDOR_WORKSPACE_STATUSES.includes(profile.status);
  const openOrders = profile && workspace ? await prisma.vendorOrder.count({ where: { vendorId: profile.id, fulfillmentStatus: { in: OPEN_FULFILLMENT } } }) : 0;

  let sections: NavSection[];
  if (workspace) {
    sections = [
      {
        heading: 'Workspace',
        items: [
          { href: '/vendor/dashboard', label: 'Dashboard' },
          { href: '/vendor/orders', label: 'Orders', badge: openOrders },
          { href: '/vendor/inventory', label: 'Inventory' },
        ],
      },
      {
        heading: 'Catalog',
        items: [
          { href: '/vendor/products', label: 'Products' },
          { href: '/vendor/products/new', label: 'New product' },
        ],
      },
      {
        heading: 'Finance',
        items: [
          { href: '/vendor/finance', label: 'Finance' },
          { href: '/vendor/payouts', label: 'Payouts' },
        ],
      },
      {
        heading: 'Store',
        items: [
          { href: '/vendor/store-settings', label: 'Store settings' },
          { href: '/vendor/profile', label: 'Profile', badge: unread },
          { href: '/vendor/support', label: 'Support' },
        ],
      },
    ];
    if (profile && profile.status === VENDOR_STATUS.CORRECTIONS_REQUESTED) {
      sections = [{ heading: 'Action needed', items: [{ href: '/vendor/application', label: 'Resubmit application' }] }, ...sections];
    }
  } else {
    // Applicant zone (no profile / PENDING / REJECTED): workspace links are intentionally absent.
    sections = [
      {
        heading: 'Application',
        items: [
          { href: '/vendor', label: 'Overview' },
          { href: '/vendor/application', label: profile ? 'My application' : 'Vendor application' },
        ],
      },
    ];
  }

  const storefrontUrl = process.env.NEXT_PUBLIC_STOREFRONT_URL ?? 'http://localhost:3000';

  return (
    <PortalShell
      sections={sections}
      brand={{ label: 'TRAЕ', sub: 'VENDOR', href: '/vendor' }}
      accent="signal"
      user={{ name: user.name, email: user.email }}
      actions={
        <a href={storefrontUrl} className="rounded-none hairline px-4 py-1.5 text-xs text-white/60 transition-colors hover:text-white">
          Storefront ↗
        </a>
      }
    >
      {!suspended && <StatusBanner status={profile?.status ?? null} reviewNote={profile?.reviewNote ?? null} hasProfile={!!profile} />}
      {suspended ? <SuspensionNotice note={profile?.reviewNote ?? null} /> : children}
    </PortalShell>
  );
}

function StatusBanner({ status, reviewNote, hasProfile }: { status: string | null; reviewNote: string | null; hasProfile: boolean }) {
  if (!hasProfile) return null;
  if (status === VENDOR_STATUS.PENDING) {
    return (
      <div className="mb-6 rounded-card border border-white/30 bg-white/10 px-5 py-4 text-sm text-white">
        Your application is <strong>under review</strong>. The workspace unlocks once an admin approves you.{' '}
        <a className="underline underline-offset-2" href="/vendor/application">
          View application status
        </a>
      </div>
    );
  }
  if (status === VENDOR_STATUS.REJECTED) {
    return (
      <div className="mb-6 rounded-card border border-danger/30 bg-danger/10 px-5 py-4 text-sm text-danger">
        Your application was <strong>rejected</strong>
        {reviewNote ? `: ${reviewNote}` : '.'} Contact support from the application page if you believe this is a mistake.
      </div>
    );
  }
  if (status === VENDOR_STATUS.CORRECTIONS_REQUESTED) {
    return (
      <div className="mb-6 rounded-card border border-warning/30 bg-warning/10 px-5 py-4 text-sm text-warning">
        Admin requested <strong>corrections</strong>
        {reviewNote ? `: ${reviewNote}` : '.'}{' '}
        <a className="underline underline-offset-2" href="/vendor/application">
          Fix and resubmit here
        </a>
      </div>
    );
  }
  return null;
}

function SuspensionNotice({ note }: { note: string | null }) {
  return (
    <div className="mx-auto max-w-xl rounded-card hairline bg-black/70 p-8 text-center">
      <p className="font-display text-xl uppercase tracking-tight text-white text-white">Vendor account suspended</p>
      <p className="mt-3 text-sm text-white/60">
        Your store and catalog are hidden from customers while the suspension is active. The workspace is unavailable.
      </p>
      {note && <p className="mt-4 rounded-none bg-danger/10 px-4 py-3 text-sm text-danger">Admin note: {note}</p>}
      <p className="mt-4 text-xs text-white/40">Questions? Sign out and contact the marketplace team — replies arrive in your notifications once reinstated.</p>
    </div>
  );
}
