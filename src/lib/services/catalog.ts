import 'server-only';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { PRODUCT_STATUS, VENDOR_STATUS } from '@/lib/enums';

/** Only PUBLISHED products of APPROVED vendors are ever publicly visible. */
export const PUBLIC_PRODUCT_WHERE = {
  status: PRODUCT_STATUS.PUBLISHED,
  deletedAt: null,
  vendor: { status: VENDOR_STATUS.APPROVED },
} satisfies Prisma.ProductWhereInput;

export const PRODUCT_CARD_SELECT = {
  id: true,
  slug: true,
  title: true,
  basePricePaisa: true,
  compareAtPaisa: true,
  images: { orderBy: { sortOrder: 'asc' as const }, take: 1, select: { url: true } },
  vendor: { select: { storeName: true, slug: true } },
  variants: { where: { active: true, stock: { gt: 0 } }, select: { id: true }, take: 1 },
} satisfies Prisma.ProductSelect;

export type RawCardProduct = Prisma.ProductGetPayload<{ select: typeof PRODUCT_CARD_SELECT }>;

export function toCard(p: RawCardProduct) {
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    basePricePaisa: p.basePricePaisa,
    compareAtPaisa: p.compareAtPaisa,
    image: p.images[0]?.url ?? null,
    vendorName: p.vendor.storeName,
    vendorSlug: p.vendor.slug,
    inStock: p.variants.length > 0,
  };
}

export const PRODUCT_PAGE_SIZE = 24;
const MAX_FEATURED_PRODUCTS = 4;

export type ShopFilterInput = {
  q?: string;
  categoryIds?: string[];
  vendorSlug?: string;
  minPaisa?: number;
  maxPaisa?: number;
  size?: string;
  color?: string;
  inStock?: boolean;
  vendorId?: string;
  /** Optional configured order, applied only to 'new' results after filtering. */
  featuredIds?: string[];
};

export function buildShopWhere(f: ShopFilterInput): Prisma.ProductWhereInput {
  const and: Prisma.ProductWhereInput[] = [{ ...PUBLIC_PRODUCT_WHERE }];
  if (f.q) {
    and.push({
      OR: [
        { title: { contains: f.q, mode: 'insensitive' } },
        { brandLabel: { contains: f.q, mode: 'insensitive' } },
        { description: { contains: f.q, mode: 'insensitive' } },
        { vendor: { storeName: { contains: f.q, mode: 'insensitive' } } },
      ],
    });
  }
  if (f.categoryIds?.length) and.push({ categoryId: { in: f.categoryIds } });
  if (f.vendorSlug) and.push({ vendor: { slug: f.vendorSlug } });
  if (f.vendorId) and.push({ vendorId: f.vendorId });
  if (f.minPaisa != null) and.push({ basePricePaisa: { gte: f.minPaisa } });
  if (f.maxPaisa != null) and.push({ basePricePaisa: { lte: f.maxPaisa } });
  if (f.size) and.push({ variants: { some: { size: f.size, active: true } } });
  if (f.color) and.push({ variants: { some: { color: f.color, active: true } } });
  if (f.inStock) and.push({ variants: { some: { active: true, stock: { gt: 0 } } } });
  return { AND: and };
}

export type ShopSort = 'new' | 'price_asc' | 'price_desc' | 'popular';

function shopOrderBy(sort: ShopSort): Prisma.ProductOrderByWithRelationInput[] {
  switch (sort) {
    case 'popular':
      return [{ orderItems: { _count: 'desc' } }, { createdAt: 'desc' }];
    default:
      return [{ publishedAt: 'desc' }, { createdAt: 'desc' }];
  }
}

/** Effective price over active variants: base + min/max priceDelta. Prisma cannot
 *  order by this derived value, so we sort in JS over scalar columns (correct pagination). */
async function priceSortedIds(where: Prisma.ProductWhereInput, agg: 'min' | 'max'): Promise<string[]> {
  const rows = await prisma.product.findMany({
    where,
    select: { id: true, basePricePaisa: true, variants: { where: { active: true }, select: { priceDeltaPaisa: true } } },
  });
  const scored = rows.map((r) => {
    const deltas = r.variants.map((v) => v.priceDeltaPaisa);
    const d = deltas.length ? (agg === 'min' ? Math.min(...deltas) : Math.max(...deltas)) : 0;
    return { id: r.id, price: r.basePricePaisa + d };
  });
  scored.sort((a, b) => (agg === 'min' ? a.price - b.price : b.price - a.price));
  return scored.map((s) => s.id);
}

async function matchingFeaturedProducts(where: Prisma.ProductWhereInput, featuredIds: string[] = []) {
  const ids = [...new Set(featuredIds.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, MAX_FEATURED_PRODUCTS);
  if (!ids.length) return [];
  const rows = await prisma.product.findMany({
    where: { AND: [where, { id: { in: ids } }] },
    select: PRODUCT_CARD_SELECT,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is RawCardProduct => row !== undefined);
}

export async function queryShopPage(f: ShopFilterInput, sort: ShopSort, page: number) {
  const where = buildShopWhere(f);
  const take = PRODUCT_PAGE_SIZE;
  const safePage = Math.max(1, page);
  const skip = (safePage - 1) * take;

  if (sort === 'price_asc' || sort === 'price_desc') {
    const ids = await priceSortedIds(where, sort === 'price_asc' ? 'min' : 'max');
    const pageIds = ids.slice(skip, skip + take);
    const rows = pageIds.length
      ? await prisma.product.findMany({ where: { id: { in: pageIds } }, select: PRODUCT_CARD_SELECT })
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const products = pageIds
      .map((id) => byId.get(id))
      .filter((r): r is RawCardProduct => r !== undefined)
      .map(toCard);
    return { products, total: ids.length, page: safePage, pageSize: take, totalPages: Math.max(1, Math.ceil(ids.length / take)) };
  }

  const featured = sort === 'new' ? await matchingFeaturedProducts(where, f.featuredIds) : [];
  const pageFeatured = featured.slice(skip, skip + take);
  const ordinaryWhere: Prisma.ProductWhereInput = featured.length
    ? { AND: [where, { id: { notIn: featured.map((row) => row.id) } }] }
    : where;
  const [rows, total] = await Promise.all([
    prisma.product.findMany({
      where: ordinaryWhere,
      select: PRODUCT_CARD_SELECT,
      orderBy: featured.length ? [...shopOrderBy(sort), { id: 'asc' }] : shopOrderBy(sort),
      // Pins occupy positions in the same paginated list, not extra slots on page one.
      skip: Math.max(0, skip - featured.length),
      take: take - pageFeatured.length,
    }),
    prisma.product.count({ where }),
  ]);
  return {
    products: [...pageFeatured, ...rows].map(toCard),
    total,
    page: safePage,
    pageSize: take,
    totalPages: Math.max(1, Math.ceil(total / take)),
  };
}

/** Category slug → ids of the category and its direct children. */
export async function categoryIdsForSlug(slug: string): Promise<{ id: string; name: string; ids: string[] } | null> {
  const cat = await prisma.category.findUnique({
    where: { slug },
    select: { id: true, name: true, active: true, children: { where: { active: true }, select: { id: true } } },
  });
  if (!cat || !cat.active) return null;
  return { id: cat.id, name: cat.name, ids: [cat.id, ...cat.children.map((c) => c.id)] };
}
