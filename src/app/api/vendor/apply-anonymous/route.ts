import { api, parseBody, ok, rateLimit, reqIp } from '@/lib/api';
import { applyAnonymous, anonymousPayloadSchema } from '@/lib/services/vendor';

/**
 * POST /api/vendor/apply-anonymous — unauthenticated applicant registers (User role VENDOR,
 * status PENDING) and submits the full application in one transaction. No session is created;
 * the confirmation page tells the applicant to sign in with the credentials they just chose.
 */
export const POST = api(async (req: Request) => {
  rateLimit(`vendor-apply-anon:${reqIp(req) ?? 'unknown'}`, 5, 10 * 60_000);
  const input = await parseBody(req, anonymousPayloadSchema);
  const result = await applyAnonymous(input, reqIp(req) ?? null);
  return ok(result, 201);
});
