import 'server-only';
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from './db';
import { LEDGER_TYPE, PAYMENT_METHOD, COD_STATUS } from './enums';
import { applyBps } from './money';
import { getSetting } from './settings';
import { SETTINGS_KEYS } from './enums';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaClient;

/** Commission resolution: vendor-specific rate wins over active platform rule. */
export async function resolveCommissionBps(db: Db, vendorProfile: { commissionBps: number | null }): Promise<number> {
  if (vendorProfile.commissionBps != null) return vendorProfile.commissionBps;
  const rule = await db.commissionRule.findFirst({
    where: { scope: 'PLATFORM', active: true },
    orderBy: { effectiveFrom: 'desc' },
  });
  if (rule) return rule.rateBps;
  return (await getSetting<number>(SETTINGS_KEYS.COMMISSION_DEFAULT_BPS)) ?? 1000;
}

/** Immutable ledger posting. Credits positive, debits negative, paisa integers. */
export async function postLedger(
  db: Db,
  entry: {
    vendorId: string;
    entryType: (typeof LEDGER_TYPE)[keyof typeof LEDGER_TYPE];
    amountPaisa: number;
    description: string;
    orderId?: string | null;
    vendorOrderId?: string | null;
    reference?: string | null;
    settleEligibleAt?: Date | null;
    settled?: boolean;
    payoutRequestId?: string | null;
    reversalOfId?: string | null;
  },
) {
  return db.ledgerEntry.create({
    data: {
      vendorId: entry.vendorId,
      entryType: entry.entryType,
      amountPaisa: entry.amountPaisa,
      direction: entry.amountPaisa >= 0 ? 'CREDIT' : 'DEBIT',
      description: entry.description,
      orderId: entry.orderId ?? null,
      vendorOrderId: entry.vendorOrderId ?? null,
      reference: entry.reference ?? null,
      settleEligibleAt: entry.settleEligibleAt ?? null,
      settled: entry.settled ?? false,
      payoutRequestId: entry.payoutRequestId ?? null,
      reversalOfId: entry.reversalOfId ?? null,
    },
  });
}

/**
 * Post SALE + COMMISSION for a delivered vendor sub-order.
 * Idempotent: skips if ledger already has a SALE entry for this sub-order.
 * COD revenue is only posted once the collection is RECONCILED — placement never counts as revenue.
 */
export async function recordDeliveredSubOrder(
  tx: Tx,
  vendorOrderId: string,
): Promise<{ posted: boolean; reason?: string }> {
  const existing = await tx.ledgerEntry.findFirst({ where: { vendorOrderId, entryType: LEDGER_TYPE.SALE } });
  if (existing) return { posted: false, reason: 'ALREADY_POSTED' };

  const vo = await tx.vendorOrder.findUniqueOrThrow({
    where: { id: vendorOrderId },
    include: { order: true, vendor: true },
  });

  if (vo.order.paymentMethod === PAYMENT_METHOD.COD) {
    const cod = await tx.codCollection.findFirst({ where: { vendorOrderId } });
    if (!cod || cod.status !== COD_STATUS.RECONCILED) {
      return { posted: false, reason: 'COD_NOT_RECONCILED' };
    }
  }

  const bps = await resolveCommissionBps(tx, { commissionBps: vo.vendor.commissionBps });
  const excludeShipping = await getSetting<boolean>(SETTINGS_KEYS.COMMISSION_EXCLUDE_SHIPPING);
  // Commission base: eligible net product value (line totals already discount-adjusted at checkout).
  const basePaisa = excludeShipping ? vo.itemsTotalPaisa : vo.itemsTotalPaisa + vo.shippingPaisa;
  const commissionPaisa = applyBps(basePaisa, bps);
  const windowDays = (await getSetting<number>(SETTINGS_KEYS.SETTLEMENT_RETURN_WINDOW_DAYS)) ?? 7;
  const settleEligibleAt = new Date(Date.now() + windowDays * 24 * 60 * 60 * 1000);

  await postLedger(tx, {
    vendorId: vo.vendorId,
    entryType: LEDGER_TYPE.SALE,
    amountPaisa: basePaisa,
    description: `Sale for ${vo.vendorOrderNo} (order ${vo.order.orderNo})`,
    orderId: vo.orderId,
    vendorOrderId: vo.id,
    reference: `rateBps=${bps}`,
    settleEligibleAt,
  });
  await postLedger(tx, {
    vendorId: vo.vendorId,
    entryType: LEDGER_TYPE.COMMISSION,
    amountPaisa: -commissionPaisa,
    description: `Platform commission ${bps / 100}% on ${vo.vendorOrderNo}`,
    orderId: vo.orderId,
    vendorOrderId: vo.id,
    reference: `rateBps=${bps};base=${basePaisa}`,
    settleEligibleAt,
  });
  return { posted: true };
}

