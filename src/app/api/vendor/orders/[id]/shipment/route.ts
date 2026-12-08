import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { vendorBookShipment, shipmentBookingSchema, requireVendorWorkspaceApi } from '@/lib/services/vendor';

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/vendor/orders/[id]/shipment — book a shipment via the shared fulfillment service
 * (agent-D bookShipment), with a clearly labeled local SANDBOX fallback when no courier
 * provider is configured.
 */
export const POST = api<Ctx>(async (req, ctx) => {
  const { user, profile } = await requireVendorWorkspaceApi();
  rateLimit(`vendor-shipment:${user.id}`, 10, 10 * 60_000);
  const { id } = await ctx.params;
  const input = await parseBody(req, shipmentBookingSchema);
  const result = await vendorBookShipment(user, profile, id, input, reqIp(req) ?? null);
  return ok(result, 201);
});
