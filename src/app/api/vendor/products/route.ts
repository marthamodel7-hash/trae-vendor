import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { createVendorProduct, productInputSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

/** POST /api/vendor/products — new product, stored as PENDING awaiting admin approval. */
export const POST = api(async (req: Request) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-product:${user.id}`, 20, 10 * 60_000);
  const input = await parseBody(req, productInputSchema);
  const result = await createVendorProduct(user, profile, input, reqIp(req) ?? null);
  return ok(result, 201);
});
