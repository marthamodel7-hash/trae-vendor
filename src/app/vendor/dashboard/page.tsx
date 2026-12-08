import type { Metadata } from 'next';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import { formatUSD } from '@/lib/money';
import { FULFILLMENT_STATUS, PRODUCT_STATUS } from '@/lib/enums';
import { PageHeader, StatCard } from '@/components/layout/portal-shell';
import { EmptyState, StatusPill, Badge } from '@/components/ui/primitives';
import { vendorWorkspaceGuard, vendorDailyDelivered, vendorLowStockVariants, vendorPendingReviewCounts, LOW_STOCK_THRESHOLD, OPEN_FULFILLMENT } from '@/lib/services/vendor';
import DeliveredChart from '../_components/delivered-chart';

export const metadata: Metadata = { title: 'Dashboard' };

export default async function VendorDashboard() {
  const { profile } = await vendorWorkspaceGuard();
  const [summaryEntries, daily, lowStock, pendingReviews, openOrders, recentUnread, deliveredTotal] = await Promise.all([
    prisma.ledgerEntry.findMany({ where: { vendorId: profile.id, entryType: 'SALE' }, select: { amountPaisa: true } }),
    vendorDailyDelivered(profile.id, 30),
    vendorLowStockVariants(profile.id, 8),
    vendorPendingReviewCounts(profile.id),
    prisma.vendorOrder.findMany({
      where: { vendorId: profile.id, fulfillmentStatus: { in: OPEN_FULFILLMENT } },
      orderBy: { placedAt: 'asc' },
      take: 6,
      include: { order: { select: { orderNo: true, paymentMethod: true } } },
    }),
    prisma.notification.findMany({ where: { userId: profile.userId, readAt: null }, orderBy: { createdAt: 'desc' }, take: 5 }),
    prisma.vendorOrder.count({ where: { vendorId: profile.id, fulfillmentStatus: FULFILLMENT_STATUS.DELIVERED } }),
  ]);
  const grossSales = summaryEntries.reduce((a, e) => a + e.amountPaisa, 0);

  return (
    <div>
      <PageHeader title="Dashboard" body={`${profile.storeName} · everything below is computed from real ledger and order rows.`} />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Gross sales (delivered)" value={formatUSD(grossSales)} sub={`${deliveredTotal} delivered sub-orders all-time`} />
        <StatCard label="Open sub-orders" value={String(openOrders.length)} sub="awaiting packing / dispatch" tone={openOrders.length ? 'down' : 'neutral'} />
        <StatCard label="Low-stock variants" value={String(lowStock.length)} sub={`≤ ${LOW_STOCK_THRESHOLD} units left`} tone={lowStock.length ? 'down' : 'neutral'} />
        <StatCard label="Pending product reviews" value={String(pendingReviews.productsPending + pendingReviews.versionsPending)} sub={`${pendingReviews.productsPending} new · ${pendingReviews.versionsPending} change sets`} />
      </div>

      <section className="mt-8 rounded-card hairline bg-white/[0.02] p-6">
        <div className="flex items-baseline justify-between">
          <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Delivered sub-orders — last 30 days</h2>
          <span className="text-xs text-white/40">counted at delivery/reconciliation (COD gated on reconciliation)</span>
        </div>
        {deliveredTotal === 0 && daily.every((d) => d.count === 0) ? (
          <p className="mt-6 rounded-none bg-black px-5 py-8 text-center text-sm text-white/60">
            Nothing delivered yet — the chart fills in after your first completed orders.
          </p>
        ) : (
          <div className="mt-4">
            <DeliveredChart data={daily} />
          </div>
        )}
      </section>

      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Open sub-orders</h2>
            <Link href="/vendor/orders" className="text-xs text-white hover:underline">
              All orders →
            </Link>
          </div>
          {openOrders.length === 0 ? (
            <EmptyState title="No open orders" body="New sub-orders land here as soon as customers check out." />
          ) : (
            <ul className="divide-y divide-white/5 rounded-card hairline bg-white/[0.02]">
              {openOrders.map((vo) => (
                <li key={vo.id} className="flex items-center justify-between gap-3 px-5 py-3.5 text-sm">
                  <span className="min-w-0">
                    <Link href={`/vendor/orders/${vo.id}`} className="truncate text-white hover:text-white">
                      {vo.vendorOrderNo}
                    </Link>
                    <span className="ml-3 text-xs text-white/40">
                      {vo.order.orderNo} · {vo.order.paymentMethod}
                    </span>
                  </span>
                  <StatusPill status={vo.fulfillmentStatus} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Low stock</h2>
            <Link href="/vendor/inventory" className="text-xs text-white hover:underline">
              Inventory →
            </Link>
          </div>
          {lowStock.length === 0 ? (
            <EmptyState title="Stock looks healthy" body={`No active variant is at or below ${LOW_STOCK_THRESHOLD} units.`} />
          ) : (
            <ul className="divide-y divide-white/5 rounded-card hairline bg-white/[0.02]">
              {lowStock.map((v) => (
                <li key={v.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm">
                  <span className="min-w-0 truncate">
                    <Link href={`/vendor/products/${v.productId}`} className="text-white hover:text-white">
                      {v.product.title}
                    </Link>
                    <span className="ml-2 text-xs text-white/40">
                      {v.size} / {v.color}
                    </span>
                  </span>
                  <Badge tone={v.stock === 0 ? 'danger' : 'warning'}>{v.stock} left</Badge>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="mt-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Latest unread notifications</h2>
          <Link href="/vendor/profile" className="text-xs text-white hover:underline">
            All notifications →
          </Link>
        </div>
        {recentUnread.length === 0 ? (
          <p className="rounded-card hairline bg-white/[0.02] px-6 py-8 text-center text-sm text-white/60">No unread notifications.</p>
        ) : (
          <ul className="divide-y divide-white/5 rounded-card hairline bg-white/[0.02]">
            {recentUnread.map((n) => (
              <li key={n.id} className="px-5 py-3.5">
                <p className="text-sm text-white">{n.title}</p>
                <p className="mt-0.5 text-xs text-white/60">{n.body}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
