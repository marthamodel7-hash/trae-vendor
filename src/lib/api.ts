import 'server-only';
import { NextResponse } from 'next/server';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string = 'ERROR',
    public details?: unknown,
  ) {
    super(message);
  }
}

type Handler<Ctx> = (req: Request, ctx: Ctx) => Promise<Response>;

/** Wraps route handlers: central error mapping, no stack leaks in responses. */
export function api<Ctx = unknown>(handler: Handler<Ctx>): Handler<Ctx> {
  return async (req, ctx) => {
    try {
      return await handler(req, ctx);
    } catch (e) {
      if (e instanceof ApiError) {
        return NextResponse.json({ error: e.message, code: e.code, details: e.details }, { status: e.status });
      }
      console.error('[api]', e);
      return NextResponse.json({ error: 'Something went wrong. Please try again.', code: 'INTERNAL' }, { status: 500 });
    }
  };
}

export async function parseBody<T extends z.ZodTypeAny>(req: Request, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new ApiError(400, 'Invalid JSON body', 'BAD_JSON');
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ApiError(422, 'Validation failed', 'VALIDATION', result.error.flatten());
  }
  return result.data;
}

export function ok(data: unknown, status = 200): Response {
  return NextResponse.json(data as object, { status });
}

// Simple in-memory rate limiter (per process). Swap for Redis in production.
const buckets = new Map<string, { count: number; resetAt: number }>();
export function rateLimit(key: string, limit = 20, windowMs = 60_000): void {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  b.count += 1;
  if (b.count > limit) {
    throw new ApiError(429, 'Too many requests. Please slow down.', 'RATE_LIMITED');
  }
  if (buckets.size > 10_000) buckets.clear();
}

export function reqIp(req: Request): string | undefined {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? undefined;
}
