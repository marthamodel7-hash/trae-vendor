import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { vendorRequestPayout, payoutRequestSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

/**
 * POST /api/vendor/payouts — request a payout against the eligible ledger balance
 * (delegates to the shared agent-D payout.requestPayout service).
 */
export const POST = api(async (req: Request) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-payout:${user.id}`, 10, 10 * 60_000);
  const input = await parseBody(req, payoutRequestSchema);
  const result = await vendorRequestPayout(user, profile, input.amountPaisa, input.note, reqIp(req) ?? null);
  return ok(result, 201);
});
