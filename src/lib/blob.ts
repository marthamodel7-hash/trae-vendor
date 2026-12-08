import 'server-only';
import { get, head, put } from '@vercel/blob';

/**
 * Vercel Blob storage adapter.
 *
 * Two separate stores are expected in production because this app has two
 * different confidentiality classes:
 *  - BLOB_PUBLIC_STORE_ID  — product images, store logos/banners (public URLs)
 *  - BLOB_PRIVATE_STORE_ID — tax ID / bank docs, payment proofs, return evidence
 *
 * On Vercel the SDK authenticates with the deployment OIDC token, so only the
 * store ids have to be present. For local development or CI, dedicated
 * read-write tokens can be supplied instead. When no store is configured we
 * fall back to the local filesystem so `npm run dev` keeps working offline.
 */
export type BlobStoreKind = 'public' | 'private';

function storeIdFor(kind: BlobStoreKind): string | undefined {
  if (kind === 'private') return process.env.BLOB_PRIVATE_STORE_ID;
  return process.env.BLOB_PUBLIC_STORE_ID ?? process.env.BLOB_STORE_ID;
}

function tokenFor(kind: BlobStoreKind): string | undefined {
  if (kind === 'private') return process.env.BLOB_PRIVATE_READ_WRITE_TOKEN;
  return process.env.BLOB_PUBLIC_READ_WRITE_TOKEN ?? process.env.BLOB_READ_WRITE_TOKEN;
}

/**
 * True when the given store is configured for this environment.
 *
 * On Vercel the SDK resolves OIDC credentials through @vercel/oidc, which is
 * not necessarily visible as a VERCEL_OIDC_TOKEN env var, so the store id is
 * the only reliable switch here.
 */
export function isBlobConfigured(kind: BlobStoreKind): boolean {
  return Boolean(storeIdFor(kind));
}

/** Shared credential options for the SDK, targeting a specific store. */
function authFor(kind: BlobStoreKind) {
  const storeId = storeIdFor(kind);
  if (!storeId) return {};
  const token = tokenFor(kind);
  return token ? { storeId, token } : { storeId };
}

export async function putPublicBlob(pathname: string, body: Buffer, contentType: string) {
  return put(pathname, body, {
    access: 'public',
    contentType,
    addRandomSuffix: false,
    ...authFor('public'),
  });
}

export async function putPrivateBlob(pathname: string, body: Buffer, contentType: string) {
  return put(pathname, body, {
    access: 'private',
    contentType,
    addRandomSuffix: false,
    ...authFor('private'),
  });
}

export async function getPrivateBlob(pathname: string) {
  return get(pathname, { access: 'private', ...authFor('private') });
}

export async function privateBlobExists(pathname: string): Promise<boolean> {
  try {
    await head(pathname, authFor('private'));
    return true;
  } catch {
    return false;
  }
}
