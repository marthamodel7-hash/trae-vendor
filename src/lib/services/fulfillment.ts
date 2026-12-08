import 'server-only';
import type { Prisma, PrismaClient, Shipment } from '@prisma/client';
import { prisma } from '../db';
import { ApiError } from '../api';
import { FULFILLMENT_STATUS, ORDER_STATUS, PAYMENT_METHOD, ROLE, SHIPMENT_STATUS } from '../enums';
import { notify } from '../notify';
import { recordAudit } from '../audit';
import { recordDeliveredSubOrder } from '../finance-engine';
import { getCourier } from '../courier';

/**
 * Order fulfillment: vendor packing → dispatch booking → courier tracking →
 * delivery posting. Every state change is transactional and writes an
 * OrderStatusEvent; money is only ever posted by the finance engine, gated on
 * real delivery (COD additionally gated on courier reconciliation).
 */

type Db = Tx | PrismaClient;
type Tx = Prisma.TransactionClient;

export type FulfillmentStatusValue = (typeof FULFILLMENT_STATUS)[keyof typeof FULFILLMENT_STATUS];
export type ShipmentStatusValue = (typeof SHIPMENT_STATUS)[keyof typeof SHIPMENT_STATUS];
export type TrackingSource = 'MANUAL' | 'COURIER_API' | 'SANDBOX';

/** Vendor-facing transitions ONLY. Dispatch/ delivery belong to the courier flow. */
const VENDOR_TRANSITIONS: Record<string, FulfillmentStatusValue[]> = {
  [FULFILLMENT_STATUS.PENDING]: [FULFILLMENT_STATUS.PACKED],
  [FULFILLMENT_STATUS.PACKED]: [FULFILLMENT_STATUS.READY_FOR_DISPATCH],
};

export const FULFILLMENT_PROGRESS: Record<string, number> = {
  [FULFILLMENT_STATUS.PENDING]: 1,
  [FULFILLMENT_STATUS.PACKED]: 1,
  [FULFILLMENT_STATUS.READY_FOR_DISPATCH]: 2,
  [FULFILLMENT_STATUS.DISPATCHED]: 3,
  [FULFILLMENT_STATUS.EXCEPTION]: 3,
  [FULFILLMENT_STATUS.IN_TRANSIT]: 4,
  [FULFILLMENT_STATUS.DELIVERED]: 5,
  [FULFILLMENT_STATUS.RETURNED]: 5,
};

/** Master Order.status ladder used for the rollup (higher = further along). */
export const ORDER_PROGRESS: Record<string, number> = {
  [ORDER_STATUS.PENDING_PAYMENT]: 0,
  [ORDER_STATUS.PAYMENT_VERIFICATION_PENDING]: 1,
  [ORDER_STATUS.CONFIRMED]: 2,
  [ORDER_STATUS.PROCESSING]: 3,
  [ORDER_STATUS.READY_FOR_DISPATCH]: 4,
  [ORDER_STATUS.DISPATCHED]: 5,
  [ORDER_STATUS.IN_TRANSIT]: 6,
  [ORDER_STATUS.DELIVERED]: 7,
};

/** Sub-order status at the minimum rollup progress maps to this master status. */
const PROGRESS_TO_ORDER_STATUS: Record<number, string> = {
  1: ORDER_STATUS.PROCESSING,
  2: ORDER_STATUS.READY_FOR_DISPATCH,
  3: ORDER_STATUS.DISPATCHED,
  4: ORDER_STATUS.IN_TRANSIT,
  5: ORDER_STATUS.DELIVERED,
};

const MASTER_TERMINAL = new Set<string>([ORDER_STATUS.CANCELLED, ORDER_STATUS.REFUNDED, ORDER_STATUS.RETURNED]);

const SHIPMENT_TO_FULFILLMENT: Record<string, FulfillmentStatusValue> = {
  [SHIPMENT_STATUS.LABEL_CREATED]: FULFILLMENT_STATUS.DISPATCHED,
  [SHIPMENT_STATUS.PICKED_UP]: FULFILLMENT_STATUS.DISPATCHED,
  [SHIPMENT_STATUS.IN_TRANSIT]: FULFILLMENT_STATUS.IN_TRANSIT,
  [SHIPMENT_STATUS.OUT_FOR_DELIVERY]: FULFILLMENT_STATUS.IN_TRANSIT,
  [SHIPMENT_STATUS.DELIVERED]: FULFILLMENT_STATUS.DELIVERED,
  [SHIPMENT_STATUS.FAILED_DELIVERY]: FULFILLMENT_STATUS.EXCEPTION,
  [SHIPMENT_STATUS.RETURNED_TO_SENDER]: FULFILLMENT_STATUS.RETURNED,
  [SHIPMENT_STATUS.EXCEPTION]: FULFILLMENT_STATUS.EXCEPTION,
};

