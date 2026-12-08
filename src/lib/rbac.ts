import 'server-only';
import { redirect } from 'next/navigation';
import { getCurrentUser } from './auth';
import { ApiError } from './api';
import { prisma } from './db';
import { ROLE, USER_STATUS, VENDOR_STATUS, type Role } from './enums';
import type { User, VendorProfile } from '@prisma/client';

export async function requireUser(): Promise<User> {
  const user = await getCurrentUser();
  if (!user) throw new ApiError(401, 'Please sign in to continue.', 'UNAUTHENTICATED');
  if (user.status === USER_STATUS.SUSPENDED) throw new ApiError(403, 'Your account is suspended.', 'SUSPENDED');
  return user;
}

export async function requireRole(...roles: Role[]): Promise<User> {
  const user = await requireUser();
  if (!roles.includes(user.role as Role)) throw new ApiError(403, 'You do not have access to this area.', 'FORBIDDEN');
  return user;
}

export async function requireAdmin(): Promise<User> {
  return requireRole(ROLE.ADMIN, ROLE.SUPER_ADMIN);
}

/** Admin-only page guard: redirects instead of throwing (for server components). */
export async function requireAdminPage(): Promise<User> {
  const user = await getCurrentUser();
  if (!user || (user.role !== ROLE.ADMIN && user.role !== ROLE.SUPER_ADMIN)) redirect('/auth/login?next=/admin');
  return user;
}

export async function requireVendorPage(): Promise<User> {
  const user = await getCurrentUser();
  if (!user) redirect('/auth/login?next=/vendor');
  if (user.role === ROLE.ADMIN || user.role === ROLE.SUPER_ADMIN) redirect('/admin/dashboard');
  return user;
}

export async function getVendorProfile(userId: string): Promise<VendorProfile> {
  const profile = await prisma.vendorProfile.findUnique({ where: { userId } });
  if (!profile) throw new ApiError(404, 'Vendor profile not found. Submit an application first.', 'NO_VENDOR');
  return profile;
}

/** Vendor isolation: returns own profile; if a vendorId is supplied it must match. */
export async function requireVendor(userId: string, vendorId?: string): Promise<VendorProfile> {
  const profile = await getVendorProfile(userId);
  if (vendorId && profile.id !== vendorId) throw new ApiError(403, 'Access denied to another vendor’s data.', 'FORBIDDEN');
  return profile;
}

/** True only when the store may be publicly visible. */
export function isVendorActive(profile: VendorProfile): boolean {
  return profile.status === VENDOR_STATUS.APPROVED;
}
