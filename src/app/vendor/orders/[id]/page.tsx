import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { prisma } from '@/lib/db';
import { formatUSD } from '@/lib/money';
import { PageHeader } from '@/components/layout/portal-shell';
import { Badge, StatusPill } from '@/components/ui/primitives';
import { vendorWorkspaceGuard, parseAddressSnapshot, fulfillmentAddressVisible } from '@/lib/services/vendor';
import OrderActions, { PrintSlipButton, BackToOrders } from '../../_components/order-actions';

export const metadata: Metadata = { title: 'Sub-order' };

export default async function VendorOrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { profile } = await vendorWorkspaceGuard();
  const { id } = await params;
  // Isolation: session vendor only — another vendor's id simply 404s.
  const vo = await prisma.vendorOrder.findFirst({
    where: { id, vendorId: profile.id },
    include: {
      order: {
        select: {
          orderNo: true,
          status: true,
          paymentMethod: true,
          paymentStatus: true,
          totalPaisa: true,
          addressSnapshot: true,
          placedAt: true,
          statusEvents: { orderBy: { createdAt: 'asc' } },
        },
      },
      items: true,
      shipments: { include: { provider: true, events: { orderBy: { occurredAt: 'desc' } }, codCollection: true } },
      returnRequests: { select: { id: true, returnNo: true, status: true, reasonCode: true, createdAt: true } },
    },
  });
  if (!vo) notFound();

  // VendorOrderItem only carries the orderItemId scalar — join the sale snapshot manually,
  // still scoped to this vendor (defense-in-depth beyond the parent vo lookup).
  const orderItems = await prisma.orderItem.findMany({
    where: { id: { in: vo.items.map((vi) => vi.orderItemId) }, vendorId: profile.id },
    select: { id: true, titleSnapshot: true, variantLabel: true, unitPricePaisa: true, lineTotalPaisa: true, quantity: true },
  });
  const itemById = new Map(orderItems.map((oi) => [oi.id, oi]));
  const packedItems = vo.items
    .map((vi) => ({ linkId: vi.id, details: itemById.get(vi.orderItemId) ?? null }))
    .filter((x): x is { linkId: string; details: (typeof orderItems)[number] } => x.details !== null);

  const address = parseAddressSnapshot(vo.order.addressSnapshot);
  const addressVisible = fulfillmentAddressVisible(vo.fulfillmentStatus);
  const shipment = vo.shipments[0] ?? null;
  const cod = shipment?.codCollection ?? null;

  return (
    <div className="mx-auto max-w-4xl">
      <div className="mb-4">
        <BackToOrders />
      </div>
      <PageHeader
        title={vo.vendorOrderNo}
        body={`Parent order ${vo.order.orderNo} · placed ${vo.order.placedAt.toISOString().slice(0, 16).replace('T', ' ')}`}
        actions={<PrintSlipButton />}
      />

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <StatusPill status={vo.fulfillmentStatus} />
        <span className="text-xs text-white/40">payment</span>
        <StatusPill status={vo.order.paymentStatus} />
        <Badge tone="neutral">{vo.order.paymentMethod}</Badge>
        <span className="text-xs text-white/40">parent</span>
        <StatusPill status={vo.order.status} />
      </div>

      <div className="mb-6 rounded-card hairline bg-white/[0.02] p-5">
        <OrderActions vendorOrderId={vo.id} status={vo.fulfillmentStatus} hasShipment={!!shipment} />
      </div>

      <section className="rounded-card hairline bg-white/[0.02]">
        <h2 className="border-b border-hairline px-5 py-3.5 font-display text-base uppercase tracking-tight text-white text-white">Items to pack</h2>
        <ul className="divide-y divide-white/5">
          {packedItems.map(({ linkId, details }) => (
            <li key={linkId} className="flex items-center justify-between gap-4 px-5 py-3.5 text-sm">
              <span className="min-w-0">
                <span className="text-white">{details.titleSnapshot}</span>
                <span className="ml-2 text-xs text-white/40">{details.variantLabel}</span>
                <span className="ml-2 text-xs text-white/40">SKU qty {details.quantity}</span>
              </span>
              <span className="shrink-0 tabular-nums text-white/60">
                {details.quantity} × {formatUSD(details.unitPricePaisa)} = <span className="text-white">{formatUSD(details.lineTotalPaisa)}</span>
              </span>
            </li>
          ))}
        </ul>
        <div className="flex justify-between border-t border-hairline px-5 py-3.5 text-sm">
          <span className="text-white/60">Items total</span>
          <span className="tabular-nums text-white">{formatUSD(vo.itemsTotalPaisa)}</span>
        </div>
        {vo.shippingPaisa > 0 && (
          <div className="flex justify-between border-t border-hairline px-5 py-3.5 text-sm">
            <span className="text-white/60">Shipping (customer-paid, tracked separately)</span>
            <span className="tabular-nums text-white">{formatUSD(vo.shippingPaisa)}</span>
          </div>
        )}
      </section>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <section className="rounded-card hairline bg-white/[0.02] p-5">
          <h2 className="font-display text-base uppercase tracking-tight text-white text-white">Delivery details</h2>
          {addressVisible ? (
            <div className="mt-3 space-y-1 text-sm text-white/60">
              <p className="text-white">{address.recipient}</p>
              <p className="font-mono text-xs">{address.phone}</p>
              <p>{address.line1}</p>
              {address.line2 && <p>{address.line2}</p>}
              <p>
                {address.city}
                {address.province ? `, ${address.province}` : ''}
              </p>
              {vo.order.paymentMethod === 'COD' && (
                <p className="mt-3 rounded-none bg-warning/10 px-3 py-2 text-xs text-warning">
                  Collect on delivery: {formatUSD(cod?.amountDuePaisa ?? vo.itemsTotalPaisa + vo.shippingPaisa)} — COD revenue is only counted once the courier reconciles the remittance.
                </p>
              )}
            </div>
          ) : (
            <div className="mt-3 rounded-none bg-black px-4 py-5 text-sm text-white/60">
              <p className="text-white/40">🔒 Hidden until packed</p>
              <p className="mt-2 text-xs">
                The customer&apos;s address and phone number unlock once this sub-order is marked <span className="text-white">PACKED</span> — privacy by fulfillment stage.
              </p>
            </div>
          )}
          <p className="mt-4 text-xs text-white/40">Customer email is never exposed to vendors — the platform owns the customer relationship.</p>
        </section>

        <section className="rounded-card hairline bg-white/[0.02] p-5">
          <h2 className="font-display text-base uppercase tracking-tight text-white text-white">Shipment</h2>
          {!shipment ? (
            <p className="mt-3 text-sm text-white/60">No shipment booked yet.</p>
          ) : (
            <div className="mt-3 space-y-2 text-sm text-white/60">
              <p>
                Provider: <span className="text-white">{shipment.provider?.name ?? 'SANDBOX (no live courier configured)'}</span>
              </p>
              <p className="font-mono text-xs">
                AWB {shipment.awbNo ?? '—'} · tracking {shipment.trackingCode ?? '—'}
              </p>
              <div className="flex items-center gap-2">
                <StatusPill status={shipment.status} />
                <Badge tone="warning">sandbox</Badge>
              </div>
              {cod && (
                <p className="text-xs">
                  COD: due {formatUSD(cod.amountDuePaisa)} · status <span className="text-white">{cod.status.toLowerCase()}</span>
                  {cod.amountCollectedPaisa != null && <> · collected {formatUSD(cod.amountCollectedPaisa)}</>}
                </p>
              )}
              <ul className="mt-3 space-y-1.5 border-t border-hairline pt-3">
                {shipment.events.map((ev) => (
                  <li key={ev.id} className="text-xs text-white/40">
                    <span className="text-white/60">{ev.occurredAt.toISOString().slice(0, 16).replace('T', ' ')}</span> · {ev.status}
                    {ev.note ? ` — ${ev.note}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>

      {vo.returnRequests.length > 0 && (
        <section className="mt-6 rounded-card border border-danger/30 bg-danger/[0.06] p-5">
          <h2 className="font-display text-base uppercase tracking-tight text-white text-danger">Returns on this sub-order</h2>
          <ul className="mt-2 space-y-1 text-sm text-white/60">
            {vo.returnRequests.map((r) => (
              <li key={r.id}>
                <span className="text-white">{r.returnNo}</span> · {r.reasonCode.replace(/_/g, ' ').toLowerCase()} · <span className="uppercase text-xs">{r.status}</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-white/40">Returns are handled by the customer and the platform team; refund debits will appear in your ledger.</p>
        </section>
      )}

      <section className="mt-6 rounded-card hairline bg-white/[0.02] p-5">
        <h2 className="font-display text-base uppercase tracking-tight text-white text-white">Timeline</h2>
        <ol className="mt-4 space-y-3">
          {vo.order.statusEvents.map((ev) => (
            <li key={ev.id} className="flex gap-3 text-sm">
              <span className="mt-0.5 shrink-0 font-mono text-xs text-white/40">{ev.createdAt.toISOString().slice(5, 16).replace('T', ' ')}</span>
              <span className="min-w-0">
                <span className="text-white">{ev.field}</span>{' '}
                <span className="text-white/60">
                  {ev.fromValue ? `${ev.fromValue} → ` : ''}
                  {ev.toValue}
                </span>
                {ev.note && <p className="mt-0.5 text-xs text-white/40">{ev.note}</p>}
              </span>
            </li>
          ))}
        </ol>
      </section>

      {/* Packing slip — client-side print target (see print rules below) */}
      <section id="packing-slip" className="mt-6 hidden rounded-card hairline bg-white/[0.02] p-6 print:mt-0 print:block print:border-0 print:bg-white print:p-0 print:text-black">
        <h2 className="font-display text-lg uppercase tracking-tight text-white">Packing slip — {vo.vendorOrderNo}</h2>
        <p className="mt-1 text-xs">Marketplace order {vo.order.orderNo}</p>
        {addressVisible ? (
          <div className="mt-4 text-sm">
            <p className="font-medium">{address.recipient}</p>
            <p>{address.phone}</p>
            <p>{address.line1}{address.line2 ? `, ${address.line2}` : ''}</p>
            <p>{address.city}{address.province ? `, ${address.province}` : ''}</p>
          </div>
        ) : (
          <p className="mt-4 text-sm">Address visible after PACKED status.</p>
        )}
        <ul className="mt-4 text-sm">
          {packedItems.map(({ linkId, details }) => (
            <li key={linkId} className="flex justify-between border-b border-dashed border-black/20 py-1.5">
              <span>
                {details.titleSnapshot} — {details.variantLabel} × {details.quantity}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs">Seller: {profile.storeName} · {profile.phone}</p>
        {shipment ? (
          <p className="mt-2 text-xs">
            AWB {shipment.awbNo ?? '—'} ({shipment.provider?.name ?? 'SANDBOX'})
          </p>
        ) : null}
      </section>

      <style>{`
        @media print {
          body * { visibility: hidden; }
          #packing-slip, #packing-slip * { visibility: visible; }
          #packing-slip { position: absolute; left: 0; top: 0; width: 100%; display: block !important; }
        }
      `}</style>
    </div>
  );
}