const SHIPMENT_TRANSITIONS: Record<string, ShipmentStatusValue[]> = {
  [SHIPMENT_STATUS.LABEL_CREATED]: [SHIPMENT_STATUS.PICKED_UP, SHIPMENT_STATUS.EXCEPTION],
  [SHIPMENT_STATUS.PICKED_UP]: [SHIPMENT_STATUS.IN_TRANSIT, SHIPMENT_STATUS.EXCEPTION],
  [SHIPMENT_STATUS.IN_TRANSIT]: [SHIPMENT_STATUS.OUT_FOR_DELIVERY, SHIPMENT_STATUS.EXCEPTION],
  [SHIPMENT_STATUS.OUT_FOR_DELIVERY]: [SHIPMENT_STATUS.DELIVERED, SHIPMENT_STATUS.FAILED_DELIVERY, SHIPMENT_STATUS.EXCEPTION],
  [SHIPMENT_STATUS.FAILED_DELIVERY]: [SHIPMENT_STATUS.OUT_FOR_DELIVERY, SHIPMENT_STATUS.RETURNED_TO_SENDER],
  [SHIPMENT_STATUS.EXCEPTION]: [SHIPMENT_STATUS.PICKED_UP, SHIPMENT_STATUS.IN_TRANSIT, SHIPMENT_STATUS.OUT_FOR_DELIVERY],
  [SHIPMENT_STATUS.DELIVERED]: [],
  [SHIPMENT_STATUS.RETURNED_TO_SENDER]: [],
};

// ---------- shared helpers (used by fulfillment/returns/cod/payout) ----------

export async function statusEvent(
  db: Db,
  args: {
    orderId: string;
    field: 'ORDER' | 'PAYMENT' | 'FULFILLMENT';
    fromValue?: string | null;
    toValue: string;
    actorRole: string;
    actorId?: string | null;
    note?: string | null;
  },
): Promise<void> {
  await db.orderStatusEvent.create({
    data: {
      orderId: args.orderId,
      field: args.field,
      fromValue: args.fromValue ?? null,
      toValue: args.toValue,
      actorRole: args.actorRole,
      actorId: args.actorId ?? null,
      note: args.note ?? null,
    },
  });
}

export async function notifyAdmins(db: Db, input: { type: string; title: string; body: string; link?: string }): Promise<void> {
  const admins = await db.user.findMany({
    where: { role: { in: [ROLE.ADMIN, ROLE.SUPER_ADMIN] }, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  for (const admin of admins) await notify(db, admin.id, input);
}

/** Admin identity check by id (session is resolved by the calling route — no cookie access here). */
export async function requireAdminUser(userId: string): Promise<{ id: string; role: string }> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, deletedAt: true } });
  if (!user || user.deletedAt || (user.role !== ROLE.ADMIN && user.role !== ROLE.SUPER_ADMIN)) {
    throw new ApiError(403, 'Admin access required.', 'FORBIDDEN');
  }
  return user;
}

/** Vendor-scoped load of a sub-order; throws 403 unless the sub-order belongs to this vendor user. */
export async function assertVendorOrderOwnership<T extends Db>(db: T, vendorUserId: string, vendorOrderId: string) {
  const vo = await db.vendorOrder.findUnique({
    where: { id: vendorOrderId },
    include: { order: true, vendor: true },
  });
  if (!vo || vo.vendor.userId !== vendorUserId) {
    throw new ApiError(403, 'This order belongs to another vendor.', 'FORBIDDEN');
  }
  return vo;
}

/**
 * Master Order.status = the LEAST advanced active sub-order (never downgraded,
 * never overriding terminal CANCELLED/REFUNDED/RETURNED states).
 */
