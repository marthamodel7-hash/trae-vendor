import type { Metadata } from 'next';
import Link from 'next/link';
import { Button } from '@/components/ui/primitives';
import { PageHeader, StatCard } from '@/components/layout/portal-shell';
import { prisma } from '@/lib/db';
import { PRODUCT_STATUS, VENDOR_STATUS } from '@/lib/enums';
import { vendorPageState } from '@/lib/services/vendor';

export const metadata: Metadata = { title: 'Vendor portal' };

export default async function VendorHome() {
  const { user, profile, zone, openOrders, unread } = await vendorPageState();

  if (zone === 'suspended') {
    // The layout replaces the content with the suspension notice; this is a defensive fallback.
    return null;
  }

  if (zone === 'applicant') {
    const application = profile ? await prisma.vendorApplication.findFirst({ where: { vendorId: profile.id }, orderBy: { createdAt: 'desc' } }) : null;
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title={`Welcome, ${user.name.split(' ')[0]}`} body={profile ? `Store application for “${profile.storeName}”` : 'Sell your streetwear brand on TRAЕ.'} />
        <div className="rounded-card hairline bg-white/[0.02] p-8">
          <p className="text-sm leading-relaxed text-white/60">
            {profile
              ? profile.status === VENDOR_STATUS.REJECTED
                ? 'Your application was not approved. Review the admin note below the header and open your application for details.'
                : profile.status === 'RESUBMITTED' || application?.status === 'RESUBMITTED'
                  ? 'Your resubmitted application is back with the review team.'
                  : 'Your application is with the review team. Once an admin approves it, your workspace (orders, catalog, finance) unlocks automatically.'
              : 'Submit the application with your business details, documents and at least one initial product. Everything stays private until an admin approves you.'}
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link href="/vendor/application">
              <Button>{profile ? 'View application status' : 'Start vendor application'}</Button>
            </Link>
            {!profile && (
              <Link href="/" className="inline-flex items-center">
                <Button variant="secondary">Browse the marketplace</Button>
              </Link>
            )}
          </div>
        </div>
        <div className="mt-6 rounded-card hairline bg-black p-6">
          <p className="text-xs uppercase tracking-widestst text-white/40">What happens after approval</p>
          <ul className="mt-3 space-y-2 text-sm text-white/60">
            <li>· Your store page goes live once at least one product is published.</li>
            <li>· Manage orders, inventory and product changes from the workspace.</li>
            <li>· Earnings post to an auditable ledger; payouts are requested and settled by the platform.</li>
          </ul>
        </div>
      </div>
    );
  }

  const [published, pendingProducts, recentOrders] = await Promise.all([
    profile ? prisma.product.count({ where: { vendorId: profile!.id, status: PRODUCT_STATUS.PUBLISHED, deletedAt: null } }) : Promise.resolve(0),
    profile ? prisma.product.count({ where: { vendorId: profile!.id, status: PRODUCT_STATUS.PENDING, deletedAt: null } }) : Promise.resolve(0),
    profile ? prisma.vendorOrder.findMany({ where: { vendorId: profile!.id }, orderBy: { placedAt: 'desc' }, take: 5, include: { order: { select: { orderNo: true } } } }) : Promise.resolve([]),
  ]);

  return (
    <div>
      <PageHeader
        title={profile?.storeName ?? 'Vendor workspace'}
        body={`Store status: ${profile?.status.toLowerCase().replace(/_/g, ' ')} · your public page is /store/${profile?.slug}`}
        actions={
          <Link href="/vendor/dashboard">
            <Button>Open dashboard</Button>
          </Link>
        }
      />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Open sub-orders" value={String(openOrders)} sub="need packing or dispatch" tone={openOrders > 0 ? 'down' : 'neutral'} />
        <StatCard label="Published products" value={String(published)} sub="live in the marketplace" />
        <StatCard label="Pending review" value={String(pendingProducts)} sub="products awaiting approval" />
        <StatCard label="Unread notifications" value={String(unread)} sub="decision & payout updates" />
      </div>

      <section className="mt-8">
        <p className="mb-3 text-xs uppercase tracking-widestst text-white/40">Latest sub-orders</p>
        {recentOrders.length === 0 ? (
          <p className="rounded-card hairline bg-white/[0.02] px-6 py-10 text-center text-sm text-white/60">
            No orders yet — they appear here the moment a customer checks out.
          </p>
        ) : (
          <ul className="divide-y divide-white/5 rounded-card hairline bg-white/[0.02]">
            {recentOrders.map((vo) => (
              <li key={vo.id} className="flex items-center justify-between px-5 py-3.5 text-sm">
                <span>
                  <Link href={`/vendor/orders/${vo.id}`} className="text-white hover:text-white">
                    {vo.vendorOrderNo}
                  </Link>
                  <span className="ml-3 text-xs text-white/40">{vo.order.orderNo}</span>
                </span>
                <span className="text-xs uppercase tracking-widest text-white/60">{vo.fulfillmentStatus.replace(/_/g, ' ')}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
