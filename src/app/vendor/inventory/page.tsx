import type { Metadata } from 'next';
import { prisma } from '@/lib/db';
import { PageHeader, StatCard } from '@/components/layout/portal-shell';
import { EmptyState } from '@/components/ui/primitives';
import { vendorWorkspaceGuard, LOW_STOCK_THRESHOLD } from '@/lib/services/vendor';
import InventoryTable from '../_components/inventory-table';

export const metadata: Metadata = { title: 'Inventory' };

export default async function VendorInventoryPage() {
  const { profile } = await vendorWorkspaceGuard();
  const variants = await prisma.productVariant.findMany({
    where: { product: { vendorId: profile.id, deletedAt: null }, active: true },
    orderBy: [{ product: { title: 'asc' } }, { size: 'asc' }, { color: 'asc' }],
    include: { product: { select: { id: true, title: true, status: true } } },
    take: 500,
  });

  const rows = variants.map((v) => ({
    variantId: v.id,
    productId: v.productId,
    title: v.product.title,
    productStatus: v.product.status,
    sku: v.sku,
    size: v.size,
    color: v.color,
    stock: v.stock,
  }));
  const totalUnits = rows.reduce((a, r) => a + r.stock, 0);
  const low = rows.filter((r) => r.stock <= LOW_STOCK_THRESHOLD).length;
  const out = rows.filter((r) => r.stock === 0).length;

  return (
    <div>
      <PageHeader title="Inventory" body="Live stock across your whole catalog, from variant rows — not a synced copy." />
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Total units" value={String(totalUnits)} sub={`${rows.length} active variants`} />
        <StatCard label="Low stock" value={String(low)} sub={`≤ ${LOW_STOCK_THRESHOLD} units`} tone={low ? 'down' : 'neutral'} />
        <StatCard label="Out of stock" value={String(out)} tone={out ? 'down' : 'neutral'} />
      </div>
      {rows.length === 0 ? (
        <EmptyState title="No catalog yet" body="Submit a product and its variants will appear here." action={{ label: 'New product', href: '/vendor/products/new' }} />
      ) : (
        <InventoryTable rows={rows} />
      )}
    </div>
  );
}
