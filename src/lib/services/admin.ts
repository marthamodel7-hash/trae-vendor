import 'server-only';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { ApiError } from '@/lib/api';
import { recordAudit } from '@/lib/audit';
import { notify } from '@/lib/notify';
import { getSetting, setSetting } from '@/lib/settings';
import { isBlobConfigured, getPrivateBlob } from '@/lib/blob';
import { SETTINGS_KEYS, FULFILLMENT_STATUS, LEDGER_TYPE, ORDER_STATUS, PAYMENT_METHOD, PAYMENT_STATUS, PRODUCT_STATUS, ROLE, SHIPMENT_STATUS, USER_STATUS, VENDOR_STATUS, VERSION_STATUS } from '@/lib/enums';
import { slugify, uniqueSlug } from '@/lib/ids';
import { postLedger, recordDeliveredSubOrder } from '@/lib/finance-engine';
import { adminDecideReturn as returnsAdminDecideReturn, completeRefund as returnsCompleteRefund } from '@/lib/services/returns';
import { authorizePayout as payoutAuthorize, completePayout as payoutComplete, rejectPayout as payoutReject } from '@/lib/services/payout';
import { recordCollection as codRecordCollection, reconcile as codReconcile } from '@/lib/services/cod';
import { advanceShipment, type ShipmentStatusValue } from '@/lib/services/fulfillment';

/**
 * Admin domain service.
 *
 * Returns/refund/payout/COD operations DELEGATE to the shared contract services
 * (src/lib/services/{returns,payout,cod}.ts). The thin wrappers here keep the
 * admin-route signatures stable, preserve admin-portal-only guards and vendor
 * notifications the shared services don't own, and leave audit logging to the
 * delegated service (each shared op calls recordAudit; notify runs for the
 * parties each service owns).
 * Admin-only operations (applications, product moderation, payment verification,
 * suspension, categories, settings, commission rules, admin order cancel /
 * sub-order force) stay in this file.
 */

// ------------------------------------------------------------------
// Audit helper
// ------------------------------------------------------------------

export async function adminAudit(
  admin: { id: string; role: string },
  args: { action: string; entityType: string; entityId?: string | null; meta?: unknown; ip?: string | null },
): Promise<void> {
  await recordAudit({
    actorId: admin.id,
    actorRole: admin.role === ROLE.SUPER_ADMIN ? ROLE.SUPER_ADMIN : ROLE.ADMIN,
    action: args.action,
    entityType: args.entityType,
    entityId: args.entityId ?? null,
    meta: args.meta,
    ip: args.ip ?? null,
  });
}

function metaObj(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return (v as Record<string, unknown>) ?? {};
}

// ------------------------------------------------------------------
// Private document streaming (vendor docs, payment proof, return evidence)
// ------------------------------------------------------------------

const DOC_ENTITY_TABLES = {
  vendor: {
    find: (id: string) => prisma.vendorDocument.findUnique({ where: { id } }),
    entityType: 'VendorDocument',
  },
  payment: {
    find: async (id: string) => {
      const p = await prisma.payment.findUnique({ where: { id }, include: { order: { select: { id: true, orderNo: true, userId: true } } } });
      return p ? { id: p.id, storageKey: p.proofKey, fileName: `proof-${p.order.orderNo}`, mime: 'image/png', entityType: 'PaymentProof', userId: p.order.userId, orderId: p.order.id, orderNo: p.order.orderNo } : null;
    },
    entityType: 'Payment',
  },
  return: {
    find: async (id: string) => {
      const r = await prisma.returnEvidence.findUnique({ where: { id }, include: { request: { select: { userId: true, returnNo: true } } } });
      return r ? { id: r.id, storageKey: r.storageKey, fileName: `evidence-${r.request.returnNo}`, mime: r.mime, entityType: 'ReturnEvidence', userId: r.request.userId } : null;
    },
    entityType: 'ReturnEvidence',
  },
} as const;

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
};
const PRIVATE_STORAGE_KEY_RE = /^(?:[a-z0-9-]+\/)*[a-f0-9]{8,40}\.(jpg|jpeg|png|webp|pdf)$/;

function mimeForKey(key: string, fallback: string | null | undefined): string {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? fallback ?? 'application/octet-stream';
}

export type AdminDocKind = keyof typeof DOC_ENTITY_TABLES;

export async function getAdminDocument(kind: AdminDocKind, id: string) {
  const table = DOC_ENTITY_TABLES[kind];
  const rec = (await table.find(id)) as { id: string; storageKey: string | null; fileName: string | null; mime: string; userId?: string } | null;
  if (!rec) throw new ApiError(404, 'Document not found.', 'NOT_FOUND');
  if (!rec.storageKey) throw new ApiError(404, 'Document has no stored file.', 'NO_FILE');
  if (!PRIVATE_STORAGE_KEY_RE.test(rec.storageKey)) throw new ApiError(400, 'Invalid document path.', 'BAD_PATH');

  if (isBlobConfigured('private')) {
    const blob = await getPrivateBlob(rec.storageKey);
    if (!blob || blob.statusCode !== 200 || !blob.stream) {
      throw new ApiError(404, 'Document file missing from storage.', 'FILE_MISSING');
    }
    const buffer = Buffer.from(await new Response(blob.stream).arrayBuffer());
    return {
      buffer,
      mime: blob.blob.contentType || mimeForKey(rec.storageKey, rec.mime),
      fileName: rec.fileName ?? 'document',
      meta: rec,
    };
  }

  // containment guard against traversal
  const base = path.resolve(process.cwd(), 'storage', 'private');
  const full = path.resolve(base, rec.storageKey);
  if (!full.startsWith(base)) throw new ApiError(400, 'Invalid document path.', 'BAD_PATH');
  let buf: Buffer;
  try {
    buf = await fs.readFile(full);
  } catch {
    throw new ApiError(404, 'Document file missing from storage.', 'FILE_MISSING');
  }
  return { buffer: buf, mime: mimeForKey(rec.storageKey, rec.mime), fileName: rec.fileName ?? 'document', meta: rec };
}

// ------------------------------------------------------------------
// Vendor application decisions (approve / reject / request corrections)
// ------------------------------------------------------------------

export type ApplicationDecision = 'APPROVE' | 'REJECT' | 'REQUEST_CORRECTIONS';

