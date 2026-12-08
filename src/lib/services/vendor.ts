import 'server-only';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import type { Prisma, User, VendorProfile, Product, VendorApplication } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ApiError } from '@/lib/api';
import { recordAudit } from '@/lib/audit';
import { notify } from '@/lib/notify';
import { getSetting } from '@/lib/settings';
import { encryptSecret, decryptSecret, maskSecret } from '@/lib/crypto';
import { isBlobConfigured, putPrivateBlob, putPublicBlob, privateBlobExists } from '@/lib/blob';
import { hashPassword, verifyPassword } from '@/lib/auth';
import { requireUser, requireRole, requireVendorPage } from '@/lib/rbac';
import {
  ROLE,
  USER_STATUS,
  VENDOR_STATUS,
  PRODUCT_STATUS,
  VERSION_STATUS,
  FULFILLMENT_STATUS,
  ORDER_STATUS,
  PAYMENT_METHOD,
  SETTINGS_KEYS,
} from '@/lib/enums';
import { slugify, uniqueSlug, shortId } from '@/lib/ids';
import { vendorApplicationSchema, productSchema, password as passwordSchema } from '@/lib/validation';
import { getCourier } from '@/lib/courier';
import { bookShipment as courierBookShipment, markVendorOrderStatus as dMarkVendorOrderStatus, type FulfillmentStatusValue } from './fulfillment';
import { requestPayout as dRequestPayout } from './payout';

/**
 * Vendor domain service (Agent B).
 *
 * ISOLATION INVARIANT: every function derives the VendorProfile from the SESSION user
 * (requireVendorApi / vendorWorkspaceGuard). Nothing here accepts a caller-supplied vendorId.
 *
 * Fulfillment/payout delegation: these delegate to the shared agent-D services
 * (services/fulfillment.markVendorOrderStatus / bookShipment, services/payout.requestPayout)
 * so master-order rollup, customer notifications and COD collections stay consistent.
 * vendorBookShipment keeps a local SANDBOX-only fallback for when no CourierProvider row is
 * configured; vendorMarkOrderStatus adds the portal's 403 gate on courier-only statuses.
 */

type Tx = Prisma.TransactionClient;

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

export const LOW_STOCK_THRESHOLD = 5;

export const VENDOR_WORKSPACE_STATUSES: string[] = [VENDOR_STATUS.APPROVED, VENDOR_STATUS.CORRECTIONS_REQUESTED];

/** Sub-order statuses the vendor may still act on. */
export const OPEN_FULFILLMENT: string[] = [
  FULFILLMENT_STATUS.PENDING,
  FULFILLMENT_STATUS.PACKED,
  FULFILLMENT_STATUS.READY_FOR_DISPATCH,
];

const FULFILLMENT_RANK: Record<string, number> = {
  [FULFILLMENT_STATUS.PENDING]: 0,
  [FULFILLMENT_STATUS.PACKED]: 1,
  [FULFILLMENT_STATUS.READY_FOR_DISPATCH]: 2,
  [FULFILLMENT_STATUS.DISPATCHED]: 3,
  [FULFILLMENT_STATUS.IN_TRANSIT]: 4,
  [FULFILLMENT_STATUS.DELIVERED]: 5,
};

/** Vendor may only advance PENDING→PACKED→READY_FOR_DISPATCH. Everything above is courier/tracking territory. */
const VENDOR_TRANSITIONS: Record<string, string[]> = {
  [FULFILLMENT_STATUS.PENDING]: [FULFILLMENT_STATUS.PACKED],
  [FULFILLMENT_STATUS.PACKED]: [FULFILLMENT_STATUS.READY_FOR_DISPATCH],
  [FULFILLMENT_STATUS.READY_FOR_DISPATCH]: [],
};

export const FULFILLMENT_ADDRESS_MIN_RANK = FULFILLMENT_RANK[FULFILLMENT_STATUS.PACKED];

export function fulfillmentAddressVisible(status: string): boolean {
  return (FULFILLMENT_RANK[status] ?? -1) >= FULFILLMENT_ADDRESS_MIN_RANK;
}

const IMAGE_MIME_EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const DOC_MIME_EXT: Record<string, string> = { ...IMAGE_MIME_EXT, 'application/pdf': 'pdf' };
// Vercel Functions cap request bodies at 4.5 MB, so stay safely below it.
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_DOC_BYTES = 4 * 1024 * 1024;
const BLOB_PUBLIC_HOST = 'https://[a-z0-9-]+\\.public\\.blob\\.vercel-storage\\.com';
const UPLOAD_PATH = `/uploads/[a-f0-9]{16,40}\\.(?:jpg|jpeg|png|webp)`;
// Portal uploads (local in dev, Blob URL in production).
const UPLOAD_URL_RE = new RegExp(`^(?:${UPLOAD_PATH}|${BLOB_PUBLIC_HOST}${UPLOAD_PATH})$`);
// Seeded catalog art lives under public/products and is a legitimate app-served image source.
const CATALOG_ASSET_RE = /^\/products\/[a-z0-9-]+\.(svg|jpg|jpeg|png|webp)$/;
// Private object key: optional safe folders (documents/, return-evidence/<id>/, payment-proof/<id>/).
const STORAGE_KEY_RE = /^(?:[a-z0-9-]+\/)*[a-f0-9]{8,40}\.(jpg|jpeg|png|webp|pdf)$/;

// ------------------------------------------------------------------
// Schemas (application extras — validation.ts is shared/read-only)
// ------------------------------------------------------------------

export const VENDOR_DOCUMENT_TYPES = ['CNIC_FRONT', 'CNIC_BACK', 'BUSINESS_REG', 'BANK_PROOF', 'NTN', 'OTHER'] as const;

export const documentInputSchema = z.object({
  type: z.enum(VENDOR_DOCUMENT_TYPES),
  storageKey: z.string().regex(STORAGE_KEY_RE, 'Document must be uploaded first.'),
  fileName: z.string().trim().min(1).max(200),
  mime: z.string().min(3).max(100),
  sizeBytes: z.number().int().min(1).max(MAX_DOC_BYTES),
});

export const applicationPayloadSchema = vendorApplicationSchema.extend({
  documents: z.array(documentInputSchema).default([]),
});
export type ApplicationPayload = z.infer<typeof applicationPayloadSchema>;

export const anonymousPayloadSchema = applicationPayloadSchema.extend({
  contactName: z.string().trim().min(2).max(80),
  // Optional — applying never requires an account. Applicants who want to track
  // status online can set a password; leaving it blank creates an unusable
  // throwaway credential and they are never asked to sign in.
  accountPassword: passwordSchema.optional(),
});

export const productInputSchema = productSchema;
export type ProductInput = z.infer<typeof productInputSchema>;

