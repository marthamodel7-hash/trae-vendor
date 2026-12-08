import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { vendorMarkOrderStatus, orderStatusSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/vendor/orders/[id]/status — server-validated vendor transitions
 * (PENDING→PACKED→READY_FOR_DISPATCH). DISPATCHED/DELIVERED are courier-side only → 403.
 */
export const POST = api<Ctx>(async (req, ctx) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-order-status:${user.id}`, 30, 10 * 60_000);
  const { id } = await ctx.params;
  const { next } = await parseBody(req, orderStatusSchema);
  const result = await vendorMarkOrderStatus(user, profile, id, next, reqIp(req) ?? null);
  return ok(result);
});
