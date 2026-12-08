import 'server-only';
import type { PayoutRequest, Prisma } from '@prisma/client';
import { prisma } from '../db';
import { ApiError } from '../api';
import { LEDGER_TYPE, PAYOUT_STATUS } from '../enums';
import { notify } from '../notify';
import { recordAudit } from '../audit';
import { postLedger, vendorBalanceSummary } from '../finance-engine';
import { maskSecret } from '../crypto';
import { formatUSD } from '../money';
import { notifyAdmins, requireAdminUser } from './fulfillment';

/**
 * Vendor payouts. Balances are derived from the immutable ledger
 * (vendorBalanceSummary) — a payout can never exceed the ELIGIBLE balance
 * recomputed server-side at request time. Completion requires a recorded bank
 * transfer reference and posts the PAYOUT debit ledger entry.
 */

async function requireVendorProfile(vendorUserId: string) {
  const profile = await prisma.vendorProfile.findUnique({ where: { userId: vendorUserId } });
  if (!profile) throw new ApiError(403, 'Vendor profile not found for this account.', 'FORBIDDEN');
  return profile;
}

/** Serialize reservation and completion against the same vendor; Prisma binds the id. */
async function lockVendorPayouts(tx: Prisma.TransactionClient, vendorId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "VendorProfile" WHERE "id" = ${vendorId} FOR UPDATE`;
}

export async function requestPayout(vendorUserId: string, amountPaisa: number): Promise<PayoutRequest> {
  const profile = await requireVendorProfile(vendorUserId);
  if (!Number.isInteger(amountPaisa) || amountPaisa <= 0) {
    throw new ApiError(422, 'Payout amount must be a positive integer in paisa.', 'VALIDATION');
  }

  const { payout, eligibleAtRequest } = await prisma.$transaction(async (tx) => {
    await lockVendorPayouts(tx, profile.id);
    const summary = await vendorBalanceSummary(tx, profile.id);
    if (amountPaisa > summary.eligiblePaisa) {
      throw new ApiError(
        422,
        `Payout exceeds eligible balance (${formatUSD(Math.max(summary.eligiblePaisa, 0))}). Settlement windows and outstanding refunds reduce what can be withdrawn.`,
        'EXCEEDS_ELIGIBLE',
        { eligiblePaisa: summary.eligiblePaisa, requestedPaisa: amountPaisa },
      );
    }

    const payout = await tx.payoutRequest.create({
      data: { vendorId: profile.id, amountPaisa, status: PAYOUT_STATUS.REQUESTED },
    });
    return { payout, eligibleAtRequest: summary.eligiblePaisa };
  }, { isolationLevel: 'ReadCommitted' });

  await notifyAdmins(prisma, {
    type: 'PAYOUT_REQUESTED',
    title: 'New payout request',
    body: `${profile.storeName} requested a payout of ${formatUSD(amountPaisa)} (${payout.id}).`,
    link: `/admin/payouts/${payout.id}`,
  });
  await notify(prisma, vendorUserId, {
    type: 'PAYOUT_REQUESTED',
    title: 'Payout requested',
    body: `Your payout request for ${formatUSD(amountPaisa)} is pending admin approval.`,
    link: '/vendor/payouts',
  });
  await recordAudit({
    actorId: vendorUserId,
    actorRole: 'VENDOR',
    action: 'PAYOUT_REQUESTED',
    entityType: 'PayoutRequest',
    entityId: payout.id,
    meta: { amountPaisa, eligibleAtRequest },
  });
  return payout;
}

async function loadPayout(payoutId: string, db: Prisma.TransactionClient = prisma) {
  const payout = await db.payoutRequest.findUnique({
    where: { id: payoutId },
    include: { vendor: { include: { user: { select: { id: true, name: true } } } } },
  });
  if (!payout) throw new ApiError(404, 'Payout request not found.', 'NOT_FOUND');
  return payout;
}

export async function authorizePayout(adminUserId: string, payoutId: string): Promise<void> {
  await requireAdminUser(adminUserId);
  const payout = await loadPayout(payoutId);
  if (payout.status !== PAYOUT_STATUS.REQUESTED) {
    throw new ApiError(422, `Payout is ${payout.status.toLowerCase()} — only REQUESTED payouts can be approved.`, 'ILLEGAL_STATE');
  }

  await prisma.payoutRequest.update({
    where: { id: payout.id },
    data: { status: PAYOUT_STATUS.APPROVED, decidedBy: adminUserId, decidedAt: new Date() },
  });
  await notify(prisma, payout.vendor.user.id, {
    type: 'PAYOUT_APPROVED',
    title: 'Payout approved',
    body: `Your payout of ${formatUSD(payout.amountPaisa)} was approved and is queued for bank transfer.`,
    link: '/vendor/payouts',
  });
  await recordAudit({
    actorId: adminUserId,
    actorRole: 'ADMIN',
    action: 'PAYOUT_APPROVED',
    entityType: 'PayoutRequest',
    entityId: payout.id,
    meta: { amountPaisa: payout.amountPaisa },
  });
}

export async function completePayout(adminUserId: string, payoutId: string, bankReference: string): Promise<void> {
  await requireAdminUser(adminUserId);
  const ref = (bankReference ?? '').trim();
  if (!ref) {
    throw new ApiError(400, 'payout cannot be completed without a recorded bank transfer reference', 'BANK_REFERENCE_REQUIRED');
  }
  const { vendorId } = await loadPayout(payoutId);
  const payout = await prisma.$transaction(async (tx) => {
    // Keep the reservation-to-debit transition out of requestPayout's balance reads.
    await lockVendorPayouts(tx, vendorId);
    const payout = await loadPayout(payoutId, tx);
    if (payout.status !== PAYOUT_STATUS.APPROVED) {
      throw new ApiError(422, `Payout is ${payout.status.toLowerCase()} — only APPROVED payouts can be completed.`, 'ILLEGAL_STATE');
    }

    // PAYOUT debit against the vendor ledger — settled immediately (money left the platform).
    await postLedger(tx, {
      vendorId: payout.vendorId,
      entryType: LEDGER_TYPE.PAYOUT,
      amountPaisa: -payout.amountPaisa,
      description: `Payout ${payout.id} — bank transfer ref …${ref.slice(-4)}`,
      reference: ref,
      payoutRequestId: payout.id,
      settled: true,
    });
    await tx.payoutRequest.update({
      where: { id: payout.id },
      data: { status: PAYOUT_STATUS.COMPLETED, bankReference: ref, completedAt: new Date(), decidedBy: payout.decidedBy ?? adminUserId, decidedAt: payout.decidedAt ?? new Date() },
    });
    await notify(tx, payout.vendor.user.id, {
      type: 'PAYOUT_COMPLETED',
      title: 'Payout sent',
      body: `${formatUSD(payout.amountPaisa)} was transferred to your bank account (reference ${maskSecret(ref)}).`,
      link: '/vendor/payouts',
    });
    return payout;
  }, { isolationLevel: 'ReadCommitted' });

  await recordAudit({
    actorId: adminUserId,
    actorRole: 'ADMIN',
    action: 'PAYOUT_COMPLETED',
    entityType: 'PayoutRequest',
    entityId: payout.id,
    // Store full ref server-side; client responses must mask (never return raw).
    meta: { amountPaisa: payout.amountPaisa, bankReference: maskSecret(ref) },
  });
}

export async function rejectPayout(adminUserId: string, payoutId: string, note?: string): Promise<void> {
  await requireAdminUser(adminUserId);
  const payout = await loadPayout(payoutId);
  if (![PAYOUT_STATUS.REQUESTED, PAYOUT_STATUS.APPROVED].includes(payout.status as never)) {
    throw new ApiError(422, `Payout is ${payout.status.toLowerCase()} and can no longer be rejected.`, 'ILLEGAL_STATE');
  }

  await prisma.payoutRequest.update({
    where: { id: payout.id },
    data: { status: PAYOUT_STATUS.REJECTED, note: note ?? null, decidedBy: adminUserId, decidedAt: new Date() },
  });
  await notify(prisma, payout.vendor.user.id, {
    type: 'PAYOUT_REJECTED',
    title: 'Payout rejected',
    body: `Your payout request for ${formatUSD(payout.amountPaisa)} was rejected. ${note ?? ''}`.trim(),
    link: '/vendor/payouts',
  });
  await recordAudit({ actorId: adminUserId, actorRole: 'ADMIN', action: 'PAYOUT_REJECTED', entityType: 'PayoutRequest', entityId: payout.id, meta: { note } });
}
