import 'server-only';
import type { CodCollection, CodReconciliation } from '@prisma/client';
import { prisma } from '../db';
import { ApiError } from '../api';
import { COD_STATUS, PAYMENT_METHOD, PAYMENT_STATUS, ROLE } from '../enums';
import { recordAudit } from '../audit';
import { recordDeliveredSubOrder } from '../finance-engine';
import { formatUSD } from '../money';
import { notifyAdmins, requireAdminUser } from './fulfillment';

/**
 * Cash-on-delivery lifecycle: courier collects → platform remits batch →
 * admin reconciles the batch against expected cash. Vendor revenue is only
 * posted to the ledger at RECONCILIATION time (recordDeliveredSubOrder is
 * gated on CodCollection.status = RECONCILED). Failed deliveries never
 * produce revenue: the collection stays AWAITING.
 */

export async function recordCollection(
  courierCode: string,
  shipmentId: string,
  collectedPaisa: number,
  deductionPaisa: number,
): Promise<CodCollection> {
  if (!Number.isInteger(collectedPaisa) || collectedPaisa < 0 || !Number.isInteger(deductionPaisa) || deductionPaisa < 0) {
    throw new ApiError(422, 'Collection amounts must be non-negative integer paisa.', 'VALIDATION');
  }
  const shipment = await prisma.shipment.findUnique({
    where: { id: shipmentId },
    include: { provider: true, vendorOrder: { include: { order: true } } },
  });
  if (!shipment) throw new ApiError(404, 'Shipment not found.', 'NOT_FOUND');
  if (!shipment.provider || shipment.provider.code !== courierCode) {
    throw new ApiError(403, 'Only the assigned courier may report this collection.', 'FORBIDDEN');
  }
  if (shipment.status !== 'DELIVERED') {
    throw new ApiError(422, 'Cash may only be collected for a DELIVERED shipment.', 'PRECONDITION');
  }
  const cod = await prisma.codCollection.findUnique({ where: { shipmentId } });
  if (!cod) throw new ApiError(404, 'No COD collection exists for this shipment.', 'NOT_FOUND');
  if (cod.status !== COD_STATUS.AWAITING) {
    throw new ApiError(422, `Collection already ${cod.status.toLowerCase()}.`, 'ILLEGAL_STATE');
  }

  const net = collectedPaisa - deductionPaisa;
  if (net < 0) throw new ApiError(422, 'Courier deduction exceeds collected amount.', 'VALIDATION');
  if (collectedPaisa > cod.amountDuePaisa) {
    throw new ApiError(422, `Collected amount exceeds the due ${formatUSD(cod.amountDuePaisa)}.`, 'OVER_COLLECTED');
  }
  const short = collectedPaisa < cod.amountDuePaisa;
  const status = short ? COD_STATUS.COLLECTED : COD_STATUS.REMITTED;
  const isCodOrder = shipment.vendorOrder.order.paymentMethod === PAYMENT_METHOD.COD;

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.codCollection.update({
      where: { id: cod.id },
      data: {
        status,
        amountCollectedPaisa: collectedPaisa,
        courierDeductionPaisa: deductionPaisa,
        netRemittedPaisa: net,
        remittedAt: new Date(),
      },
    });
    if (isCodOrder) {
      const payment = await tx.payment.findFirst({
        where: { orderId: shipment.vendorOrder.orderId, method: PAYMENT_METHOD.COD, status: { notIn: ['RECONCILED', 'REFUNDED', 'FAILED'] } },
        orderBy: { createdAt: 'desc' },
      });
      if (payment) await tx.payment.update({ where: { id: payment.id }, data: { status: 'COLLECTED' } });
      await tx.order.update({ where: { id: shipment.vendorOrder.orderId }, data: { paymentStatus: PAYMENT_STATUS.COLLECTED } });
      await tx.orderStatusEvent.create({
        data: {
          orderId: shipment.vendorOrder.orderId,
          field: 'PAYMENT',
          fromValue: 'UNPAID',
          toValue: 'COLLECTED',
          actorRole: 'SYSTEM',
          note: `COD ${collectedPaisa}p collected by ${courierCode} (deduction ${deductionPaisa}p)`,
        },
      });
    }
    return row;
  });

  if (short) {
    await notifyAdmins(prisma, {
      type: 'COD_SHORT',
      title: 'COD short collection',
      body: `${courierCode} collected ${formatUSD(collectedPaisa)} of ${formatUSD(cod.amountDuePaisa)} due for shipment ${shipment.trackingCode ?? shipment.id} (short ${formatUSD(cod.amountDuePaisa - collectedPaisa)}).`,
      link: '/admin/cod',
    });
  }
  await recordAudit({
    actorRole: 'SYSTEM',
    action: 'COD_COLLECTION_RECORDED',
    entityType: 'CodCollection',
    entityId: cod.id,
    meta: { courierCode, collectedPaisa, deductionPaisa, net, short },
  });
  return updated;
}

