'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button, Field, Input, Select } from '@/components/ui/primitives';
import { Modal, ConfirmDialog, toast } from '@/components/ui/overlay';
import { apiFetch } from './api-client';

export default function OrderActions({
  vendorOrderId,
  status,
  hasShipment,
}: {
  vendorOrderId: string;
  status: string;
  hasShipment: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [bookOpen, setBookOpen] = useState(false);
  const [confirmNext, setConfirmNext] = useState<string | null>(null);
  const [serviceCode, setServiceCode] = useState('standard');
  const [weight, setWeight] = useState('500');

  const terminal = ['CANCELLED', 'RETURNED', 'DELIVERED', 'EXCEPTION'].includes(status);
  const canBook = status === 'READY_FOR_DISPATCH' && !hasShipment;

  async function setStatus(next: string) {
    setBusy(next);
    try {
      await apiFetch(`/api/vendor/orders/${vendorOrderId}/status`, { method: 'POST', body: { next } });
      toast('success', `Order marked ${next.replace(/_/g, ' ').toLowerCase()}.`);
      setConfirmNext(null);
      router.refresh();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Status update failed.');
    } finally {
      setBusy(null);
    }
  }

  async function book() {
    setBusy('book');
    try {
      const res = await apiFetch<{ awbNo: string | null }>('/api/vendor/orders/' + vendorOrderId + '/shipment', {
        method: 'POST',
        body: { providerCode: 'SANDBOX', serviceCode, weightGrams: Math.max(1, Math.floor(Number(weight || 500))) },
      });
      toast('success', `Sandbox label created (${res.awbNo ?? 'no AWB'}). No real courier is connected.`);
      setBookOpen(false);
      router.refresh();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Booking failed.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-wrap gap-3">
      {status === 'PENDING' && (
        <Button size="sm" loading={busy === 'PACKED'} disabled={terminal} onClick={() => setConfirmNext('PACKED')}>
          Mark packed
        </Button>
      )}
      {status === 'PACKED' && (
        <Button size="sm" loading={busy === 'READY_FOR_DISPATCH'} onClick={() => setConfirmNext('READY_FOR_DISPATCH')}>
          Ready for dispatch
        </Button>
      )}
      {canBook && (
        <Button size="sm" variant="glass" onClick={() => setBookOpen(true)}>
          Book shipment (SANDBOX)
        </Button>
      )}
      {hasShipment && (
        <span className="inline-flex items-center text-xs text-white/40">
          Shipment booked — dispatch/delivery statuses come from the courier tracking flow, not from this portal.
        </span>
      )}
      {terminal && <span className="inline-flex items-center text-xs text-white/40">No further fulfillment actions for this sub-order.</span>}

      <ConfirmDialog
        open={confirmNext !== null}
        title={`Mark this sub-order as ${confirmNext?.replace(/_/g, ' ').toLowerCase()}?`}
        body="This records the fulfillment step for the platform. You can undo only up to dispatch — after a shipment label is booked, the courier flow takes over."
        confirmLabel="Yes, update status"
        loading={busy !== null && busy !== 'book'}
        onConfirm={() => confirmNext && setStatus(confirmNext)}
        onCancel={() => setConfirmNext(null)}
      />

      <Modal open={bookOpen} onClose={() => setBookOpen(false)} title="Book SANDBOX shipment">
        <p className="mb-4 text-xs text-warning">
          Only the SANDBOX courier adapter is configured — the AWB and tracking events created here are labeled and are not real shipments.
        </p>
        <div className="space-y-4">
          <Field label="Service">
            <Select value={serviceCode} onChange={(e) => setServiceCode(e.target.value)}>
              <option value="standard">Standard (2–4 days)</option>
              <option value="express">Express (1–2 days)</option>
            </Select>
          </Field>
          <Field label="Parcel weight (grams)">
            <Input inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value)} />
          </Field>
        </div>
        <div className="mt-6 flex justify-end gap-3">
          <Button variant="ghost" size="sm" onClick={() => setBookOpen(false)}>
            Cancel
          </Button>
          <Button size="sm" loading={busy === 'book'} onClick={book}>
            Create sandbox label
          </Button>
        </div>
      </Modal>
    </div>
  );
}

export function PrintSlipButton() {
  return (
    <button
      onClick={() => window.print()}
      className="inline-flex h-10 items-center gap-2 rounded-none hairline bg-transparent px-5 text-sm text-white transition-colors hover:bg-glass"
    >
      🖨 Print packing slip
    </button>
  );
}

export function BackToOrders() {
  return (
    <Link href="/vendor/orders" className="text-xs text-white hover:underline">
      ← All orders
    </Link>
  );
}
