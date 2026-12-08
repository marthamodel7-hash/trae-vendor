import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/layout/portal-shell';
import { EmptyState } from '@/components/ui/primitives';
import { Table, Tr, Td } from '@/components/ui/table';
import { vendorWorkspaceGuard, listSupportTickets } from '@/lib/services/vendor';
import SupportTicketForm from '../_components/support-ticket-form';

export const metadata: Metadata = { title: 'Support' };

export default async function VendorSupportPage() {
  const { user } = await vendorWorkspaceGuard();
  const tickets = await listSupportTickets(user.id);

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Support"
        body="Questions about orders, payouts, moderation decisions or your store page."
        actions={
          <Link href="/vendor/profile" className="text-xs text-white hover:underline">
            Notifications →
          </Link>
        }
      />

      <div className="mb-8 rounded-card border border-white/30 bg-white/[0.07] px-5 py-4 text-sm text-white">
        How this works: there is no ticket board. Each message notifies the admin team in-app and is logged; when an admin responds you receive a notification here —
        replies appear under <Link href="/vendor/profile" className="underline">Profile → Notifications</Link>.
      </div>

      <SupportTicketForm />

      <section className="mt-10">
        <h2 className="mb-4 font-display text-lg uppercase tracking-tight text-white text-white">Messages sent</h2>
        {tickets.length === 0 ? (
          <EmptyState title="No messages yet" body="Anything you send appears in this list with its timestamp." />
        ) : (
          <Table head={['When', 'Subject', 'Message']}>
            {tickets.map((t) => {
              const meta = (t.meta ? (JSON.parse(t.meta) as { subject?: string; message?: string }) : {}) as { subject?: string; message?: string };
              return (
                <Tr key={t.id}>
                  <Td className="whitespace-nowrap text-xs">{t.createdAt.toISOString().slice(0, 16).replace('T', ' ')}</Td>
                  <Td className="text-white">{meta.subject ?? '—'}</Td>
                  <Td className="max-w-md truncate text-xs text-white/60">{meta.message ?? ''}</Td>
                </Tr>
              );
            })}
          </Table>
        )}
      </section>
    </div>
  );
}
