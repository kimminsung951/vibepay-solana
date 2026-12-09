import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentRequired, PaymentRequirements, PaymentPayload } from '@x402/core/types';

export interface Settlement {
  success: boolean;
  transaction: string;
  network: `${string}:${string}`;
  payer?: string;
}
export interface Payments {
  challenge(input: { seller: string; amount: number; resource: string }): PaymentRequired | Promise<PaymentRequired>;
  settle(payload: PaymentPayload, requirement: PaymentRequirements): Promise<Settlement>;
}
/** Connect once at startup. The facilitator must support the chosen Devnet SPL mint. */
export function devnetPayments(config: { mint: string; facilitator?: FacilitatorClient }): Promise<Payments>;
/** amount uses the mint's smallest unit. read should return a JSON-serializable resource. */
export function paidRoute(options: {
  payments: Payments;
  url: string;
  seller: string;
  amount: number;
  read: (receipt: { transaction: string; payer?: string }) => unknown | Promise<unknown>;
}): (request: Request) => Promise<Response>;
