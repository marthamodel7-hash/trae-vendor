import 'server-only';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db';
import { ApiError } from '../api';
import { ROLE, USER_STATUS } from '../enums';
import { notify } from '../notify';

const BANK_VERIFIED = 'VENDOR_BANK_ACCOUNT_VERIFIED';
const SUPPORT_TICKET = 'VENDOR_SUPPORT_TICKET';
const SUPPORT_REPLY = 'ADMIN_SUPPORT_REPLY';
const SUPPORT_ENTITY = 'SUPPORT_TICKET';
const PAGE_SIZE = 20;
const ticketWhere = { action: SUPPORT_TICKET, entityType: SUPPORT_ENTITY };
const replyWhere = { action: SUPPORT_REPLY, entityType: SUPPORT_ENTITY };
const chronological = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.AuditLogOrderByWithRelationInput[];
const actorSelect = { id: true, name: true, email: true, deletedAt: true, status: true } satisfies Prisma.UserSelect;
const ticketSelect = {
  id: true, actorId: true, meta: true, createdAt: true, actor: { select: actorSelect },
} satisfies Prisma.AuditLogSelect;
const idSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const pageSchema = z.coerce.number().int().min(1).max(10_000).catch(1);
const ticketMetadataSchema = z.object({
  subject: z.string().trim().min(1).max(140),
  message: z.string().trim().min(1).max(4000),
  storeName: z.string().trim().max(200),
});
export const bankVerificationSchema = z.object({ confirm: z.literal(true) }).strict();
export const supportReplySchema = z.object({
  message: z.string().trim().min(1).max(4000),
  idempotencyKey: z.string().uuid(),
}).strict();

type Db = Prisma.TransactionClient;

function validated<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(422, 'Check the supplied identifiers and message (1–4,000 characters).', 'VALIDATION');
  return parsed.data;
}

/** Do not rely on a previously loaded user object, layout, or client-side role. */
async function requireContactAdmin(adminId: string, db: Db = prisma) {
  const admin = await db.user.findUnique({ where: { id: adminId }, select: { id: true, role: true, status: true, deletedAt: true } });
  if (!admin || admin.deletedAt || admin.status !== USER_STATUS.ACTIVE || ![ROLE.ADMIN, ROLE.SUPER_ADMIN].some((role) => role === admin.role)) {
    throw new ApiError(403, 'An active administrator account is required.', 'FORBIDDEN');
  }
  return admin;
}

/** JSON-only, same-origin writes complement the existing HttpOnly/SameSite session cookie. */
export function assertContactRequest(req: Request): void {
  if (req.headers.get('origin') !== new URL(req.url).origin) {
    throw new ApiError(403, 'Submit this action from the admin portal.', 'CROSS_ORIGIN');
  }
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Send an application/json request.', 'UNSUPPORTED_MEDIA_TYPE');
  }
}

/** A vendor-row lock is shared with payout operations; never decrypt or return bank data here. */
export async function verifyVendorBankAccount(adminId: string, vendorId: string, accountId: string, ip?: string) {
  return prisma.$transaction(async (tx) => {
    const admin = await requireContactAdmin(adminId, tx);
    validated(idSchema, vendorId);
    validated(idSchema, accountId);
    await tx.$queryRaw`SELECT "id" FROM "VendorProfile" WHERE "id" = ${vendorId} FOR UPDATE`;
    const vendor = await tx.vendorProfile.findUnique({ where: { id: vendorId }, select: { userId: true } });
    const account = await tx.vendorBankAccount.findFirst({ where: { id: accountId, vendorId } });
    if (!vendor || !account) throw new ApiError(404, 'Bank account not found for this vendor.', 'NOT_FOUND');
    if (account.isCurrent) return { id: account.id, status: 'CURRENT' as const };
    const previousDecision = await tx.auditLog.findFirst({
      where: { action: BANK_VERIFIED, entityType: 'VendorBankAccount', entityId: account.id }, select: { id: true },
    });
    // A delayed retry must not restore an account replaced by a later verification.
    if (previousDecision) return { id: account.id, status: 'SUPERSEDED' as const };
    await tx.vendorBankAccount.updateMany({ where: { vendorId, isCurrent: true }, data: { isCurrent: false } });
    await tx.vendorBankAccount.update({ where: { id: account.id }, data: { isCurrent: true } });
    await tx.vendorProfile.update({
      where: { id: vendorId }, data: { bankAccountTitle: account.title, bankName: account.bankName, iban: account.iban },
    });
    // VendorBankAccount has no verifiedAt/verifiedBy columns: retain them in the immutable audit.
    await tx.auditLog.create({ data: {
      actorId: admin.id, actorRole: admin.role, action: BANK_VERIFIED, entityType: 'VendorBankAccount', entityId: account.id,
      meta: JSON.stringify({ vendorId, verifiedBy: admin.id, verifiedAt: new Date().toISOString() }), ip: ip ?? null,
    } });
    await notify(tx, vendor.userId, {
      type: 'BANK_CHANGE', title: 'Payout bank account verified',
      body: 'Your requested bank account has been verified and is now your payout destination.', link: '/vendor/profile',
    });
    return { id: account.id, status: 'VERIFIED' as const };
  }, { isolationLevel: 'ReadCommitted' });
}

function parseMetadata(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    // Historical audit data is not assumed valid; the inbox explicitly displays a warning.
    return null;
  }
}

