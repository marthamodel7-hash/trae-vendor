'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Button, Field, Input, Select, Textarea, Badge } from '@/components/ui/primitives';
import { toast } from '@/components/ui/overlay';
import { apiFetch, uploadForm, fieldErrors, ClientApiError } from './api-client';

export const DOC_LABELS: Record<string, string> = {
  CNIC_FRONT: 'Tax ID (front)',
  CNIC_BACK: 'Tax ID (back)',
  BUSINESS_REG: 'Business registration',
  BANK_PROOF: 'Bank statement / proof',
  NTN: 'NTN certificate',
  OTHER: 'Other document',
};

type CategoryOption = { id: string; label: string; group?: string };

type DocMeta = { type: string; storageKey: string; fileName: string; mime: string; sizeBytes: number };

type StagedProduct = {
  key: number;
  title: string;
  description: string;
  categoryId: string;
  priceRupees: string;
  fabric: string;
  sizes: string;
  colors: string;
  stockPerVariant: string;
  images: string[]; // uploaded public URLs
};

export type ApplicationMode = 'anonymous' | 'authenticated' | 'resubmit';

type Section1 = {
  legalName: string;
  email: string;
  phone: string;
  storeName: string;
  description: string;
  cnicNumber: string;
  businessAddress: string;
  bankAccountTitle: string;
  iban: string;
  bankName: string;
};

const EMPTY_S1: Section1 = {
  legalName: '',
  email: '',
  phone: '',
  storeName: '',
  description: '',
  cnicNumber: '',
  businessAddress: '',
  bankAccountTitle: '',
  iban: '',
  bankName: '',
};

let productSeq = 1;

function blankProduct(categoryId: string): StagedProduct {
  return { key: productSeq++, title: '', description: '', categoryId, priceRupees: '', fabric: '', sizes: 'S,M,L,XL', colors: 'Black', stockPerVariant: '10', images: [] };
}

