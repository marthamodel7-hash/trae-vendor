import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';
import { applyAuthenticated, applicationPayloadSchema } from '@/lib/services/vendor';

/** POST /api/vendor/apply — logged-in user without a vendor profile becomes an applicant. */
export const POST = api(async (req: Request) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR, ROLE.CUSTOMER);
  rateLimit(`vendor-apply:${user.id}`, 5, 10 * 60_000);
  const input = await parseBody(req, applicationPayloadSchema);
  const result = await applyAuthenticated(user, input, reqIp(req) ?? null);
  return ok(result, 201);
});
