import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';
import { resubmitApplication, applicationPayloadSchema } from '@/lib/services/vendor';

/** POST /api/vendor/application/resubmit — corrections resubmission → RESUBMITTED (admin queue). */
export const POST = api(async (req: Request) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  rateLimit(`vendor-resubmit:${user.id}`, 5, 10 * 60_000);
  const input = await parseBody(req, applicationPayloadSchema);
  const result = await resubmitApplication(user, input, reqIp(req) ?? null);
  return ok(result);
});
