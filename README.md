# TRADƎ Vendor Portal

Vendor workspace + public seller-application wizard for the TRADƎ marketplace, deployed as its own Next.js app and Vercel project.

Split from `marthamodel7-hash/trae-marketplace` @ commit `3e825f0`.

One of three apps sharing one Neon Postgres DB and the same Blob stores:

| App | Repo | Role |
|---|---|---|
| Storefront | `trae-marketplace` | customers |
| Admin | `trae-admin` | platform operators |
| **Vendor** | **`trae-vendor`** | vendors + applications |

Connection = same `DATABASE_URL`, same `DATA_ENCRYPTION_KEY`, same Blob store IDs; cross-app links via `NEXT_PUBLIC_*` env vars. No HTTP gateway — each app queries Prisma directly.

Vendor sign-in allows `VENDOR` and `CUSTOMER` roles (customers apply to become vendors); admin accounts are rejected. Sessions live in the shared `Session` table but the cookie is host-scoped, so this app has its own login.

## Shared code

`prisma/schema.prisma`, `src/lib/**`, `src/components/ui/**`, `src/components/layout/portal-*.tsx`, `src/app/globals.css` are copied from `trae-marketplace` (source of truth). After changing them there:

```bash
node scripts/sync-core.mjs ../trae-admin ../trae-vendor
```

Schema changes: edit only in `trae-marketplace`, sync, `prisma db push` from the main repo only.

## Local development

```bash
npm install
cp .env.example .env   # DATABASE_URL = same Postgres as the storefront
npm run dev -- -p 3102
```

Seeded accounts: `vendor1@concretestitch.pk` (approved vendor) and customers, password `Password123!`.

## Deploy

Vercel project `trae-vendor`. Env: `DATABASE_URL`, `DATA_ENCRYPTION_KEY`, `SESSION_SECRET`, `BLOB_PUBLIC_STORE_ID`, `BLOB_PRIVATE_STORE_ID` (stores connected to this project; OIDC auth automatic), `NEXT_PUBLIC_STOREFRONT_URL`, `NEXT_PUBLIC_ADMIN_URL`. Never run `prisma db push` or seeds from this repo.