export const stockDecreaseSchema = z.object({
  variantId: z.string().min(1),
  newStock: z.number().int().min(0).max(100_000),
});

export const orderStatusSchema = z.object({
  next: z.enum([FULFILLMENT_STATUS.PACKED, FULFILLMENT_STATUS.READY_FOR_DISPATCH, FULFILLMENT_STATUS.DELIVERED, FULFILLMENT_STATUS.DISPATCHED]),
});

export const shipmentBookingSchema = z.object({
  providerCode: z.literal('SANDBOX').default('SANDBOX'),
  serviceCode: z.string().trim().min(2).max(40).default('standard'),
  weightGrams: z.number().int().min(1).max(50_000).default(500),
});

export const payoutRequestSchema = z.object({
  amountPaisa: z.number().int().min(10000, 'Minimum payout is $100'),
  note: z.string().trim().max(500).optional(),
});

export const storeSettingsSchema = z.object({
  storeName: z.string().trim().min(2).max(80),
  description: z.string().trim().max(2000),
  logoKey: z.union([z.string().regex(UPLOAD_URL_RE), z.literal('')]).optional(),
  bannerKey: z.union([z.string().regex(UPLOAD_URL_RE), z.literal('')]).optional(),
  brandColor: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.literal('')]).optional(),
  featuredProductIds: z.array(z.string()).max(4).default([]),
});
export type StoreSettingsInput = z.infer<typeof storeSettingsSchema>;

export const bankChangeSchema = z.object({
  accountTitle: z.string().trim().min(2).max(100),
  bankName: z.string().trim().min(2).max(80),
  iban: z.string().trim().regex(/^[0-9A-Za-z][0-9A-Za-z\s-]{7,33}$/, 'Enter a valid bank routing + account number (8–34 characters)'),
});

export const supportTicketSchema = z.object({
  subject: z.string().trim().min(5).max(140),
  message: z.string().trim().min(20).max(4000),
});

export const profileEditSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().max(20).optional(),
});

export const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: passwordSchema,
});

export const notificationReadSchema = z.object({ read: z.boolean() });

// ------------------------------------------------------------------
// Guards
// ------------------------------------------------------------------

export async function loadVendorProfile(userId: string): Promise<VendorProfile | null> {
  return prisma.vendorProfile.findUnique({ where: { userId } });
}

/** Page-level layout guard — never throws for missing profile; the UI renders the application zone. */
export type VendorPageState = {
  user: User;
  profile: VendorProfile | null;
  /** 'applicant' = no profile / PENDING / REJECTED → only application pages. */
  zone: 'applicant' | 'workspace' | 'suspended';
  unread: number;
  openOrders: number;
};

export async function vendorPageState(): Promise<VendorPageState> {
  const user = await requireVendorPage();
  const profile = await loadVendorProfile(user.id);
  const unread = await prisma.notification.count({ where: { userId: user.id, readAt: null } });
  let zone: VendorPageState['zone'] = 'applicant';
  let openOrders = 0;
  if (profile && profile.status === VENDOR_STATUS.SUSPENDED) {
    zone = 'suspended';
  } else if (profile && VENDOR_WORKSPACE_STATUSES.includes(profile.status)) {
    zone = 'workspace';
    openOrders = await prisma.vendorOrder.count({ where: { vendorId: profile.id, fulfillmentStatus: { in: OPEN_FULFILLMENT } } });
  }
  return { user, profile, zone, unread, openOrders };
}

/**
 * Workspace page guard. Customers who logged in before applying are allowed into the
 * application zone only (they can POST /api/vendor/apply); everyone else gets the login wall.
 */
export async function vendorWorkspaceGuard(): Promise<{ user: User; profile: VendorProfile }> {
  const user = await getCurrentVendorOrApplicant();
  if (user.role === ROLE.CUSTOMER) redirect('/vendor/application');
  const profile = await loadVendorProfile(user.id);
  if (!profile || profile.status === VENDOR_STATUS.PENDING || profile.status === VENDOR_STATUS.REJECTED) {
    redirect('/vendor/application');
  }
  if (profile.status === VENDOR_STATUS.SUSPENDED) redirect('/vendor');
  if (!VENDOR_WORKSPACE_STATUSES.includes(profile.status)) redirect('/vendor/application');
  return { user, profile };
}

/** Application-zone page guard: any logged-in CUSTOMER or VENDOR. */
export async function vendorApplicationPageGuard(): Promise<{ user: User; profile: VendorProfile | null }> {
  const user = await getCurrentVendorOrApplicant();
  const profile = await loadVendorProfile(user.id);
  return { user, profile };
}

async function getCurrentVendorOrApplicant(): Promise<User> {
  // requireVendorPage redirects non-vendors to login; applicants may still be CUSTOMER.
  const { getCurrentUser } = await import('@/lib/auth');
  const user = await getCurrentUser();
  if (!user) redirect('/auth/login?next=/vendor/application');
  if (user.status === USER_STATUS.SUSPENDED) redirect('/vendor');
  if (user.role !== ROLE.VENDOR && user.role !== ROLE.CUSTOMER) redirect('/');
  return user;
}

/** API guard: session user must be a VENDOR with a profile. */
export async function requireVendorApi(): Promise<{ user: User; profile: VendorProfile }> {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  const profile = await loadVendorProfile(user.id);
  if (!profile) throw new ApiError(404, 'Vendor profile not found. Submit an application first.', 'NO_VENDOR');
  if (profile.status === VENDOR_STATUS.SUSPENDED) throw new ApiError(403, 'Your vendor account is suspended.', 'SUSPENDED');
  return { user, profile };
}

/** API guard for mutating actions that must not run while the application is pending. */
export async function requireVendorWorkspaceApi(): Promise<{ user: User; profile: VendorProfile }> {
  const ctx = await requireVendorApi();
  if (ctx.profile.status !== VENDOR_STATUS.APPROVED && ctx.profile.status !== VENDOR_STATUS.CORRECTIONS_REQUESTED) {
    throw new ApiError(403, 'Your application is still under review — the workspace unlocks after approval.', 'APPLICATION_PENDING');
  }
  return ctx;
}

// ------------------------------------------------------------------
// Secrets display helpers
// ------------------------------------------------------------------

/** Mask a stored (encrypted) secret for display; tolerates legacy plaintext rows without crashing. */
export function maskedFromStored(stored: string | null | undefined): string | null {
  if (!stored) return null;
  try {
    return maskSecret(decryptSecret(stored));
  } catch {
    return maskSecret(stored);
  }
}

// ------------------------------------------------------------------
// Uploads
// ------------------------------------------------------------------

