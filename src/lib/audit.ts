import 'server-only';
import { prisma } from './db';
import type { Prisma } from '@prisma/client';

export async function recordAudit(opts: {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  meta?: unknown;
  ip?: string | null;
}): Promise<void> {
  await prisma.auditLog.create({
    data: {
      actorId: opts.actorId ?? null,
      actorRole: opts.actorRole ?? null,
      action: opts.action,
      entityType: opts.entityType,
      entityId: opts.entityId ?? null,
      meta: opts.meta === undefined ? null : JSON.stringify(opts.meta),
      ip: opts.ip ?? null,
    },
  });
}
