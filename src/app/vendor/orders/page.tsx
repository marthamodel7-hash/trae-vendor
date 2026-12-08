import type { Metadata } from 'next';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import { formatUSD } from '@/lib/money';
import { PageHeader } from '@/components/layout/portal-shell';
import { EmptyState, StatusPill } from '@/components/ui/primitives';
import { Table, Tr, Td, Toolbar } from '@/components/ui/table';
import { vendorWorkspaceGuard, OPEN_FULFILLMENT } from '@/lib/services/vendor';

export const metadata: Metadata = { title: 'Orders' };

const PAGE_SIZE = 25;

export default async function VendorOrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { profile } = await vendorWorkspaceGuard();
  const sp = await searchParams;
  const scope = sp.scope === 'open' ? 'open' : sp.scope === 'all' ? 'all' : 'open';
  const q = typeof sp.q === 'string' ? sp.q.trim().slice(0, 60) : '';
  const page = Math.max(1, Math.floor(Number(sp.page ?? '1')) || 1);

  const where = {
    vendorId: profile.id, // session-derived — cross-vendor reads are impossible
    ...(scope === 'open' ? { fulfillmentStatus: { in: OPEN_FULFILLMENT } } : {}),
    ...(q
      ? {
          OR: [
            { vendorOrderNo: { contains: q } },
            { order: { orderNo: { contains: q } } },
          ],
        }
      : {}),
  };

  const [orders, total] = await Promise.all([
    prisma.vendorOrder.findMany({
      where,
      orderBy: { placedAt: 'desc' },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        order: { select: { orderNo: true, paymentStatus: true, paymentMethod: true } },
        items: { select: { id: true } },
      },
    }),
    prisma.vendorOrder.count({ where }),
  ]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const href = (p: number) => `/vendor/orders?${new URLSearchParams({ scope, ...(q ? { q } : {}), page: String(p) }).toString()}`;

  return (
    <div>
      <PageHeader title="Orders" body={`${total} sub-order${total === 1 ? '' : 's'} in view · each sale from your store is one sub-order of the customer's checkout.`} />

      <Toolbar>
        <form method="GET" action="/vendor/orders" className="flex flex-wrap items-center gap-3">
          <input type="hidden" name="scope" value={scope} />
          <input
            name="q"
            defaultValue={q}
            placeholder="Search VND- / order no…"
            className="h-9 w-56 rounded-none bg-black hairline px-3 text-sm text-white placeholder:text-white/40 focus:outline-none focus:border-white/50"
          />
          <button type="submit" className="h-9 rounded-none bg-white/15 px-4 text-sm text-white hover:bg-white/25">
            Search
          </button>
          <Link href={`/vendor/orders?scope=${scope === 'open' ? 'all' : 'open'}${q ? `&q=${encodeURIComponent(q)}` : ''}`} className="text-xs text-white/40 hover:text-white">
            show {scope === 'open' ? 'all' : 'only open'}
          </Link>
        </form>
      </Toolbar>

      {orders.length === 0 ? (
        <EmptyState
          title={scope === 'open' ? 'No open orders' : 'No orders yet'}
          body={scope === 'open' ? 'Nothing awaiting packing or dispatch right now.' : 'Sub-orders appear here the moment customers buy your products.'}
        />
      ) : (
        <Table head={['Sub-order', 'Parent order', 'Payment', 'Items', 'Value', 'Fulfillment', 'Placed']}>
          {orders.map((vo) => (
            <Tr key={vo.id}>
              <Td>
                <Link href={`/vendor/orders/${vo.id}`} className="text-white hover:text-white">
                  {vo.vendorOrderNo}
                </Link>
              </Td>
              <Td className="text-xs">{vo.order.orderNo}</Td>
              <Td>
                <StatusPill status={vo.order.paymentStatus} />
                <p className="mt-1 text-xs text-white/40">{vo.order.paymentMethod}</p>
              </Td>
              <Td>{vo.items.length}</Td>
              <Td className="tabular-nums text-white">{formatUSD(vo.itemsTotalPaisa)}</Td>
              <Td>
                <StatusPill status={vo.fulfillmentStatus} />
              </Td>
              <Td className="text-xs">{vo.placedAt.toISOString().slice(0, 10)}</Td>
            </Tr>
          ))}
        </Table>
      )}

      {pages > 1 && (
        <div className="mt-4 flex items-center justify-between text-sm">
          {page > 1 ? <Link className="text-white hover:underline" href={href(page - 1)}>← Previous</Link> : <span />}
          <span className="text-xs text-white/40">page {page} of {pages}</span>
          {page < pages ? <Link className="text-white hover:underline" href={href(page + 1)}>Next →</Link> : <span />}
        </div>
      )}
    </div>
  );
}