async function readFormFile(req: Request, allowed: Record<string, string>, maxBytes: number, label: string) {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new ApiError(400, 'Expected multipart/form-data with a "file" field.', 'BAD_FORM');
  }
  const file = form.get('file');
  if (!(file instanceof File)) throw new ApiError(400, `No file received in the "${label}" upload.`, 'NO_FILE');
  const ext = allowed[file.type];
  if (!ext) throw new ApiError(422, `Unsupported file type. Allowed: ${Object.keys(allowed).join(', ')}.`, 'BAD_MIME');
  if (file.size > maxBytes) throw new ApiError(422, `File too large (max ${Math.round(maxBytes / 1024 / 1024)} MB).`, 'TOO_LARGE');
  if (file.size === 0) throw new ApiError(422, 'File is empty.', 'EMPTY_FILE');
  const buf = Buffer.from(await file.arrayBuffer());
  return { buf, ext, fileName: file.name.slice(0, 200), mime: file.type, sizeBytes: file.size };
}

/** Store a confidential document outside public/ and return its metadata (no VendorDocument row yet). */
export async function savePrivateDocument(req: Request) {
  const { buf, ext, fileName, mime, sizeBytes } = await readFormFile(req, DOC_MIME_EXT, MAX_DOC_BYTES, 'document');
  const storageKey = `documents/${shortId(16)}.${ext}`;
  if (isBlobConfigured('private')) {
    await putPrivateBlob(storageKey, buf, mime);
    return { storageKey, fileName, mime, sizeBytes };
  }
  const base = path.resolve(process.cwd(), 'storage', 'private');
  const full = path.resolve(base, storageKey);
  if (!full.startsWith(base)) throw new ApiError(400, 'Invalid document path.', 'BAD_PATH');
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buf);
  return { storageKey, fileName, mime, sizeBytes };
}

/** Store a catalog/brand image publicly and return its URL. */
export async function savePublicImage(req: Request) {
  const { buf, ext, fileName, mime, sizeBytes } = await readFormFile(req, IMAGE_MIME_EXT, MAX_IMAGE_BYTES, 'image');
  const name = `${shortId(16)}.${ext}`;
  if (isBlobConfigured('public')) {
    const blob = await putPublicBlob(`uploads/${name}`, buf, mime);
    return { url: blob.url, fileName, mime, sizeBytes };
  }
  const dir = path.resolve(process.cwd(), 'public', 'uploads');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), buf);
  return { url: `/uploads/${name}`, fileName, mime, sizeBytes };
}

function assertUploadUrl(url: string): void {
  // Accept portal uploads and seeded catalog art; reject external URLs and path traversal.
  if (!UPLOAD_URL_RE.test(url) && !CATALOG_ASSET_RE.test(url)) {
    throw new ApiError(422, 'Invalid image reference — upload images through the vendor portal.', 'BAD_IMAGE');
  }
}

async function assertStorageKeysExist(keys: string[]): Promise<void> {
  const base = path.resolve(process.cwd(), 'storage', 'private');
  for (const key of keys) {
    if (!STORAGE_KEY_RE.test(key)) throw new ApiError(422, 'Invalid document reference.', 'BAD_DOC_KEY');
    if (isBlobConfigured('private')) {
      if (!(await privateBlobExists(key))) {
        throw new ApiError(422, 'A referenced document upload is missing — re-upload it.', 'DOC_MISSING');
      }
      continue;
    }
    const full = path.resolve(base, key);
    if (!full.startsWith(base)) throw new ApiError(400, 'Invalid document path.', 'BAD_PATH');
    try {
      await fs.access(full);
    } catch {
      throw new ApiError(422, 'A referenced document upload is missing — re-upload it.', 'DOC_MISSING');
    }
  }
}

// ------------------------------------------------------------------
// Application workflow
// ------------------------------------------------------------------

async function assertRequiredDocuments(docs: z.infer<typeof documentInputSchema>[]): Promise<void> {
  const required = (await getSetting<string[]>(SETTINGS_KEYS.VENDOR_DOCS_REQUIRED)) ?? [];
  const missing = required.filter((t) => (VENDOR_DOCUMENT_TYPES as readonly string[]).includes(t) && !docs.some((d) => d.type === t));
  if (missing.length) throw new ApiError(422, `Missing required document upload(s): ${missing.join(', ')}.`, 'DOCS_MISSING', { missing });
}

function applicationSnapshot(input: ApplicationPayload) {
  const { cnicNumber, iban, documents: _docs, products: _products, ...rest } = input;
  return { ...rest, cnicMasked: maskSecret(cnicNumber), ibanMasked: maskSecret(iban) };
}

async function notifyAdmins(tx: Tx, type: string, title: string, body: string, link?: string): Promise<void> {
  const admins = await tx.user.findMany({ where: { role: { in: [ROLE.ADMIN, ROLE.SUPER_ADMIN] }, status: USER_STATUS.ACTIVE }, select: { id: true } });
  for (const a of admins) await notify(tx, a.id, { type, title, body, link });
}

async function submitApplicationTx(tx: Tx, user: User, input: ApplicationPayload): Promise<{ profile: VendorProfile; application: VendorApplication }> {
  const slug = await uniqueSlug(input.storeName, async (c) => (await tx.vendorProfile.count({ where: { slug: c } })) > 0);
  const profile = await tx.vendorProfile.create({
    data: {
      userId: user.id,
      storeName: input.storeName,
      slug,
      description: input.description,
      legalName: input.legalName,
      phone: input.phone,
      businessAddress: input.businessAddress,
      bankAccountTitle: input.bankAccountTitle,
      bankName: input.bankName,
      cnicNumber: encryptSecret(input.cnicNumber),
      iban: encryptSecret(input.iban),
      status: VENDOR_STATUS.PENDING,
    },
  });
  const application = await tx.vendorApplication.create({
    data: { vendorId: profile.id, status: VENDOR_STATUS.PENDING, submittedData: JSON.stringify(applicationSnapshot(input)) },
  });
  if (input.documents.length) {
    await tx.vendorDocument.createMany({ data: input.documents.map((d) => ({ ...d, vendorId: profile.id })) });
  }
  await tx.vendorBankAccount.create({
    data: { vendorId: profile.id, title: input.bankAccountTitle, bankName: input.bankName, iban: encryptSecret(input.iban), isCurrent: true },
  });
  for (const p of input.products) {
    await createVendorProductTx(tx, profile.id, appProductToInput(p), { applicationId: application.id });
  }
  await notifyAdmins(tx, 'VENDOR_APPLICATION', `New vendor application: ${input.storeName}`, `Legal name: ${input.legalName}. ${input.products.length} product(s) staged.`, '/admin/vendors');
  return { profile, application };
}

type AppProduct = ApplicationPayload['products'][number];

