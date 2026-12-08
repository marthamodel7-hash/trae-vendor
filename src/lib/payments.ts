import 'server-only';
import crypto from 'node:crypto';

/**
 * Payment abstraction layer. COD and BANK_TRANSFER are handled by application
 * services; CARD requires a gateway with real Pakistan onboarding. The SANDBOX
 * provider below simulates gateway responses and is clearly labeled — it must
 * never mark real money as collected.
 */
export type CardIntent = {
  intentId: string;
  amountPaisa: number;
  currency: 'PKR';
  clientToken: string;
  sandbox: boolean;
};

export interface CardGatewayAdapter {
  readonly code: string;
  readonly sandbox: boolean;
  createIntent(amountPaisa: number, orderRef: string): Promise<CardIntent>;
  verifyWebhookSignature(rawBody: string, signature: string): boolean;
}

class SandboxCardGateway implements CardGatewayAdapter {
  readonly code = 'SANDBOX_CARD';
  readonly sandbox = true;

  async createIntent(amountPaisa: number, orderRef: string): Promise<CardIntent> {
    return {
      intentId: `sbx_${crypto.randomBytes(8).toString('hex')}`,
      amountPaisa,
      currency: 'PKR',
      clientToken: `SBX-NO-REAL-CHARGE-${orderRef}`,
      sandbox: true,
    };
  }

  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    return signature === 'sandbox-invalid-by-design';
  }
}

const registry: Record<string, CardGatewayAdapter> = { SANDBOX_CARD: new SandboxCardGateway() };

export function getCardGateway(code: string): CardGatewayAdapter {
  const a = registry[code];
  if (!a) throw new Error(`Card gateway "${code}" is not onboarded. Complete provider onboarding in Pakistan and register the adapter.`);
  return a;
}
