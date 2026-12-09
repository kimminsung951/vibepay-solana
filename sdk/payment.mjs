import { timingSafeEqual } from 'node:crypto';
import { readMerchantJson } from './local-merchant.mjs';
import {
  decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader,
  encodePaymentRequiredHeader, encodePaymentResponseHeader, encodePaymentSignatureHeader,
} from '@x402/core/http';

const AUTHORIZATION_ENDED = '결제 제출 전에 예산 승인이 만료되었거나 철회되었습니다.';
const DELIVERY_WINDOW_MS = 10 * 60_000; // paidRoute retains the original response for ten minutes.
const FAILED_TRANSFER = /^(LiteSVM rejected the transaction|Devnet transaction failed|Devnet blockhash expired)/;
const RETRYING = '결제 결과를 다시 확인하고 있습니다. 예산은 예약 상태입니다.';

function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(body));
}

function equalText(value, expected) {
  if (typeof value !== 'string') return false;
  const input = Buffer.from(value);
  const target = Buffer.from(expected);
  return input.length === target.length && timingSafeEqual(input, target);
}

export function createPaymentFlow({ chain, ledger, origin, internalToken, now }) {
  const attempts = new Map();
  const running = new Map();
  const externalOrders = new Map();
  const internalHeaders = (id) => ({ authorization: `Bearer ${internalToken}`, 'x-vibepay-order': id });
  const getProduct = (id) => ledger.view().products.find((product) => product.id === id);
  const resource = (product) => product.resourceUrl ?? `${origin()}/merchant/${product.id}`;

  async function merchant(request, response, productId) {
    if (request.method !== 'GET' || !equalText(request.headers.authorization, `Bearer ${internalToken}`)) {
      return send(response, 404, { error: '리소스를 찾을 수 없습니다.' });
    }
    const id = request.headers['x-vibepay-order'];
    const order = ledger.getOrder(id);
    const product = getProduct(productId);
    if (!product || order?.productId !== productId || order.status !== 'pending') {
      return send(response, 403, { error: '결제 요청이 등록된 주문과 일치하지 않습니다.' });
    }

    if (!ledger.canSubmit(id)) return send(response, 403, { error: AUTHORIZATION_ENDED });
    const transactionHeader = request.headers['payment-signature'];
    const attempt = attempts.get(id) ?? {};
    if (!transactionHeader) {
      const challenge = chain.challenge({
        seller: product.address, amount: product.price,
        resource: resource(product), description: product.name,
      });
      attempts.set(id, { challenge });
      return send(response, 402, { error: 'Payment Required' }, {
        'payment-required': encodePaymentRequiredHeader(challenge),
      });
    }

    if (!attempt.requirement || !equalText(transactionHeader, attempt.encoded)) {
      return send(response, 400, { error: '서명된 결제가 주문과 일치하지 않습니다.' });
    }
    const payload = decodePaymentSignatureHeader(transactionHeader);
    if (order.phase !== 'submitted') ledger.submitted(id);
    try {
      const receipt = await chain.settle(payload, attempt.requirement);
      return send(response, 200, { resource: product.id, receipt }, {
        'payment-response': encodePaymentResponseHeader(receipt),
      });
    } catch (error) {
      const failure = { success: false, network: chain.info.network };
      if (error.code === 'SETTLEMENT_PENDING') {
        return send(response, 202, { reason: RETRYING }, {
          'payment-response': encodePaymentResponseHeader({
            ...failure, transaction: error.transaction, errorReason: 'settlement_pending',
          }),
        });
      }
      if (FAILED_TRANSFER.test(error.message)) {
        return send(response, 422, { reason: 'Solana 런타임이 결제를 거부했습니다.' }, {
          'payment-response': encodePaymentResponseHeader({
            ...failure, transaction: '', errorReason: 'transaction_rejected',
          }),
        });
      }
      return send(response, 503, { reason: RETRYING });
    }
  }

  function request(product, id, headers = {}) {
    return fetch(resource(product), {
      headers: product.resourceUrl ? headers : { ...internalHeaders(id), ...headers },
      redirect: 'error', signal: AbortSignal.timeout(12_000),
    });
  }

  function verifiedDeposit(receipt, product) {
    return receipt?.committed && receipt.transaction && receipt.payer === chain.info.buyer &&
      receipt.network === chain.info.network && receipt.seller === product.address &&
      receipt.asset === chain.info.asset && receipt.amount === product.price &&
      receipt.balanceAfter - receipt.balanceBefore === product.price;
  }

  // The independent seller can submit only a proof already signed for an active console order.
  // Buyer keys and signing stay on this side of the HTTP boundary.
  async function settleExternal(payload) {
    const id = externalOrders.get(payload?.accepted?.extra?.memo);
    const attempt = attempts.get(id);
    if (!attempt || !ledger.canSubmit(id) || !equalText(encodePaymentSignatureHeader(payload), attempt.encoded)) return null;
    if (attempt.receipt) return attempt.receipt;
    if (attempt.rejected) return null;
    if (ledger.getOrder(id).phase !== 'submitted') ledger.submitted(id);
    attempt.settling ??= chain.settle(payload, attempt.requirement)
      .then(receipt => {
        if (!verifiedDeposit(receipt, getProduct(ledger.getOrder(id).productId))) {
          throw new Error('Seller deposit could not be verified');
        }
        attempt.receipt = receipt;
        attempt.deliveryDeadline = now() + DELIVERY_WINDOW_MS;
        return receipt;
      })
      .catch(error => {
        if (FAILED_TRANSFER.test(error.message)) attempt.rejected = true;
        if (error.transaction) ledger.note(id, { transaction: error.transaction });
        throw error;
      })
      .finally(() => { attempt.settling = null; });
    return attempt.settling;
  }

  function finishPaid(id, product, receipt, fields = {}) {
    if (product.receiptsUrl && !fields.deliveryError) {
      const url = new URL(product.receiptsUrl);
      url.searchParams.set('transaction', receipt.transaction);
      fields.sellerReceiptUrl = url.href;
    }
    return ledger.finish(id, 'paid', {
      reason: null, settlementStatus: 200, transaction: receipt.transaction,
      entitlement: { id: 'VP-' + id, kind: product.kind, issuedAt: now() },
      payer: receipt.payer, asset: receipt.asset, network: receipt.network,
      instruction: receipt.instruction, programLogs: receipt.executionLogs,
      finality: receipt.finality, finalized: receipt.finalized,
      balanceBefore: receipt.balanceBefore, balanceAfter: receipt.balanceAfter,
      sellerTokenAccount: receipt.sellerTokenAccount, ...fields,
    });
  }

  function externalFailure(id, product, attempt, status) {
    if (attempt.rejected || ledger.getOrder(id).phase === 'reserved') {
      return ledger.finish(id, 'denied', { reason: ledger.canSubmit(id) ? '판매자 API 결제를 완료하지 못했습니다.' : AUTHORIZATION_ENDED });
    }
    if (attempt.receipt && ((status >= 400 && status < 500) || now() >= attempt.deliveryDeadline)) {
      return finishPaid(id, product, attempt.receipt, { resourceUrl: product.resourceUrl,
        deliveryError: '판매자 지갑에 입금됐지만 유료 응답을 복구하지 못했습니다.' });
    }
    return ledger.note(id, { reason: RETRYING, settlementStatus: status ?? null,
      transaction: attempt.receipt?.transaction ?? ledger.getOrder(id).transaction });
  }

  async function run(id) {
    if (running.has(id)) return running.get(id);
    const promise = execute(id).finally(() => {
      running.delete(id);
      if (ledger.getOrder(id)?.status !== 'pending') attempts.delete(id);
    });
    running.set(id, promise);
    return promise;
  }

  async function execute(id) {
    const order = ledger.getOrder(id);
    if (order?.status !== 'pending') return order;
    const product = getProduct(order.productId);
    const url = resource(product);
    try {
      if (!ledger.canSubmit(id)) return ledger.finish(id, 'denied', { reason: AUTHORIZATION_ENDED });
      let attempt = attempts.get(id);
      if (!attempt?.encoded) {
        const challengeResponse = await request(product, id);
        await challengeResponse.body?.cancel();
        if (challengeResponse.status !== 402) {
          return ledger.finish(id, 'denied', { reason: '등록된 리소스에서 결제 요청을 받지 못했습니다.' });
        }
        const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get('payment-required'));
        const knownChallenge = attempts.get(id)?.challenge;
        const requirement = paymentRequired.accepts?.[0];
        if (paymentRequired.x402Version !== 2 || paymentRequired.resource?.url !== url
          || paymentRequired.accepts?.length !== 1 || requirement?.scheme !== 'exact'
          || requirement.network !== chain.info.network || requirement.payTo !== product.address
          || requirement.asset !== chain.info.asset || requirement.amount !== String(product.price)
          || requirement.extra?.feePayer !== chain.info.feePayer
          || typeof requirement.extra?.memo !== 'string' || !requirement.extra.memo
          || (!product.resourceUrl && requirement.extra.memo !== knownChallenge?.accepts[0].extra.memo)
          || requirement.extra?.splits || requirement.extra?.ataCreationRequired) {
          return ledger.finish(id, 'denied', { reason: '결제 요청의 판매자, 리소스, 자산 또는 금액이 다릅니다.' });
        }
        ledger.note(id, { challengeStatus: 402 });
        if (!ledger.canSubmit(id)) return ledger.finish(id, 'denied', { reason: AUTHORIZATION_ENDED });
        if (product.resourceUrl) {
          // Keep the binding for the session so a second order cannot consume the same transfer.
          const owner = externalOrders.get(requirement.extra.memo);
          if (owner && owner !== id) return ledger.finish(id, 'denied', { reason: '다른 주문에 사용된 결제 요청입니다.' });
          externalOrders.set(requirement.extra.memo, id);
        }
        const payment = await chain.sign(requirement);
        if (payment.resource?.url !== url || !ledger.canSubmit(id)) {
          return ledger.finish(id, 'denied', { reason: '상품 주소 또는 결제 승인이 달라졌습니다.' });
        }
        attempt = { requirement, encoded: encodePaymentSignatureHeader(payment) };
        attempts.set(id, attempt);
      }
      if (product.resourceUrl && order.phase === 'submitted' && !attempt.receipt) {
        await settleExternal(decodePaymentSignatureHeader(attempt.encoded));
      }
      const result = await request(product, id, { 'payment-signature': attempt.encoded });
      const header = result.headers.get('payment-response');
      const settlement = header ? decodePaymentResponseHeader(header) : null;
      if (product.resourceUrl) {
        const receipt = attempt.receipt;
        if (result.status !== 200 || !receipt || !settlement?.success ||
            settlement.transaction !== receipt.transaction || settlement.network !== chain.info.network ||
            settlement.payer !== receipt.payer || settlement.amount !== String(product.price)) {
          await result.body?.cancel();
          return externalFailure(id, product, attempt, result.status);
        }
        const content = await readMerchantJson(result);
        return finishPaid(id, product, receipt, { resourceUrl: url, content });
      }
      const body = await result.json();
      if (result.status === 422 && settlement?.errorReason === 'transaction_rejected') {
        return ledger.finish(id, 'denied', { reason: body.reason, settlementStatus: 422 });
      }
      if (result.status === 403 && ledger.getOrder(id)?.phase === 'reserved') {
        return ledger.finish(id, 'denied', { reason: AUTHORIZATION_ENDED, settlementStatus: 403 });
      }
      if (result.status !== 200 || !settlement?.success) {
        return ledger.note(id, {
          reason: RETRYING,
          settlementStatus: result.status,
          transaction: settlement?.transaction || ledger.getOrder(id)?.transaction || null,
        });
      }
      const receipt = body.receipt;
      if (body.resource !== product.id || receipt?.transaction !== settlement.transaction
        || settlement.network !== chain.info.network || !verifiedDeposit(receipt, product)) {
        return ledger.note(id, { reason: RETRYING, transaction: settlement?.transaction || null });
      }
      return finishPaid(id, product, receipt);
    } catch {
      const attempt = attempts.get(id);
      if (product.resourceUrl && attempt?.encoded) return externalFailure(id, product, attempt);
      const current = ledger.getOrder(id);
      if (current.phase === 'reserved') {
        return ledger.finish(id, 'denied', {
          reason: ledger.canSubmit(id) ? '결제를 제출하지 못했습니다.' : AUTHORIZATION_ENDED,
        });
      }
      return ledger.note(id, { reason: RETRYING });
    }
  }

  function reconcile() {
    for (const order of ledger.view().orders) {
      if (order.status === 'pending' && order.updatedAt <= now() - 1_500) {
        void run(order.id).catch((error) => console.error('Pending payment reconciliation failed', error.code ?? error.name));
      }
    }
  }

  return { merchant, run, reconcile, settleExternal };
}