function ticketMetadata(raw: string | null) {
  const result = ticketMetadataSchema.safeParse(parseMetadata(raw));
  return result.success
    ? { ...result.data, metadataValid: true }
    : { subject: 'Unreadable support ticket', message: 'The saved ticket content is missing or invalid. Ask the sender to resubmit the details.', storeName: 'Unknown store', metadataValid: false };
}

function pagination(total: number, input: unknown) {
  const requested = typeof input === 'string' || typeof input === 'number' ? pageSchema.parse(input) : 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requested, pages);
  return { total, page, pages, pageSize: PAGE_SIZE };
}

function ticketView(ticket: Prisma.AuditLogGetPayload<{ select: typeof ticketSelect }>) {
  return {
    id: ticket.id, createdAt: ticket.createdAt, actor: ticket.actor,
    canReply: Boolean(ticket.actor && !ticket.actor.deletedAt && ticket.actor.status !== USER_STATUS.DELETED),
    ...ticketMetadata(ticket.meta),
  };
}

export async function listAdminSupportTickets(adminId: string, pageInput: unknown = 1) {
  await requireContactAdmin(adminId);
  const paged = pagination(await prisma.auditLog.count({ where: ticketWhere }), pageInput);
  const rows = await prisma.auditLog.findMany({
    where: ticketWhere, select: ticketSelect, orderBy: chronological,
    skip: (paged.page - 1) * PAGE_SIZE, take: PAGE_SIZE,
  });
  const counts = rows.length ? await prisma.auditLog.groupBy({
    by: ['entityId'], where: { ...replyWhere, entityId: { in: rows.map((row) => row.id) } }, _count: { _all: true },
  }) : [];
  const replyCounts = new Map(counts.map((row) => [row.entityId, row._count._all]));
  return { ...paged, tickets: rows.map((row) => ({ ...ticketView(row), replyCount: replyCounts.get(row.id) ?? 0 })) };
}

export async function getAdminSupportTicket(adminId: string, ticketId: string, pageInput: unknown = 1) {
  await requireContactAdmin(adminId);
  validated(idSchema, ticketId);
  const ticket = await prisma.auditLog.findFirst({ where: { ...ticketWhere, id: ticketId }, select: ticketSelect });
  if (!ticket) return null;
  const where = { ...replyWhere, entityId: ticketId };
  const paged = pagination(await prisma.auditLog.count({ where }), pageInput);
  const rows = await prisma.auditLog.findMany({
    where, select: { id: true, meta: true, createdAt: true, actor: { select: { name: true } } },
    orderBy: chronological, skip: (paged.page - 1) * PAGE_SIZE, take: PAGE_SIZE,
  });
  const replies = rows.map((row) => {
    const result = z.object({ message: z.string().min(1).max(4000) }).safeParse(parseMetadata(row.meta));
    return { id: row.id, createdAt: row.createdAt, author: row.actor?.name ?? 'Administrator', message: result.success ? result.data.message : 'Saved reply content is unavailable.' };
  });
  return { ...paged, ticket: ticketView(ticket), replies };
}

export async function replyToSupportTicket(adminId: string, ticketId: string, rawInput: unknown, ip?: string) {
  return prisma.$transaction(async (tx) => {
    const admin = await requireContactAdmin(adminId, tx);
    validated(idSchema, ticketId);
    const input = validated(supportReplySchema, rawInput);
    await tx.$queryRaw`SELECT "id" FROM "AuditLog" WHERE "id" = ${ticketId} AND "action" = ${SUPPORT_TICKET} AND "entityType" = ${SUPPORT_ENTITY} FOR UPDATE`;
    const ticket = await tx.auditLog.findFirst({ where: { ...ticketWhere, id: ticketId }, select: ticketSelect });
    if (!ticket) throw new ApiError(404, 'Support ticket not found.', 'NOT_FOUND');
    // entityId on the original row is a user ID, NOT a ticket ID or trusted recipient override.
    if (!ticket.actorId || !ticket.actor || ticket.actor.deletedAt || ticket.actor.status === USER_STATUS.DELETED) {
      throw new ApiError(409, 'The original sender is unavailable. A reply cannot be delivered.', 'RECIPIENT_UNAVAILABLE');
    }
    const replyId = `support-reply-${createHash('sha256').update(`${ticketId}:${input.idempotencyKey}`).digest('hex')}`;
    const previous = await tx.auditLog.findUnique({ where: { id: replyId } });
    if (previous) {
      const metadata = z.object({ message: z.string() }).safeParse(parseMetadata(previous.meta));
      if (previous.actorId !== admin.id || !metadata.success || metadata.data.message !== input.message) {
        throw new ApiError(409, 'This reply was already submitted with different content. Reload before sending another reply.', 'IDEMPOTENCY_CONFLICT');
      }
      return { id: previous.id, alreadySent: true };
    }
    const subject = ticketMetadata(ticket.meta).subject;
    await tx.auditLog.create({ data: {
      id: replyId, actorId: admin.id, actorRole: admin.role, action: SUPPORT_REPLY, entityType: SUPPORT_ENTITY, entityId: ticket.id,
      meta: JSON.stringify({ ticketId: ticket.id, recipientId: ticket.actorId, subject, message: input.message }), ip: ip ?? null,
    } });
    await notify(tx, ticket.actorId, {
      type: 'SUPPORT_REPLY', title: `Support reply: ${subject}`, body: input.message, link: '/vendor/profile',
    });
    return { id: replyId, alreadySent: false };
  }, { isolationLevel: 'ReadCommitted' });
}
