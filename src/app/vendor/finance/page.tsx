import type { Metadata } from 'next';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import { formatUSD } from '@/lib/money';
import { LEDGER_TYPE } from '@/lib/enums';
import { PageHeader, StatCard } from '@/components/layout/portal-shell';
import { Badge, EmptyState, Price, StatusPill } from '@/components/ui/primitives';
import { Table, Tr, Td, Toolbar } from '@/components/ui/table';
import { vendorWorkspaceGuard, vendorLedger, vendorPendingSettlementPaisa, maskedFromStored } from '@/lib/services/vendor';
import { vendorBalanceSummary } from '@/lib/finance-engine';
import BankChangeForm from '../_components/bank-change-form';

export const metadata: Metadata = { title: 'Finance' };

export default async function VendorFinancePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { profile } = await vendorWorkspaceGuard();
  const sp = await searchParams;
  const typeFilter = typeof sp.type === 'string' && (Object.values(LEDGER_TYPE) as string[]).includes(sp.type) ? sp.type : '';
  const from = typeof sp.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(sp.from) ? new Date(`${sp.from}T00:00:00`) : undefined;
  const to = typeof sp.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(sp.to) ? new Date(`${sp.to}T23:59:59.999`) : undefined;

  const [summary, pending, entries, bankAccounts] = await Promise.all([
    vendorBalanceSummary(prisma, profile.id),
    vendorPendingSettlementPaisa(profile.id),
    vendorLedger(profile.id, { entryType: typeFilter || undefined, from, to }, 200),
    prisma.vendorBankAccount.findMany({ where: { vendorId: profile.id }, orderBy: { addedAt: 'desc' } }),
  ]);

  // Order-wise earnings: group visible ledger entries by sub-order.
  const byOrder = new Map<string, { label: string; netPaisa: number; entries: number }>();
  for (const e of entries) {
    if (!e.vendorOrderId && !e.orderId) continue;
    const label = e.vendorOrder?.vendorOrderNo ?? e.vendorOrder?.order?.orderNo ?? '—';
    const cur = byOrder.get(label) ?? { label, netPaisa: 0, entries: 0 };
    byOrder.set(label, { label, netPaisa: cur.netPaisa + e.amountPaisa, entries: cur.entries + 1 });
  }
  const orderRows = [...byOrder.values()].sort((a, b) => b.netPaisa - a.netPaisa).slice(0, 12);

  const csvQuery = new URLSearchParams({ ...(typeFilter ? { type: typeFilter } : {}), ...(from ? { from: sp.from as string } : {}), ...(to ? { to: sp.to as string } : {}) }).toString();

  return (
    <div>
      <PageHeader
        title="Finance"
        body="Read-only ledger. Every figure is derived from immutable LedgerEntry rows — balances are never edited directly."
        actions={
          <a href={`/api/vendor/finance/export.csv?${csvQuery}`} className="inline-flex h-10 items-center rounded-none bg-white/15 px-5 text-sm text-white hover:bg-white/25">
            Export CSV ↓
          </a>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Gross sales" value={formatUSD(summary.grossSalesPaisa)} sub="delivered & reconciled sales" />
        <StatCard label="Commission" value={formatUSD(summary.commissionPaisa)} sub="platform fee (debit)" tone="down" />
        <StatCard label="Refunds & returns" value={formatUSD(summary.refundsPaisa)} sub="debited from your balance" tone={summary.refundsPaisa ? 'down' : 'neutral'} />
        <StatCard label="Net balance" value={formatUSD(summary.netPaisa)} sub={`${formatUSD(summary.adjustmentsPaisa)} adjustments included`} />
        <StatCard label="Pending settlement" value={formatUSD(pending)} sub="return window not elapsed yet" />
        <StatCard label="Eligible now" value={formatUSD(summary.eligiblePaisa)} sub="withdrawable via payouts" tone="up" />
        <StatCard label="Payouts requested" value={formatUSD(summary.pendingPayoutRequestedPaisa)} sub="REQUESTED/APPROVED, not yet paid" />
        <StatCard label="Paid out" value={formatUSD(summary.paidOutPaisa)} sub="settled to your bank" />
      </div>

      <section className="mt-10">
        <div className="mb-3 flex items-baseline justify-between">
          <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Order-wise earnings</h2>
          <span className="text-xs text-white/40">from the filtered ledger window below</span>
        </div>
        {orderRows.length === 0 ? (
          <EmptyState title="No order-linked entries" body="Sales post here once sub-orders are delivered (COD: once reconciled)." />
        ) : (
          <ul className="divide-y divide-white/5 rounded-card hairline bg-white/[0.02]">
            {orderRows.map((o) => (
              <li key={o.label} className="flex items-center justify-between px-5 py-3 text-sm">
                <span className="text-white">{o.label}</span>
                <span className="tabular-nums text-white/60">
                  {o.entries} entries · net <Price paisa={o.netPaisa} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-10">
        <h2 className="mb-4 font-display text-lg uppercase tracking-tight text-white text-white">Ledger</h2>
        <Toolbar>
          <form method="GET" action="/vendor/finance" className="flex flex-wrap items-center gap-3">
            <select
              name="type"
              defaultValue={typeFilter}
              className="h-9 rounded-none bg-black hairline px-3 text-sm text-white focus:outline-none focus:border-white/50"
            >
              <option value="">All types</option>
              {Object.values(LEDGER_TYPE).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <input type="date" name="from" defaultValue={from ? sp.from as string : ''} className="h-9 rounded-none bg-black hairline px-3 text-sm text-white" />
            <input type="date" name="to" defaultValue={to ? sp.to as string : ''} className="h-9 rounded-none bg-black hairline px-3 text-sm text-white" />
            <button type="submit" className="h-9 rounded-none bg-white/15 px-4 text-sm text-white hover:bg-white/25">
              Apply
            </button>
            {(typeFilter || from || to) && (
              <Link href="/vendor/finance" className="text-xs text-white/40 hover:text-white">
                reset
              </Link>
            )}
          </form>
        </Toolbar>

        {entries.length === 0 ? (
          <EmptyState title="No ledger entries" body="Financial events (sales, commissions, refunds, payouts) post here automatically." />
        ) : (
          <Table head={['Date', 'Type', 'Amount', 'Description', 'Order', 'Settlement']}>
            {entries.map((e) => (
              <Tr key={e.id}>
                <Td className="whitespace-nowrap text-xs">{e.createdAt.toISOString().slice(0, 16).replace('T', ' ')}</Td>
                <Td>
                  <StatusPill status={entryBadge(e.entryType)} />
                </Td>
                <Td className={`tabular-nums ${e.amountPaisa >= 0 ? 'text-success' : 'text-danger'}`}>
                  {e.amountPaisa >= 0 ? '+' : '−'}
                  {formatUSD(Math.abs(e.amountPaisa))}
                </Td>
                <Td className="max-w-md">{e.description}</Td>
                <Td className="text-xs">
                  {e.vendorOrder?.vendorOrderNo ?? ''}
                  {e.vendorOrder?.order?.orderNo ? <span className="text-white/40"> · {e.vendorOrder.order.orderNo}</span> : ''}
                </Td>
                <Td className="text-xs">
                  {e.settled ? (
                    <Badge tone="success">settled</Badge>
                  ) : e.settleEligibleAt ? (
                    e.settleEligibleAt > new Date() ? (
                      <span className="text-warning">eligible {e.settleEligibleAt.toISOString().slice(0, 10)}</span>
                    ) : (
                      <span className="text-success">eligible</span>
                    )
                  ) : (
                    <span className="text-white/40">—</span>
                  )}
                </Td>
              </Tr>
            ))}
          </Table>
        )}
        <p className="mt-3 text-xs text-white/40">Showing latest {entries.length} entries (CSV export covers up to 5,000).</p>
      </section>

      <section className="mt-10 rounded-card hairline bg-white/[0.02] p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Payout bank account</h2>
            <p className="mt-1 text-xs text-white/40">Bank details are encrypted at rest and displayed masked only.</p>
          </div>
          <BankChangeForm />
        </div>
        <ul className="mt-4 divide-y divide-white/5">
          {bankAccounts.map((acc) => (
            <li key={acc.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <span>
                <span className="text-white">{acc.title}</span>
                <span className="ml-3 text-white/60">{acc.bankName}</span>
                <span className="ml-3 font-mono text-xs text-white/40">{maskedFromStored(acc.iban) ?? '••••'}</span>
              </span>
              <span className="flex items-center gap-2">
                {acc.isCurrent ? <Badge tone="success">current</Badge> : <Badge tone="warning">pending verification</Badge>}
                <span className="text-xs text-white/40">added {acc.addedAt.toISOString().slice(0, 10)}</span>
              </span>
            </li>
          ))}
          {bankAccounts.length === 0 && <li className="py-4 text-sm text-white/60">No bank rows yet — your application snapshot is used until verified separately.</li>}
        </ul>
      </section>
    </div>
  );
}

/** Map ledger types to status strings that StatusPill tones sensibly. */
function entryBadge(t: string): string {
  switch (t) {
    case LEDGER_TYPE.SALE:
      return 'PAID';
    case LEDGER_TYPE.COMMISSION:
      return 'COMMISSION';
    case LEDGER_TYPE.REFUND:
    case LEDGER_TYPE.RETURN:
    case LEDGER_TYPE.CANCELLATION:
      return 'REFUNDED';
    case LEDGER_TYPE.PAYOUT:
      return 'COMPLETED';
    case LEDGER_TYPE.PAYOUT_REVERSAL:
      return 'FAILED';
    default:
      return t;
  }
}