/** Refund adjustment: debit net product value + credit back the commission for refunded quantity. */
export async function recordRefund(
  tx: Tx,
  args: { vendorOrderId: string; orderItemId: string; quantity: number; description: string; refundId?: string },
): Promise<void> {
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: args.orderItemId } });
  const vo = await tx.vendorOrder.findUniqueOrThrow({ where: { id: args.vendorOrderId } });

  const sharePaisa = Math.round((item.lineTotalPaisa * args.quantity) / item.quantity);
  const commissionPaisa = applyBps(sharePaisa, item.commissionBps);

  await postLedger(tx, {
    vendorId: vo.vendorId,
    entryType: LEDGER_TYPE.REFUND,
    amountPaisa: -sharePaisa,
    description: args.description,
    orderId: item.orderId,
    vendorOrderId: vo.id,
    reference: args.refundId ? `refund=${args.refundId}` : null,
  });
  await postLedger(tx, {
    vendorId: vo.vendorId,
    entryType: LEDGER_TYPE.COMMISSION,
    amountPaisa: commissionPaisa, // credit back commission on refunded value
    description: `Commission reversed for refunded ${args.quantity} × ${item.titleSnapshot}`,
    orderId: item.orderId,
    vendorOrderId: vo.id,
    reference: args.refundId ? `refund=${args.refundId}` : null,
    reversalOfId: null,
  });
}

export type VendorBalanceSummary = {
  grossSalesPaisa: number;
  commissionPaisa: number;
  refundsPaisa: number;
  adjustmentsPaisa: number;
  netPaisa: number;
  eligiblePaisa: number;
  pendingPayoutRequestedPaisa: number;
  paidOutPaisa: number;
};

/** Derives all balances from the ledger — never a mutable balance field. */
export async function vendorBalanceSummary(db: Db, vendorId: string): Promise<VendorBalanceSummary> {
  const entries = await db.ledgerEntry.findMany({ where: { vendorId } });
  const sum = (pred: (e: (typeof entries)[number]) => boolean) => entries.filter(pred).reduce((a, e) => a + e.amountPaisa, 0);
  const now = new Date();

  const grossSalesPaisa = sum((e) => e.entryType === LEDGER_TYPE.SALE);
  const commissionPaisa = -sum((e) => e.entryType === LEDGER_TYPE.COMMISSION);
  const refundsPaisa = -sum((e) => e.entryType === LEDGER_TYPE.REFUND || e.entryType === LEDGER_TYPE.RETURN);
  const adjustmentsPaisa = sum((e) =>
    [LEDGER_TYPE.ADJUSTMENT, LEDGER_TYPE.SHIPPING_ADJUSTMENT, LEDGER_TYPE.CANCELLATION, LEDGER_TYPE.COD_RECONCILIATION].includes(
      e.entryType as never,
    ),
  );
  const paidOutPaisa = -sum((e) => e.entryType === LEDGER_TYPE.PAYOUT || e.entryType === LEDGER_TYPE.PAYOUT_REVERSAL) || 0;
  const netPaisa = grossSalesPaisa - commissionPaisa - refundsPaisa + adjustmentsPaisa - paidOutPaisa;

  const eligibleAtOrBefore = (e: (typeof entries)[number]) => !e.settleEligibleAt || e.settleEligibleAt <= now;
  const eligiblePaisaBase = entries.filter((e) => e.entryType !== LEDGER_TYPE.PAYOUT && e.entryType !== LEDGER_TYPE.PAYOUT_REVERSAL && eligibleAtOrBefore(e)).reduce((a, e) => a + e.amountPaisa, 0);

  const openRequests = await db.payoutRequest.findMany({
    where: { vendorId, status: { in: ['REQUESTED', 'APPROVED'] } },
    select: { amountPaisa: true },
  });
  const pendingPayoutRequestedPaisa = openRequests.reduce((a, r) => a + r.amountPaisa, 0);

  return {
    grossSalesPaisa,
    commissionPaisa,
    refundsPaisa,
    adjustmentsPaisa,
    netPaisa,
    eligiblePaisa: Math.max(eligiblePaisaBase - paidOutPaisa - pendingPayoutRequestedPaisa, eligiblePaisaBase < 0 ? eligiblePaisaBase : 0),
    pendingPayoutRequestedPaisa,
    paidOutPaisa,
  };
}