export default function ApplicationForm({
  mode,
  categories,
  requiredDocs,
  initial,
  accountEmail,
  accountName,
}: {
  mode: ApplicationMode;
  categories: CategoryOption[];
  requiredDocs: string[];
  initial?: Partial<Section1>;
  accountEmail?: string;
  accountName?: string;
}) {
  const [s1, setS1] = useState<Section1>({ ...EMPTY_S1, ...initial });
  const [contactName, setContactName] = useState(accountName ?? '');
  const [accountPassword, setAccountPassword] = useState('');
  const [docs, setDocs] = useState<DocMeta[]>([]);
  const [uploadingDoc, setUploadingDoc] = useState<string | null>(null);
  const [products, setProducts] = useState<StagedProduct[]>([blankProduct(categories[0]?.id ?? '')]);
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const [submitting, setSubmitting] = useState(false);
  const [confirmation, setConfirmation] = useState<{ applicationId: string; credentialsSet?: boolean } | null>(null);

  const setField = (k: keyof Section1, v: string) => setS1((prev) => ({ ...prev, [k]: v }));

  const docInputTypes = useMemo(() => {
    const all = Object.keys(DOC_LABELS);
    return [...all.filter((t) => requiredDocs.includes(t)), ...all.filter((t) => !requiredDocs.includes(t))];
  }, [requiredDocs]);

  function setProduct(key: number, patch: Partial<StagedProduct>) {
    setProducts((prev) => prev.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }

  async function onDocPick(type: string, file: File | undefined) {
    if (!file) return;
    setUploadingDoc(type);
    try {
      const meta = await uploadForm<DocMeta>('/api/vendor/documents', file, { type });
      setDocs((prev) => [...prev.filter((d) => !(d.type === type && d.fileName === meta.fileName)), { ...meta, type }]);
      toast('success', `${DOC_LABELS[type]} uploaded — it is stored privately, not on the site.`);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploadingDoc(null);
    }
  }

  async function onProductImagePick(key: number, files: FileList | null) {
    if (!files?.length) return;
    const urls: string[] = [];
    for (const file of Array.from(files).slice(0, 8)) {
      try {
        const r = await uploadForm<{ url: string }>('/api/vendor/product-images', file);
        urls.push(r.url);
      } catch (e) {
        toast('error', e instanceof Error ? e.message : 'Image upload failed');
      }
    }
    if (urls.length) setProducts((prev) => prev.map((x) => (x.key === key ? { ...x, images: [...x.images, ...urls].slice(0, 8) } : x)));
  }

  function buildPayload() {
    return {
      ...s1,
      email: mode === 'authenticated' ? accountEmail : s1.email,
      documents: docs,
      products: products.map((p) => ({
        title: p.title,
        description: p.description,
        categoryId: p.categoryId,
        pricePaisa: Math.round(Number(p.priceRupees || 0) * 100),
        fabric: p.fabric,
        sizes: [...new Set(p.sizes.split(',').map((s) => s.trim()).filter(Boolean))],
        colors: [...new Set(p.colors.split(',').map((s) => s.trim()).filter(Boolean))],
        stockPerVariant: Math.max(0, Math.floor(Number(p.stockPerVariant || 0))),
        imageKeys: p.images,
      })),
    };
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrors({});
    const missing = requiredDocs.filter((t) => !docs.some((d) => d.type === t));
    if (missing.length) {
      toast('error', `Please upload: ${missing.map((t) => DOC_LABELS[t]).join(', ')}`);
      return;
    }
    if (mode === 'anonymous' && accountPassword.length > 0 && accountPassword.length < 10) {
      toast('error', 'Leave the password blank, or use at least 10 characters.');
      return;
    }
    const url = mode === 'resubmit' ? '/api/vendor/application/resubmit' : mode === 'authenticated' ? '/api/vendor/apply' : '/api/vendor/apply-anonymous';
    const body = mode === 'anonymous'
      ? { ...buildPayload(), contactName, ...(accountPassword ? { accountPassword } : {}) }
      : buildPayload();
    setSubmitting(true);
    try {
      const res = await apiFetch<{ applicationId: string; credentialsSet?: boolean }>(url, { method: 'POST', body });
      setConfirmation(res);
      window.scrollTo({ top: 0 });
    } catch (err) {
      if (err instanceof ClientApiError) {
        setErrors(fieldErrors(err.details));
        toast('error', err.message);
      } else {
        toast('error', 'Submission failed — please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (confirmation) {
    return (
      <div className="mx-auto max-w-xl rounded-card hairline bg-black/70 p-8 text-center animate-fade-up">
        <p className="font-display text-xl uppercase tracking-tight text-white text-white">{mode === 'resubmit' ? 'Corrections resubmitted' : 'Application submitted'}</p>
        <p className="mt-3 text-sm text-white/60">
          {mode === 'resubmit'
            ? 'Your updated application is back in the admin review queue.'
            : 'Your application is now in the admin review queue. The workspace unlocks after approval.'}
        </p>
        <p className="mt-6 rounded-none bg-black px-4 py-3 font-mono text-sm text-white">Application ID: {confirmation.applicationId}</p>
        {mode === 'anonymous' ? (
          <div className="mt-6 space-y-3 text-sm text-white/60">
            {confirmation.credentialsSet ? (
              <>
                <p>
                  Sign in any time with <span className="text-white">{s1.email}</span> and the password you chose to check the status here.
                </p>
                <a href="/auth/login?next=/vendor/application">
                  <Button>Check application status</Button>
                </a>
              </>
            ) : (
              <>
                <p>
                  No account needed. Keep your application ID — the team will review your store and reach you at{' '}
                  <span className="text-white">{s1.email}</span> with the decision.
                </p>
                <Link href="/">
                  <Button>Back to the storefront</Button>
                </Link>
              </>
            )}
          </div>
        ) : (
          <div className="mt-6">
            <a href="/vendor/application">
              <Button>View application status</Button>
            </a>
          </div>
        )}
      </div>
    );
  }

  const err = (k: string) => errors[k]?.[0];

  return (
    <form onSubmit={onSubmit} className="space-y-8">
      {/* Section 1 — vendor identity & banking */}
      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">1 · Vendor information</h2>
        <p className="mt-1 text-xs text-white/40">Tax ID and bank account are encrypted at rest and only ever shown masked. Documents are stored privately — never served on the site.</p>
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <Field label="Legal name" required error={err('legalName')}>
            <Input value={s1.legalName} onChange={(e) => setField('legalName', e.target.value)} placeholder="Owner / registered entity" />
          </Field>
          <Field label="Business email" required error={err('email')} hint={mode === 'anonymous' ? 'Where the team will reach you' : undefined}>
            <Input type="email" value={mode === 'anonymous' ? s1.email : accountEmail ?? s1.email} onChange={(e) => setField('email', e.target.value)} disabled={mode !== 'anonymous' && !!accountEmail} />
          </Field>
          <Field label="Phone" required error={err('phone')} hint="e.g. +1 213 555 0147">
            <Input value={s1.phone} onChange={(e) => setField('phone', e.target.value)} placeholder="+1 (XXX) XXX-XXXX" />
          </Field>
          <Field label="Store name" required error={err('storeName')} hint="Shown to customers on your store page">
            <Input value={s1.storeName} onChange={(e) => setField('storeName', e.target.value)} />
          </Field>
          <Field label="Tax ID (SSN / EIN)" required error={err('cnicNumber')} hint="SSN 123-45-6789 or EIN 12-3456789">
            <Input value={s1.cnicNumber} onChange={(e) => setField('cnicNumber', e.target.value)} placeholder="12-3456789" />
          </Field>
          <Field label="Business address" required error={err('businessAddress')}>
            <Input value={s1.businessAddress} onChange={(e) => setField('businessAddress', e.target.value)} placeholder="Street, city" />
          </Field>
          <div className="sm:col-span-2">
            <Field label="About your brand" required error={err('description')} hint="20+ characters — this appears on your store page after approval">
              <Textarea rows={4} value={s1.description} onChange={(e) => setField('description', e.target.value)} />
            </Field>
          </div>
          <Field label="Bank account title" required error={err('bankAccountTitle')}>
            <Input value={s1.bankAccountTitle} onChange={(e) => setField('bankAccountTitle', e.target.value)} />
          </Field>
          <Field label="Bank name" required error={err('bankName')}>
            <Input value={s1.bankName} onChange={(e) => setField('bankName', e.target.value)} placeholder="Chase, Bank of America, Wells Fargo…" />
          </Field>
          <Field label="Bank account (ACH)" required error={err('iban')} hint="9-digit routing + account number">
            <Input value={s1.iban} onChange={(e) => setField('iban', e.target.value)} placeholder="Routing + account no." />
          </Field>
        </div>

        {mode === 'anonymous' && (
          <div className="mt-6 grid gap-4 border-t border-hairline pt-6 sm:grid-cols-2">
            <Field label="Your name (applicant)" required>
              <Input value={contactName} onChange={(e) => setContactName(e.target.value)} />
            </Field>
            <Field label="Password (optional)" hint="Only if you want to check your status online — leave blank to apply without an account">
              <Input type="password" value={accountPassword} onChange={(e) => setAccountPassword(e.target.value)} autoComplete="new-password" />
            </Field>
            <p className="sm:col-span-2 text-xs text-white/40">
              Applying needs <span className="text-white">no account and no sign-in</span>. If you leave the password blank we simply keep your application on file and the team contacts you at the email above. Set one only if you want to track the status yourself.
            </p>
          </div>
        )}
      </section>

      {/* Documents */}
      <section className="rounded-card hairline bg-white/[0.02] p-6">
        <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Required & optional documents</h2>
        <p className="mt-1 text-xs text-white/40">
          Required by platform policy: {requiredDocs.map((t) => DOC_LABELS[t] ?? t).join(', ') || 'none'}. Files are stored outside the public web root.
        </p>
        <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {docInputTypes.map((type) => {
            const uploaded = docs.filter((d) => d.type === type);
            const isRequired = requiredDocs.includes(type);
            return (
              <div key={type} className="rounded-none bg-black hairline p-4">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm text-white">
                    {DOC_LABELS[type]} {isRequired && <span className="text-danger">*</span>}
                  </p>
                  {isRequired && <Badge tone="warning">Required</Badge>}
                </div>
                <label className="mt-3 block cursor-pointer text-xs text-white underline underline-offset-2">
                  {uploadingDoc === type ? 'Uploading…' : '+ Upload file'}
                  <input type="file" accept=".jpg,.jpeg,.png,.webp,.pdf" className="hidden" disabled={uploadingDoc === type} onChange={(e) => onDocPick(type, e.target.files?.[0])} />
                </label>
                {uploaded.map((d) => (
                  <p key={d.storageKey} className="mt-2 truncate text-xs text-success">
                    ✓ {d.fileName} ({Math.round(d.sizeBytes / 1024)} KB)
                  </p>
                ))}
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 2 — initial products */}
      <section className="space-y-4">
        <div>
          <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">2 · Initial products</h2>
          <p className="mt-1 text-xs text-white/40">Submit at least one. These enter the catalog as pending items and go live only after admin approval of your application.</p>
        </div>
        {products.map((p, idx) => (
          <div key={p.key} className="rounded-card hairline bg-white/[0.02] p-6">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium text-white">Product {idx + 1}</p>
              {products.length > 1 && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setProducts((prev) => prev.filter((x) => x.key !== p.key))}>
                  Remove
                </Button>
              )}
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field label="Title" required error={err(`products.${idx}.title`)}>
                <Input value={p.title} onChange={(e) => setProduct(p.key, { title: e.target.value })} />
              </Field>
              <Field label="Category" required>
                <Select value={p.categoryId} onChange={(e) => setProduct(p.key, { categoryId: e.target.value })}>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.group ? `${c.group} › ${c.label}` : c.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Price ($.)" required error={err(`products.${idx}.pricePaisa`)} hint="e.g. 3500">
                <Input inputMode="numeric" value={p.priceRupees} onChange={(e) => setProduct(p.key, { priceRupees: e.target.value })} />
              </Field>
              <Field label="Fabric" required error={err(`products.${idx}.fabric`)} hint="e.g. 240 GSM cotton">
                <Input value={p.fabric} onChange={(e) => setProduct(p.key, { fabric: e.target.value })} />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Description" required error={err(`products.${idx}.description`)} hint="20+ characters">
                  <Textarea rows={3} value={p.description} onChange={(e) => setProduct(p.key, { description: e.target.value })} />
                </Field>
              </div>
              <Field label="Sizes (comma-separated)" required>
                <Input value={p.sizes} onChange={(e) => setProduct(p.key, { sizes: e.target.value })} placeholder="S,M,L,XL" />
              </Field>
              <Field label="Colors (comma-separated)" required>
                <Input value={p.colors} onChange={(e) => setProduct(p.key, { colors: e.target.value })} placeholder="Black,White" />
              </Field>
              <Field label="Stock per variant" required hint="Same starting stock for every size × color">
                <Input inputMode="numeric" value={p.stockPerVariant} onChange={(e) => setProduct(p.key, { stockPerVariant: e.target.value })} />
              </Field>
              <Field label="Images" hint="jpg/png/webp, up to 4 MB each">
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  className="block w-full text-xs text-white/60 file:mr-3 file:rounded-none file:hairline file:bg-black file:px-3 file:py-1.5 file:text-xs file:text-white"
                  onChange={(e) => onProductImagePick(p.key, e.target.files)}
                />
              </Field>
              {p.images.length > 0 && (
                <div className="sm:col-span-2 flex flex-wrap gap-2">
                  {p.images.map((url) => (
                    <span key={url} className="inline-flex items-center gap-2 rounded-none bg-success/10 px-3 py-1 text-xs text-success">
                      ✓ uploaded
                      <button type="button" className="text-white/40 hover:text-danger" onClick={() => setProduct(p.key, { images: p.images.filter((i) => i !== url) })} aria-label="Remove image">
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        ))}
        <Button type="button" variant="secondary" size="sm" onClick={() => setProducts((prev) => [...prev, blankProduct(categories[0]?.id ?? '')])}>
          + Add another product
        </Button>
      </section>

      <div className="flex justify-end gap-3 border-t border-hairline pt-6">
        <Button type="submit" loading={submitting} size="lg">
          {mode === 'resubmit' ? 'Resubmit application' : 'Submit application'}
        </Button>
      </div>
    </form>
  );
}
