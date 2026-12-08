import { api, ok, rateLimit, reqIp } from '@/lib/api';
import { savePublicImage } from '@/lib/services/vendor';

/** POST /api/vendor/products/images — public catalog image for product forms. Returns { url }. */
export const POST = api(async (req: Request) => {
  const ip = reqIp(req) ?? 'unknown';
  rateLimit(`vendor-pimg:${ip}`, 30, 10 * 60_000);
  const result = await savePublicImage(req);
  return ok(result, 201);
});