export async function decideVendorApplication(
  admin: { id: string; role: string },
  applicationId: string,
  decision: ApplicationDecision,
  reasonOrNote: string | undefined,
  ip?: string | null,
): Promise<void> {
  const app = await prisma.vendorApplication.findUnique({
    where: { id: applicationId },
    include: { vendor: { include: { user: true } } },
  });
  if (!app) throw new ApiError(404, 'Application not found.', 'NOT_FOUND');
  if (app.status !== 'PENDING' && app.status !== 'RESUBMITTED') throw new ApiError(409, 'This application has already been decided.', 'ALREADY_DECIDED');
  if ((decision === 'REJECT' || decision === 'REQUEST_CORRECTIONS') && !reasonOrNote?.trim()) {
    throw new ApiError(422, 'A reason/note is required for this decision.', 'REASON_REQUIRED');
  }

  const mapStatus = { APPROVE: 'APPROVED', REJECT: 'REJECTED', REQUEST_CORRECTIONS: 'CORRECTIONS_REQUESTED' } as const;
  const actionMap = { APPROVE: 'APPROVED', REJECT: 'REJECTED', REQUEST_CORRECTIONS: 'CORRECTIONS_REQUESTED' } as const;
  const newStatus = mapStatus[decision];

  await prisma.$transaction(async (tx) => {
    await tx.vendorApplication.update({
      where: { id: app.id },
      data: { status: newStatus, reviewNote: reasonOrNote ?? null, decidedBy: admin.id, decidedAt: new Date(), correctionsRequestedAt: decision === 'REQUEST_CORRECTIONS' ? new Date() : null },
    });
    await tx.vendorApplicationReview.create({
      data: { applicationId: app.id, action: actionMap[decision], reason: reasonOrNote ?? null, reviewerId: admin.id },
    });
    await tx.vendorProfile.update({
      where: { id: app.vendorId },
      data: { status: newStatus, reviewNote: reasonOrNote ?? null, approvedAt: decision === 'APPROVE' ? new Date() : null },
    });
    if (decision === 'APPROVE') {
      await tx.user.update({ where: { id: app.vendor.userId }, data: { status: USER_STATUS.ACTIVE } });
    }
    const title = decision === 'APPROVE' ? 'Vendor application approved' : decision === 'REJECT' ? 'Vendor application rejected' : 'Corrections requested on your application';
    const body =
      decision === 'APPROVE'
        ? 'Your store has been approved. You can now manage products and receive orders.'
        : `TRAЕ review: ${reasonOrNote ?? 'No additional note provided.'}`;
    await notify(tx, app.vendor.userId, { type: 'VENDOR_APPLICATION', title, body, link: '/vendor/application' });

    // Vendor approval does not replace independent product moderation.
    if (decision !== 'APPROVE') {
      await tx.product.updateMany({
        where: { applicationId: app.id, status: PRODUCT_STATUS.PENDING },
        data: { status: decision === 'REJECT' ? PRODUCT_STATUS.REJECTED : PRODUCT_STATUS.DRAFT, rejectionReason: reasonOrNote ?? 'Application decision cascade' },
      });
    }
  });

  await adminAudit(admin, { action: `VENDOR_APPLICATION_${actionMap[decision]}`, entityType: 'VendorApplication', entityId: app.id, meta: { decision, reason: reasonOrNote, vendorId: app.vendorId }, ip });
}

/** Independent per-product moderation inside a pending application. */
export async function moderateApplicationProduct(
  admin: { id: string; role: string },
  productId: string,
  decision: 'APPROVE' | 'REJECT' | 'REQUEST_CORRECTIONS',
  reason?: string,
  ip?: string | null,
): Promise<void> {
  const product = await prisma.product.findUnique({ where: { id: productId }, include: { vendor: { select: { userId: true } } } });
  if (!product) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');
  if (!product.applicationId) throw new ApiError(422, 'Product is not part of an application.', 'NOT_IN_APPLICATION');
  if ((decision === 'REJECT' || decision === 'REQUEST_CORRECTIONS') && !reason?.trim()) {
    throw new ApiError(422, 'A reason is required when rejecting or requesting corrections.', 'REASON_REQUIRED');
  }
  const toStatus = decision === 'APPROVE' ? PRODUCT_STATUS.PUBLISHED : decision === 'REJECT' ? PRODUCT_STATUS.REJECTED : PRODUCT_STATUS.DRAFT;
  await prisma.$transaction(async (tx) => {
    await tx.product.update({ where: { id: product.id }, data: { status: toStatus, rejectionReason: decision === 'APPROVE' ? null : reason ?? null, publishedAt: decision === 'APPROVE' ? new Date() : product.publishedAt } });
    await notify(tx, product.vendor.userId, {
      type: 'PRODUCT_MODERATION',
      title: decision === 'APPROVE' ? `Product approved: ${product.title}` : decision === 'REJECT' ? `Product rejected: ${product.title}` : `Corrections requested: ${product.title}`,
      body: decision === 'APPROVE' ? 'Your product is now live on the storefront.' : reason ?? '',
      link: '/vendor/products',
    });
  });
  await adminAudit(admin, { action: `APPLICATION_PRODUCT_${decision}`, entityType: 'Product', entityId: product.id, meta: { decision, reason, applicationId: product.applicationId }, ip });
}

// ------------------------------------------------------------------
// Vendor suspend / reactivate, customer suspend / reactivate
// ------------------------------------------------------------------

export async function setVendorSuspension(admin: { id: string; role: string }, vendorId: string, suspended: boolean, ip?: string | null) {
  const vendor = await prisma.vendorProfile.findUnique({ where: { id: vendorId }, include: { user: { select: { id: true } } } });
  if (!vendor) throw new ApiError(404, 'Vendor not found.', 'NOT_FOUND');
  if (vendor.status === 'PENDING') throw new ApiError(409, 'Pending vendors are handled through the applications queue.', 'PENDING_VENDOR');
  const status = suspended ? VENDOR_STATUS.SUSPENDED : VENDOR_STATUS.APPROVED;
  await prisma.$transaction(async (tx) => {
    await tx.vendorProfile.update({ where: { id: vendor.id }, data: { status } });
    await notify(tx, vendor.user.id, {
      type: 'VENDOR_STATUS',
      title: suspended ? 'Your store has been suspended' : 'Your store has been reactivated',
      body: suspended ? 'Your store was suspended by platform moderation. Customers can no longer see your products. Contact support for details.' : 'Your store is visible to customers again.',
      link: '/vendor',
    });
  });
  await adminAudit(admin, { action: suspended ? 'VENDOR_SUSPENDED' : 'VENDOR_REACTIVATED', entityType: 'VendorProfile', entityId: vendor.id, meta: { status }, ip });
}

