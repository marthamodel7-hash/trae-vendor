'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Field, Input, Select, Textarea, Badge } from '@/components/ui/primitives';
import { toast } from '@/components/ui/overlay';
import { apiFetch, uploadForm, fieldErrors, ClientApiError } from './api-client';

type CategoryOption = { id: string; label: string; group?: string };

export type VariantSeed = { id?: string; size: string; color: string; stock: number; priceDeltaPaisa: number };

export type ProductInitial = {
  title: string;
  description: string;
  categoryId: string;
  brandLabel: string;
  priceRupees: string;
  compareAtRupees: string;
  fabric: string;
  sizes: string;
  colors: string;
  variants: VariantSeed[];
  images: string[];
};

const key = (size: string, color: string) => `${size.toLowerCase()}|${color.toLowerCase()}`;

export default function ProductForm({
  mode,
  categories,
  productId,
  published = false,
  initial,
}: {
  mode: 'new' | 'edit';
  categories: CategoryOption[];
  productId?: string;
  published?: boolean;
  initial?: Partial<ProductInitial>;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(initial?.title ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [categoryId, setCategoryId] = useState(initial?.categoryId ?? categories[0]?.id ?? '');
  const [brandLabel, setBrandLabel] = useState(initial?.brandLabel ?? '');
  const [priceRupees, setPriceRupees] = useState(initial?.priceRupees ?? '');
  const [compareAtRupees, setCompareAtRupees] = useState(initial?.compareAtRupees ?? '');
  const [fabric, setFabric] = useState(initial?.fabric ?? '');
  const [sizesText, setSizesText] = useState(initial?.sizes ?? 'S,M,L,XL');
  const [colorsText, setColorsText] = useState(initial?.colors ?? 'Black');
  const [images, setImages] = useState<string[]>(initial?.images ?? []);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string[]>>({});

  // Per-variant overrides keyed by size|color (stock absolute + price delta), seeded from DB rows.
  const [variantMap, setVariantMap] = useState<Record<string, { stock: number; priceDeltaPaisa: number }>>(() => {
    const m: Record<string, { stock: number; priceDeltaPaisa: number }> = {};
    for (const v of initial?.variants ?? []) m[key(v.size, v.color)] = { stock: v.stock, priceDeltaPaisa: v.priceDeltaPaisa };
    return m;
  });

  const sizes = useMemo(() => [...new Set(sizesText.split(',').map((s) => s.trim()).filter(Boolean))], [sizesText]);
  const colors = useMemo(() => [...new Set(colorsText.split(',').map((s) => s.trim()).filter(Boolean))], [colorsText]);
  const currentStock = useMemo(() => {
    const m: Record<string, number> = {};
    for (const v of initial?.variants ?? []) m[key(v.size, v.color)] = v.stock;
    return m;
  }, [initial?.variants]);

  function setVariant(k: string, patch: Partial<{ stock: number; priceDeltaPaisa: number }>) {
    setVariantMap((prev) => {
      const cur = prev[k];
      const base = { stock: cur?.stock ?? 0, priceDeltaPaisa: cur?.priceDeltaPaisa ?? 0 };
      return { ...prev, [k]: { ...base, ...patch } };
    });
  }

  async function onPickImages(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    const urls: string[] = [];
    for (const file of Array.from(files).slice(0, 10)) {
      try {
        const r = await uploadForm<{ url: string }>('/api/vendor/products/images', file);
        urls.push(r.url);
      } catch (e) {
        toast('error', e instanceof Error ? e.message : 'Image upload failed');
      }
    }
    setImages((prev) => [...prev, ...urls].slice(0, 10));
    setUploading(false);
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrors({});
    if (!sizes.length || !colors.length) {
      toast('error', 'Provide at least one size and one color.');
      return;
    }
    const variants = sizes.flatMap((size) =>
      colors.map((color) => {
        const k = key(size, color);
        const ov = variantMap[k];
        return { size, color, stock: ov?.stock ?? 0, priceDeltaPaisa: ov?.priceDeltaPaisa ?? 0 };
      }),
    );
    const body = {
      title,
      description,
      categoryId,
      brandLabel: brandLabel || undefined,
      pricePaisa: Math.round(Number(priceRupees || 0) * 100),
      compareAtPaisa: compareAtRupees ? Math.round(Number(compareAtRupees) * 100) : null,
      fabric,
      sizes,
      colors,
      variants,
      imageUrls: images,
    };
    setSubmitting(true);
    try {
      if (mode === 'new') {
        await apiFetch('/api/vendor/products', { method: 'POST', body });
        toast('success', 'Product submitted — pending admin approval.');
        router.push('/vendor/products');
      } else {
        const res = await apiFetch<{ kind: 'VERSION' | 'DIRECT' }>(`/api/vendor/products/${productId}`, { method: 'POST', body });
        toast('success', res.kind === 'VERSION' ? 'Changes queued for review — the live listing is unchanged.' : 'Draft changes saved.');
        router.refresh();
        if (res.kind === 'VERSION') router.push('/vendor/products');
      }
    } catch (err) {
      if (err instanceof ClientApiError) {
        setErrors(fieldErrors(err.details));
        toast('error', err.message);
      } else toast('error', 'Could not save — try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const err = (k: string) => errors[k]?.[0];

  return (
    <form onSubmit={onSubmit} className="space-y-6">
      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Product details</h2>
        {published && (
          <p className="mt-2 rounded-none bg-warning/10 px-4 py-2.5 text-xs text-warning">
            This product is live. Any change you submit here goes through admin review — the published listing stays untouched until approved.
          </p>
        )}
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <Field label="Title" required error={err('title')}>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Category" required>
            <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.group ? `${c.group} › ${c.label}` : c.label}
                </option>
              ))}
            </Select>
          </Field>
          <div className="sm:col-span-2">
            <Field label="Description" required error={err('description')} hint="20+ characters">
              <Textarea rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
          </div>
          <Field label="Fabric" required error={err('fabric')}>
            <Input value={fabric} onChange={(e) => setFabric(e.target.value)} placeholder="e.g. 240 GSM ring-spun cotton" />
          </Field>
          <Field label="Brand label (optional)" error={err('brandLabel')}>
            <Input value={brandLabel} onChange={(e) => setBrandLabel(e.target.value)} placeholder="Shown on the storefront" />
          </Field>
          <Field label="Base price ($.)" required error={err('pricePaisa')} hint="e.g. 3,500 — paisa rounding handled automatically">
            <Input inputMode="numeric" value={priceRupees} onChange={(e) => setPriceRupees(e.target.value)} />
          </Field>
          <Field label="Compare-at price ($., optional)" error={err('compareAtPaisa')} hint="Only for a genuine discount">
            <Input inputMode="numeric" value={compareAtRupees} onChange={(e) => setCompareAtRupees(e.target.value)} />
          </Field>
        </div>
      </section>

      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Images</h2>
        <p className="mt-1 text-xs text-white/40">jpg / png / webp · up to 4 MB · first image is the cover. 4:5 vertical shots work best.</p>
        <div className="mt-4">
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            disabled={uploading}
            className="block w-full text-sm text-white/60 file:mr-4 file:cursor-pointer file:rounded-none file:border-0 file:bg-white/15 file:px-4 file:py-2 file:text-sm file:text-white"
            onChange={(e) => onPickImages(e.target.files)}
          />
        </div>
        {images.length > 0 && (
          <div className="mt-5 grid grid-cols-3 gap-3 sm:grid-cols-5">
            {images.map((url, i) => (
              <div key={url} className="group relative aspect-[4/5] overflow-hidden rounded-none hairline bg-black">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={url} alt={`Product image ${i + 1}`} className="size-full object-cover" />
                {i === 0 && <span className="absolute left-1.5 top-1.5"><Badge tone="signal">cover</Badge></span>}
                <button
                  type="button"
                  onClick={() => setImages((prev) => prev.filter((u) => u !== url))}
                  className="absolute right-1.5 top-1.5 hidden size-6 items-center justify-center rounded-none bg-black text-xs text-danger group-hover:flex"
                  aria-label="Remove image"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Variants</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="Sizes" required hint="comma-separated">
            <Input value={sizesText} onChange={(e) => setSizesText(e.target.value)} placeholder="S,M,L,XL" />
          </Field>
          <Field label="Colors" required hint="comma-separated">
            <Input value={colorsText} onChange={(e) => setColorsText(e.target.value)} placeholder="Black,Off-white" />
          </Field>
        </div>
        <p className="mt-4 text-xs text-white/40">
          {sizes.length * colors.length} combinations · stock{published ? ' changes are queued for review (increases only via this form)' : ' per variant'}
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-hairline text-xs font-bold uppercase tracking-widestr text-white/40">
                <th className="py-2 pr-4 font-medium">Size</th>
                <th className="py-2 pr-4 font-medium">Color</th>
                <th className="py-2 pr-4 font-medium">Stock</th>
                {published && <th className="py-2 pr-4 font-medium">Current</th>}
                <th className="py-2 font-medium">Price Δ ($.)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {sizes.flatMap((size) =>
                colors.map((color) => {
                  const k = key(size, color);
                  const ov = variantMap[k];
                  const cur = currentStock[k];
                  return (
                    <tr key={k} className="hover:bg-white/[0.02]">
                      <td className="py-2 pr-4 text-white">{size}</td>
                      <td className="py-2 pr-4 text-white/60">{color}</td>
                      <td className="py-2 pr-3">
                        <Input
                          inputMode="numeric"
                          className="h-8 w-24 py-1"
                          value={ov?.stock ?? 0}
                          onChange={(e) => setVariant(k, { stock: Math.max(0, Math.floor(Number(e.target.value || 0))) })}
                        />
                      </td>
                      {published && <td className="py-2 pr-4 tabular-nums text-white/40">{cur ?? 'new'}</td>}
                      <td className="py-2">
                        <Input
                          inputMode="numeric"
                          className="h-8 w-24 py-1"
                          value={((ov?.priceDeltaPaisa ?? 0) / 100).toString()}
                          onChange={(e) => setVariant(k, { priceDeltaPaisa: Math.round(Number(e.target.value || 0) * 100) })}
                        />
                      </td>
                    </tr>
                  );
                }),
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="flex justify-end gap-3 border-t border-hairline pt-6">
        <Button type="submit" size="lg" loading={submitting || uploading}>
          {mode === 'new' ? 'Submit product for review' : published ? 'Submit changes for review' : 'Save draft changes'}
        </Button>
      </div>
    </form>
  );
}
