import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { updateVendorProfileUser, profileEditSchema } from '@/lib/services/vendor';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';

/** PATCH /api/vendor/profile — own account name/phone. */
export const PATCH = api(async (req: Request) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  rateLimit(`vendor-profile:${user.id}`, 20, 10 * 60_000);
  const input = await parseBody(req, profileEditSchema);
  await updateVendorProfileUser(user, input, reqIp(req) ?? null);
  return ok({ saved: true });
});
