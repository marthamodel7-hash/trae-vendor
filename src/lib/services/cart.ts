import 'server-only';
import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import type { User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ApiError } from '@/lib/api';
import { PRODUCT_STATUS, VENDOR_STATUS } from '@/lib/enums';

export const GUEST_COOKIE = 'trae_guest';

const CART_INCLUDE = {
  items: {
    orderBy: { id: 'asc' },
    include: {
      product: {
        include: {
          vendor: { select: { storeName: true, slug: true, status: true } },
          images: { orderBy: { sortOrder: 'asc' }, take: 1 },
        },
      },
    },
  },
} as const;

type VariantRow = { id: string; size: string; color: string; stock: number; priceDeltaPaisa: number; active: boolean; productId: string };

type CartRow = {
  items: {
    id: string;
    variantId: string;
    quantity: number;
    product: {
      id: string;
      slug: string;
      title: string;
      basePricePaisa: number;
      sizesCsv: string;
      colorsCsv: string;
      status: string;
      deletedAt: Date | null;
      vendor: { storeName: string; slug: string; status: string };
      images: { url: string }[];
    };
  }[];
};

export type ServerCartLine = {
  variantId: string;
  productId: string;
  slug: string;
  title: string;
  vendorName: string;
  vendorSlug: string;
  image: string | null;
  size: string;
  color: string;
  unitPricePaisa: number;
  quantity: number;
  stock: number;
  /** false → cannot be checked out (unpublished product, inactive variant, etc.). */
  available: boolean;
  unavailableReason: string | null;
};

/** Server-built cart lines. Prices always come from the DB, never the client.
 *  Variants are joined in from ProductVariant because CartItem.variantId has no FK relation. */
export function toServerCartLines(cart: CartRow, variants: Map<string, VariantRow>): ServerCartLine[] {
  return cart.items.map((it) => {
    const p = it.product;
    const v = variants.get(it.variantId) ?? null;
    let reason: string | null = null;
    if (p.deletedAt || p.status !== PRODUCT_STATUS.PUBLISHED) reason = 'No longer available';
    else if (p.vendor.status !== VENDOR_STATUS.APPROVED) reason = 'Store unavailable';
    else if (!v) reason = 'Option no longer offered';
    else if (!v.active) reason = 'Option no longer offered';
    else if (v.stock < 1) reason = 'Out of stock';
    return {
      variantId: it.variantId,
      productId: p.id,
      slug: p.slug,
      title: p.title,
      vendorName: p.vendor.storeName,
      vendorSlug: p.vendor.slug,
      image: p.images[0]?.url ?? null,
      size: v?.size ?? '—',
      color: v?.color ?? '—',
      unitPricePaisa: p.basePricePaisa + (v?.priceDeltaPaisa ?? 0),
      quantity: it.quantity,
      stock: v?.stock ?? 0,
      available: reason === null,
      unavailableReason: reason,
    };
  });
}

function newGuestToken(): string {
  return crypto.randomBytes(32).toString('hex'); // 64 hex chars
}

const guestCookieOpts = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
  path: '/',
  maxAge: 60 * 60 * 24 * 90,
};

/**
 * Resolves the effective Cart for this request (user cart when logged in,
 * guest cart via trae_guest cookie otherwise). Creates rows lazily.
 * Returns `guestTokenIssued` when the caller must set the cookie on the response.
 */
export async function resolveCart(user: User | null): Promise<{ cartId: string; guestTokenIssued: string | null }> {
  const jar = await cookies();
  if (user) {
    const cart = await prisma.cart.upsert({
      where: { userId: user.id },
      update: {},
      create: { userId: user.id },
      select: { id: true },
    });
    return { cartId: cart.id, guestTokenIssued: null };
  }
  let token = jar.get(GUEST_COOKIE)?.value;
  let issued: string | null = null;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) {
    token = newGuestToken();
    issued = token;
  }
  const cart = await prisma.cart.upsert({
    where: { guestToken: token },
    update: {},
    create: { guestToken: token },
    select: { id: true },
  });
  return { cartId: cart.id, guestTokenIssued: issued };
}

/** Server-side guest→user cart merge (dedupe by variantId keeping the max quantity). */
async function mergeGuestCart(guestToken: string, user: User): Promise<void> {
  const guest = await prisma.cart.findUnique({ where: { guestToken }, include: { items: true } });
  if (!guest) return;
  const mine = await prisma.cart.upsert({
    where: { userId: user.id },
    update: {},
    create: { userId: user.id },
  });
  if (guest.userId && guest.userId === user.id) return;
  for (const item of guest.items) {
    // Keep the max quantity per variant (Prisma has no `maximum` update op).
    const existing = await prisma.cartItem.findUnique({
      where: { cartId_variantId: { cartId: mine.id, variantId: item.variantId } },
      select: { quantity: true },
    });
    if (!existing) {
      await prisma.cartItem.create({ data: { cartId: mine.id, productId: item.productId, variantId: item.variantId, quantity: item.quantity } });
    } else if (item.quantity > existing.quantity) {
      await prisma.cartItem.update({ where: { cartId_variantId: { cartId: mine.id, variantId: item.variantId } }, data: { quantity: item.quantity } });
    }
  }
  await prisma.cart.delete({ where: { id: guest.id } });
  if (!guest.mergedIntoUserId) {
    await prisma.cart.update({ where: { id: mine.id }, data: { mergedIntoUserId: user.id } }).catch(() => undefined);
  }
}

/**
 * To be called by login/register handlers right after createSession():
 * moves the trae_guest cart into the user's cart and clears the guest cookie.
 */
export async function completeAuthCartMerge(user: User): Promise<void> {
  const jar = await cookies();
  const token = jar.get(GUEST_COOKIE)?.value;
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    try {
      await mergeGuestCart(token, user);
    } catch (e) {
      // Merge must never block a successful login; surface for logs only.
      console.error('[cart] guest merge failed', e);
    }
    jar.delete(GUEST_COOKIE);
  }
}

export async function loadCartForRequest(user: User | null) {
  const { cartId, guestTokenIssued } = await resolveCart(user);
  const cart = await prisma.cart.findUnique({ where: { id: cartId }, include: CART_INCLUDE });
  if (!cart) throw new ApiError(500, 'Cart could not be loaded.', 'CART_ERROR');
  const variantIds = [...new Set(cart.items.map((it) => it.variantId))];
  const variantRows: VariantRow[] = variantIds.length
    ? await prisma.productVariant.findMany({
        where: { id: { in: variantIds } },
        select: { id: true, size: true, color: true, stock: true, priceDeltaPaisa: true, active: true, productId: true },
      })
    : [];
  const variants = new Map(variantRows.map((v) => [v.id, v]));
  return { cartId: cart.id, lines: toServerCartLines(cart as unknown as CartRow, variants), guestTokenIssued };
}
