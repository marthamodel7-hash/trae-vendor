import { NextResponse } from 'next/server';
import { api, rateLimit, ApiError } from '@/lib/api';
import { requireUser, requireRole } from '@/lib/rbac';
import { ROLE } from '@/lib/enums';
import { vendorLedger, buildLedgerCsv, loadVendorProfile } from '@/lib/services/vendor';

/** GET /api/vendor/finance/export.csv — session-scoped ledger export (RFC-4180 escaping). */
export const GET = api(async (req: Request) => {
  const user = await requireUser();
  await requireRole(ROLE.VENDOR);
  rateLimit(`vendor-csv:${user.id}`, 10, 10 * 60_000);
  const profile = await loadVendorProfile(user.id);
  if (!profile) throw new ApiError(404, 'Vendor profile not found.', 'NO_VENDOR');
  const sp = new URL(req.url).searchParams;
  const rows = await vendorLedger(
    profile.id,
    {
      entryType: sp.get('type') ?? undefined,
      from: sp.get('from') ? new Date(`${sp.get('from')}T00:00:00`) : undefined,
      to: sp.get('to') ? new Date(`${sp.get('to')}T23:59:59.999`) : undefined,
    },
    5000,
  );
  const csv = buildLedgerCsv(
    rows.map((r) => ({
      createdAt: r.createdAt,
      entryType: r.entryType,
      amountPaisa: r.amountPaisa,
      description: r.description,
      orderNo: r.vendorOrder?.order?.orderNo ?? null,
      vendorOrderNo: r.vendorOrder?.vendorOrderNo ?? null,
      settled: r.settled,
      settleEligibleAt: r.settleEligibleAt,
    })),
  );
  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="vendor-ledger-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
});
