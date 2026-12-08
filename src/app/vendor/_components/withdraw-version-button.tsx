'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/overlay';
import { toast } from '@/components/ui/overlay';
import { apiFetch } from './api-client';

export default function WithdrawVersionButton({ productId }: { productId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  async function withdraw() {
    setLoading(true);
    try {
      await apiFetch(`/api/vendor/products/${productId}/version`, { method: 'DELETE' });
      toast('success', 'Pending change withdrawn.');
      setOpen(false);
      router.refresh();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not withdraw the change.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
        Withdraw pending change
      </Button>
      <ConfirmDialog
        open={open}
        title="Withdraw this change request?"
        body="The proposed edit will be discarded (marked superseded) and the live listing stays as it is. This cannot be undone — you would need to re-submit the edits."
        confirmLabel="Withdraw change"
        danger
        loading={loading}
        onConfirm={withdraw}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}