export async function setCustomerSuspension(admin: { id: string; role: string }, userId: string, suspended: boolean, ip?: string | null) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, status: true } });
  if (!user) throw new ApiError(404, 'Customer not found.', 'NOT_FOUND');
  if (user.role === ROLE.ADMIN || user.role === ROLE.SUPER_ADMIN) throw new ApiError(403, 'Cannot suspend platform staff.', 'FORBIDDEN');
  const status = suspended ? USER_STATUS.SUSPENDED : USER_STATUS.ACTIVE;
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { status } });
    if (suspended) await tx.session.deleteMany({ where: { userId: user.id } });
    await notify(tx, user.id, { type: 'ACCOUNT_STATUS', title: suspended ? 'Account suspended' : 'Account reactivated', body: suspended ? 'Your account was suspended by platform moderation.' : 'Welcome back — your account is active again.', link: '/account' });
  });
  await adminAudit(admin, { action: suspended ? 'CUSTOMER_SUSPENDED' : 'CUSTOMER_REACTIVATED', entityType: 'User', entityId: user.id, meta: { status }, ip });
}

// ------------------------------------------------------------------
// Product & ProductVersion moderation
// ------------------------------------------------------------------

export async function decideProduct(admin: { id: string; role: string }, productId: string, decision: 'PUBLISH' | 'REJECT' | 'ARCHIVE', reason?: string, ip?: string | null) {
  const product = await prisma.product.findUnique({ where: { id: productId }, include: { vendor: { select: { userId: true } }, versions: { where: { status: VERSION_STATUS.PENDING } } } });
  if (!product) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');
  let toStatus: string;
  if (decision === 'PUBLISH') {
    if (product.status !== PRODUCT_STATUS.PENDING && product.status !== PRODUCT_STATUS.REJECTED) throw new ApiError(409, 'Only pending or rejected products can be published.', 'BAD_STATUS');
    toStatus = PRODUCT_STATUS.PUBLISHED;
  } else if (decision === 'REJECT') {
    if (!reason?.trim()) throw new ApiError(422, 'A rejection reason is required.', 'REASON_REQUIRED');
    if (product.status !== PRODUCT_STATUS.PENDING) throw new ApiError(409, 'Only pending products can be rejected.', 'BAD_STATUS');
    toStatus = PRODUCT_STATUS.REJECTED;
  } else {
    if (product.status === PRODUCT_STATUS.ARCHIVED) throw new ApiError(409, 'Product is already archived.', 'BAD_STATUS');
    toStatus = PRODUCT_STATUS.ARCHIVED;
  }
  await prisma.$transaction(async (tx) => {
    await tx.product.update({ where: { id: product.id }, data: { status: toStatus, rejectionReason: decision === 'REJECT' ? reason ?? null : null, publishedAt: decision === 'PUBLISH' ? product.publishedAt ?? new Date() : product.publishedAt } });
    if (decision !== 'ARCHIVE') {
      for (const v of product.versions) {
        await tx.productVersion.update({ where: { id: v.id }, data: { status: decision === 'PUBLISH' ? VERSION_STATUS.APPROVED : VERSION_STATUS.REJECTED, reason: reason ?? null, reviewedBy: admin.id, reviewedAt: new Date() } });
      }
    }
    await notify(tx, product.vendor.userId, {
      type: 'PRODUCT_MODERATION',
      title: decision === 'PUBLISH' ? `Product approved: ${product.title}` : decision === 'REJECT' ? `Product rejected: ${product.title}` : `Product archived: ${product.title}`,
      body: decision === 'REJECT' ? (reason ?? '') : decision === 'ARCHIVE' ? 'This product was archived by platform moderation.' : 'Your product is live.',
      link: '/vendor/products',
    });
  });
  await adminAudit(admin, { action: `PRODUCT_${toStatus}`, entityType: 'Product', entityId: product.id, meta: { decision, reason }, ip });
}

type ProductSnapshot = {
  title?: unknown;
  description?: unknown;
  fabric?: unknown;
  brandLabel?: unknown;
  categoryId?: unknown;
  pricePaisa?: unknown;
  compareAtPaisa?: unknown;
  sizes?: unknown;
  colors?: unknown;
  imageUrls?: unknown;
  variants?: unknown;
  stockDeltas?: unknown;
};

const MAX_VARIANT_STOCK = 100_000;
const snapshotVariantsSchema = z.array(z.object({
  size: z.string().min(1),
  color: z.string().min(1),
  stock: z.number().int().min(0).max(MAX_VARIANT_STOCK),
  priceDeltaPaisa: z.number().int().min(-10_000_000).max(10_000_000).default(0),
})).min(1).refine((variants) => new Set(variants.map((v) => JSON.stringify([v.size, v.color]))).size === variants.length);
const stockDeltasSchema = z.record(z.string(), z.number().int().min(-MAX_VARIANT_STOCK).max(MAX_VARIANT_STOCK));

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : v === null || v === undefined ? null : String(v);
}

