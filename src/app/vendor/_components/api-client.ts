'use client';

export type ApiFailure = { status: number; message: string; code?: string; details?: unknown };

export class ClientApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export async function apiFetch<T = unknown>(url: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let data: { error?: string; code?: string; details?: unknown } | null = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    throw new ClientApiError(data?.error ?? `Request failed (${res.status})`, res.status, data?.code, data?.details);
  }
  return data as T;
}

export async function uploadForm<T = unknown>(url: string, file: File, extra?: Record<string, string>): Promise<T> {
  const fd = new FormData();
  fd.append('file', file);
  for (const [k, v] of Object.entries(extra ?? {})) fd.append(k, v);
  const res = await fetch(url, { method: 'POST', body: fd });
  let data: { error?: string; code?: string } | null = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new ClientApiError(data?.error ?? `Upload failed (${res.status})`, res.status, data?.code);
  return data as T;
}

export function fieldErrors(details: unknown): Record<string, string[]> {
  if (details && typeof details === 'object' && 'fieldErrors' in details) {
    return (details as { fieldErrors: Record<string, string[]> }).fieldErrors ?? {};
  }
  return {};
}
