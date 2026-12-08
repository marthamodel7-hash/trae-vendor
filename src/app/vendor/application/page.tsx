import type { Metadata } from 'next';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { getSetting } from '@/lib/settings';
import { SETTINGS_KEYS, PRODUCT_STATUS, ROLE, VENDOR_STATUS } from '@/lib/enums';
import { PageHeader, StatCard } from '@/components/layout/portal-shell';
import { StatusPill, Badge, EmptyState } from '@/components/ui/primitives';
import { latestApplication, loadVendorProfile } from '@/lib/services/vendor';
import ApplicationForm, { DOC_LABELS, type ApplicationMode } from '../_components/application-form';

export const metadata: Metadata = { title: 'Vendor application' };

type CategoryOption = { id: string; label: string; group?: string };

function flattenCategories(cats: { id: string; name: string; children: { id: string; name: string }[] }[]): CategoryOption[] {
  const out: CategoryOption[] = [];
  for (const c of cats) {
    if (c.children.length === 0) out.push({ id: c.id, label: c.name });
    for (const child of c.children) out.push({ id: child.id, label: child.name, group: c.name });
  }
  return out;
}

export default async function VendorApplicationPage() {
  // Anonymous applicants are intentionally allowed here (registration happens via the form).
  const user = await getCurrentUser();
  const profile = user ? await loadVendorProfile(user.id) : null;
  const [cats, requiredDocs, application, productCount, docCount] = await Promise.all([
    prisma.category.findMany({ where: { active: true, parentId: null }, orderBy: { sortOrder: 'asc' }, include: { children: { where: { active: true }, orderBy: { sortOrder: 'asc' } } } }),
    getSetting<string[]>(SETTINGS_KEYS.VENDOR_DOCS_REQUIRED) as Promise<string[]>,
    profile ? latestApplication(profile.id) : Promise.resolve(null),
    profile ? prisma.product.count({ where: { vendorId: profile.id, applicationId: { not: null } } }) : Promise.resolve(0),
    profile ? prisma.vendorDocument.count({ where: { vendorId: profile.id } }) : Promise.resolve(0),
  ]);
  const categories = flattenCategories(cats as { id: string; name: string; children: { id: string; name: string }[] }[]);

  let mode: ApplicationMode;
  if (!profile) mode = user ? 'authenticated' : 'anonymous';
  else if (profile.status === VENDOR_STATUS.CORRECTIONS_REQUESTED) mode = 'resubmit';
  else mode = 'authenticated'; // unused when status view is shown

  const showStatus = !!profile;
  const showForm = !profile || mode === 'resubmit';

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title="Vendor application"
        body={
          profile
            ? `Store: ${profile.storeName}`
            : !user
              ? 'Apply to sell on Diesel Dolls. No account and no sign-in needed — the team reviews your store and reaches you by email.'
              : user.role === ROLE.CUSTOMER
                ? 'Become a vendor — submit your store application. Your customer account will be converted to a vendor account (pending approval).'
                : 'Submit your store application to unlock the vendor workspace.'
        }
      />

      {showStatus && (
        <section className="mb-8 rounded-card hairline bg-white/[0.02] p-6">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="font-display text-lg uppercase tracking-tight text-white text-white">Application status</h2>
            <StatusPill status={profile!.status} />
            {application && application.status !== profile!.status && <Badge tone="neutral">latest submission: {application.status.replace(/_/g, ' ').toLowerCase()}</Badge>}
          </div>
          {application && <p className="mt-2 text-xs text-white/40">Application ID: <span className="font-mono text-white/60">{application.id}</span> · submitted {application.createdAt.toISOString().slice(0, 10)}</p>}
          {application?.reviewNote && (
            <p className="mt-4 rounded-none bg-warning/10 px-4 py-3 text-sm text-warning">
              <strong>Admin note:</strong> {application.reviewNote}
            </p>
          )}
          {profile!.status === VENDOR_STATUS.REJECTED && (
            <p className="mt-3 text-sm text-white/60">
              The application was rejected. Corrections resubmission is unavailable — contact support via the overview page if you have questions.
            </p>
          )}
          {profile!.status === VENDOR_STATUS.PENDING && (
            <p className="mt-3 text-sm text-white/60">Under admin review. You will receive an in-app notification when a decision is made.</p>
          )}
          <div className="mt-5 grid gap-4 sm:grid-cols-3">
            <StatCard label="Initial products" value={String(productCount)} sub={productCount ? `status: ${PRODUCT_STATUS.PENDING.toLowerCase()}` : 'none submitted'} />
            <StatCard label="Documents on file" value={String(docCount)} sub="stored privately" />
            <StatCard label="Tax ID / bank acct" value="masked" sub="encrypted at rest" />
          </div>
        </section>
      )}

      {showForm ? (
        categories.length === 0 ? (
          <EmptyState title="No categories configured yet" body="The platform team must add categories before products can be submitted. Your application details section is still available once categories exist." />
        ) : (
          <ApplicationForm
            mode={mode}
            categories={categories}
            requiredDocs={Array.isArray(requiredDocs) ? requiredDocs : []}
            accountEmail={mode === 'authenticated' ? user?.email : undefined}
            accountName={user?.name}
            initial={
              profile && mode === 'resubmit'
                ? {
                    legalName: profile.legalName,
                    email: application ? ((JSON.parse(application.submittedData) as { email?: string }).email ?? user?.email ?? '') : (user?.email ?? ''),
                    phone: profile.phone,
                    storeName: profile.storeName,
                    description: profile.description ?? '',
                    businessAddress: profile.businessAddress ?? '',
                    bankAccountTitle: profile.bankAccountTitle ?? '',
                    bankName: profile.bankName ?? '',
                  }
                : undefined
            }
          />
        )
      ) : (
        <p className="text-sm text-white/60">
          No form needed — your application has been <span className="text-white">{profile!.status.toLowerCase().replace(/_/g, ' ')}</span>. Required document types:{' '}
          {((Array.isArray(requiredDocs) ? requiredDocs : []) as string[]).map((t) => DOC_LABELS[t] ?? t).join(', ') || 'none'}.
        </p>
      )}
    </div>
  );
}
