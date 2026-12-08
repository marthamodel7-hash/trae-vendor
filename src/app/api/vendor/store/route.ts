import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { updateVendorStore, storeSettingsSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

/** PATCH /api/vendor/store — cosmetic store-page fields save instantly; featured picks validated. */
export const PATCH = api(async (req: Request) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-store:${user.id}`, 20, 10 * 60_000);
  const input = await parseBody(req, storeSettingsSchema);
  await updateVendorStore(user, profile, input, reqIp(req) ?? null);
  return ok({ saved: true });
});
