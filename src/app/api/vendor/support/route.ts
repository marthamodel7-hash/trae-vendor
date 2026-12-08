import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { createSupportTicket, supportTicketSchema, loadVendorProfile } from '@/lib/services/vendor';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';

/**
 * POST /api/vendor/support — honest support channel: notifies admins in-app and writes an
 * AuditLog row (entityType SUPPORT_TICKET). There is no separate ticket system; replies
 * appear in notifications.
 */
export const POST = api(async (req: Request) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  rateLimit(`vendor-support:${user.id}`, 10, 10 * 60_000);
  const input = await parseBody(req, supportTicketSchema);
  const profile = await loadVendorProfile(user.id);
  const result = await createSupportTicket(user, profile, input, reqIp(req) ?? null);
  return ok(result, 201);
});