function appProductToInput(p: AppProduct): ProductInput {
  const sizes = [...new Set(p.sizes.map((s) => s.trim()).filter(Boolean))];
  const colors = [...new Set(p.colors.map((c) => c.trim()).filter(Boolean))];
  const variants = sizes.flatMap((size) => colors.map((color) => ({ size, color, stock: p.stockPerVariant, priceDeltaPaisa: 0 })));
  return {
    title: p.title,
    description: p.description,
    categoryId: p.categoryId,
    pricePaisa: p.pricePaisa,
    fabric: p.fabric,
    sizes,
    colors,
    variants,
    imageUrls: p.imageKeys,
  };
}

/** POST /api/vendor/apply-anonymous — unauthenticated visitor registers + applies in one step. */
export async function applyAnonymous(input: z.infer<typeof anonymousPayloadSchema>, ip?: string | null) {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    throw new ApiError(409, 'An account with this email already exists. Sign in, then submit your application from the portal.', 'ACCOUNT_EXISTS');
  }
  await assertRequiredDocuments(input.documents);
  await assertStorageKeysExist(input.documents.map((d) => d.storageKey));
  for (const p of input.products) p.imageKeys.forEach(assertUploadUrl);
  // No password supplied -> an unguessable throwaway credential. The applicant is
  // never asked to sign in; the account exists only to anchor the application.
  const passwordHash = await hashPassword(input.accountPassword ?? crypto.randomBytes(32).toString('base64url'));
  let newUserId: string | null = null;
  const application = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { email: input.email, name: input.contactName, role: ROLE.VENDOR, status: USER_STATUS.PENDING, passwordHash },
    });
    newUserId = user.id;
    const res = await submitApplicationTx(tx, user, input);
    return res.application;
  });
  // AuditLog.actorId references User.id — use the new user's id, not the application id.
  await recordAudit({ actorId: newUserId, actorRole: ROLE.VENDOR, action: 'VENDOR_APPLICATION_SUBMITTED_ANONYMOUS', entityType: 'VendorApplication', entityId: application.id, meta: { storeName: input.storeName }, ip });
  return { applicationId: application.id, status: application.status, credentialsSet: Boolean(input.accountPassword) };
}

/** POST /api/vendor/apply — logged-in user WITHOUT a vendor profile becomes an applicant. */
export async function applyAuthenticated(user: User, input: ApplicationPayload, ip?: string | null) {
  const profile = await loadVendorProfile(user.id);
  if (profile) throw new ApiError(409, 'You already have a vendor profile. Use the resubmission flow for corrections.', 'ALREADY_APPLIED');
  await assertRequiredDocuments(input.documents);
  await assertStorageKeysExist(input.documents.map((d) => d.storageKey));
  for (const p of input.products) p.imageKeys.forEach(assertUploadUrl);
  const application = await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { role: ROLE.VENDOR, status: USER_STATUS.PENDING } });
    const res = await submitApplicationTx(tx, user, input);
    return res.application;
  });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_APPLICATION_SUBMITTED', entityType: 'VendorApplication', entityId: application.id, meta: { storeName: input.storeName }, ip });
  return { applicationId: application.id, status: application.status };
}

/** POST /api/vendor/application/resubmit — corrections resubmission flips the application to RESUBMITTED. */
export async function resubmitApplication(user: User, input: ApplicationPayload, ip?: string | null) {
  const profile = await loadVendorProfile(user.id);
  if (!profile) throw new ApiError(404, 'Submit an application first.', 'NO_PROFILE');
  if (profile.status !== VENDOR_STATUS.CORRECTIONS_REQUESTED) {
    throw new ApiError(409, 'Resubmission is only available after admin corrections are requested.', 'WRONG_STATE');
  }
  const application = await prisma.vendorApplication.findFirst({ where: { vendorId: profile.id }, orderBy: { createdAt: 'desc' } });
  if (!application) throw new ApiError(404, 'Original application record is missing.', 'NO_APPLICATION');
  await assertRequiredDocuments(input.documents);
  await assertStorageKeysExist(input.documents.map((d) => d.storageKey));
  for (const p of input.products) p.imageKeys.forEach(assertUploadUrl);

  const updated = await prisma.$transaction(async (tx) => {
    const slug = profile.slug; // stable public URL survives renames
    await tx.vendorProfile.update({
      where: { id: profile.id },
      data: {
        storeName: input.storeName,
        slug,
        description: input.description,
        legalName: input.legalName,
        phone: input.phone,
        businessAddress: input.businessAddress,
        bankAccountTitle: input.bankAccountTitle,
        bankName: input.bankName,
        cnicNumber: encryptSecret(input.cnicNumber),
        iban: encryptSecret(input.iban),
        status: VENDOR_STATUS.CORRECTIONS_REQUESTED,
        appliedAt: new Date(),
      },
    });
    if (input.documents.length) {
      await tx.vendorDocument.createMany({ data: input.documents.map((d) => ({ ...d, vendorId: profile.id })) });
    }
    const app = await tx.vendorApplication.update({
      where: { id: application.id },
      data: { status: 'RESUBMITTED', submittedData: JSON.stringify(applicationSnapshot(input)) },
    });
    for (const p of input.products) {
      await createVendorProductTx(tx, profile.id, appProductToInput(p), { applicationId: app.id });
    }
    await notifyAdmins(tx, 'VENDOR_APPLICATION', `Application resubmitted: ${input.storeName}`, 'Corrections were resubmitted and are back in the review queue.', '/admin/vendors');
    return app;
  });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_APPLICATION_RESUBMITTED', entityType: 'VendorApplication', entityId: updated.id, ip });
  return { applicationId: updated.id, status: updated.status };
}

/** Latest application record for the status panel. */
export async function latestApplication(vendorId: string) {
  return prisma.vendorApplication.findFirst({
    where: { vendorId },
    orderBy: { createdAt: 'desc' },
    include: { reviews: { orderBy: { createdAt: 'desc' }, take: 5 } },
  });
}

// ------------------------------------------------------------------
// Products
// ------------------------------------------------------------------

async function nextSku(tx: Tx, productSlug: string, size: string, color: string): Promise<string> {
  const base = slugify(`${productSlug}-${size}-${color}`).slice(0, 48) || 'sku';
  return uniqueSlug(base, async (cand) => (await tx.productVariant.count({ where: { sku: cand } })) > 0);
}

