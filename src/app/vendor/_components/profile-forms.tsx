'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Field, Input } from '@/components/ui/primitives';
import { toast } from '@/components/ui/overlay';
import { apiFetch, ClientApiError } from './api-client';

export function PasswordChangeForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (next.length < 10) {
      toast('error', 'New password must be at least 10 characters.');
      return;
    }
    setBusy(true);
    try {
      await apiFetch('/api/vendor/profile/password', { method: 'POST', body: { currentPassword: current, newPassword: next } });
      toast('success', 'Password changed. Other sessions stay signed in until they expire.');
      setCurrent('');
      setNext('');
    } catch (e) {
      toast('error', e instanceof ClientApiError ? e.message : 'Could not change password.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Current password" required>
        <Input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
      </Field>
      <Field label="New password" required hint="At least 10 characters">
        <Input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
      </Field>
      <div className="flex justify-end">
        <Button type="submit" size="sm" loading={busy}>
          Change password
        </Button>
      </div>
    </form>
  );
}

export function ProfileEditForm({ initialName, initialPhone }: { initialName: string; initialPhone: string }) {
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [phone, setPhone] = useState(initialPhone);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch('/api/vendor/profile', { method: 'PATCH', body: { name, phone } });
      toast('success', 'Profile updated.');
      router.refresh();
    } catch (e) {
      toast('error', e instanceof ClientApiError ? e.message : 'Could not save profile.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Contact name" required>
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Phone (optional)">
        <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+1 (XXX) XXX-XXXX" />
      </Field>
      <div className="flex justify-end">
        <Button type="submit" size="sm" loading={busy}>
          Save profile
        </Button>
      </div>
    </form>
  );
}
