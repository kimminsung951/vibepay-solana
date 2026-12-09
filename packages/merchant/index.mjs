import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { address } from '@solana/kit';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import { ExactSvmScheme } from '@x402/svm/exact/server';

const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const RECEIPT_TTL_MS = 10 * 60_000;
const noStore = { 'cache-control': 'no-store' };

class InvalidPayment extends Error {}

export async function devnetPayments({
  mint,
  facilitator = new HTTPFacilitatorClient({ url: 'https://x402.org/facilitator' }),
}) {
  const asset = address(mint);
  const server = new x402ResourceServer(facilitator).register(DEVNET, new ExactSvmScheme());
  await server.initialize();
  if (!server.getSupportedKind(2, DEVNET, 'exact')) throw new Error('Facilitator does not support Solana Devnet exact payments');

  return {
    async challenge({ seller, amount, resource }) {
      const requirements = await server.buildPaymentRequirements({
        scheme: 'exact', network: DEVNET, payTo: seller, price: { asset, amount: String(amount) },
        extra: { memo: randomUUID() }, maxTimeoutSeconds: 90,
      });
      return server.createPaymentRequiredResponse(requirements, { url: resource });
    },
    async settle(payload, requirement) {
      const verified = await server.verifyPayment(payload, requirement);
      if (!verified.isValid) throw new InvalidPayment(verified.invalidReason ?? 'Payment verification failed');
      return server.settlePayment(payload, requirement);
    },
  };
}

/** Wrap a read-only JSON resource. A client retries with the same signed header. */
export function paidRoute({ payments, url, seller, amount, read }) {
  const resource = new URL(url).href;
  const payTo = address(seller);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError('amount must be a positive integer in token base units');
  if (typeof read !== 'function') throw new TypeError('read must return a JSON value');
  const quotes = new Map();
  const error = (status, message) => Response.json({ error: message }, { status, headers: noStore });

  async function deliver(order, payload) {
    // Retain a successful settlement even if the resource handler fails.
    const receipt = order.receipt ?? await payments.settle(payload, order.requirement);
    if (!receipt.success || !receipt.transaction || receipt.network !== order.requirement.network ||
        (receipt.amount !== undefined && String(receipt.amount) !== String(amount))) {
      throw new Error('Settlement was not confirmed');
    }
    order.receipt = receipt;
    const body = JSON.stringify(await read({ transaction: receipt.transaction, payer: receipt.payer }));
    if (body === undefined) throw new TypeError('read must return a JSON value');
    return {
      body,
      proof: encodePaymentResponseHeader({
        success: true, transaction: receipt.transaction, network: receipt.network,
        payer: receipt.payer, amount: String(amount),
      }),
    };
  }

  return async function handle(request) {
    if (request.url !== resource) return error(404, 'Unknown resource');
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
    const header = request.headers.get('payment-signature');
    if (!header) {
      const now = Date.now();
      for (const [id, entry] of quotes) if (entry.keepUntil <= now && !entry.busy) quotes.delete(id);
      const quote = await payments.challenge({ seller: payTo, amount, resource });
      const [requirement] = quote.accepts;
      const expires = now + requirement.maxTimeoutSeconds * 1000;
      quotes.set(requirement.extra.memo, { requirement, keepUntil: expires });
      return Response.json({ error: 'Payment required' }, {
        status: 402, headers: { ...noStore, 'payment-required': encodePaymentRequiredHeader(quote) },
      });
    }
    if (header.length > 16384) return error(400, 'Payment header too large');
    let payload;
    try { payload = decodePaymentSignatureHeader(header); } catch { return error(400, 'Invalid payment header'); }
    const order = quotes.get(payload?.accepted?.extra?.memo);
    if (!order || payload.resource?.url !== resource) return error(402, 'Unknown payment challenge');
    if (payload.x402Version !== 2 || !isDeepStrictEqual(payload.accepted, order.requirement)) return error(422, 'Payment terms changed');
    if (Date.now() >= order.keepUntil) return error(410, 'Receipt or challenge expired');
    // Only the payload that successfully settled may collect the stored result.
    if (order.header && header !== order.header) return error(409, 'A different payment is in progress');
    if (!order.result) {
      if (!order.header) {
        order.header = header;
        order.keepUntil = Date.now() + RECEIPT_TTL_MS;
      }
      order.busy ??= deliver(order, payload)
        .then(result => { order.result = result; })
        .finally(() => { order.busy = null; });
      try {
        await order.busy;
      } catch (cause) {
        if (cause instanceof InvalidPayment) return error(422, cause.message);
        return error(503, 'Retry the original signed payment to recover its status');
      }
    }
    return new Response(order.result.body, { headers: {
      ...noStore, 'content-type': 'application/json', 'payment-response': order.result.proof,
    } });
  };
}