export async function rollupMasterOrder(tx: Tx, orderId: string): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, subOrders: { select: { fulfillmentStatus: true } } },
  });
  if (MASTER_TERMINAL.has(order.status)) return;

  const active = order.subOrders.filter((s) => s.fulfillmentStatus !== FULFILLMENT_STATUS.CANCELLED);
  if (active.length === 0) return; // all sub-orders cancelled — cancellation flow owns the master status

  const minProgress = Math.min(...active.map((s) => FULFILLMENT_PROGRESS[s.fulfillmentStatus] ?? 1));
  const target = PROGRESS_TO_ORDER_STATUS[minProgress] ?? ORDER_STATUS.PROCESSING;
  if ((ORDER_PROGRESS[target] ?? 0) <= (ORDER_PROGRESS[order.status] ?? -1)) return; // never downgrade

  await tx.order.update({ where: { id: orderId }, data: { status: target } });
  await statusEvent(tx, {
    orderId,
    field: 'ORDER',
    fromValue: order.status,
    toValue: target,
    actorRole: 'SYSTEM',
    note: 'Rollup from vendor sub-order progress',
  });
}

function parseAddress(snapshot: string): { name: string; phone: string; address: string; city: string } {
  try {
    const a = JSON.parse(snapshot) as Record<string, string>;
    return {
      name: a.recipient ?? a.name ?? '',
      phone: a.phone ?? '',
      address: [a.line1, a.line2, a.city, a.province].filter(Boolean).join(', '),
      city: a.city ?? '',
    };
  } catch {
    return { name: '', phone: '', address: '', city: '' };
  }
}

// ---------- vendor packing ----------

export async function markVendorOrderStatus(
  vendorUserId: string,
  vendorOrderId: string,
  next: FulfillmentStatusValue,
): Promise<void> {
  const vo = await assertVendorOrderOwnership(prisma, vendorUserId, vendorOrderId);

  const allowed = VENDOR_TRANSITIONS[vo.fulfillmentStatus] ?? [];
  if (!allowed.includes(next)) {
    throw new ApiError(
      422,
      `Illegal transition ${vo.fulfillmentStatus} → ${next}. Vendors may only move sub-orders PENDING → PACKED → READY_FOR_DISPATCH; dispatch and delivery are driven by the courier.`,
      'ILLEGAL_TRANSITION',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.vendorOrder.update({ where: { id: vo.id }, data: { fulfillmentStatus: next } });
    await statusEvent(tx, {
      orderId: vo.orderId,
      field: 'FULFILLMENT',
      fromValue: vo.fulfillmentStatus,
      toValue: next,
      actorRole: 'VENDOR',
      actorId: vendorUserId,
      note: `Sub-order ${vo.vendorOrderNo} → ${next}`,
    });
    if (next === FULFILLMENT_STATUS.READY_FOR_DISPATCH) {
      await notify(tx, vo.order.userId, {
        type: 'ORDER_READY',
        title: 'Your order is being prepared',
        body: `Sub-order ${vo.vendorOrderNo} is packed and awaiting dispatch.`,
        link: `/account/orders/${vo.orderId}`,
      });
    }
    await rollupMasterOrder(tx, vo.orderId);
  });

  await recordAudit({
    actorId: vendorUserId,
    actorRole: 'VENDOR',
    action: 'VENDOR_ORDER_STATUS_CHANGED',
    entityType: 'VendorOrder',
    entityId: vo.id,
    meta: { from: vo.fulfillmentStatus, to: next },
  });
}

// ---------- shipment booking ----------