export type ReconcileResult = CodReconciliation & { posted: number; skipped: number };

export async function reconcile(
  adminUserId: string,
  collectionIds: string[],
  expectedPaisa: number,
  receivedPaisa: number,
  note?: string,
): Promise<ReconcileResult> {
  await requireAdminUser(adminUserId);
  const ids = [...new Set(collectionIds ?? [])];
  if (ids.length === 0) throw new ApiError(422, 'Select at least one COD collection to reconcile.', 'VALIDATION');
  if (!Number.isInteger(receivedPaisa) || receivedPaisa < 0) {
    throw new ApiError(422, 'Received amount must be a non-negative integer in paisa.', 'VALIDATION');
  }

  const collections = await prisma.codCollection.findMany({
    where: { id: { in: ids } },
    include: { shipment: { include: { provider: true } }, vendorOrder: { include: { order: true } } },
  });
  if (collections.length !== ids.length) throw new ApiError(422, 'One or more collections no longer exist.', 'NOT_FOUND');

  const courierCodes = new Set(collections.map((c) => c.shipment?.provider?.code ?? 'UNKNOWN'));
  if (courierCodes.size > 1) throw new ApiError(422, 'A batch may only contain collections from one courier.', 'MIXED_COURIER');
  for (const c of collections) {
    if (c.status !== COD_STATUS.COLLECTED && c.status !== COD_STATUS.REMITTED) {
      throw new ApiError(422, `Collection ${c.id} is ${c.status.toLowerCase()} — only COLLECTED/REMITTED batches can be reconciled.`, 'ILLEGAL_STATE');
    }
  }

  // Money is recomputed server-side; the caller-supplied expectation is audit info only.
  const expectedTotal = collections.reduce((a, c) => a + ((c.amountCollectedPaisa ?? 0) - c.courierDeductionPaisa), 0);
  const variancePaisa = expectedTotal - receivedPaisa;
  const period = new Date().toISOString().slice(0, 7); // YYYY-MM
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const reconciliation = await tx.codReconciliation.create({
      data: {
        period,
        courierCode: [...courierCodes][0],
        expectedPaisa: expectedTotal,
        receivedPaisa,
        variancePaisa,
        status: variancePaisa !== 0 ? 'DISPUTED' : 'BALANCED',
        note:
          note ??
          (Number.isInteger(expectedPaisa) && expectedPaisa !== expectedTotal
            ? `Caller expected ${expectedPaisa}p; server recomputed ${expectedTotal}p.`
            : null),
      },
    });

    await tx.codCollection.updateMany({
      where: { id: { in: collections.map((c) => c.id) } },
      data: { status: COD_STATUS.RECONCILED, reconciliationId: reconciliation.id },
    });

    let posted = 0;
    let skipped = 0;
    const orderIds = new Set(collections.map((c) => c.vendorOrder.orderId));
    for (const orderId of orderIds) {
      const payment = await tx.payment.findFirst({ where: { orderId, status: 'COLLECTED' }, orderBy: { createdAt: 'desc' } });
      if (payment) await tx.payment.update({ where: { id: payment.id }, data: { status: 'RECONCILED' } });
    }
    for (const c of collections) {
      // Gating check now passes: collections were flipped to RECONCILED in this same tx.
      const outcome = await recordDeliveredSubOrder(tx, c.vendorOrderId);
      if (outcome.posted) posted += 1;
      else skipped += 1;
    }
    return { reconciliation, posted, skipped };
  });

  if (variancePaisa !== 0) {
    await notifyAdmins(prisma, {
      type: 'COD_DISPUTED',
      title: 'COD reconciliation variance',
      body: `Batch ${result.reconciliation.id} (${[...courierCodes][0]}, ${collections.length} collections): expected ${formatUSD(expectedTotal)}, received ${formatUSD(receivedPaisa)} — variance ${formatUSD(Math.abs(variancePaisa))} ${variancePaisa > 0 ? 'short' : 'over'}. Marked DISPUTED.`,
      link: `/admin/cod/${result.reconciliation.id}`,
    });
  }
  await recordAudit({
    actorId: adminUserId,
    actorRole: ROLE.ADMIN,
    action: 'COD_RECONCILED',
    entityType: 'CodReconciliation',
    entityId: result.reconciliation.id,
    meta: { collectionIds: ids, expectedTotal, receivedPaisa, variancePaisa, posted: result.posted, skipped: result.skipped },
  });
  return { ...result.reconciliation, posted: result.posted, skipped: result.skipped };
}