/** Approves a PENDING ProductVersion: applies JSON snapshot atomically to product/variants. */
export async function approveProductVersion(admin: { id: string; role: string }, versionId: string, ip?: string | null) {
  const version = await prisma.productVersion.findUnique({ where: { id: versionId } });
  if (!version) throw new ApiError(404, 'Version not found.', 'NOT_FOUND');
  if (version.status !== VERSION_STATUS.PENDING) throw new ApiError(409, 'Version already reviewed.', 'ALREADY_REVIEWED');

  const snap = metaObj(version.data) as ProductSnapshot;

  // Validate persisted snapshots too; never coerce inventory quantities.
  const price = typeof snap.pricePaisa === 'number' && Number.isInteger(snap.pricePaisa) && snap.pricePaisa >= 1000 ? snap.pricePaisa : undefined;
  const parsedVariants = snapshotVariantsSchema.optional().safeParse(snap.variants);
  if (!parsedVariants.success) throw new ApiError(422, 'Invalid or duplicate variants in snapshot.', 'BAD_VARIANTS');
  const variantsIn = parsedVariants.data;
  const parsedDeltas = stockDeltasSchema.safeParse(snap.stockDeltas === undefined ? {} : snap.stockDeltas);
  if (!parsedDeltas.success) throw new ApiError(422, 'Invalid stock deltas in snapshot.', 'BAD_STOCK_DELTA');
  const stockDeltas = parsedDeltas.data;

  await prisma.$transaction(async (tx) => {
    // Serialize sibling approvals, then claim this version before any live writes.
    // The conditional claim also protects against a concurrent review/withdrawal.
    await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${version.productId} FOR UPDATE`;
    const claimed = await tx.productVersion.updateMany({
      where: { id: version.id, status: VERSION_STATUS.PENDING },
      data: { status: VERSION_STATUS.APPROVED, reviewedBy: admin.id, reviewedAt: new Date(), reason: null },
    });
    if (claimed.count !== 1) throw new ApiError(409, 'Version already reviewed.', 'ALREADY_REVIEWED');
    const product = await tx.product.findUniqueOrThrow({ where: { id: version.productId }, include: { variants: true } });
    const newStatus = version.changeType === 'NEW' || product.status === PRODUCT_STATUS.PENDING || product.status === PRODUCT_STATUS.REJECTED ? PRODUCT_STATUS.PUBLISHED : product.status;
    if (Object.keys(stockDeltas).some((id) => !product.variants.some((v) => v.id === id && variantsIn?.some((p) => p.size === v.size && p.color === v.color)))) {
      throw new ApiError(409, 'Stock delta no longer matches a proposed variant. Ask the vendor to resubmit.', 'STALE_STOCK_SNAPSHOT');
    }
    await tx.product.update({
      where: { id: version.productId },
      data: {
        ...(typeof snap.title === 'string' && snap.title.trim() ? { title: snap.title.trim() } : {}),
        ...(typeof snap.description === 'string' ? { description: snap.description } : {}),
        ...(typeof snap.fabric === 'string' ? { fabric: snap.fabric } : {}),
        ...(snap.brandLabel !== undefined ? { brandLabel: strOrNull(snap.brandLabel) } : {}),
        ...(typeof snap.categoryId === 'string' && snap.categoryId ? { categoryId: snap.categoryId } : {}),
        ...(price !== undefined ? { basePricePaisa: price } : {}),
        ...(snap.compareAtPaisa !== undefined ? { compareAtPaisa: typeof snap.compareAtPaisa === 'number' ? snap.compareAtPaisa : null } : {}),
        ...(Array.isArray(snap.sizes) ? { sizesCsv: (snap.sizes as string[]).join(',') } : {}),
        ...(Array.isArray(snap.colors) ? { colorsCsv: (snap.colors as string[]).join(',') } : {}),
        status: newStatus,
        publishedAt: product.publishedAt ?? new Date(),
      },
    });

    if (Array.isArray(snap.imageUrls)) {
      const urls = (snap.imageUrls as unknown[]).filter((u): u is string => typeof u === 'string');
      await tx.productImage.deleteMany({ where: { productId: version.productId } });
      for (let i = 0; i < urls.length; i++) {
        await tx.productImage.create({ data: { productId: version.productId, url: urls[i], sortOrder: i } });
      }
    }

    if (variantsIn) {
      // Existing SKUs use deltas, never submission-time absolute stock.
      for (const { size, color, stock, priceDeltaPaisa } of variantsIn) {
        const found = product.variants.find((v) => v.size === size && v.color === color);
        if (found) {
          if (!Object.prototype.hasOwnProperty.call(stockDeltas, found.id)) {
            throw new ApiError(409, 'Missing stock delta for an existing variant. Ask the vendor to resubmit.', 'STALE_STOCK_SNAPSHOT');
          }
          const delta = stockDeltas[found.id];
          const updated = await tx.productVariant.updateMany({
            where: { id: found.id, stock: { gte: Math.max(0, -delta), lte: MAX_VARIANT_STOCK - Math.max(0, delta) } },
            data: { ...(delta !== 0 ? { stock: { increment: delta } } : {}), priceDeltaPaisa, active: true },
          });
          if (updated.count !== 1) throw new ApiError(409, 'Stock changed since submission; the delta would exceed inventory limits. Ask the vendor to resubmit.', 'STOCK_CONFLICT');
        } else {
          const skuBase = slugify(`${product.slug}-${size}-${color}`).slice(0, 48);
          const sku = await uniqueSlug(skuBase, async (cand) => (await tx.productVariant.count({ where: { sku: cand } })) > 0);
          await tx.productVariant.create({ data: { productId: version.productId, size, color, sku, stock, priceDeltaPaisa } });
        }
      }
      const omitted = product.variants.filter((old) => !variantsIn.some((v) => v.size === old.size && v.color === old.color));
      // Keep sold SKU rows and their stock for order history; only retire availability.
      await tx.productVariant.updateMany({ where: { id: { in: omitted.map((v) => v.id) } }, data: { active: false } });
    }

    // older pending versions superseded
    await tx.productVersion.updateMany({ where: { productId: version.productId, status: VERSION_STATUS.PENDING, id: { not: version.id } }, data: { status: VERSION_STATUS.SUPERSEDED, reviewedBy: admin.id, reviewedAt: new Date() } });

    const prod = await tx.product.findUniqueOrThrow({ where: { id: version.productId }, include: { vendor: { select: { userId: true } } } });
    await notify(tx, prod.vendor.userId, { type: 'PRODUCT_MODERATION', title: `Changes approved: ${prod.title}`, body: 'Your pending product changes are now live.', link: '/vendor/products' });
  });

  await adminAudit(admin, { action: 'PRODUCT_VERSION_APPROVED', entityType: 'ProductVersion', entityId: version.id, meta: { productId: version.productId }, ip });
}

export async function rejectProductVersion(admin: { id: string; role: string }, versionId: string, reason: string, ip?: string | null) {
  if (!reason?.trim()) throw new ApiError(422, 'A rejection reason is required so the vendor can correct and resubmit.', 'REASON_REQUIRED');
  const version = await prisma.productVersion.findUnique({ where: { id: versionId }, include: { product: { include: { vendor: { select: { userId: true } } } } } });
  if (!version) throw new ApiError(404, 'Version not found.', 'NOT_FOUND');
  if (version.status !== VERSION_STATUS.PENDING) throw new ApiError(409, 'Version already reviewed.', 'ALREADY_REVIEWED');
  await prisma.$transaction(async (tx) => {
    await tx.productVersion.update({ where: { id: version.id }, data: { status: VERSION_STATUS.REJECTED, reason: reason.trim(), reviewedBy: admin.id, reviewedAt: new Date() } });
    await notify(tx, version.product.vendor.userId, { type: 'PRODUCT_MODERATION', title: `Changes rejected: ${version.product.title}`, body: reason.trim(), link: '/vendor/products' });
  });
  await adminAudit(admin, { action: 'PRODUCT_VERSION_REJECTED', entityType: 'ProductVersion', entityId: version.id, meta: { productId: version.productId, reason }, ip });
}

// ------------------------------------------------------------------
// Orders: cancel / force sub-order status
// ------------------------------------------------------------------

const ALLOWED_SUBORDER_FORCES = [FULFILLMENT_STATUS.PENDING, FULFILLMENT_STATUS.PACKED, FULFILLMENT_STATUS.READY_FOR_DISPATCH, FULFILLMENT_STATUS.DISPATCHED, FULFILLMENT_STATUS.IN_TRANSIT, FULFILLMENT_STATUS.DELIVERED, FULFILLMENT_STATUS.EXCEPTION, FULFILLMENT_STATUS.RETURNED, FULFILLMENT_STATUS.CANCELLED] as const;

export async function forceVendorOrderStatus(admin: { id: string; role: string }, vendorOrderId: string, next: string, note: string | undefined, ip?: string | null) {
  if (!ALLOWED_SUBORDER_FORCES.includes(next as (typeof ALLOWED_SUBORDER_FORCES)[number])) throw new ApiError(422, 'Invalid fulfillment status.', 'BAD_STATUS');
  const vo = await prisma.vendorOrder.findUnique({ where: { id: vendorOrderId }, include: { order: { select: { id: true, status: true, orderNo: true } }, vendor: { select: { userId: true } } } });
  if (!vo) throw new ApiError(404, 'Sub-order not found.', 'NOT_FOUND');
  if (vo.fulfillmentStatus === next) throw new ApiError(409, 'Already in that status.', 'NO_CHANGE');
  if (vo.order.status === ORDER_STATUS.CANCELLED) throw new ApiError(409, 'Order is cancelled.', 'CANCELLED');

  await prisma.$transaction(async (tx) => {
    await tx.vendorOrder.update({ where: { id: vo.id }, data: { fulfillmentStatus: next } });
    await tx.orderStatusEvent.create({ data: { orderId: vo.orderId, actorRole: ROLE.ADMIN, actorId: admin.id, field: 'FULFILLMENT', fromValue: vo.fulfillmentStatus, toValue: next, note: note ?? `Admin forced status on ${vo.vendorOrderNo}` } });

    if (next === FULFILLMENT_STATUS.DELIVERED) {
      // Admin override owns its own transition rules (the vendor-facing
      // fulfillment.markVendorOrderStatus only allows vendor packing steps),
      // but revenue posting reuses the same idempotent finance-engine entry.
      const res = await recordDeliveredSubOrder(tx, vo.id);
      if (res.posted) {
        await notify(tx, vo.vendor.userId, { type: 'SUBORDER_DELIVERED', title: `Revenue posted for ${vo.vendorOrderNo}`, body: 'Sub-order delivered; SALE/COMMISSION posted to your ledger (COD gated until reconciliation).', link: '/vendor/ledger' });
      }
    }

    // roll up order-level status when all sub-orders reach a terminal-ish state
    const all = await tx.vendorOrder.findMany({ where: { orderId: vo.orderId } });
    if (all.length > 0 && all.every((x) => x.fulfillmentStatus === FULFILLMENT_STATUS.DELIVERED)) {
      await tx.order.update({ where: { id: vo.orderId }, data: { status: ORDER_STATUS.DELIVERED } });
      await tx.orderStatusEvent.create({ data: { orderId: vo.orderId, actorRole: 'SYSTEM', field: 'ORDER', fromValue: vo.order.status, toValue: ORDER_STATUS.DELIVERED, note: 'All sub-orders delivered' } });
    } else if (next === FULFILLMENT_STATUS.DISPATCHED && vo.order.status === ORDER_STATUS.PROCESSING) {
      await tx.order.update({ where: { id: vo.orderId }, data: { status: ORDER_STATUS.DISPATCHED } });
    }
  });

  await adminAudit(admin, { action: 'VENDOR_ORDER_STATUS_FORCED', entityType: 'VendorOrder', entityId: vo.id, meta: { from: vo.fulfillmentStatus, to: next, note }, ip });
}

export async function cancelOrderAsAdmin(admin: { id: string; role: string }, orderId: string, reason: string, ip?: string | null) {
  if (!reason?.trim()) throw new ApiError(422, 'A cancellation reason is required.', 'REASON_REQUIRED');
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { subOrders: { include: { vendor: { select: { userId: true } } } }, items: true },
  });
  if (!order) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
  if (order.status === ORDER_STATUS.CANCELLED) throw new ApiError(409, 'Order is already cancelled.', 'ALREADY_CANCELLED');
  const dispatched = order.subOrders.filter((s) => s.fulfillmentStatus === FULFILLMENT_STATUS.DISPATCHED || s.fulfillmentStatus === FULFILLMENT_STATUS.IN_TRANSIT || s.fulfillmentStatus === FULFILLMENT_STATUS.DELIVERED);
  if (dispatched.length > 0) throw new ApiError(409, 'Cannot cancel: at least one sub-order is already dispatched/in transit/delivered. Use returns/refunds instead.', 'HAS_DISPATCHED');

  await prisma.$transaction(async (tx) => {
    // restock variants
    for (const item of order.items) {
      await tx.productVariant.update({ where: { id: item.variantId }, data: { stock: { increment: item.quantity } } });
    }
    // cancel sub-orders & shipments
    for (const vo of order.subOrders) {
      await tx.vendorOrder.update({ where: { id: vo.id }, data: { fulfillmentStatus: FULFILLMENT_STATUS.CANCELLED } });
      await tx.shipment.updateMany({ where: { vendorOrderId: vo.id, status: { notIn: [SHIPMENT_STATUS.DELIVERED] } }, data: { status: SHIPMENT_STATUS.EXCEPTION } });
      // CANCELLATION ledger only if SALE was already posted
      const sale = await tx.ledgerEntry.findFirst({ where: { vendorOrderId: vo.id, entryType: LEDGER_TYPE.SALE } });
      if (sale) {
        await postLedger(tx, { vendorId: vo.vendorId, entryType: LEDGER_TYPE.CANCELLATION, amountPaisa: -sale.amountPaisa, description: `Cancellation reversal for ${vo.vendorOrderNo}`, orderId: order.id, vendorOrderId: vo.id, reference: `reason=${reason.trim()}` });
        const comm = await tx.ledgerEntry.findFirst({ where: { vendorOrderId: vo.id, entryType: LEDGER_TYPE.COMMISSION } });
        if (comm && comm.amountPaisa < 0) {
          await postLedger(tx, { vendorId: vo.vendorId, entryType: LEDGER_TYPE.COMMISSION, amountPaisa: -comm.amountPaisa, description: `Commission reversed for cancelled ${vo.vendorOrderNo}`, orderId: order.id, vendorOrderId: vo.id, reversalOfId: comm.id });
        }
      }
    }
    await tx.order.update({ where: { id: order.id }, data: { status: ORDER_STATUS.CANCELLED, cancelledAt: new Date() } });
    await tx.orderStatusEvent.create({ data: { orderId: order.id, actorRole: ROLE.ADMIN, actorId: admin.id, field: 'ORDER', fromValue: order.status, toValue: ORDER_STATUS.CANCELLED, note: reason.trim() } });
    await notify(tx, order.userId, { type: 'ORDER_CANCELLED', title: `Order ${order.orderNo} cancelled`, body: `Your order was cancelled by our team. Reason: ${reason.trim()}`, link: `/account/orders/${order.id}` });
    for (const vo of order.subOrders) {
      await notify(tx, vo.vendor.userId, { type: 'SUBORDER_CANCELLED', title: `Sub-order ${vo.vendorOrderNo} cancelled`, body: `Customer order ${order.orderNo} was cancelled by platform. Reason: ${reason.trim()}`, link: '/vendor/orders' });
    }
  });

  await adminAudit(admin, { action: 'ORDER_CANCELLED', entityType: 'Order', entityId: order.id, meta: { reason: reason.trim(), method: order.paymentMethod }, ip });
}

// ------------------------------------------------------------------
// Payment verification (BANK_TRANSFER queue + sandbox CARD badge)
// ------------------------------------------------------------------

export async function verifyPayment(admin: { id: string; role: string }, paymentId: string, ip?: string | null) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { order: { select: { id: true, status: true, orderNo: true, userId: true, paymentMethod: true } }, attempts: { orderBy: { createdAt: 'desc' }, select: { provider: true } } } });
  if (!payment) throw new ApiError(404, 'Payment not found.', 'NOT_FOUND');
  if (payment.status !== PAYMENT_STATUS.AWAITING_VERIFICATION && payment.status !== 'PENDING') throw new ApiError(409, 'Payment already processed.', 'BAD_STATUS');
  const isSandbox = payment.method === PAYMENT_METHOD.CARD || payment.attempts.some((a) => a.provider === 'SANDBOX' || a.provider === 'SANDBOX_CARD');
  const gatewayMeta = { ...metaObj(payment.gatewayMeta), ...(isSandbox ? { sandbox: true, sandboxVerifiedBy: admin.id, sandboxVerifiedAt: new Date().toISOString() } : {}) };

  await prisma.$transaction(async (tx) => {
    await tx.payment.update({ where: { id: payment.id }, data: { status: 'VERIFIED', verifiedBy: admin.id, verifiedAt: new Date(), gatewayMeta: JSON.stringify(gatewayMeta) } });
    await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: PAYMENT_STATUS.PAID, status: payment.order.status === ORDER_STATUS.PAYMENT_VERIFICATION_PENDING || payment.order.status === ORDER_STATUS.PENDING_PAYMENT ? ORDER_STATUS.CONFIRMED : payment.order.status } });
    await tx.orderStatusEvent.create({ data: { orderId: payment.orderId, actorRole: ROLE.ADMIN, actorId: admin.id, field: 'PAYMENT', fromValue: payment.order.status, toValue: ORDER_STATUS.CONFIRMED, note: isSandbox ? 'Sandbox payment verified — NOT real money' : 'Bank transfer verified' } });
    await notify(tx, payment.order.userId, { type: 'PAYMENT_VERIFIED', title: `Payment verified for ${payment.order.orderNo}`, body: isSandbox ? 'Sandbox payment marked as verified (no real charge occurred).' : 'Your payment has been verified. Your order is confirmed.', link: `/account/orders/${payment.order.id}` });
  });

  await adminAudit(admin, { action: 'PAYMENT_VERIFIED', entityType: 'Payment', entityId: payment.id, meta: { orderId: payment.orderId, sandbox: isSandbox }, ip });
}

export async function rejectPayment(admin: { id: string; role: string }, paymentId: string, reason: string, ip?: string | null) {
  if (!reason?.trim()) throw new ApiError(422, 'A rejection reason is required.', 'REASON_REQUIRED');
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { order: { select: { id: true, orderNo: true, userId: true, status: true } } } });
  if (!payment) throw new ApiError(404, 'Payment not found.', 'NOT_FOUND');
  if (payment.status === 'VERIFIED') throw new ApiError(409, 'Payment already verified.', 'BAD_STATUS');
  await prisma.$transaction(async (tx) => {
    await tx.payment.update({ where: { id: payment.id }, data: { status: 'REJECTED', rejectionReason: reason.trim(), verifiedBy: admin.id, verifiedAt: new Date() } });
    // customer may resubmit: order stays where it is, paymentStatus reverts to AWAITING_VERIFICATION
    await tx.order.update({ where: { id: payment.orderId }, data: { paymentStatus: PAYMENT_STATUS.AWAITING_VERIFICATION } });
    await tx.orderStatusEvent.create({ data: { orderId: payment.orderId, actorRole: ROLE.ADMIN, actorId: admin.id, field: 'PAYMENT', fromValue: payment.status, toValue: 'REJECTED', note: reason.trim() } });
    await notify(tx, payment.order.userId, { type: 'PAYMENT_REJECTED', title: `Payment could not be verified for ${payment.order.orderNo}`, body: `${reason.trim()} You can resubmit payment details from your order page.`, link: `/account/orders/${payment.order.id}` });
  });
  await adminAudit(admin, { action: 'PAYMENT_REJECTED', entityType: 'Payment', entityId: payment.id, meta: { reason }, ip });
}

// ------------------------------------------------------------------
// Returns decision + refund completion (delegates to services/returns)
// ------------------------------------------------------------------

export async function adminDecideReturn(admin: { id: string; role: string }, requestId: string, decision: 'APPROVE' | 'REJECT' | 'REQUEST_INFO', note?: string, ip?: string | null) {
  if (decision === 'REJECT' && !note?.trim()) throw new ApiError(422, 'A note is required when rejecting a return.', 'REASON_REQUIRED');
  const req = await prisma.returnRequest.findUnique({
    where: { id: requestId },
    select: { id: true, vendorOrder: { select: { vendorOrderNo: true, vendor: { select: { userId: true } } } } },
  });
  if (!req) throw new ApiError(404, 'Return request not found.', 'NOT_FOUND');
  // Shared service: revalidates status, recomputes the refund server-side, creates the
  // Refund + recordRefund ledger entries, marks the sub-order RETURNED, notifies the
  // customer and writes its own audit record.
  await returnsAdminDecideReturn(admin.id, requestId, decision, note);
  // Vendor-side awareness is admin-portal behavior the shared service does not own.
  await notify(prisma, req.vendorOrder.vendor.userId, {
    type: 'RETURN_DECISION',
    title: `Return on ${req.vendorOrder.vendorOrderNo} ${decision === 'APPROVE' ? 'approved' : decision === 'REJECT' ? 'rejected' : 'needs more info from the customer'}`,
    body: note ?? '',
    link: '/vendor/orders',
  });
}

export async function completeRefund(admin: { id: string; role: string }, refundId: string, bankReference: string, ip?: string | null) {
  // Shared service: enforces the bank reference, flips Refund/Payment/Order
  // paymentStatus (full vs partial via server-side totals), completes linked
  // return requests, emits the status event, notifies the customer and audits.
  await returnsCompleteRefund(admin.id, refundId, bankReference);
}

// ------------------------------------------------------------------
// Payouts (delegates to services/payout)
// ------------------------------------------------------------------

export async function authorizePayout(admin: { id: string; role: string }, payoutId: string, ip?: string | null) {
  await payoutAuthorize(admin.id, payoutId);
}

export async function completePayout(admin: { id: string; role: string }, payoutId: string, bankReference: string, ip?: string | null) {
  await payoutComplete(admin.id, payoutId, bankReference);
}

export async function rejectPayout(admin: { id: string; role: string }, payoutId: string, reason: string, ip?: string | null) {
  if (!reason?.trim()) throw new ApiError(422, 'A reason is required when rejecting a payout.', 'REASON_REQUIRED');
  await payoutReject(admin.id, payoutId, reason.trim());
}

// ------------------------------------------------------------------
// COD (delegates to services/cod)
// ------------------------------------------------------------------

export async function recordCollection(courierCode: string, shipmentId: string, collectedPaisa: number, deductionPaisa: number, admin: { id: string; role: string }, ip?: string | null) {
  // Shared service: requires a DELIVERED shipment from the named courier, caps the
  // collection at the amount due, updates Payment/order paymentStatus, flags short
  // collections to admins and audits.
  const cod = await codRecordCollection(courierCode, shipmentId, collectedPaisa, deductionPaisa);
  return cod.id;
}

/** Delegates to cod.reconcile; keeps the admin route's {id, variance, revenuePosted} result shape. */
export async function reconcileCollections(admin: { id: string; role: string }, collectionIds: string[], courierCode: string, expectedPaisa: number, receivedPaisa: number, note?: string, ip?: string | null) {
  const collections = await prisma.codCollection.findMany({
    where: { id: { in: collectionIds } },
    select: { vendorOrderId: true },
  });
  // Shared service: recomputes the expected total server-side, rejects mixed-courier
  // batches, marks collections RECONCILED, posts deferred COD revenue
  // (recordDeliveredSubOrder), flips COD payments to RECONCILED, notifies admins on
  // variance and audits.
  const result = await codReconcile(admin.id, collectionIds, expectedPaisa, receivedPaisa, note);
  // Preserve the vendor "revenue posted" notifications the admin path owned:
  // a COD sub-order gets its SALE row exactly at reconciliation.
  const vendorOrderIds = [...new Set(collections.map((c) => c.vendorOrderId))].filter((x): x is string => typeof x === 'string');
  if (result.posted > 0 && vendorOrderIds.length > 0) {
    const postedOrders = await prisma.vendorOrder.findMany({
      where: { id: { in: vendorOrderIds }, ledger: { some: { entryType: LEDGER_TYPE.SALE } } },
      select: { id: true, vendorOrderNo: true, vendor: { select: { userId: true } } },
    });
    for (const vo of postedOrders) {
      await notify(prisma, vo.vendor.userId, { type: 'COD_RECONCILED', title: `COD revenue posted for ${vo.vendorOrderNo}`, body: 'The courier reconciliation completed and your sale has now been credited to your ledger.', link: '/vendor/finance' });
    }
  }
  return { id: result.id, variance: result.variancePaisa, revenuePosted: result.posted };
}

// ------------------------------------------------------------------
// Shipping: tracking events + sandbox sync
// ------------------------------------------------------------------

export async function addManualTrackingEvent(admin: { id: string; role: string }, shipmentId: string, status: string, location: string | undefined, note: string | undefined, ip?: string | null) {
  const shipment = await prisma.shipment.findUnique({ where: { id: shipmentId } });
  if (!shipment) throw new ApiError(404, 'Shipment not found.', 'NOT_FOUND');
  const values = Object.values(SHIPMENT_STATUS) as string[];
  if (!values.includes(status)) throw new ApiError(422, 'Invalid shipment status.', 'BAD_STATUS');
  await advanceShipment(shipmentId, status as ShipmentStatusValue, location, note, 'MANUAL');
  await adminAudit(admin, { action: 'TRACKING_EVENT_ADDED', entityType: 'Shipment', entityId: shipment.id, meta: { status, source: 'MANUAL' }, ip });
}

export async function syncTrackingSandbox(admin: { id: string; role: string }, shipmentId: string, ip?: string | null) {
  const shipment = await prisma.shipment.findUnique({ where: { id: shipmentId }, include: { provider: true } });
  if (!shipment) throw new ApiError(404, 'Shipment not found.', 'NOT_FOUND');
  if (!shipment.provider || shipment.provider.code !== 'SANDBOX') {
    throw new ApiError(409, 'No courier adapter is configured for this provider; syncing would fabricate data. Add a manual tracking event instead.', 'ADAPTER_NOT_CONFIGURED');
  }
  const { getCourier } = await import('@/lib/courier');
  const adapter = getCourier('SANDBOX');
  const events = await adapter.syncTracking(shipment.trackingCode ?? '');
  await prisma.$transaction(async (tx) => {
    for (const ev of events) {
      await tx.trackingEvent.create({ data: { shipmentId: shipment.id, status: ev.status, location: ev.location, note: ev.note, source: 'SANDBOX', occurredAt: new Date(ev.occurredAt) } });
    }
  });
  await adminAudit(admin, { action: 'TRACKING_SYNC_SANDBOX', entityType: 'Shipment', entityId: shipment.id, meta: { events: events.length, sandbox: true }, ip });
  return { sandbox: true, eventsAdded: events.length, note: events[0]?.status ?? 'Sandbox sync — no real courier connected' };
}

// ------------------------------------------------------------------
// Commission rules
// ------------------------------------------------------------------

export async function createCommissionRule(admin: { id: string; role: string }, input: { rateBps: number; excludesShipping: boolean; effectiveFrom: string | null; scope: 'PLATFORM' | 'VENDOR'; vendorId?: string | null }, ip?: string | null) {
  if (!Number.isInteger(input.rateBps) || input.rateBps < 0 || input.rateBps > 5000) throw new ApiError(422, 'Rate must be 0–50.00% (0–5000 bps).', 'BAD_RATE');
  if (input.scope === 'VENDOR') {
    if (!input.vendorId) throw new ApiError(422, 'Vendor is required for a vendor override.', 'VENDOR_REQUIRED');
    throw new ApiError(422, 'Vendor-specific commission is set on the vendor profile via the vendor override endpoint.', 'USE_VENDOR_ENDPOINT');
  }
  const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : new Date();
  if (Number.isNaN(effectiveFrom.getTime())) throw new ApiError(422, 'Invalid effective date.', 'BAD_DATE');
  await prisma.$transaction(async (tx) => {
    // supersede: never edit platform rules in place
    await tx.commissionRule.updateMany({ where: { scope: 'PLATFORM', active: true }, data: { active: false } });
    await tx.commissionRule.create({ data: { scope: 'PLATFORM', rateBps: input.rateBps, excludesShipping: input.excludesShipping, effectiveFrom, active: true, createdBy: admin.id } });
    await setSetting(SETTINGS_KEYS.COMMISSION_DEFAULT_BPS, input.rateBps, admin.id);
    await setSetting(SETTINGS_KEYS.COMMISSION_EXCLUDE_SHIPPING, input.excludesShipping, admin.id);
  });
  await adminAudit(admin, { action: 'COMMISSION_RULE_CREATED', entityType: 'CommissionRule', entityId: null, meta: { scope: 'PLATFORM', rateBps: input.rateBps, excludesShipping: input.excludesShipping, effectiveFrom: effectiveFrom.toISOString() }, ip });
}

export async function setVendorCommissionOverride(admin: { id: string; role: string }, vendorId: string, commissionBps: number | null, ip?: string | null) {
  if (commissionBps !== null && (!Number.isInteger(commissionBps) || commissionBps < 0 || commissionBps > 5000)) throw new ApiError(422, 'Rate must be 0–50.00% (0–5000 bps).', 'BAD_RATE');
  const vendor = await prisma.vendorProfile.findUnique({ where: { id: vendorId }, include: { user: { select: { id: true } } } });
  if (!vendor) throw new ApiError(404, 'Vendor not found.', 'NOT_FOUND');
  await prisma.vendorProfile.update({ where: { id: vendor.id }, data: { commissionBps } });
  await adminAudit(admin, { action: 'VENDOR_COMMISSION_OVERRIDE', entityType: 'VendorProfile', entityId: vendor.id, meta: { commissionBps }, ip });
}

// ------------------------------------------------------------------
// Categories CRUD with cycle prevention
// ------------------------------------------------------------------

export async function createCategory(admin: { id: string; role: string }, input: { name: string; parentId: string | null; sortOrder: number; active: boolean; imageUrl?: string | null }, ip?: string | null) {
  const slug = await uniqueSlug(slugify(input.name), async (c) => (await prisma.category.count({ where: { slug: c } })) > 0);
  const cat = await prisma.category.create({ data: { name: input.name.trim(), slug, parentId: input.parentId, sortOrder: input.sortOrder, active: input.active, imageUrl: input.imageUrl ?? null } });
  await adminAudit(admin, { action: 'CATEGORY_CREATED', entityType: 'Category', entityId: cat.id, meta: { slug, parentId: input.parentId }, ip });
  return cat;
}

export async function updateCategory(admin: { id: string; role: string }, id: string, input: { name?: string; parentId?: string | null; sortOrder?: number; active?: boolean; imageUrl?: string | null }, ip?: string | null) {
  const cat = await prisma.category.findUnique({ where: { id } });
  if (!cat) throw new ApiError(404, 'Category not found.', 'NOT_FOUND');
  const parentId = input.parentId !== undefined ? input.parentId : cat.parentId;
  if (parentId) {
    if (parentId === id) throw new ApiError(422, 'A category cannot be its own parent.', 'CYCLE');
    // walk ancestors of proposed parent — must not reach this category
    let cursor: string | null = parentId;
    const guard = new Set<string>();
    while (cursor) {
      if (cursor === id) throw new ApiError(422, 'Moving this category under that parent would create a cycle.', 'CYCLE');
      if (guard.has(cursor)) break;
      guard.add(cursor);
      const anc: { parentId: string | null } | null = await prisma.category.findUnique({ where: { id: cursor }, select: { parentId: true } });
      cursor = anc?.parentId ?? null;
    }
  }
  const name = input.name?.trim() || cat.name;
  let slug = cat.slug;
  if (input.name && input.name.trim() !== cat.name) {
    slug = await uniqueSlug(slugify(input.name), async (c) => c !== cat.slug && (await prisma.category.count({ where: { slug: c } })) > 0);
  }
  await prisma.category.update({
    where: { id },
    data: {
      name,
      slug,
      parentId: parentId ?? null,
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl } : {}),
    },
  });
  await adminAudit(admin, { action: 'CATEGORY_UPDATED', entityType: 'Category', entityId: id, meta: { slug, parentId }, ip });
}

export async function deleteCategory(admin: { id: string; role: string }, id: string, ip?: string | null) {
  const inUse = await prisma.product.count({ where: { categoryId: id } });
  if (inUse > 0) throw new ApiError(409, `Category has ${inUse} products. Archive them or move products first; deletion would orphan data.`, 'IN_USE');
  const kids = await prisma.category.count({ where: { parentId: id } });
  if (kids > 0) throw new ApiError(409, 'Category has sub-categories. Delete those first.', 'HAS_CHILDREN');
  await prisma.category.delete({ where: { id } });
  await adminAudit(admin, { action: 'CATEGORY_DELETED', entityType: 'Category', entityId: id, meta: {}, ip });
}

// ------------------------------------------------------------------
// Settings save
// ------------------------------------------------------------------

const BPS_KEY = new Set<string>([SETTINGS_KEYS.COMMISSION_DEFAULT_BPS]);
const BOOL_KEY = new Set<string>([SETTINGS_KEYS.COMMISSION_EXCLUDE_SHIPPING]);
const INT_KEY = new Set<string>([SETTINGS_KEYS.SETTLEMENT_RETURN_WINDOW_DAYS, SETTINGS_KEYS.RETURN_POLICY_DAYS, SETTINGS_KEYS.FREE_SHIPPING_OVER_PAISA]);
const ARR_KEY = new Set<string>([SETTINGS_KEYS.PAYMENT_METHODS_ENABLED, SETTINGS_KEYS.VENDOR_DOCS_REQUIRED]);

export async function saveAdminSettings(admin: { id: string; role: string }, updates: Record<string, unknown>, ip?: string | null) {
  const entries = Object.entries(updates).filter(([k]) => (Object.values(SETTINGS_KEYS) as string[]).includes(k));
  if (entries.length === 0) throw new ApiError(422, 'No valid settings keys supplied.', 'NO_KEYS');
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (BPS_KEY.has(k)) {
      const n = Math.trunc(Number(v));
      if (!Number.isFinite(n) || n < 0 || n > 5000) throw new ApiError(422, `${k} must be 0–5000 bps.`, 'BAD_VALUE');
      sanitized[k] = n;
    } else if (BOOL_KEY.has(k)) sanitized[k] = Boolean(v);
    else if (INT_KEY.has(k)) {
      const n = Math.trunc(Number(v));
      if (!Number.isFinite(n) || n < 0) throw new ApiError(422, `${k} must be a non-negative number.`, 'BAD_VALUE');
      sanitized[k] = n;
    } else if (ARR_KEY.has(k)) {
      if (!Array.isArray(v)) throw new ApiError(422, `${k} must be an array.`, 'BAD_VALUE');
      sanitized[k] = v.map(String);
    } else {
      sanitized[k] = String(v ?? '');
    }
    await setSetting(k, sanitized[k], admin.id);
  }
  await adminAudit(admin, { action: 'SETTINGS_UPDATED', entityType: 'PlatformSetting', entityId: null, meta: { keys: Object.keys(sanitized) }, ip });
}

// ------------------------------------------------------------------
// Finance CSV
// ------------------------------------------------------------------

export function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// Re-export for page convenience
export { getSetting };
