import crypto from 'node:crypto';

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);
}

/** Uniquify against existing slugs; caller passes taken slugs or checks DB. */
export async function uniqueSlug(base: string, taken: (candidate: string) => Promise<boolean>): Promise<string> {
  const slug = slugify(base) || 'item';
  if (!(await taken(slug))) return slug;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${slug}-${i}`;
    if (!(await taken(candidate))) return candidate;
  }
  return `${slug}-${crypto.randomBytes(3).toString('hex')}`;
}

const year = () => new Date().getFullYear();

export function formatOrderNo(seq: number): string {
  return `TRD-${year()}-${String(seq).padStart(6, '0')}`;
}

export function formatVendorOrderNo(seq: number): string {
  return `VND-${year()}-${String(seq).padStart(6, '0')}`;
}

export function formatReturnNo(seq: number): string {
  return `RTN-${year()}-${String(seq).padStart(6, '0')}`;
}

export function shortId(bytes = 6): string {
  return crypto.randomBytes(bytes).toString('hex');
}
