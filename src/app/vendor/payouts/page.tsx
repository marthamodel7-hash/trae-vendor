import type { Metadata } from 'next';
import { prisma } from '@/lib/db';
import { formatUSD } from '@/lib/money';
import { PageHeader, StatCard } from '@/components/layout/portal-shell';
import { EmptyState, StatusPill } from '@/components/ui/primitives';
import { Table, Tr, Td } from '@/components/ui/table';
import { vendorWorkspaceGuard } from '@/lib/services/vendor';
import { vendorBalanceSummary } from '@/lib/finance-engine';
import PayoutForm from '../_components/payout-form';

export const metadata: Metadata = { title: 'Payouts' };

export default async function VendorPayoutsPage() {
  const { profile } = await vendorWorkspaceGuard();
  const [summary, payouts] = await Promise.all([
    vendorBalanceSummary(prisma, profile.id),
    prisma.payoutRequest.findMany({ where: { vendorId: profile.id }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ]);

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Payouts" body="Requests draw only from the eligible ledger balance; the platform never holds a mutable 'balance' number." />

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Eligible now" value={formatUSD(summary.eligiblePaisa)} tone="up" />
        <StatCard label="Awaiting admin" value={formatUSD(summary.pendingPayoutRequestedPaisa)} sub="REQUESTED + APPROVED payouts" />
        <StatCard label="Lifetime paid out" value={formatUSD(summary.paidOutPaisa)} />
      </div>

      <PayoutForm eligiblePaisa={summary.eligiblePaisa} />

      <section className="mt-10">
        <h2 className="mb-4 font-display text-lg uppercase tracking-tight text-white text-white">Payout history</h2>
        {payouts.length === 0 ? (
          <EmptyState title="No payouts yet" body="Your first payout request will appear here with its full status trail." />
        ) : (
          <Table head={['Requested', 'Amount', 'Status', 'Note', 'Bank reference', 'Decided']}>
            {payouts.map((p) => (
              <Tr key={p.id}>
                <Td className="text-xs">{p.createdAt.toISOString().slice(0, 16).replace('T', ' ')}</Td>
                <Td className="tabular-nums text-white">{formatUSD(p.amountPaisa)}</Td>
                <Td>
                  <StatusPill status={p.status} />
                </Td>
                <Td className="max-w-52 truncate text-xs">{p.note ?? '—'}</Td>
                <Td className="font-mono text-xs">{p.bankReference ?? '—'}</Td>
                <Td className="text-xs">{p.completedAt ? p.completedAt.toISOString().slice(0, 10) : p.decidedAt ? p.decidedAt.toISOString().slice(0, 10) : '—'}</Td>
              </Tr>
            ))}
          </Table>
        )}
      </section>
    </div>
  );
}
