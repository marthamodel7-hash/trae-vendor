import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { requestBankAccountChange, bankChangeSchema, requireVendorApi } from '@/lib/services/vendor';

/** POST /api/vendor/bank-account — new payout bank details; row stays isCurrent=false until admin verifies. */
export const POST = api(async (req: Request) => {
  const { user, profile } = await requireVendorApi();
  rateLimit(`vendor-bank:${user.id}`, 5, 10 * 60_000);
  const input = await parseBody(req, bankChangeSchema);
  const result = await requestBankAccountChange(user, profile, input, reqIp(req) ?? null);
  return ok(result, 201);
});
