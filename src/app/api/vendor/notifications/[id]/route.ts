import { api, parseBody, ok, rateLimit } from '@/lib/api';
import { setNotificationRead, notificationReadSchema } from '@/lib/services/vendor';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';

type Ctx = { params: Promise<{ id: string }> };

/** PATCH /api/vendor/notifications/[id] — mark a notification read / unread. */
export const PATCH = api<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  rateLimit(`vendor-notif:${user.id}`, 60, 10 * 60_000);
  const { id } = await ctx.params;
  const { read } = await parseBody(req, notificationReadSchema);
  const result = await setNotificationRead(user, id, read);
  return ok(result);
});
