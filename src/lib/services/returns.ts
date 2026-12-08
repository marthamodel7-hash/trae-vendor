import 'server-only';
import type { ReturnRequest } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '../db';
import { ApiError } from '../api';
import { FULFILLMENT_STATUS, ORDER_STATUS, PAYMENT_METHOD, RETURN_STATUS, SETTINGS_KEYS } from '../enums';
import { notify } from '../notify';
import { recordAudit } from '../audit';
import { getSetting } from '../settings';
import { formatReturnNo } from '../ids';
import { recordRefund } from '../finance-engine';
import { applyBps } from '../money';
import { returnRequestSchema } from '../validation';
import { notifyAdmins, requireAdminUser, statusEvent } from './fulfillment';

/**
 * Returns & refunds. Money is NEVER taken from the client: refund amounts are
 * recomputed from OrderItem line totals, quantities and the sale-time
 * commission rate. Return windows are enforced against the shipment's real
 * deliveredAt timestamp.
 */

type ReturnRequestInput = z.infer<typeof returnRequestSchema>;

const RETURN_SEQUENCE_KEY = 'return.sequence';

/** Keys issued by POST /api/returns/evidence (private storage, whitelisted images). */
const EVIDENCE_KEY_PATTERN = /^return-evidence\/[A-Za-z0-9_-]{1,64}\/[a-f0-9]{8,32}\.(jpg|jpeg|png|webp)$/;

