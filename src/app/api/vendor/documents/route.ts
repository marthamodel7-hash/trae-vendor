import { api, ok, rateLimit, reqIp } from '@/lib/api';
import { savePrivateDocument } from '@/lib/services/vendor';

/**
 * POST /api/vendor/documents — multipart upload of a confidential document.
 * Bytes go to the private Blob store (storage/private/<documents/…> in local
 * development) OUTSIDE public/ and are NEVER served statically.
 * The VendorDocument row is created when the application/resubmission is committed
 * (the returned metadata is sent back with it), so applicants may upload before registering.
 */
export const POST = api(async (req: Request) => {
  const ip = reqIp(req) ?? 'unknown';
  rateLimit(`vendor-doc:${ip}`, 20, 10 * 60_000);
  const meta = await savePrivateDocument(req);
  return ok(meta, 201);
});
