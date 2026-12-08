import 'server-only';
import type { Prisma } from '@prisma/client';

/** In-app notification write. Email/SMS providers can subscribe later.
 *  Never claim external delivery — this only records in-app notifications. */
export async function notify(
  tx: Prisma.TransactionClient | typeof import('./db').prisma,
  userId: string,
  input: { type: string; title: string; body: string; link?: string },
): Promise<void> {
  await tx.notification.create({
    data: { userId, type: input.type, title: input.title, body: input.body, link: input.link ?? null },
  });
}