function dedupeVariants(input: ProductInput): { size: string; color: string; stock: number; priceDeltaPaisa: number }[] {
  const seen = new Set<string>();
  const out: { size: string; color: string; stock: number; priceDeltaPaisa: number }[] = [];
  const source = input.variants?.length
    ? input.variants.map((v) => ({ size: v.size.trim(), color: v.color.trim(), stock: v.stock, priceDeltaPaisa: v.priceDeltaPaisa }))
    : input.sizes.flatMap((size) => input.colors.map((color) => ({ size: size.trim(), color: color.trim(), stock: 0, priceDeltaPaisa: 0 })));
  for (const v of source) {
    if (!v.size || !v.color) continue;
    const key = `${v.size.toLowerCase()}|${v.color.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  if (!out.length) throw new ApiError(422, 'At least one size/color combination is required.', 'NO_VARIANTS');
  return out;
}

async function createVendorProductTx(tx: Tx, vendorId: string, input: ProductInput, opts?: { applicationId?: string; status?: string }): Promise<Product> {
  const category = await tx.category.findFirst({ where: { id: input.categoryId, active: true } });
  if (!category) throw new ApiError(422, 'Selected category is not available.', 'BAD_CATEGORY');
  input.imageUrls.forEach(assertUploadUrl);
  const variants = dedupeVariants(input);
  const slug = await uniqueSlug(input.title, async (c) => (await tx.product.count({ where: { slug: c } })) > 0);
  const rows = [];
  for (const v of variants) rows.push({ ...v, sku: await nextSku(tx, slug, v.size, v.color) });
  return tx.product.create({
    data: {
      vendorId,
      categoryId: input.categoryId,
      slug,
      title: input.title,
      description: input.description,
      fabric: input.fabric,
      brandLabel: input.brandLabel ?? null,
      basePricePaisa: input.pricePaisa,
      compareAtPaisa: input.compareAtPaisa ?? null,
      status: opts?.status ?? PRODUCT_STATUS.PENDING,
      sizesCsv: input.sizes.join(','),
      colorsCsv: input.colors.join(','),
      applicationId: opts?.applicationId ?? null,
      variants: { create: rows.map((r) => ({ size: r.size, color: r.color, sku: r.sku, stock: r.stock, priceDeltaPaisa: r.priceDeltaPaisa })) },
      images: { create: input.imageUrls.map((url, i) => ({ url, alt: input.title, sortOrder: i })) },
    },
    include: { variants: true, images: true },
  });
}

/** POST /api/vendor/products — standalone new product, awaits admin approval. */
export async function createVendorProduct(user: User, profile: VendorProfile, input: ProductInput, ip?: string | null) {
  const product = await prisma.$transaction((tx) => createVendorProductTx(tx, profile.id, input));
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_PRODUCT_CREATED', entityType: 'Product', entityId: product.id, meta: { title: product.title }, ip });
  await notify(prisma, user.id, { type: 'PRODUCT_SUBMITTED', title: 'Product submitted', body: `"${product.title}" is awaiting admin review before it goes live.`, link: '/vendor/products' });
  return { id: product.id, slug: product.slug, status: product.status };
}

async function loadOwnProduct(productId: string, vendorId: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId, deletedAt: null }, include: { variants: true, images: true } });
  if (!product) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');
  return product;
}

export type VersionSubmitResult = { kind: 'VERSION' | 'DIRECT'; versionId?: string };

/**
 * EDIT APPROVAL RULE: for PUBLISHED products changes NEVER touch published fields directly —
 * a ProductVersion (status PENDING) is created containing the proposed fields plus variant stock
 * deltas (admin applies absolute target stock from `variants`). For products still awaiting their
 * first approval (PENDING/DRAFT/REJECTED) direct edits are allowed — nothing is published yet.
 */
export async function submitProductChanges(user: User, profile: VendorProfile, productId: string, input: ProductInput, ip?: string | null): Promise<VersionSubmitResult> {
  const product = await loadOwnProduct(productId, profile.id);
  input.imageUrls.forEach(assertUploadUrl);
  const category = await prisma.category.findFirst({ where: { id: input.categoryId, active: true } });
  if (!category) throw new ApiError(422, 'Selected category is not available.', 'BAD_CATEGORY');
  const variants = dedupeVariants(input);

  if (product.status === PRODUCT_STATUS.PUBLISHED) {
    const targets = variants.map((v) => {
      const found = product.variants.find((x) => x.size === v.size && x.color === v.color);
      return { ...v, variantId: found?.id ?? null };
    });
    const stockDeltas: Record<string, number> = {};
    for (const t of targets) {
      if (t.variantId) {
        const cur = product.variants.find((x) => x.id === t.variantId)!;
        stockDeltas[t.variantId] = t.stock - cur.stock;
      }
    }
    const snapshot = {
      title: input.title,
      description: input.description,
      fabric: input.fabric,
      brandLabel: input.brandLabel ?? null,
      categoryId: input.categoryId,
      pricePaisa: input.pricePaisa,
      compareAtPaisa: input.compareAtPaisa ?? null,
      sizes: [...new Set(variants.map((v) => v.size))],
      colors: [...new Set(variants.map((v) => v.color))],
      imageUrls: input.imageUrls,
      variants: targets.map((t) => ({ size: t.size, color: t.color, stock: t.stock, priceDeltaPaisa: t.priceDeltaPaisa })),
      stockDeltas,
    };
    const result = await prisma.$transaction(async (tx) => {
      await tx.productVersion.updateMany({ where: { productId: product.id, status: VERSION_STATUS.PENDING }, data: { status: VERSION_STATUS.SUPERSEDED } });
      const version = await tx.productVersion.create({ data: { productId: product.id, data: JSON.stringify(snapshot), changeType: 'EDIT', status: VERSION_STATUS.PENDING } });
      return version;
    });
    await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'PRODUCT_VERSION_SUBMITTED', entityType: 'ProductVersion', entityId: result.id, meta: { productId: product.id }, ip });
    await notify(prisma, user.id, { type: 'PRODUCT_CHANGE_PENDING', title: 'Changes submitted for review', body: `Your edits to "${product.title}" are queued for admin review. The live listing stays unchanged until approved.`, link: `/vendor/products/${product.id}` });
    return { kind: 'VERSION', versionId: result.id };
  }

  if (![PRODUCT_STATUS.PENDING, PRODUCT_STATUS.DRAFT, PRODUCT_STATUS.REJECTED].includes(product.status as never)) {
    throw new ApiError(409, 'Archived products cannot be edited. Submit a new product instead.', 'ARCHIVED');
  }
  await prisma.$transaction(async (tx) => {
    await tx.product.update({
      where: { id: product.id },
      data: {
        title: input.title,
        description: input.description,
        fabric: input.fabric,
        brandLabel: input.brandLabel ?? null,
        categoryId: input.categoryId,
        basePricePaisa: input.pricePaisa,
        compareAtPaisa: input.compareAtPaisa ?? null,
        sizesCsv: [...new Set(variants.map((v) => v.size))].join(','),
        colorsCsv: [...new Set(variants.map((v) => v.color))].join(','),
        status: product.status === PRODUCT_STATUS.REJECTED || (product.status === PRODUCT_STATUS.DRAFT && product.rejectionReason) ? PRODUCT_STATUS.PENDING : product.status,
        rejectionReason: null,
      },
    });
    for (const v of variants) {
      const found = product.variants.find((x) => x.size === v.size && x.color === v.color);
      if (found) {
        await tx.productVariant.update({ where: { id: found.id }, data: { stock: v.stock, priceDeltaPaisa: v.priceDeltaPaisa, active: true } });
      } else {
        const sku = await nextSku(tx, product.slug, v.size, v.color);
        await tx.productVariant.create({ data: { productId: product.id, size: v.size, color: v.color, sku, stock: v.stock, priceDeltaPaisa: v.priceDeltaPaisa } });
      }
    }
    for (const old of product.variants) {
      const still = variants.some((v) => v.size === old.size && v.color === old.color);
      if (!still && old.active) await tx.productVariant.update({ where: { id: old.id }, data: { active: false, stock: 0 } });
    }
    await tx.productImage.deleteMany({ where: { productId: product.id } });
    for (let i = 0; i < input.imageUrls.length; i++) {
      await tx.productImage.create({ data: { productId: product.id, url: input.imageUrls[i], alt: input.title, sortOrder: i } });
    }
  });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_PRODUCT_DIRECT_UPDATE', entityType: 'Product', entityId: product.id, meta: { title: product.title, preApproval: true }, ip });
  return { kind: 'DIRECT' };
}

/** Withdraw a pending ProductVersion (SUPERSEDED). */
export async function withdrawProductVersion(user: User, profile: VendorProfile, productId: string, ip?: string | null) {
  const product = await loadOwnProduct(productId, profile.id);
  const version = await prisma.productVersion.findFirst({ where: { productId: product.id, status: VERSION_STATUS.PENDING } });
  if (!version) throw new ApiError(409, 'No pending change to withdraw.', 'NO_PENDING');
  await prisma.productVersion.update({ where: { id: version.id }, data: { status: VERSION_STATUS.SUPERSEDED } });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'PRODUCT_VERSION_WITHDRAWN', entityType: 'ProductVersion', entityId: version.id, meta: { productId }, ip });
  return { versionId: version.id };
}

/**
 * Emergency stock DECREASE only. Increases must go through the version workflow —
 * this endpoint refuses any newStock above the current value.
 */
export async function decreaseVariantStock(user: User, profile: VendorProfile, productId: string, variantId: string, newStock: number, ip?: string | null) {
  const product = await loadOwnProduct(productId, profile.id);
  const variant = product.variants.find((v) => v.id === variantId);
  if (!variant) throw new ApiError(404, 'Variant not found on this product.', 'NOT_FOUND');
  if (newStock > variant.stock) {
    throw new ApiError(422, 'Stock can only be DECREASED directly. Raising stock goes through the change-review workflow.', 'INCREASE_BLOCKED', { current: variant.stock });
  }
  if (newStock < 0) throw new ApiError(422, 'Stock cannot be negative.', 'NEGATIVE');
  await prisma.productVariant.update({ where: { id: variant.id }, data: { stock: newStock } });
  await recordAudit({
    actorId: user.id,
    actorRole: ROLE.VENDOR,
    action: 'VENDOR_STOCK_EMERGENCY_DECREASE',
    entityType: 'ProductVariant',
    entityId: variant.id,
    meta: { productId, sku: variant.sku, from: variant.stock, to: newStock },
    ip,
  });
  return { variantId: variant.id, stock: newStock, sku: variant.sku };
}

// ------------------------------------------------------------------
// Orders & fulfillment
// ------------------------------------------------------------------

async function loadOwnVendorOrder(vendorOrderId: string, vendorId: string) {
  const vo = await prisma.vendorOrder.findFirst({
    where: { id: vendorOrderId, vendorId },
    include: { order: true, shipments: { include: { provider: true, events: { orderBy: { occurredAt: 'asc' } } } } },
  });
  if (!vo) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');
  return vo;
}

/** Server-side validated vendor transitions: PENDING→PACKED→READY_FOR_DISPATCH. DELIVERED is courier-only (403). */
export async function vendorMarkOrderStatus(user: User, profile: VendorProfile, vendorOrderId: string, next: string, ip?: string | null) {
  const vo = await loadOwnVendorOrder(vendorOrderId, profile.id);
  if ([ORDER_STATUS.CANCELLED, ORDER_STATUS.REFUNDED, ORDER_STATUS.RETURNED].includes(vo.order.status as never)) {
    throw new ApiError(409, 'This order was cancelled or returned — no further fulfillment actions.', 'ORDER_CLOSED');
  }
  if (next === FULFILLMENT_STATUS.DELIVERED || next === FULFILLMENT_STATUS.DISPATCHED || next === FULFILLMENT_STATUS.IN_TRANSIT) {
    throw new ApiError(403, 'Vendors cannot mark orders dispatched/delivered — those statuses come only from the courier tracking flow.', 'FORBIDDEN_TRANSITION');
  }
  const allowed = VENDOR_TRANSITIONS[vo.fulfillmentStatus] ?? [];
  if (!allowed.includes(next)) {
    throw new ApiError(409, `Cannot move ${vo.vendorOrderNo} from ${vo.fulfillmentStatus} to ${next}.`, 'BAD_TRANSITION', { current: vo.fulfillmentStatus, allowed });
  }
  // Shared service: transactional update + OrderStatusEvent + customer notice + master-order rollup + audit (actorRole VENDOR).
  await dMarkVendorOrderStatus(user.id, vo.id, next as FulfillmentStatusValue);
  return { id: vo.id, fulfillmentStatus: next };
}

export type ShipmentBookingResult = { shipmentId: string; awbNo: string | null; trackingCode: string | null; sandbox: boolean };

/**
 * Book a courier shipment for a sub-order. Primary path is the shared agent-D service
 * (fulfillment.bookShipment): validates the configured CourierProvider/service, books via the
 * adapter, marks the sub-order DISPATCHED, creates the COD collection row, notifies the customer,
 * rolls up the master order and audit-logs. If no courier provider/adapter is configured (e.g. an
 * unseeded DB), we fall back to a strictly local SANDBOX label so the portal stays usable — the
 * fallback artifacts are clearly labeled as sandbox and never pretend to be a real shipment.
 */
export async function vendorBookShipment(
  user: User,
  profile: VendorProfile,
  vendorOrderId: string,
  args: { providerCode: string; serviceCode: string; weightGrams: number },
  ip?: string | null,
): Promise<ShipmentBookingResult> {
  const vo = await loadOwnVendorOrder(vendorOrderId, profile.id);
  if (vo.fulfillmentStatus !== FULFILLMENT_STATUS.READY_FOR_DISPATCH) {
    throw new ApiError(409, 'Mark the order PACKED, then READY_FOR_DISPATCH, before booking a courier.', 'PACK_FIRST');
  }
  if (vo.shipments.length > 0) throw new ApiError(409, 'A shipment is already booked for this sub-order.', 'ALREADY_BOOKED');

  try {
    const shipment = await courierBookShipment(user.id, vo.id, args.providerCode, args.serviceCode, args.weightGrams);
    await notify(prisma, user.id, {
      type: 'SHIPMENT_BOOKED',
      title: `Label created for ${vo.vendorOrderNo}`,
      body: `${args.providerCode} AWB ${shipment.awbNo ?? '—'} — tracking ${shipment.trackingCode ?? 'pending'}.${args.providerCode === 'SANDBOX' ? ' SANDBOX only, no real courier is connected.' : ''}`,
      link: `/vendor/orders/${vo.id}`,
    });
    return { shipmentId: shipment.id, awbNo: shipment.awbNo, trackingCode: shipment.trackingCode, sandbox: args.providerCode === 'SANDBOX' };
  } catch (e) {
    const code = e instanceof ApiError ? e.code : 'ERROR';
    if (code !== 'NO_COURIER' && code !== 'COURIER_NOT_CONFIGURED') throw e;
    if (args.providerCode !== 'SANDBOX') {
      throw new ApiError(422, 'No live courier is configured — only SANDBOX bookings are possible.', 'NO_COURIER');
    }
    // else: fall through to the local sandbox label below
  }

  const snapshot = parseAddressSnapshot(vo.order.addressSnapshot);
  const codAmountPaisa = vo.order.paymentMethod === PAYMENT_METHOD.COD ? vo.itemsTotalPaisa + vo.shippingPaisa : 0;
  const courier = getCourier('SANDBOX');
  const { awbNo, trackingCode } = await courier.bookShipment({
    vendorOrderNo: vo.vendorOrderNo,
    recipient: { name: snapshot.recipient, phone: snapshot.phone, address: [snapshot.line1, snapshot.line2].filter(Boolean).join(', '), city: snapshot.city },
    weightGrams: args.weightGrams,
    codAmountPaisa,
    serviceCode: args.serviceCode,
  });
  const provider = await prisma.courierProvider.findUnique({ where: { code: 'SANDBOX' } });
  const shipment = await prisma.shipment.create({
    data: {
      vendorOrderId: vo.id,
      providerId: provider?.id ?? null,
      trackingCode,
      awbNo,
      status: 'LABEL_CREATED',
      weightGrams: args.weightGrams,
      events: { create: { status: 'LABEL_CREATED', location: '—', note: `SANDBOX label for ${args.serviceCode} — not a real shipment. AWB ${awbNo}`, source: 'SANDBOX' } },
    },
  });
  await recordAudit({
    actorId: user.id,
    actorRole: ROLE.VENDOR,
    action: 'VENDOR_SHIPMENT_BOOKED_SANDBOX',
    entityType: 'Shipment',
    entityId: shipment.id,
    meta: { vendorOrderId: vo.id, awbNo, trackingCode, serviceCode: args.serviceCode, sandbox: true },
    ip,
  });
  await notify(prisma, user.id, { type: 'SHIPMENT_BOOKED', title: `Sandbox label created for ${vo.vendorOrderNo}`, body: `AWB ${awbNo} — SANDBOX only, no real courier is connected.`, link: `/vendor/orders/${vo.id}` });
  return { shipmentId: shipment.id, awbNo, trackingCode, sandbox: true };
}

export type AddressSnapshot = { recipient: string; phone: string; line1: string; line2: string; city: string; province: string };

export function parseAddressSnapshot(raw: string): AddressSnapshot {
  let o: Record<string, unknown> = {};
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    /* corrupted snapshot → render empty */
  }
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  return { recipient: s(o.recipient), phone: s(o.phone), line1: s(o.line1), line2: s(o.line2), city: s(o.city), province: s(o.province) };
}

// ------------------------------------------------------------------
// Payouts
// ------------------------------------------------------------------

/**
 * Payout request via the shared agent-D service (payout.requestPayout): amount is validated
 * against the ledger-derived ELIGIBLE balance recomputed server-side, admins + vendor are
 * notified and the request is audit-logged (actorRole VENDOR). The optional note is attached
 * afterwards, scoped to this vendor's own payout row (isolation invariant).
 */
export async function vendorRequestPayout(user: User, profile: VendorProfile, amountPaisa: number, note?: string, _ip?: string | null) {
  const payout = await dRequestPayout(user.id, amountPaisa);
  if (note) {
    await prisma.payoutRequest.updateMany({ where: { id: payout.id, vendorId: profile.id }, data: { note } });
  }
  return { id: payout.id, status: payout.status };
}

// ------------------------------------------------------------------
// Store settings
// ------------------------------------------------------------------

export function featuredProductsSettingKey(vendorId: string): string {
  return `vendor.featuredProducts.${vendorId}`;
}

export async function getFeaturedProductIds(vendorId: string): Promise<string[]> {
  try {
    const v = await getSetting<string[]>(featuredProductsSettingKey(vendorId));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Cosmetic fields save instantly (they don't touch storefront product data). */
export async function updateVendorStore(user: User, profile: VendorProfile, input: StoreSettingsInput, ip?: string | null) {
  if (input.logoKey) assertUploadUrl(input.logoKey);
  if (input.bannerKey) assertUploadUrl(input.bannerKey);
  const featured = [...new Set(input.featuredProductIds)].slice(0, 4);
  if (featured.length) {
    const own = await prisma.product.findMany({ where: { id: { in: featured }, vendorId: profile.id, status: PRODUCT_STATUS.PUBLISHED, deletedAt: null }, select: { id: true } });
    if (own.length !== featured.length) throw new ApiError(422, 'Featured products must be your own published products.', 'BAD_FEATURED');
  }
  await prisma.vendorProfile.update({
    where: { id: profile.id },
    data: {
      storeName: input.storeName,
      description: input.description || null,
      logoKey: input.logoKey || null,
      bannerKey: input.bannerKey || null,
      brandColor: input.brandColor || null,
    },
  });
  await prisma.platformSetting.upsert({
    where: { key: featuredProductsSettingKey(profile.id) },
    update: { value: JSON.stringify(featured), updatedBy: user.id },
    create: { key: featuredProductsSettingKey(profile.id), value: JSON.stringify(featured), updatedBy: user.id },
  });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_STORE_SETTINGS_UPDATED', entityType: 'VendorProfile', entityId: profile.id, meta: { storeName: input.storeName, featured }, ip });
}

// ------------------------------------------------------------------
// Bank account change
// ------------------------------------------------------------------

/** New bank details land as isCurrent=false rows until an admin verifies them. */
export async function requestBankAccountChange(user: User, profile: VendorProfile, input: z.infer<typeof bankChangeSchema>, ip?: string | null) {
  const account = await prisma.vendorBankAccount.create({
    data: { vendorId: profile.id, title: input.accountTitle, bankName: input.bankName, iban: encryptSecret(input.iban.toUpperCase()), isCurrent: false },
  });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_BANK_CHANGE_REQUESTED', entityType: 'VendorBankAccount', entityId: account.id, meta: { bankName: input.bankName }, ip });
  await notifyAdmins(prisma, 'BANK_CHANGE', `Bank change requested: ${profile.storeName}`, 'A vendor submitted new payout bank details awaiting verification.', '/admin/vendors');
  return { id: account.id };
}

// ------------------------------------------------------------------
// Profile / notifications / support
// ------------------------------------------------------------------

export async function updateVendorProfileUser(user: User, input: z.infer<typeof profileEditSchema>, ip?: string | null) {
  await prisma.user.update({ where: { id: user.id }, data: { name: input.name, phone: input.phone || null } });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_PROFILE_UPDATED', entityType: 'User', entityId: user.id, ip });
}

export async function changeVendorPassword(user: User, currentPassword: string, newPassword: string, ip?: string | null) {
  const ok = await verifyPassword(currentPassword, user.passwordHash);
  if (!ok) throw new ApiError(403, 'Current password is incorrect.', 'BAD_PASSWORD');
  if (currentPassword === newPassword) throw new ApiError(422, 'New password must differ from the current one.', 'SAME_PASSWORD');
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(newPassword) } });
  await recordAudit({ actorId: user.id, actorRole: ROLE.VENDOR, action: 'VENDOR_PASSWORD_CHANGED', entityType: 'User', entityId: user.id, ip });
}

export async function setNotificationRead(user: User, notificationId: string, read: boolean) {
  const n = await prisma.notification.findFirst({ where: { id: notificationId, userId: user.id } });
  if (!n) throw new ApiError(404, 'Notification not found.', 'NOT_FOUND');
  await prisma.notification.update({ where: { id: n.id }, data: { readAt: read ? new Date() : null } });
  return { id: n.id, read };
}

/**
 * Honest support channel: tickets become in-app notifications for admins plus an AuditLog row.
 * There is no separate ticket system; replies arrive as notifications.
 */
export async function createSupportTicket(user: User, profile: VendorProfile | null, input: z.infer<typeof supportTicketSchema>, ip?: string | null) {
  const storeName = profile?.storeName ?? user.name;
  await recordAudit({
    actorId: user.id,
    actorRole: ROLE.VENDOR,
    action: 'VENDOR_SUPPORT_TICKET',
    entityType: 'SUPPORT_TICKET',
    entityId: user.id,
    meta: { subject: input.subject, message: input.message, storeName },
    ip,
  });
  await notifyAdmins(prisma, 'SUPPORT_TICKET', `Vendor support: ${input.subject}`, `${storeName}: ${input.message}`, '/admin/support');
  await notify(prisma, user.id, { type: 'SUPPORT_TICKET', title: `Ticket received: ${input.subject}`, body: 'Our team has been notified. Replies appear in your notifications.', link: '/vendor/profile' });
  return { ok: true as const };
}

export async function listSupportTickets(userId: string) {
  return prisma.auditLog.findMany({ where: { actorId: userId, entityType: 'SUPPORT_TICKET' }, orderBy: { createdAt: 'desc' }, take: 100 });
}

// ------------------------------------------------------------------
// Finance
// ------------------------------------------------------------------

export type LedgerFilters = { entryType?: string; from?: Date; to?: Date };

export async function vendorLedger(vendorId: string, filters: LedgerFilters, take = 300) {
  return prisma.ledgerEntry.findMany({
    where: {
      vendorId,
      ...(filters.entryType ? { entryType: filters.entryType } : {}),
      ...(filters.from || filters.to ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take,
    include: { vendorOrder: { select: { vendorOrderNo: true, order: { select: { orderNo: true } } } } },
  });
}

/** Sum of non-payout entries still gated behind settleEligibleAt > now. */
export async function vendorPendingSettlementPaisa(vendorId: string): Promise<number> {
  const now = new Date();
  const rows = await prisma.ledgerEntry.findMany({
    where: { vendorId, settleEligibleAt: { gt: now }, entryType: { notIn: ['PAYOUT', 'PAYOUT_REVERSAL'] } },
    select: { amountPaisa: true },
  });
  return rows.reduce((a, r) => a + r.amountPaisa, 0);
}

function csvCell(v: unknown): string {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildLedgerCsv(rows: { createdAt: Date; entryType: string; amountPaisa: number; description: string; orderNo?: string | null; vendorOrderNo?: string | null; settled: boolean; settleEligibleAt: Date | null }[]): string {
  const header = ['Date', 'Type', 'Amount (PKR)', 'Description', 'Order', 'Sub-order', 'Settled', 'Settle eligible at'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        csvCell(r.createdAt.toISOString()),
        csvCell(r.entryType),
        csvCell((r.amountPaisa / 100).toFixed(2)),
        csvCell(r.description),
        csvCell(r.orderNo ?? ''),
        csvCell(r.vendorOrderNo ?? ''),
        csvCell(r.settled ? 'YES' : 'NO'),
        csvCell(r.settleEligibleAt ? r.settleEligibleAt.toISOString() : ''),
      ].join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

// ------------------------------------------------------------------
// Dashboard aggregates
// ------------------------------------------------------------------

export type DailyDelivered = { day: string; count: number };

/** Delivered sub-orders per day over the last `days` days (buckets by updatedAt — no deliveredAt on VendorOrder). */
export async function vendorDailyDelivered(vendorId: string, days = 30): Promise<DailyDelivered[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows = await prisma.vendorOrder.findMany({
    where: { vendorId, fulfillmentStatus: FULFILLMENT_STATUS.DELIVERED, updatedAt: { gte: since } },
    select: { updatedAt: true },
  });
  const buckets = new Map<string, number>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
    buckets.set(d.toISOString().slice(0, 10), 0);
  }
  for (const r of rows) {
    const key = r.updatedAt.toISOString().slice(0, 10);
    if (buckets.has(key)) buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  return [...buckets.entries()].map(([day, count]) => ({ day, count }));
}

export async function vendorLowStockVariants(vendorId: string, limit = 8) {
  return prisma.productVariant.findMany({
    where: { stock: { lte: LOW_STOCK_THRESHOLD }, active: true, product: { vendorId, deletedAt: null, status: { not: PRODUCT_STATUS.ARCHIVED } } },
    orderBy: { stock: 'asc' },
    take: limit,
    include: { product: { select: { id: true, title: true, status: true } } },
  });
}

export async function vendorPendingReviewCounts(vendorId: string) {
  const [productsPending, versionsPending] = await Promise.all([
    prisma.product.count({ where: { vendorId, status: PRODUCT_STATUS.PENDING, deletedAt: null } }),
    prisma.productVersion.count({ where: { status: VERSION_STATUS.PENDING, product: { vendorId } } }),
  ]);
  return { productsPending, versionsPending };
}