function mimeForExtension(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

function roundPaisa(value: number): number {
  if (!Number.isInteger(value) && !Number.isFinite(value)) {
    throw new ApiError(500, 'Monetary computation failed.', 'MATH');
  }
  return Math.round(value);
}

// ---------- customer: open a return ----------

export async function createReturnRequest(userId: string, input: ReturnRequestInput): Promise<ReturnRequest> {
  const voItem = await prisma.vendorOrderItem.findUnique({
    where: { orderItemId: input.orderItemId },
    include: {
      vendorOrder: {
        include: {
          order: { include: { items: true } },
          shipments: { where: { status: 'DELIVERED' }, orderBy: { deliveredAt: 'desc' } },
        },
      },
    },
  });
  if (!voItem || voItem.vendorOrder.order.userId !== userId) {
    throw new ApiError(404, 'Order item not found.', 'NOT_FOUND');
  }
  const vo = voItem.vendorOrder;
  const order = vo.order;
  const item = order.items.find((i) => i.id === input.orderItemId);
  if (!item) throw new ApiError(404, 'Order item not found.', 'NOT_FOUND');

  if (vo.fulfillmentStatus !== FULFILLMENT_STATUS.DELIVERED) {
    throw new ApiError(422, 'Only delivered items can be returned.', 'NOT_DELIVERED');
  }
  const deliveredAt = vo.shipments.find((s) => s.deliveredAt)?.deliveredAt ?? null;
  if (!deliveredAt) {
    throw new ApiError(422, 'Delivery date could not be verified for this sub-order.', 'NO_DELIVERY_RECORD');
  }

  const policyDays = (await getSetting<number>(SETTINGS_KEYS.RETURN_POLICY_DAYS)) ?? 7;
  const deadline = new Date(deliveredAt.getTime() + policyDays * 24 * 60 * 60 * 1000);
  if (Date.now() > deadline.getTime()) {
    throw new ApiError(422, `Return window closed — returns are accepted within ${policyDays} days of delivery.`, 'WINDOW_CLOSED');
  }

  // qty ≤ purchased − already refunded − still-open requests
  const openStatuses = [
    RETURN_STATUS.REQUESTED,
    RETURN_STATUS.UNDER_REVIEW,
    RETURN_STATUS.ADDITIONAL_INFO_REQUESTED,
    RETURN_STATUS.APPROVED,
    RETURN_STATUS.REFUND_INITIATED,
  ];
  const priorItems = await prisma.returnItem.findMany({
    where: { orderItemId: item.id, request: { status: { in: openStatuses } } },
    select: { quantity: true },
  });
  const claimed = priorItems.reduce((a, r) => a + r.quantity, 0);
  const available = item.quantity - item.refundedQuantity - claimed;
  if (input.quantity > available) {
    throw new ApiError(422, `Only ${Math.max(available, 0)} unit(s) of this item are returnable.`, 'BAD_QUANTITY');
  }

  for (const key of input.evidenceKeys ?? []) {
    if (!EVIDENCE_KEY_PATTERN.test(key)) {
      throw new ApiError(422, `Invalid evidence reference: ${key}`, 'VALIDATION');
    }
  }

  const request = await prisma.$transaction(async (tx) => {
    const row = await tx.platformSetting.findUnique({ where: { key: RETURN_SEQUENCE_KEY } });
    const seq = (row ? Number(JSON.parse(row.value)) : 0) + 1;
    await tx.platformSetting.upsert({
      where: { key: RETURN_SEQUENCE_KEY },
      update: { value: String(seq) },
      create: { key: RETURN_SEQUENCE_KEY, value: String(seq) },
    });

    const created = await tx.returnRequest.create({
      data: {
        returnNo: formatReturnNo(seq),
        orderId: order.id,
        vendorOrderId: vo.id,
        userId,
        status: RETURN_STATUS.REQUESTED,
        reasonCode: input.reasonCode,
        description: input.description ?? null,
        items: {
          create: [{ orderItemId: item.id, quantity: input.quantity, reason: input.reasonCode }],
        },
        evidence: {
          create: (input.evidenceKeys ?? []).map((key: string) => ({ storageKey: key, mime: mimeForExtension(key) })),
        },
      },
      include: { items: true, evidence: true },
    });

    // Sub-order-level marker only; master Order.status intentionally stays put.
    await statusEvent(tx, {
      orderId: order.id,
      field: 'FULFILLMENT',
      fromValue: FULFILLMENT_STATUS.DELIVERED,
      toValue: 'RETURN_REQUESTED',
      actorRole: 'CUSTOMER',
      actorId: userId,
      note: `${created.returnNo}: ${input.reasonCode} (${input.quantity}× ${item.titleSnapshot})`,
    });

    const purchaser = await tx.order.findUniqueOrThrow({ where: { id: order.id }, select: { userId: true } });
    await notify(tx, purchaser.userId, {
      type: 'RETURN_REQUESTED',
      title: 'Return requested',
      body: `We received return request ${created.returnNo}. Our team will review it shortly.`,
      link: `/account/returns/${created.id}`,
    });
    await notifyAdmins(tx, {
      type: 'RETURN_REQUESTED',
      title: 'New return request',
      body: `${created.returnNo} — ${input.quantity}× ${item.titleSnapshot} (${input.reasonCode}), order ${order.orderNo}.`,
      link: `/admin/returns/${created.id}`,
    });
    return created;
  });

  await recordAudit({
    actorId: userId,
    actorRole: 'CUSTOMER',
    action: 'RETURN_REQUESTED',
    entityType: 'ReturnRequest',
    entityId: request.id,
    meta: { orderItemId: item.id, quantity: input.quantity, reasonCode: input.reasonCode },
  });
  return request;
}

// ---------- admin: decide a return ----------

export type ReturnDecision = 'APPROVE' | 'REJECT' | 'REQUEST_INFO';

export async function adminDecideReturn(adminUserId: string, requestId: string, decision: ReturnDecision, note?: string): Promise<void> {
  await requireAdminUser(adminUserId);

  const req = await prisma.returnRequest.findUnique({
    where: { id: requestId },
    include: {
      items: true,
      order: { include: { payments: { orderBy: { createdAt: 'desc' } } } },
      vendorOrder: true,
    },
  });
  if (!req) throw new ApiError(404, 'Return request not found.', 'NOT_FOUND');
  if (![RETURN_STATUS.REQUESTED, RETURN_STATUS.UNDER_REVIEW, RETURN_STATUS.ADDITIONAL_INFO_REQUESTED].includes(req.status as never)) {
    throw new ApiError(422, `Return already ${req.status.toLowerCase()}.`, 'ALREADY_DECIDED');
  }

  if (decision === 'REQUEST_INFO') {
    await prisma.returnRequest.update({
      where: { id: req.id },
      data: { status: RETURN_STATUS.ADDITIONAL_INFO_REQUESTED, adminNote: note ?? null, decidedBy: adminUserId, decidedAt: new Date() },
    });
    await notify(prisma, req.userId, {
      type: 'RETURN_INFO_REQUESTED',
      title: 'More information needed',
      body: `Please add details/photos for return ${req.returnNo}. ${note ?? ''}`.trim(),
      link: `/account/returns/${req.id}`,
    });
    await recordAudit({ actorId: adminUserId, actorRole: 'ADMIN', action: 'RETURN_INFO_REQUESTED', entityType: 'ReturnRequest', entityId: req.id, meta: { note } });
    return;
  }

  if (decision === 'REJECT') {
    await prisma.$transaction(async (tx) => {
      await tx.returnRequest.update({
        where: { id: req.id },
        data: { status: RETURN_STATUS.REJECTED, adminNote: note ?? null, decidedBy: adminUserId, decidedAt: new Date() },
      });
      // The sub-order RETURN_REQUESTED marker reverts to DELIVERED. Master untouched.
      await statusEvent(tx, {
        orderId: req.orderId,
        field: 'FULFILLMENT',
        fromValue: 'RETURN_REQUESTED',
        toValue: FULFILLMENT_STATUS.DELIVERED,
        actorRole: 'ADMIN',
        actorId: adminUserId,
        note: `${req.returnNo} rejected: ${note ?? 'no reason given'}`,
      });
      await notify(tx, req.userId, {
        type: 'RETURN_REJECTED',
        title: 'Return declined',
        body: `Return ${req.returnNo} was declined. ${note ?? ''}`.trim(),
        link: `/account/returns/${req.id}`,
      });
    });
    await recordAudit({ actorId: adminUserId, actorRole: 'ADMIN', action: 'RETURN_REJECTED', entityType: 'ReturnRequest', entityId: req.id, meta: { note } });
    return;
  }

  // APPROVE — recompute refund amount server-side from OrderItem proportions.
  const isCod = req.order.paymentMethod === PAYMENT_METHOD.COD;
  const payment = req.order.payments.find((p) => ['VERIFIED', 'COLLECTED', 'RECONCILED'].includes(p.status));
  if (!payment) throw new ApiError(422, 'No settled payment to refund.', 'NO_PAYMENT');

  const orderItemIds = req.items.map((i) => i.orderItemId);
  const orderItems = await prisma.orderItem.findMany({ where: { id: { in: orderItemIds } } });
  let refundAmountPaisa = 0;
  for (const ri of req.items) {
    const oi = orderItems.find((o) => o.id === ri.orderItemId);
    if (!oi) throw new ApiError(422, 'Return references an item that is not on this order.', 'VALIDATION');
    const remaining = oi.quantity - oi.refundedQuantity;
    if (ri.quantity > remaining) {
      throw new ApiError(422, `Only ${Math.max(remaining, 0)} unit(s) of "${oi.titleSnapshot}" are still refundable.`, 'BAD_QUANTITY');
    }
    refundAmountPaisa += roundPaisa((oi.lineTotalPaisa * ri.quantity) / oi.quantity);
  }
  if (refundAmountPaisa <= 0) throw new ApiError(422, 'Computed refund amount is zero.', 'VALIDATION');

  await prisma.$transaction(async (tx) => {
    const refund = await tx.refund.create({
      data: {
        orderId: req.orderId,
        paymentId: payment.id,
        amountPaisa: refundAmountPaisa,
        // COD cash is effectively with the courier/platform already → settle on approval.
        // Prepaid money moves only when the bank transfer is recorded (completeRefund).
        status: isCod ? 'COMPLETED' : 'PROCESSING',
        reason: `${req.reasonCode}${note ? ` — ${note}` : ''}`,
        method: isCod ? 'ORIGINAL' : 'BANK_TRANSFER',
        processedBy: adminUserId,
        completedAt: isCod ? new Date() : null,
      },
    });

    for (const ri of req.items) {
      const oi = orderItems.find((o) => o.id === ri.orderItemId)!;
      await recordRefund(tx, {
        vendorOrderId: req.vendorOrderId,
        orderItemId: ri.orderItemId,
        quantity: ri.quantity,
        description: `Refund ${refundAmountPaisa}p on return ${req.returnNo} (${ri.quantity}× ${oi.titleSnapshot})`,
        refundId: refund.id,
      });
      await tx.orderItem.update({
        where: { id: ri.orderItemId },
        data: { refundedQuantity: { increment: ri.quantity } },
      });
    }

    if (req.vendorOrder.fulfillmentStatus === FULFILLMENT_STATUS.DELIVERED) {
      await tx.vendorOrder.update({ where: { id: req.vendorOrderId }, data: { fulfillmentStatus: FULFILLMENT_STATUS.RETURNED } });
      await statusEvent(tx, {
        orderId: req.orderId,
        field: 'FULFILLMENT',
        fromValue: FULFILLMENT_STATUS.DELIVERED,
        toValue: FULFILLMENT_STATUS.RETURNED,
        actorRole: 'ADMIN',
        actorId: adminUserId,
        note: `${req.returnNo} approved → refund ${refund.id}`,
      });
    }

    if (isCod) {
      const completedTotal = await tx.refund.aggregate({
        where: { orderId: req.orderId, status: 'COMPLETED' },
        _sum: { amountPaisa: true },
      });
      const fully = (completedTotal._sum.amountPaisa ?? 0) >= req.order.totalPaisa;
      await tx.order.update({
        where: { id: req.orderId },
        data: {
          paymentStatus: fully ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
          ...(fully ? { status: ORDER_STATUS.REFUNDED } : {}),
        },
      });
      if (fully) await tx.payment.update({ where: { id: payment.id }, data: { status: 'REFUNDED' } });
    }

    await tx.returnRequest.update({
      where: { id: req.id },
      data: {
        status: isCod ? RETURN_STATUS.COMPLETED : RETURN_STATUS.REFUND_INITIATED,
        refundId: refund.id,
        decidedBy: adminUserId,
        decidedAt: new Date(),
        adminNote: note ?? null,
      },
    });

    await notify(tx, req.userId, {
      type: 'RETURN_APPROVED',
      title: 'Return approved',
      body: isCod
        ? `Refund of the returned item value for ${req.returnNo} has been settled against your COD order.`
        : `Return ${req.returnNo} approved — a refund is processing and will be completed via bank transfer.`,
      link: `/account/returns/${req.id}`,
    });
  });

  await recordAudit({
    actorId: adminUserId,
    actorRole: 'ADMIN',
    action: 'RETURN_APPROVED',
    entityType: 'ReturnRequest',
    entityId: req.id,
    meta: { refundAmountPaisa, isCod, note },
  });
}

// ---------- admin: complete a refund (bank transfer recorded) ----------

export async function completeRefund(adminUserId: string, refundId: string, bankReference: string): Promise<void> {
  await requireAdminUser(adminUserId);
  const ref = (bankReference ?? '').trim();
  if (!ref) {
    throw new ApiError(400, 'refund cannot be completed without a recorded bank transfer reference', 'BANK_REFERENCE_REQUIRED');
  }

  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: { order: { select: { id: true, orderNo: true, userId: true, totalPaisa: true, paymentStatus: true, status: true } }, payment: true },
  });
  if (!refund) throw new ApiError(404, 'Refund not found.', 'NOT_FOUND');
  if (refund.status === 'COMPLETED') throw new ApiError(422, 'Refund already completed.', 'ALREADY_COMPLETED');
  if (!['REQUESTED', 'APPROVED', 'PROCESSING'].includes(refund.status)) {
    throw new ApiError(422, `Refund is ${refund.status.toLowerCase()} and cannot be completed.`, 'ILLEGAL_STATE');
  }

  await prisma.$transaction(async (tx) => {
    await tx.refund.update({
      where: { id: refund.id },
      data: { status: 'COMPLETED', bankReference: ref, processedBy: adminUserId, completedAt: new Date(), method: refund.method ?? 'BANK_TRANSFER' },
    });

    const totals = await tx.refund.aggregate({ where: { orderId: refund.orderId, status: 'COMPLETED' }, _sum: { amountPaisa: true } });
    const refundedTotal = totals._sum.amountPaisa ?? 0;
    const fully = refundedTotal >= refund.order.totalPaisa;

    await tx.payment.update({
      where: { id: refund.paymentId },
      data: fully ? { status: 'REFUNDED' } : {},
    });
    await tx.order.update({
      where: { id: refund.orderId },
      data: {
        paymentStatus: fully ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        ...(fully ? { status: ORDER_STATUS.REFUNDED } : {}),
      },
    });
    await statusEvent(tx, {
      orderId: refund.orderId,
      field: 'PAYMENT',
      fromValue: refund.order.paymentStatus,
      toValue: fully ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
      actorRole: 'ADMIN',
      actorId: adminUserId,
      note: `Refund ${refund.id} completed via bank transfer ${ref.slice(-4).padStart(ref.length, '•')}`,
    });

    await tx.returnRequest.updateMany({ where: { refundId: refund.id }, data: { status: RETURN_STATUS.COMPLETED } });

    await notify(tx, refund.order.userId, {
      type: 'REFUND_COMPLETED',
      title: 'Refund completed',
      body: `Your refund for order ${refund.order.orderNo} has been transferred (reference …${ref.slice(-4)}).`,
      link: `/account/orders/${refund.orderId}`,
    });
  });

  await recordAudit({
    actorId: adminUserId,
    actorRole: 'ADMIN',
    action: 'REFUND_COMPLETED',
    entityType: 'Refund',
    entityId: refund.id,
    meta: { amountPaisa: refund.amountPaisa, bankReference: ref },
  });
}

/** Commission sanity helper reused by admin-facing previews (read-only). */
export function expectedCommissionPaisa(lineTotalPaisa: number, refundedQty: number, purchasedQty: number, bps: number): number {
  const share = roundPaisa((lineTotalPaisa * refundedQty) / purchasedQty);
  return applyBps(share, bps);
}
