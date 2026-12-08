'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Field, Input, Textarea } from '@/components/ui/primitives';
import { toast } from '@/components/ui/overlay';
import { apiFetch, ClientApiError } from './api-client';

export default function SupportTicketForm() {
  const router = useRouter();
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch('/api/vendor/support', { method: 'POST', body: { subject, message } });
      toast('success', 'Message sent to the marketplace team.');
      setSubject('');
      setMessage('');
      router.refresh();
    } catch (e) {
      toast('error', e instanceof ClientApiError ? e.message : 'Could not send the message.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4 rounded-card hairline bg-white/[0.02] p-6">
      <div>
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Contact the marketplace team</h2>
        <p className="mt-1 text-xs text-warning">⚠ There is no separate ticket system — your message is delivered to admins in-app and logged. Replies appear in your notifications.</p>
      </div>
      <Field label="Subject" required error={subject.trim().length > 0 && subject.trim().length < 5 ? 'At least 5 characters' : undefined}>
        <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="e.g. Wrong bank details on my application" />
      </Field>
      <Field label="Message" required error={message.trim().length > 0 && message.trim().length < 20 ? 'Please give us at least 20 characters of detail' : undefined}>
        <Textarea rows={5} value={message} onChange={(e) => setMessage(e.target.value)} />
      </Field>
      <div className="flex justify-end">
        <Button type="submit" loading={busy} disabled={subject.trim().length < 5 || message.trim().length < 20}>
          Send message
        </Button>
      </div>
    </form>
  );
}