export async function bookShipment(
  vendorUserId: string,
  vendorOrderId: string,
  providerCode: string,
  serviceCode: string,
  weightGrams: number,
): Promise<Shipment> {
  const vo = await assertVendorOrderOwnership(prisma, vendorUserId, vendorOrderId);

  if ((FULFILLMENT_PROGRESS[vo.fulfillmentStatus] ?? 0) < FULFILLMENT_PROGRESS[FULFILLMENT_STATUS.READY_FOR_DISPATCH]) {
    throw new ApiError(422, 'Mark the sub-order READY_FOR_DISPATCH before booking a courier.', 'PRECONDITION');
  }
  const existing = await prisma.shipment.findFirst({ where: { vendorOrderId: vo.id } });
  if (existing) throw new ApiError(422, 'A shipment is already booked for this sub-order.', 'ALREADY_BOOKED');

  const providerRow = await prisma.courierProvider.findFirst({
    where: { code: providerCode, active: true },
    include: { services: { where: { code: serviceCode } } },
  });
  const service = providerRow?.services[0];
  if (!providerRow || !service) {
    throw new ApiError(422, `Courier "${providerCode}" service "${serviceCode}" is not configured/active.`, 'NO_COURIER');
  }

  let adapter: ReturnType<typeof getCourier>;
  try {
    adapter = getCourier(providerCode);
  } catch {
    throw new ApiError(
      422,
      `Courier "${providerCode}" has no registered adapter — real carrier onboarding (API credentials) required. Only SANDBOX exists so far.`,
      'COURIER_NOT_CONFIGURED',
    );
  }

  const isCod = vo.order.paymentMethod === PAYMENT_METHOD.COD;
  const codAmountPaisa = isCod ? vo.itemsTotalPaisa + vo.shippingPaisa : 0;
  const recipient = parseAddress(vo.order.addressSnapshot);
  const weight = Math.max(1, Math.trunc(weightGrams));

  const booking = await adapter.bookShipment({
    vendorOrderNo: vo.vendorOrderNo,
    recipient,
    weightGrams: weight,
    codAmountPaisa,
    serviceCode,
  });

  const shipment = await prisma.$transaction(async (tx) => {
    const created = await tx.shipment.create({
      data: {
        vendorOrderId: vo.id,
        providerId: providerRow.id,
        trackingCode: booking.trackingCode,
        awbNo: booking.awbNo,
        status: SHIPMENT_STATUS.LABEL_CREATED,
        weightGrams: weight,
      },
    });
    await tx.trackingEvent.create({
      data: {
        shipmentId: created.id,
        status: SHIPMENT_STATUS.LABEL_CREATED,
        location: recipient.city || null,
        note: adapter.sandbox ? 'SANDBOX label — this is NOT a real shipment' : 'Label created',
        source: adapter.sandbox ? 'SANDBOX' : 'COURIER_API',
      },
    });
    await tx.vendorOrder.update({ where: { id: vo.id }, data: { fulfillmentStatus: FULFILLMENT_STATUS.DISPATCHED } });
    await statusEvent(tx, {
      orderId: vo.orderId,
      field: 'FULFILLMENT',
      fromValue: vo.fulfillmentStatus,
      toValue: FULFILLMENT_STATUS.DISPATCHED,
      actorRole: 'VENDOR',
      actorId: vendorUserId,
      note: `Shipment booked via ${providerCode}${adapter.sandbox ? ' (SANDBOX)' : ''}: ${booking.trackingCode}`,
    });
    if (isCod) {
      await tx.codCollection.create({
        data: {
          shipmentId: created.id,
          vendorOrderId: vo.id,
          amountDuePaisa: codAmountPaisa,
          status: 'AWAITING',
        },
      });
    }
    await notify(tx, vo.order.userId, {
      type: 'ORDER_SHIPPED',
      title: 'Your order is on its way',
      body: `Sub-order ${vo.vendorOrderNo} dispatched via ${providerCode}${adapter.sandbox ? ' (sandbox)' : ''}. Tracking: ${booking.trackingCode}`,
      link: `/account/orders/${vo.orderId}`,
    });
    await rollupMasterOrder(tx, vo.orderId);
    return created;
  });

  await recordAudit({
    actorId: vendorUserId,
    actorRole: 'VENDOR',
    action: 'SHIPMENT_BOOKED',
    entityType: 'Shipment',
    entityId: shipment.id,
    meta: { providerCode, serviceCode, trackingCode: booking.trackingCode, sandbox: adapter.sandbox },
  });
  return shipment;
}

// ---------- courier-driven progress ----------

