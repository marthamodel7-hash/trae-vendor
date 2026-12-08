import 'server-only';

/**
 * Courier abstraction. Real provider adapters register here once API credentials
 * exist. Until then ONLY the SANDBOX adapter is available, and every artifact it
 * produces is clearly labeled "SANDBOX" — it is not a real shipment.
 */
export type CourierBookingInput = {
  vendorOrderNo: string;
  recipient: { name: string; phone: string; address: string; city: string };
  weightGrams: number;
  codAmountPaisa: number; // 0 for prepaid
  serviceCode: string;
};

export type CourierTrackingEvent = { status: string; location?: string; note?: string; occurredAt: string };

export interface CourierAdapter {
  readonly code: string;
  readonly sandbox: boolean;
  bookShipment(input: CourierBookingInput): Promise<{ awbNo: string; trackingCode: string }>;
  syncTracking(trackingCode: string): Promise<CourierTrackingEvent[]>;
}

class SandboxCourier implements CourierAdapter {
  readonly code = 'SANDBOX';
  readonly sandbox = true;

  async bookShipment(input: CourierBookingInput) {
    // Deterministic-ish fake AWB so QA can trace flows without pretending they are real.
    const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
    return { awbNo: `SANDBOX-AWB-${suffix}`, trackingCode: `SBX${Date.now()}${suffix}` };
  }

  async syncTracking(trackingCode: string): Promise<CourierTrackingEvent[]> {
    return [
      {
        status: 'SANDBOX: no real courier connected — tracking simulated locally',
        location: '—',
        note: `Sandbox lookup for ${trackingCode}`,
        occurredAt: new Date().toISOString(),
      },
    ];
  }
}

const registry: Record<string, CourierAdapter> = { SANDBOX: new SandboxCourier() };

export function getCourier(code: string): CourierAdapter {
  const adapter = registry[code];
  if (!adapter) throw new Error(`Courier adapter "${code}" is not configured. Add credentials and register an adapter.`);
  return adapter;
}

export function registeredCouriers(): string[] {
  return Object.keys(registry);
}
