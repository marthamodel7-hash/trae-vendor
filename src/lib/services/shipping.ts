import 'server-only';
import { prisma } from '../db';
import { ApiError } from '../api';
import { SETTINGS_KEYS } from '../enums';
import { getSetting } from '../settings';
import { getCourier, registeredCouriers } from '../courier';

/**
 * Shipping quote — pure read, no side effects.
 *
 * Rate resolution: ShippingRate for zone === city (case-insensitive) →
 * zone === 'ALL' → fallback service.baseRatePaisa + perKgPaisa × full kg.
 * Free-shipping: when itemsTotalPaisa ≥ the rate's freeOverPaisa (or the
 * platform FREE_SHIPPING_OVER_PAISA setting) the rate is 0 but the service is
 * still reported. Sandbox status is honestly derived from the registered
 * adapter (only SANDBOX exists until a real courier is onboarded).
 */

export type ShippingQuoteInput = {
  city: string;
  itemsTotalPaisa: number;
  weightGrams: number;
};

export type ShippingQuote = {
  serviceCode: string;
  ratePaisa: number;
  etaDays: number;
  providerCode: string;
  sandbox: boolean;
};

/** True only when a real (non-sandbox) adapter is registered for this code. */
export function isSandboxProviderCode(code: string, configJson?: string | null): boolean {
  if (registeredCouriers().includes(code)) {
    try {
      return getCourier(code).sandbox;
    } catch {
      return true;
    }
  }
  // Not registered in the adapter registry → unverified. Label as sandbox.
  try {
    const cfg = JSON.parse(configJson ?? '{}') as { sandbox?: boolean };
    return cfg.sandbox ?? true;
  } catch {
    return true;
  }
}

export async function quote(input: ShippingQuoteInput): Promise<ShippingQuote> {
  const city = (input.city ?? '').trim();
  if (!city) throw new ApiError(422, 'City is required for a shipping quote.', 'VALIDATION');
  // Validate RAW values before any truncation — a non-integer paisa amount is a bug, not noise.
  if (!Number.isInteger(input.itemsTotalPaisa) || input.itemsTotalPaisa < 0) {
    throw new ApiError(422, 'Items total must be a non-negative integer in paisa.', 'VALIDATION');
  }
  if (input.weightGrams != null && (!Number.isInteger(input.weightGrams) || input.weightGrams < 0)) {
    throw new ApiError(422, 'Weight must be a non-negative integer in grams.', 'VALIDATION');
  }
  const itemsTotal = input.itemsTotalPaisa;
  const weight = Math.max(0, input.weightGrams ?? 0);

  const providers = await prisma.courierProvider.findMany({
    where: { active: true },
    include: { services: { include: { shippingRates: true }, orderBy: { etaDays: 'asc' } } },
    orderBy: { id: 'asc' },
  });
  const usable = providers.filter((p) => p.services.length > 0);
  if (usable.length === 0) {
    throw new ApiError(503, 'Shipping is not configured yet — no active courier service.', 'NO_COURIER');
  }

  const defaultServiceCode = await getSetting<string>(SETTINGS_KEYS.DEFAULT_SHIPPING_SERVICE);
  const platformFreeOver = (await getSetting<number>(SETTINGS_KEYS.FREE_SHIPPING_OVER_PAISA)) ?? 0;

  // Collect every (provider, service) candidate rate; prefer non-sandbox, then cheapest,
  // then the configured default service, then fastest ETA.
  type Candidate = ShippingQuote & { isDefaultService: boolean };
  const candidates: Candidate[] = [];
  for (const provider of usable) {
    const sandbox = isSandboxProviderCode(provider.code, provider.config);
    for (const service of provider.services) {
      const zoneRate =
        service.shippingRates.find((r) => r.zone.toLowerCase() === city.toLowerCase()) ??
        service.shippingRates.find((r) => r.zone === 'ALL');
      let ratePaisa: number;
      let freeOver: number;
      if (zoneRate) {
        ratePaisa = zoneRate.ratePaisa;
        freeOver = zoneRate.freeOverPaisa ?? platformFreeOver;
      } else {
        // Flat fallback: base + per-kg surcharge for every full kilogram.
        ratePaisa = service.baseRatePaisa + Math.floor(weight / 1000) * service.perKgPaisa;
        freeOver = platformFreeOver;
      }
      if (freeOver > 0 && itemsTotal >= freeOver) ratePaisa = 0; // free shipping — still report the service
      candidates.push({
        providerCode: provider.code,
        serviceCode: service.code,
        ratePaisa,
        etaDays: service.etaDays,
        sandbox,
        isDefaultService: service.code === defaultServiceCode,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      Number(a.sandbox) - Number(b.sandbox) ||
      a.ratePaisa - b.ratePaisa ||
      Number(b.isDefaultService) - Number(a.isDefaultService) ||
      a.etaDays - b.etaDays ||
      a.providerCode.localeCompare(b.providerCode),
  );

  const best = candidates[0];
  return {
    serviceCode: best.serviceCode,
    ratePaisa: best.ratePaisa,
    etaDays: best.etaDays,
    providerCode: best.providerCode,
    sandbox: best.sandbox,
  };
}
