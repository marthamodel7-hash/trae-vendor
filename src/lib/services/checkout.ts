import 'server-only';
import crypto from 'node:crypto';
import type { Prisma, User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ApiError } from '@/lib/api';
import { getSetting } from '@/lib/settings';
import { SETTINGS_KEYS, PRODUCT_STATUS, VENDOR_STATUS, ORDER_STATUS, PAYMENT_STATUS, PAYMENT_METHOD } from '@/lib/enums';
import { formatOrderNo, formatVendorOrderNo } from '@/lib/ids';
import { resolveCommissionBps } from '@/lib/finance-engine';
import { getCardGateway, type CardIntent } from '@/lib/payments';
import { loadCartForRequest, type ServerCartLine } from './cart';
// shipping.quote is built in parallel by Agent D. Exact contract:
// quote({city, itemsTotalPaisa, weightGrams}) => Promise<{serviceCode, ratePaisa, etaDays, providerCode, sandbox}>
import { quote as quoteShipping } from './shipping';

export type CheckoutInput = {
  addressId?: string;
  address?: {
    label?: string;
    recipient: string;
    phone: string;
    line1: string;
    line2?: string;
    city: string;
    province: string;
    postalCode?: string;
  };
  paymentMethod: 'COD' | 'BANK_TRANSFER' | 'CARD';
  paymentReference?: string;
  idempotencyKey: string;
  note?: string;
};

export type CheckoutResult = {
  orderNo: string;
  orderId: string;
  status: string;
  paymentStatus: string;
  paymentMethod: string;
  totalPaisa: number;
  subOrderNos: string[];
  sandbox: boolean;
  duplicate: boolean;
  bankTransferInstructions?: string;
  cardSandbox?: { intentId: string; clientToken: string };
};

const GRAMS_PER_ITEM = 400; // apparel estimate used for shipping weight

async function nextOrderSeq(tx: Prisma.TransactionClient): Promise<number> {
  const key = SETTINGS_KEYS.ORDER_SEQ;
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await tx.platformSetting.findUnique({ where: { key } });
    const current = row ? Number(JSON.parse(row.value)) : 0;
    if (!Number.isFinite(current)) throw new ApiError(500, 'Order sequence is corrupted.', 'SEQ_CORRUPT');
    const next = current + 1;
    if (!row) {
      const created = await tx.platformSetting.createMany({
        data: [{ key, value: JSON.stringify(next) }],
      });
      if (created.count === 1) return next;
      continue; // lost the race — re-read
    }
    // Atomic compare-and-swap guard: only succeeds if the value is unchanged.
    const updated = await tx.platformSetting.updateMany({
      where: { key, value: row.value },
      data: { value: JSON.stringify(next) },
    });
    if (updated.count === 1) return next;
  }
  throw new ApiError(503, 'Order numbers are busy — please retry.', 'SEQ_CONTENTION');
}

async function nextVendorOrderSeq(tx: Prisma.TransactionClient): Promise<number> {
  const key = 'vendorOrder.sequence';
  const row = await tx.platformSetting.findUnique({ where: { key } });
  const current = row ? Number(JSON.parse(row.value)) : 0;
  const next = (Number.isFinite(current) ? current : 0) + 1;
  if (row) await tx.platformSetting.update({ where: { key }, data: { value: JSON.stringify(next) } });
  else await tx.platformSetting.create({ data: { key, value: JSON.stringify(next) } });
  return next;
}

/**
 * THE checkout engine. Prices/stock are read exclusively from the DB (server Cart),
 * never from the client. Validates every line, groups by vendor, quotes shipping
 * per vendor group, then atomically creates Order + OrderItems + VendorOrders,
 * decrements stock and clears the cart. Idempotent by checkoutSchema.idempotencyKey
 * (stored on Payment.reference).
 */
