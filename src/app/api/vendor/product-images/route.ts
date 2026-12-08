import { api, ok, rateLimit, reqIp } from '@/lib/api';
import { savePublicImage } from '@/lib/services/vendor';

/** POST /api/vendor/product-images — public catalog image for the application wizard. Returns { url }. */
export const POST = api(async (req: Request) => {
  const ip = reqIp(req) ?? 'unknown';
  rateLimit(`vendor-pimg:${ip}`, 30, 10 * 60_000);
  const result = await savePublicImage(req);
  return ok(result, 201);
});
