import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { decreaseVariantStock, stockDecreaseSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

type Ctx = { params: Promise<{ id: string }> };

/**
 * PUT /api/vendor/products/[id]/stock — emergency stock DECREASE only.
 * Increases are rejected (422 INCREASE_BLOCKED) and must go through the version workflow. Audit-logged.
 */
export const PUT = api<Ctx>(async (req, ctx) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-stock:${user.id}`, 60, 10 * 60_000);
  const { id } = await ctx.params;
  const input = await parseBody(req, stockDecreaseSchema);
  const result = await decreaseVariantStock(user, profile, id, input.variantId, input.newStock, reqIp(req) ?? null);
  return ok(result);
});
