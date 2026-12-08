import { api, ok, rateLimit, reqIp } from '@/lib/api';
import { withdrawProductVersion, requireVendorWorkspaceApi } from '@/lib/services/vendor';

type Ctx = { params: Promise<{ id: string }> };

/** DELETE /api/vendor/products/[id]/version — withdraw the pending change (status → SUPERSEDED). */
export const DELETE = api<Ctx>(async (req, ctx) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-version-withdraw:${user.id}`, 20, 10 * 60_000);
  const { id } = await ctx.params;
  const result = await withdrawProductVersion(user, profile, id, reqIp(req) ?? null);
  return ok(result);
});