export async function advanceShipment(
  shipmentId: string,
  status: ShipmentStatusValue,
  location?: string,
  note?: string,
  source: TrackingSource = 'MANUAL',
): Promise<Shipment> {
  const shipment = await prisma.shipment.findUnique({
    where: { id: shipmentId },
    include: { vendorOrder: { include: { order: true } } },
  });
  if (!shipment) throw new ApiError(404, 'Shipment not found.', 'NOT_FOUND');
  if (!(status in SHIPMENT_TO_FULFILLMENT)) throw new ApiError(422, `Unknown shipment status "${status}".`, 'VALIDATION');

  const allowed = SHIPMENT_TRANSITIONS[shipment.status] ?? [];
  if (!allowed.includes(status)) {
    throw new ApiError(422, `Illegal courier transition ${shipment.status} → ${status}.`, 'ILLEGAL_TRANSITION');
  }

  const vo = shipment.vendorOrder;
  const order = vo.order;
  const isCod = order.paymentMethod === PAYMENT_METHOD.COD;
  const nextFulfillment = SHIPMENT_TO_FULFILLMENT[status];
  const delivered = status === SHIPMENT_STATUS.DELIVERED;

  let posting: { posted: boolean; reason?: string } | null = null;

  const updated = await prisma.$transaction(async (tx) => {
    const s = await tx.shipment.update({
      where: { id: shipment.id },
      data: { status, ...(delivered ? { deliveredAt: new Date() } : {}) },
    });
    await tx.trackingEvent.create({
      data: { shipmentId: shipment.id, status, location: location ?? null, note: note ?? null, source },
    });
    if (nextFulfillment !== vo.fulfillmentStatus) {
      await tx.vendorOrder.update({ where: { id: vo.id }, data: { fulfillmentStatus: nextFulfillment } });
      await statusEvent(tx, {
        orderId: order.id,
        field: 'FULFILLMENT',
        fromValue: vo.fulfillmentStatus,
        toValue: nextFulfillment,
        actorRole: 'SYSTEM',
        note: `Courier status ${status}${location ? ` @ ${location}` : ''}`,
      });
    }
    if (delivered) {
      // Idempotent revenue posting; COD revenue waits for reconciliation.
      posting = await recordDeliveredSubOrder(tx, vo.id);
      await notify(tx, order.userId, {
        type: 'ORDER_DELIVERED',
        title: 'Order delivered',
        body: isCod
          ? `Sub-order ${vo.vendorOrderNo} delivered. We will confirm once the cash payment is reconciled with the courier.`
          : `Sub-order ${vo.vendorOrderNo} was delivered. Enjoy your order!`,
        link: `/account/orders/${order.id}`,
      });
    }
    if (status === SHIPMENT_STATUS.FAILED_DELIVERY) {
      // COD stays AWAITING — a failed delivery is never revenue.
      await notifyAdmins(tx, {
        type: 'DELIVERY_FAILED',
        title: 'Failed delivery',
        body: `Shipment ${shipment.trackingCode ?? shipment.id} (sub-order ${vo.vendorOrderNo}) FAILED_DELIVERY${location ? ` at ${location}` : ''}. ${note ?? ''}`.trim(),
        link: `/admin/shipments/${shipment.id}`,
      });
    }
    await rollupMasterOrder(tx, order.id);
    return s;
  });

  await recordAudit({
    actorRole: 'SYSTEM',
    action: 'SHIPMENT_ADVANCED',
    entityType: 'Shipment',
    entityId: shipment.id,
    meta: { from: shipment.status, to: status, source, posting },
  });
  return updated;
}

/** Pull the latest events from the courier adapter. Sandbox results are labeled. */
export async function syncTracking(shipmentId: string): Promise<{ appended: number; sandbox: boolean }> {
  const shipment = await prisma.shipment.findUnique({
    where: { id: shipmentId },
    include: { provider: true },
  });
  if (!shipment) throw new ApiError(404, 'Shipment not found.', 'NOT_FOUND');
  if (!shipment.trackingCode || !shipment.provider) {
    throw new ApiError(422, 'Shipment has no courier tracking reference yet.', 'PRECONDITION');
  }
  let adapter: ReturnType<typeof getCourier>;
  try {
    adapter = getCourier(shipment.provider.code);
  } catch {
    throw new ApiError(422, `Courier "${shipment.provider.code}" has no registered adapter — real onboarding required.`, 'COURIER_NOT_CONFIGURED');
  }

  const events = await adapter.syncTracking(shipment.trackingCode);
  const source: TrackingSource = adapter.sandbox ? 'SANDBOX' : 'COURIER_API';
  await prisma.$transaction(async (tx) => {
    for (const ev of events) {
      const when = new Date(ev.occurredAt);
      await tx.trackingEvent.create({
        data: {
          shipmentId: shipment.id,
          status: ev.status,
          location: ev.location ?? null,
          note: ev.note ?? (adapter.sandbox ? 'SANDBOX result — not real courier data' : null),
          source,
          occurredAt: Number.isNaN(when.getTime()) ? new Date() : when,
        },
      });
    }
  });
  return { appended: events.length, sandbox: adapter.sandbox };
}
