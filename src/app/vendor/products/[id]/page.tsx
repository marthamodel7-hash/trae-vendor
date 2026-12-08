import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { prisma } from '@/lib/db';
import { formatUSD } from '@/lib/money';
import { PRODUCT_STATUS, VERSION_STATUS } from '@/lib/enums';
import { PageHeader } from '@/components/layout/portal-shell';
import { Badge } from '@/components/ui/primitives';
import { vendorWorkspaceGuard } from '@/lib/services/vendor';
import ProductForm from '../../_components/product-form';
import WithdrawVersionButton from '../../_components/withdraw-version-button';

export const metadata: Metadata = { title: 'Edit product' };

type ProposedSnapshot = {
  title?: string;
  description?: string;
  fabric?: string;
  brandLabel?: string | null;
  categoryId?: string;
  pricePaisa?: number;
  compareAtPaisa?: number | null;
  sizes?: string[];
  colors?: string[];
  imageUrls?: string[];
  variants?: { size: string; color: string; stock: number; priceDeltaPaisa: number }[];
  stockDeltas?: Record<string, number>;
};

export default async function EditProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { profile } = await vendorWorkspaceGuard();
  const { id } = await params;
  // Isolation: product is loaded scoped to the SESSION vendor only.
  const product = await prisma.product.findFirst({
    where: { id, vendorId: profile.id, deletedAt: null },
    include: { variants: { where: { active: true }, orderBy: [{ size: 'asc' }, { color: 'asc' }] }, images: { orderBy: { sortOrder: 'asc' } } },
  });
  if (!product) notFound();

  const [pendingVersion, cats] = await Promise.all([
    prisma.productVersion.findFirst({ where: { productId: product.id, status: VERSION_STATUS.PENDING }, orderBy: { submittedAt: 'desc' } }),
    prisma.category.findMany({ where: { active: true, parentId: null }, orderBy: { sortOrder: 'asc' }, include: { children: { where: { active: true }, orderBy: { sortOrder: 'asc' } } } }),
  ]);
  const categories = cats.flatMap((c) => (c.children.length === 0 ? [{ id: c.id, label: c.name }] : c.children.map((ch) => ({ id: ch.id, label: ch.name, group: c.name }))));
  const proposed: ProposedSnapshot | null = pendingVersion ? (JSON.parse(pendingVersion.data) as ProposedSnapshot) : null;
  const isPublished = product.status === PRODUCT_STATUS.PUBLISHED;

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title={product.title}
        body={`Status ${product.status.toLowerCase()} · SKU catalog entry`}
        actions={
          <Link href={`/store/${profile.slug}`} className="inline-flex h-10 items-center rounded-none bg-white/15 px-5 text-sm text-white hover:bg-white/25">
            Your store page ↗
          </Link>
        }
      />

      {product.status === PRODUCT_STATUS.REJECTED && product.rejectionReason && (
        <p className="mb-6 rounded-card border border-danger/30 bg-danger/10 px-5 py-3.5 text-sm text-danger">
          <strong>Rejected:</strong> {product.rejectionReason} — editing and re-submitting puts it back in review.
        </p>
      )}

      {proposed && (
        <section className="mb-8 rounded-card border border-warning/40 bg-warning/[0.07] p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-lg uppercase tracking-tight text-white text-warning">Pending change request</h2>
              <p className="mt-1 text-xs text-white/60">
                Submitted {pendingVersion!.submittedAt.toISOString().slice(0, 16).replace('T', ' ')} — the live listing below stays unchanged until an admin approves.
              </p>
            </div>
            <WithdrawVersionButton productId={product.id} />
          </div>

          <div className="mt-5 grid gap-4 text-sm sm:grid-cols-2">
            <div className="rounded-none bg-white/[0.02] hairline p-4">
              <p className="mb-2 text-xs font-bold uppercase tracking-widestr text-white/40">Published (live)</p>
              <dl className="space-y-1.5 text-white/60">
                <Row k="Title" v={product.title} />
                <Row k="Price" v={formatUSD(product.basePricePaisa)} />
                <Row k="Fabric" v={product.fabric ?? '—'} />
                <Row k="Sizes" v={product.sizesCsv} />
                <Row k="Colors" v={product.colorsCsv} />
                <Row k="Images" v={String(product.images.length)} />
              </dl>
            </div>
            <div className="rounded-none bg-white/[0.02] hairline p-4">
              <p className="mb-2 text-xs font-bold uppercase tracking-widestr text-white">Proposed (awaiting review)</p>
              <dl className="space-y-1.5 text-white/60">
                <Row k="Title" v={proposed.title ?? '—'} changed={proposed.title !== undefined && proposed.title !== product.title} />
                <Row k="Price" v={typeof proposed.pricePaisa === 'number' ? formatUSD(proposed.pricePaisa) : '—'} changed={proposed.pricePaisa !== undefined && proposed.pricePaisa !== product.basePricePaisa} />
                <Row k="Fabric" v={proposed.fabric ?? '—'} changed={proposed.fabric !== undefined && proposed.fabric !== product.fabric} />
                <Row k="Sizes" v={(proposed.sizes ?? []).join(', ')} changed={(proposed.sizes ?? []).join(',') !== product.sizesCsv} />
                <Row k="Colors" v={(proposed.colors ?? []).join(', ')} changed={(proposed.colors ?? []).join(',') !== product.colorsCsv} />
                <Row k="Images" v={String((proposed.imageUrls ?? []).length)} changed={(proposed.imageUrls ?? []).length !== product.images.length} />
              </dl>
            </div>
          </div>

          {proposed.variants && proposed.variants.length > 0 && (
            <div className="mt-4 overflow-x-auto rounded-none bg-white/[0.02] hairline">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-hairline text-xs font-bold uppercase tracking-widestr text-white/40">
                    <th className="px-4 py-2 font-medium">Variant</th>
                    <th className="px-4 py-2 font-medium">Live stock</th>
                    <th className="px-4 py-2 font-medium">Proposed</th>
                    <th className="px-4 py-2 font-medium">Δ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {proposed.variants.map((v) => {
                    const cur = product.variants.find((x) => x.size === v.size && x.color === v.color);
                    const delta = cur ? v.stock - cur.stock : null;
                    return (
                      <tr key={`${v.size}|${v.color}`}>
                        <td className="px-4 py-2 text-white">
                          {v.size} / {v.color} {!cur && <Badge tone="info">new SKU</Badge>}
                        </td>
                        <td className="px-4 py-2 tabular-nums text-white/60">{cur?.stock ?? '—'}</td>
                        <td className="px-4 py-2 tabular-nums text-white">{v.stock}</td>
                        <td className={`px-4 py-2 tabular-nums ${delta === null ? 'text-white' : delta > 0 ? 'text-success' : delta < 0 ? 'text-danger' : 'text-white/40'}`}>
                          {delta === null ? 'new' : delta > 0 ? `+${delta}` : delta < 0 ? `${delta}` : '0'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <ProductForm
        mode="edit"
        productId={product.id}
        published={isPublished}
        categories={categories}
        initial={{
          title: product.title,
          description: product.description ?? '',
          categoryId: product.categoryId,
          brandLabel: product.brandLabel ?? '',
          priceRupees: String(product.basePricePaisa / 100),
          compareAtRupees: product.compareAtPaisa ? String(product.compareAtPaisa / 100) : '',
          fabric: product.fabric ?? '',
          sizes: product.sizesCsv,
          colors: product.colorsCsv,
          variants: product.variants.map((v) => ({ id: v.id, size: v.size, color: v.color, stock: v.stock, priceDeltaPaisa: v.priceDeltaPaisa })),
          images: product.images.map((i) => i.url),
        }}
      />
    </div>
  );
}

function Row({ k, v, changed }: { k: string; v: string; changed?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-white/40">{k}</dt>
      <dd className={`truncate text-right ${changed ? 'text-warning' : 'text-white'}`}>{v}</dd>
    </div>
  );
}
