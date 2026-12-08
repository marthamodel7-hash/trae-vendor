import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { changeVendorPassword, passwordChangeSchema } from '@/lib/services/vendor';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';

/** POST /api/vendor/profile/password — verifies the current password before replacing it. */
export const POST = api(async (req: Request) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  rateLimit(`vendor-pwd:${user.id}`, 5, 10 * 60_000);
  const input = await parseBody(req, passwordChangeSchema);
  await changeVendorPassword(user, input.currentPassword, input.newPassword, reqIp(req) ?? null);
  return ok({ changed: true });
});
