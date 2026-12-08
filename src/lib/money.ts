// All monetary values are integer minor units (cents). The US storefront treats them as
// USD cents (1 USD = 100 cents). Never floats.

export const PAISA_PER_RUPEE = 100;

export function toPaisa(paise: number): number {
  if (!Number.isInteger(paise)) throw new Error('monetary values must be integer paisa');
  return paise;
}

export function rupeesToPaisa(rupees: number): number {
  return Math.round(rupees * PAISA_PER_RUPEE);
}

/** USD dollars -> integer cents for storefront prices */
export function dollarsToCents(dollars: number): number {
  return Math.round(dollars * PAISA_PER_RUPEE);
}

export function paisaToRupees(paisa: number): number {
  return paisa / PAISA_PER_RUPEE;
}

/** "$24.50" or "$24.50" — storefront + backoffice (USD) */
export function formatUSD(cents: number): string {
  const dollars = cents / PAISA_PER_RUPEE;
  const hasFraction = cents % PAISA_PER_RUPEE !== 0;
  return `$${dollars.toLocaleString('en-US', {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  })}`;
}

/** "$24" short form used in compact UI */
export function formatUSDShort(cents: number): string {
  return `$${(cents / PAISA_PER_RUPEE).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

/** basis points: 1050 = 10.50% — commission on a paisa amount, rounded down */
export function applyBps(amountPaisa: number, bps: number): number {
  return Math.floor((amountPaisa * bps) / 10000);
}

export function discountPercent(paisa: number, compareAtPaisa?: number | null): number | null {
  if (!compareAtPaisa || compareAtPaisa <= paisa) return null;
  return Math.round(((compareAtPaisa - paisa) / compareAtPaisa) * 100);
}
