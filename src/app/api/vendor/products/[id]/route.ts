import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { submitProductChanges, productInputSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/vendor/products/[id] — submit product changes.
 * Published product → creates a PENDING ProductVersion (published fields untouched).
 * Product awaiting first approval → direct update.
 */
export const POST = api<Ctx>(async (req, ctx) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-version:${user.id}`, 20, 10 * 60_000);
  const { id } = await ctx.params;
  const input = await parseBody(req, productInputSchema);
  const result = await submitProductChanges(user, profile, id, input, reqIp(req) ?? null);
  return ok(result, result.kind === 'VERSION' ? 201 : 200);
});

