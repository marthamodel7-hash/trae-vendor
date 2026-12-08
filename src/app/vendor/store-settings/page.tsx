import type { Metadata } from 'next';
import { prisma } from '@/lib/db';
import { PRODUCT_STATUS } from '@/lib/enums';
import { PageHeader } from '@/components/layout/portal-shell';
import { vendorWorkspaceGuard, getFeaturedProductIds } from '@/lib/services/vendor';
import StoreSettingsForm from '../_components/store-settings-form';

export const metadata: Metadata = { title: 'Store settings' };

export default async function VendorStoreSettingsPage() {
  const { profile } = await vendorWorkspaceGuard();
  const [published, featuredIds] = await Promise.all([
    prisma.product.findMany({
      where: { vendorId: profile.id, status: PRODUCT_STATUS.PUBLISHED, deletedAt: null },
      orderBy: { publishedAt: 'desc' },
      take: 24,
      select: { id: true, title: true, images: { take: 1, select: { url: true } } },
    }),
    getFeaturedProductIds(profile.id),
  ]);

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Store settings" body="How customers see your brand on the public store page." />
      <StoreSettingsForm
        initial={{
          storeName: profile.storeName,
          description: profile.description ?? '',
          logoUrl: profile.logoKey ?? '',
          bannerUrl: profile.bannerKey ?? '',
          brandColor: profile.brandColor ?? '',
        }}
        publishedProducts={published.map((p) => ({ id: p.id, title: p.title, image: p.images[0]?.url ?? null }))}
        featuredIds={featuredIds}
        storeUrl={`/store/${profile.slug}`}
      />
    </div>
  );
}
