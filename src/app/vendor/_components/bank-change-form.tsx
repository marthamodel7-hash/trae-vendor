'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Field, Input } from '@/components/ui/primitives';
import { Modal, toast } from '@/components/ui/overlay';
import { apiFetch, fieldErrors, ClientApiError } from './api-client';

export default function BankChangeForm() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [bankName, setBankName] = useState('');
  const [iban, setIban] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string[]>>({});

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      await apiFetch('/api/vendor/bank-account', { method: 'POST', body: { accountTitle: title, bankName, iban } });
      toast('success', 'New bank details submitted — they activate after admin verification.');
      setOpen(false);
      router.refresh();
    } catch (e) {
      if (e instanceof ClientApiError) {
        setErrors(fieldErrors(e.details));
        toast('error', e.message);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        Request bank account change
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Change payout bank account">
        <p className="mb-4 text-xs text-white/40">
          Your current account stays active for payouts until an admin verifies the new one. The account number is encrypted at rest and only shown masked hereafter.
        </p>
        <form onSubmit={submit} className="space-y-4">
          <Field label="Account title" required error={errors.accountTitle?.[0]}>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Bank name" required error={errors.bankName?.[0]}>
            <Input value={bankName} onChange={(e) => setBankName(e.target.value)} />
          </Field>
          <Field label="Bank account (ACH)" required error={errors.iban?.[0]} hint="9-digit routing + account number">
            <Input value={iban} onChange={(e) => setIban(e.target.value.toUpperCase())} />
          </Field>
          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" loading={busy}>
              Submit for verification
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
