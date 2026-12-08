import { api, parseBody, ok, rateLimit, reqIp, ApiError } from '@/lib/api';
import { prisma } from '@/lib/db';
import { loginSchema } from '@/lib/validation';
import { createSession, verifyPassword } from '@/lib/auth';
import { ROLE, USER_STATUS } from '@/lib/enums';

/**
 * Vendor portal login. Shares the session store with the storefront via the common
 * database; the cookie is host-scoped to this deployment. VENDOR and CUSTOMER roles
 * are allowed (customers apply to become vendors). Admin accounts are rejected here.
 */
export const POST = api(async (req: Request) => {
  rateLimit(`login:${reqIp(req)}`, 10, 60_000);
  const body = await parseBody(req, loginSchema);
  const user = await prisma.user.findUnique({ where: { email: body.email } });
  // Uniform failure message — do not leak which emails exist.
  if (!user || user.deletedAt || !(await verifyPassword(body.password, user.passwordHash))) {
    throw new ApiError(401, 'Incorrect email or password.', 'BAD_CREDENTIALS');
  }
  if (user.status === USER_STATUS.SUSPENDED) throw new ApiError(403, 'Your account is suspended.', 'SUSPENDED');
  if (user.role === ROLE.ADMIN || user.role === ROLE.SUPER_ADMIN) {
    throw new ApiError(403, 'Administrators sign in on the admin portal.', 'NOT_VENDOR');
  }
  await createSession(user, reqIp(req), req.headers.get('user-agent') ?? undefined);
  return ok({ user: { id: user.id, name: user.name, email: user.email, role: user.role } });
});
