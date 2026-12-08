import type { Metadata } from 'next';
import { prisma } from '@/lib/db';
import { PageHeader } from '@/components/layout/portal-shell';
import { EmptyState } from '@/components/ui/primitives';
import { vendorWorkspaceGuard } from '@/lib/services/vendor';
import ProductForm from '../../_components/product-form';

export const metadata: Metadata = { title: 'New product' };

export default async function NewProductPage() {
  await vendorWorkspaceGuard();
  const cats = await prisma.category.findMany({
    where: { active: true, parentId: null },
    orderBy: { sortOrder: 'asc' },
    include: { children: { where: { active: true }, orderBy: { sortOrder: 'asc' } } },
  });
  const categories = cats.flatMap((c) => (c.children.length === 0 ? [{ id: c.id, label: c.name }] : c.children.map((ch) => ({ id: ch.id, label: ch.name, group: c.name }))));

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="New product" body="Submitted as PENDING — it appears in the storefront only after an admin approves it." />
      {categories.length === 0 ? (
        <EmptyState title="No categories configured" body="Ask the marketplace team to add categories before submitting products." />
      ) : (
        <ProductForm mode="new" categories={categories} />
      )}
    </div>
  );
}
