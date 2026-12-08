import 'server-only';
import { prisma } from './db';
import { SETTINGS_KEYS } from './enums';

const DEFAULTS: Record<string, unknown> = {
  [SETTINGS_KEYS.COMMISSION_DEFAULT_BPS]: 1000, // 10%
  [SETTINGS_KEYS.COMMISSION_EXCLUDE_SHIPPING]: true,
  [SETTINGS_KEYS.SETTLEMENT_RETURN_WINDOW_DAYS]: 7,
  [SETTINGS_KEYS.PAYMENT_METHODS_ENABLED]: ['COD', 'BANK_TRANSFER'],
  [SETTINGS_KEYS.BANK_TRANSFER_INSTRUCTIONS]:
    'Bank transfer to Diesel Dolls Marketplace (Chase Bank), Account Title: Diesel Dolls Marketplace LLC, Account: 0001234567 (dev placeholder — configure the real account before launch). Include your order number in the reference.',
  [SETTINGS_KEYS.RETURN_POLICY_DAYS]: 30,
  [SETTINGS_KEYS.RETURN_POLICY_TEXT]:
    'Items may be returned within 30 days of delivery if unworn, unwashed, with tags attached. Final-sale items are excluded. See each product page for details.',
  [SETTINGS_KEYS.FREE_SHIPPING_OVER_PAISA]: 15000, // $150
  [SETTINGS_KEYS.DEFAULT_SHIPPING_SERVICE]: 'standard',
  [SETTINGS_KEYS.VENDOR_DOCS_REQUIRED]: ['CNIC_FRONT', 'CNIC_BACK'],
  [SETTINGS_KEYS.PLATFORM_NAME]: 'Diesel Dolls',
};

export async function getSetting<T = unknown>(key: string): Promise<T> {
  const row = await prisma.platformSetting.findUnique({ where: { key } });
  if (!row) return DEFAULTS[key] as T;
  return JSON.parse(row.value) as T;
}

export async function setSetting(key: string, value: unknown, updatedBy?: string): Promise<void> {
  await prisma.platformSetting.upsert({
    where: { key },
    update: { value: JSON.stringify(value), updatedBy },
    create: { key, value: JSON.stringify(value), updatedBy },
  });
}

export async function allSettings(): Promise<Record<string, unknown>> {
  const rows = await prisma.platformSetting.findMany();
  const out: Record<string, unknown> = { ...DEFAULTS };
  for (const r of rows) out[r.key] = JSON.parse(r.value);
  return out;
}

export const SETTING_KEYS = SETTINGS_KEYS;
