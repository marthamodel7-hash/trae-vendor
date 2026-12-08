import 'server-only';
import crypto from 'node:crypto';

/**
 * Stateless password-reset tokens (no schema change allowed):
 * token = base64url(email|expiresAtMs).HMAC-SHA256(payload, SESSION_SECRET)
 * Verified by recomputing the HMAC with a timing-safe compare. Email delivery
 * is not configured, so the route returns the link with an honest banner.
 */
function secret(): string {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new Error('SESSION_SECRET is not configured');
  return s;
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
}

export function createResetToken(email: string, ttlMinutes = 30): string {
  const exp = Date.now() + ttlMinutes * 60_000;
  const payload = `${email}|${exp}`;
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sign(payload)}`;
}

export function verifyResetToken(token: string): { email: string } | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payloadBuf = Buffer.from(token.slice(0, dot), 'base64url');
  if (payloadBuf.length === 0 || payloadBuf.length > 512) return null;
  const payload = payloadBuf.toString('utf8');
  const expected = sign(payload);
  const provided = token.slice(dot + 1);
  if (expected.length !== provided.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))) return null;
  const [email, expRaw] = payload.split('|');
  const exp = Number(expRaw);
  if (!email || !Number.isFinite(exp) || exp < Date.now()) return null;
  return { email: email.toLowerCase() };
}
