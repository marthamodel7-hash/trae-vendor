'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Field, Input, Textarea, Badge } from '@/components/ui/primitives';
import { toast } from '@/components/ui/overlay';
import { apiFetch, uploadForm, ClientApiError } from './api-client';

export default function StoreSettingsForm({
  initial,
  publishedProducts,
  featuredIds,
  storeUrl,
}: {
  initial: { storeName: string; description: string; logoUrl: string; bannerUrl: string; brandColor: string };
  publishedProducts: { id: string; title: string; image?: string | null }[];
  featuredIds: string[];
  storeUrl: string;
}) {
  const router = useRouter();
  const [storeName, setStoreName] = useState(initial.storeName);
  const [description, setDescription] = useState(initial.description);
  const [logo, setLogo] = useState(initial.logoUrl);
  const [banner, setBanner] = useState(initial.bannerUrl);
  const [brandColor, setBrandColor] = useState(initial.brandColor);
  const [featured, setFeatured] = useState<string[]>(featuredIds);
  const [busy, setBusy] = useState(false);
  const [uploadingKind, setUploadingKind] = useState<string | null>(null);

  const hexValid = brandColor === '' || /^#[0-9a-fA-F]{6}$/.test(brandColor);

  async function pick(kind: 'logo' | 'banner', setter: (v: string) => void, file: File | undefined) {
    if (!file) return;
    setUploadingKind(kind);
    try {
      const r = await uploadForm<{ url: string }>('/api/vendor/products/images', file);
      setter(r.url);
      toast('success', `${kind === 'logo' ? 'Logo' : 'Banner'} uploaded — saving applies it to your store page.`);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploadingKind(null);
    }
  }

  function toggleFeatured(id: string) {
    setFeatured((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 4 ? (toast('info', 'Maximum 4 featured products.'), prev) : [...prev, id]));
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!hexValid) {
      toast('error', 'Brand color must be a 6-digit hex like #D9B45B.');
      return;
    }
    setBusy(true);
    try {
      await apiFetch('/api/vendor/store', {
        method: 'PATCH',
        body: { storeName, description, logoKey: logo, bannerKey: banner, brandColor, featuredProductIds: featured },
      });
      toast('success', 'Store page settings saved — they are live immediately (cosmetic fields skip review).');
      router.refresh();
    } catch (e) {
      toast('error', e instanceof ClientApiError ? e.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-6">
      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <div className="flex items-baseline justify-between">
          <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Public store page</h2>
          <a href={storeUrl} target="_blank" rel="noreferrer" className="text-xs text-white hover:underline">
            {storeUrl} ↗
          </a>
        </div>
        <p className="mt-1 text-xs text-white/40">These fields are cosmetic and save instantly. Anything that changes product data goes through the review workflow instead.</p>
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <Field label="Store name" required>
            <Input value={storeName} onChange={(e) => setStoreName(e.target.value)} />
          </Field>
          <Field label="Brand color (hex)" error={hexValid ? undefined : 'Use #RRGGBB'} hint="Applied server-side to your store page accent">
            <div className="flex gap-2">
              <Input value={brandColor} onChange={(e) => setBrandColor(e.target.value)} placeholder="#D9B45B" />
              <span className="mt-0.5 size-10 shrink-0 rounded-none hairline" style={{ background: hexValid && brandColor ? brandColor : 'transparent' }} aria-hidden />
            </div>
          </Field>
          <div className="sm:col-span-2">
            <Field label="Store description">
              <Textarea rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
          </div>
        </div>
      </section>

      <section className="grid gap-6 sm:grid-cols-2">
        {(
          [
            { kind: 'logo' as const, label: 'Logo (square, jpg/png/webp)', value: logo, setter: setLogo },
            { kind: 'banner' as const, label: 'Banner (wide)', value: banner, setter: setBanner },
          ]
        ).map(({ kind, label, value, setter }) => (
          <div key={kind} className="rounded-card hairline bg-white/[0.02] p-6">
            <p className="text-sm text-white">{label}</p>
            <div className="mt-3 aspect-video overflow-hidden rounded-none bg-black hairline">
              {value ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={value} alt={`${kind} preview`} className="size-full object-cover" />
              ) : (
                <div className="flex size-full items-center justify-center text-xs text-white/40">No {kind} yet</div>
              )}
            </div>
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="mt-3 block w-full text-xs text-white/60 file:mr-3 file:rounded-none file:hairline file:bg-black file:px-3 file:py-1.5 file:text-xs file:text-white"
              disabled={uploadingKind === kind}
              onChange={(e) => pick(kind, setter, e.target.files?.[0])}
            />
            {value && (
              <button type="button" className="mt-2 text-xs text-danger hover:underline" onClick={() => setter('')}>
                Remove {kind}
              </button>
            )}
          </div>
        ))}
      </section>

      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">
          Featured products <Badge tone="signal">{featured.length}/4</Badge>
        </h2>
        <p className="mt-1 text-xs text-white/40">Pinned to the top of your store page. Only your own published products can be featured.</p>
        {publishedProducts.length === 0 ? (
          <p className="mt-4 rounded-none bg-black px-4 py-6 text-center text-sm text-white/60">No published products yet — featured picks unlock after your first approval.</p>
        ) : (
          <ul className="mt-4 grid gap-2 sm:grid-cols-2">
            {publishedProducts.map((p) => {
              const on = featured.includes(p.id);
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => toggleFeatured(p.id)}
                    className={`flex w-full items-center gap-3 rounded-none px-3 py-2 text-left text-sm hairline transition-colors ${on ? 'bg-white/10 text-white' : 'bg-black text-white/60 hover:text-white'}`}
                  >
                    <span className={`flex size-4 items-center justify-center rounded-none border text-[10px] ${on ? 'border-white bg-white text-white' : 'border-faint'}`}>{on ? '✓' : ''}</span>
                    <span className="truncate">{p.title}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className="flex justify-end border-t border-hairline pt-6">
        <Button type="submit" size="lg" loading={busy}>
          Save store settings
        </Button>
      </div>
    </form>
  );
}