export async function placeOrder(user: User, input: CheckoutInput): Promise<CheckoutResult> {
  // Idempotency replay: same key → return the already-created order.
  const existingPayment = await prisma.payment.findFirst({
    where: { reference: input.idempotencyKey },
    include: { order: { include: { subOrders: { select: { vendorOrderNo: true } } } } },
  });
  if (existingPayment) {
    if (existingPayment.order.userId !== user.id) {
      throw new ApiError(409, 'This checkout request was already used.', 'IDEMPOTENCY_CONFLICT');
    }
    const o = existingPayment.order;
    return {
      orderNo: o.orderNo,
      orderId: o.id,
      status: o.status,
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod,
      totalPaisa: o.totalPaisa,
      subOrderNos: o.subOrders.map((s) => s.vendorOrderNo),
      sandbox: existingPayment.method === PAYMENT_METHOD.CARD,
      duplicate: true,
    };
  }

  // ---- Resolve shipping address (owned rows only) ----
  let address: {
    recipient: string;
    phone: string;
    line1: string;
    line2: string | null;
    city: string;
    province: string;
    postalCode: string | null;
  };
  if (input.addressId) {
    const row = await prisma.address.findFirst({ where: { id: input.addressId, userId: user.id } });
    if (!row) throw new ApiError(422, 'The selected address was not found. Please choose again.', 'ADDRESS_NOT_FOUND');
    address = {
      recipient: row.recipient,
      phone: row.phone,
      line1: row.line1,
      line2: row.line2,
      city: row.city,
      province: row.province,
      postalCode: row.postalCode,
    };
  } else if (input.address) {
    const a = input.address;
    address = { ...a, line2: a.line2 ?? null, postalCode: a.postalCode ?? null };
    const count = await prisma.address.count({ where: { userId: user.id } });
    await prisma.address.create({
      data: { userId: user.id, label: a.label ?? null, recipient: a.recipient, phone: a.phone, line1: a.line1, line2: a.line2 ?? null, city: a.city, province: a.province, postalCode: a.postalCode ?? null, isDefault: count === 0 },
    });
  } else {
    const first = await prisma.address.findFirst({ where: { userId: user.id }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
    if (!first) throw new ApiError(422, 'Add a delivery address to continue.', 'NO_ADDRESS');
    address = { recipient: first.recipient, phone: first.phone, line1: first.line1, line2: first.line2, city: first.city, province: first.province, postalCode: first.postalCode };
  }

  // ---- Build & revalidate lines from the SERVER cart ----
  const { cartId, lines } = await loadCartForRequest(user);
  const live = lines.filter((l) => l.available);
  const broken = lines.filter((l) => !l.available);
  if (lines.length === 0) throw new ApiError(422, 'Your cart is empty.', 'CART_EMPTY');

  // per-line stock check with DB-fresh data
  const lineErrors: { variantId: string; message: string }[] = broken.map((l) => ({
    variantId: l.variantId,
    message: `${l.title} (${l.size}/${l.color}): ${l.unavailableReason ?? 'unavailable'}`,
  }));
  const valid = live.filter((l) => {
    if (l.quantity > l.stock) {
      lineErrors.push({ variantId: l.variantId, message: `Only ${l.stock} left of ${l.title} (${l.size}/${l.color}).` });
      return false;
    }
    return true;
  });
  if (lineErrors.length > 0) {
    throw new ApiError(422, 'Some items in your cart need attention before checkout.', 'CART_INVALID', { lineErrors });
  }
  if (valid.length === 0) throw new ApiError(422, 'Your cart has no orderable items.', 'CART_EMPTY');

  // Group by vendor
  const byProductVendor = await prisma.product.findMany({
    where: { id: { in: valid.map((l) => l.productId) } },
    select: { id: true, vendorId: true, categoryId: true },
  });
  const vendorIdOf = new Map(byProductVendor.map((p) => [p.id, p.vendorId]));
  const groups = new Map<string, ServerCartLine[]>();
  for (const l of valid) {
    const vid = vendorIdOf.get(l.productId);
    if (!vid) continue;
    const arr = groups.get(vid) ?? [];
    arr.push(l);
    groups.set(vid, arr);
  }
  if (groups.size === 0) throw new ApiError(422, 'Your cart items could not be validated. Please refresh and retry.', 'CART_INVALID');

  const vendors = await prisma.vendorProfile.findMany({
    where: { id: { in: [...groups.keys()] }, status: VENDOR_STATUS.APPROVED },
    select: { id: true, commissionBps: true },
  });
  if (vendors.length !== groups.size) {
    throw new ApiError(422, 'One of the stores is no longer available. Remove its items and retry.', 'VENDOR_UNAVAILABLE');
  }

  // ---- Per-vendor shipping quotes + totals (all paisa from DB-sourced lines) ----
  type GroupPlan = { vendorId: string; lines: ServerCartLine[]; itemsTotal: number; shipping: Awaited<ReturnType<typeof quoteShipping>> };
  const plans: GroupPlan[] = [];
  for (const [vendorId, vlines] of groups) {
    const itemsTotal = vlines.reduce((a, l) => a + l.unitPricePaisa * l.quantity, 0);
    const weightGrams = vlines.reduce((a, l) => a + l.quantity, 0) * GRAMS_PER_ITEM;
    const q = await quoteShipping({ city: address.city, itemsTotalPaisa: itemsTotal, weightGrams });
    plans.push({ vendorId, lines: vlines, itemsTotal, shipping: q });
  }
  const subtotalPaisa = plans.reduce((a, p) => a + p.itemsTotal, 0);
  const shippingPaisa = plans.reduce((a, p) => a + p.shipping.ratePaisa, 0);
  const totalPaisa = subtotalPaisa + shippingPaisa;

  const method = input.paymentMethod;
  const enabledMethods = (await getSetting<string[]>(SETTINGS_KEYS.PAYMENT_METHODS_ENABLED)) ?? ['COD', 'BANK_TRANSFER'];
  if (!enabledMethods.includes(method)) {
    throw new ApiError(422, 'That payment method is currently unavailable.', 'METHOD_DISABLED');
  }

  let cardIntent: CardIntent | undefined;
  const orderNo = formatOrderNo(await nextOrderSeq(prisma));
  if (method === PAYMENT_METHOD.CARD) {
    // Sandbox gateway only — the intent is clearly labeled and never charges real money.
    cardIntent = await getCardGateway('SANDBOX_CARD').createIntent(totalPaisa, orderNo);
  }

  const initialStatus =
    method === PAYMENT_METHOD.COD ? ORDER_STATUS.CONFIRMED : ORDER_STATUS.PENDING_PAYMENT;
  const initialPaymentStatus =
    method === PAYMENT_METHOD.COD
      ? PAYMENT_STATUS.UNPAID
      : method === PAYMENT_METHOD.BANK_TRANSFER
        ? PAYMENT_STATUS.AWAITING_VERIFICATION
        : PAYMENT_STATUS.UNPAID;
  const paymentRowStatus =
    method === PAYMENT_METHOD.COD ? 'PENDING' : method === PAYMENT_METHOD.BANK_TRANSFER ? 'AWAITING_VERIFICATION' : 'PENDING';

  const order = await prisma.$transaction(async (tx) => {
    // Commission rate (bps) frozen per vendor at sale time.
    const perVendor = new Map<string, number>();
    for (const p of plans) {
      if (!perVendor.has(p.vendorId)) {
        const vendor = vendors.find((v) => v.id === p.vendorId)!;
        perVendor.set(p.vendorId, await resolveCommissionBps(tx, { commissionBps: vendor.commissionBps }));
      }
    }
    const created = await tx.order.create({
      data: {
        orderNo,
        userId: user.id,
        addressSnapshot: JSON.stringify(address),
        paymentMethod: method,
        paymentStatus: initialPaymentStatus,
        status: initialStatus,
        subtotalPaisa,
        shippingPaisa,
        discountPaisa: 0,
        taxPaisa: 0,
        totalPaisa,
        items: {
          create: plans.flatMap((p) => {
            const bps = perVendor.get(p.vendorId)!;
            return p.lines.map((l) => ({
              productId: l.productId,
              variantId: l.variantId,
              vendorId: p.vendorId,
              titleSnapshot: l.title,
              variantLabel: `${l.color} / ${l.size}`,
              unitPricePaisa: l.unitPricePaisa,
              quantity: l.quantity,
              lineTotalPaisa: l.unitPricePaisa * l.quantity,
              commissionBps: bps,
            }));
          }),
        },
      },
      include: { items: true },
    });

    // Decrement stock with a guard: fail the whole transaction if stock changed.
    for (const p of plans) {
      for (const l of p.lines) {
        const dec = await tx.productVariant.updateMany({
          where: { id: l.variantId, stock: { gte: l.quantity } },
          data: { stock: { decrement: l.quantity } },
        });
        if (dec.count !== 1) {
          throw new ApiError(422, `${l.title} (${l.size}/${l.color}) sold out while you were checking out.`, 'STOCK_RACE', {
            lineErrors: [{ variantId: l.variantId, message: 'Sold out — item removed from totals.' }],
          });
        }
      }
    }

    // One VendorOrder per vendor with its own shipping + items.
    for (const p of plans) {
      const vendorOrderNo = formatVendorOrderNo(await nextVendorOrderSeq(tx));
      const orderItemsForVendor = created.items.filter((oi) => oi.vendorId === p.vendorId);
      await tx.vendorOrder.create({
        data: {
          vendorOrderNo,
          orderId: created.id,
          vendorId: p.vendorId,
          shippingPaisa: p.shipping.ratePaisa,
          itemsTotalPaisa: p.itemsTotal,
          items: { create: orderItemsForVendor.map((oi) => ({ orderItemId: oi.id, quantity: oi.quantity })) },
        },
      });
    }

    await tx.orderStatusEvent.create({
      data: { orderId: created.id, actorRole: 'SYSTEM', field: 'ORDER', fromValue: null, toValue: initialStatus, note: 'Order placed from storefront' },
    });

    const payment = await tx.payment.create({
      data: {
        orderId: created.id,
        method,
        amountPaisa: totalPaisa,
        status: paymentRowStatus,
        reference: input.idempotencyKey,
        gatewayMeta:
          method === PAYMENT_METHOD.CARD
            ? JSON.stringify({ sandbox: true, provider: 'SANDBOX_CARD', intentId: cardIntent!.intentId })
            : input.paymentReference
              ? JSON.stringify({ customerReference: input.paymentReference })
              : null,
      },
    });

    if (method === PAYMENT_METHOD.CARD) {
      await tx.paymentAttempt.create({
        data: {
          paymentId: payment.id,
          provider: 'SANDBOX_CARD',
          idempotencyKey: `pa_${crypto.randomBytes(12).toString('hex')}_${input.idempotencyKey}`.slice(0, 190),
          requestMeta: JSON.stringify({ intentId: cardIntent!.intentId }),
          responseMeta: JSON.stringify({ sandbox: true }),
          outcome: 'INITIATED',
        },
      });
    }

    // Clear the server cart.
    await tx.cartItem.deleteMany({ where: { cartId } });

    return { id: created.id, orderNo: created.orderNo };
  });

  const cardSandbox = cardIntent ? { intentId: cardIntent.intentId, clientToken: cardIntent.clientToken } : undefined;
  const subOrders = await prisma.vendorOrder.findMany({ where: { orderId: order.id }, select: { vendorOrderNo: true } });

  const result: CheckoutResult = {
    orderNo,
    orderId: order.id,
    status: initialStatus,
    paymentStatus: initialPaymentStatus,
    paymentMethod: method,
    totalPaisa,
    subOrderNos: subOrders.map((s) => s.vendorOrderNo),
    sandbox: method === PAYMENT_METHOD.CARD,
    duplicate: false,
    cardSandbox,
  };
  if (method === PAYMENT_METHOD.BANK_TRANSFER) {
    result.bankTransferInstructions =
      (await getSetting<string>(SETTINGS_KEYS.BANK_TRANSFER_INSTRUCTIONS)) ?? 'Bank transfer instructions have not been configured yet.';
  }
  return result;
}

/** Sandbox-only card confirmation (no real money moves). */
export async function sandboxConfirmCard(user: User, orderNo: string): Promise<{ orderNo: string; sandbox: true }> {
  const order = await prisma.order.findFirst({
    where: { orderNo, userId: user.id },
    include: { payments: { where: { method: PAYMENT_METHOD.CARD }, orderBy: { createdAt: 'desc' } } },
  });
  if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
  const payment = order.payments[0];
  if (!payment) throw new ApiError(404, 'No card payment found for this order.', 'NO_PAYMENT');
  let meta: { sandbox?: boolean } = {};
  try {
    meta = payment.gatewayMeta ? JSON.parse(payment.gatewayMeta) : {};
  } catch {
    meta = {};
  }
  if (meta.sandbox !== true) throw new ApiError(400, 'This payment was not created by the sandbox gateway.', 'NOT_SANDBOX');
  if (payment.status === 'VERIFIED') return { orderNo, sandbox: true };
  if (order.status !== ORDER_STATUS.PENDING_PAYMENT) {
    throw new ApiError(409, 'This order can no longer be confirmed from checkout.', 'ORDER_NOT_PAYABLE');
  }

  await prisma.$transaction([
    prisma.payment.update({ where: { id: payment.id }, data: { status: 'VERIFIED', verifiedAt: new Date() } }),
    prisma.order.update({
      where: { id: order.id, status: ORDER_STATUS.PENDING_PAYMENT },
      data: { status: ORDER_STATUS.CONFIRMED, paymentStatus: PAYMENT_STATUS.PAID },
    }),
    prisma.orderStatusEvent.create({
      data: { orderId: order.id, actorRole: 'SYSTEM', field: 'PAYMENT', fromValue: payment.status, toValue: 'VERIFIED', note: 'SANDBOX card confirmation (no real money)' },
    }),
  ]);
  return { orderNo, sandbox: true };
}
