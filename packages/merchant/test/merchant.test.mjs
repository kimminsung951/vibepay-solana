import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { openChain } from '../../../chain/index.mjs';
import { paidRoute, devnetPayments } from '../index.mjs';

test('each paid GET credits its own seller, and lost responses are replayable', async () => {
  const chain = await openChain();
  let reads = 0;
  for (const [i, id] of ['first', 'second', 'new-seller'].entries()) {
    const { address: seller } = await chain.createSeller(id);
    const amount = 100_000 + i;
    const url = 'https://api.example/' + id;
    const get = paidRoute({ payments: chain, url, seller, amount, read: () => ({ issue: ++reads }) });
    const challenge = await get(new Request(url));
    assert.equal(challenge.status, 402);
    assert.equal(reads, i);
    const [terms] = decodePaymentRequiredHeader(challenge.headers.get('payment-required')).accepts;
    assert.equal(terms.payTo, seller);
    const headers = { 'payment-signature': encodePaymentSignatureHeader(await chain.sign(terms)) };
    const [one, two] = await Promise.all([get(new Request(url, { headers })), get(new Request(url, { headers }))]);
    assert.equal(one.status, 200);
    assert.equal(two.status, 200);
    assert.deepEqual(await one.json(), await two.json());
    assert.equal(reads, i + 1);
    const receipt = decodePaymentResponseHeader(one.headers.get('payment-response'));
    assert.equal(receipt.amount, String(amount));
    assert.equal(await chain.balance(seller), amount);
    assert.equal((await get(new Request(url + '/other', { headers }))).status, 404);
  }
});

test('a failed read recovers on the original signature without charging twice', async () => {
  const chain = await openChain();
  const { address } = await chain.createSeller('a');
  const url = 'https://example.org/read';
  let fail = true;
  const get = paidRoute({ payments: chain, url, seller: address, amount: 9, read() {
    if (fail) { fail = false; throw Error('offline'); }
    return { ok: true };
  } });
  const first = await get(new Request(url));
  const [terms] = decodePaymentRequiredHeader(first.headers.get('payment-required')).accepts;
  const headers = { 'payment-signature': encodePaymentSignatureHeader(await chain.sign(terms)) };
  assert.equal((await get(new Request(url, { headers }))).status, 503);
  assert.equal((await get(new Request(url, { headers }))).status, 200);
  assert.equal(await chain.balance(address), 9);
});

test('Devnet adapter asks the facilitator to settle the issued terms before delivering', async () => {
  // Boundary test. A public Devnet transfer additionally requires test funds.
  const chain = await openChain();
  const { address: seller } = await chain.createSeller('merchant');
  const network = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
  const calls = [];
  const facilitator = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, network, scheme: 'exact', extra: { feePayer: chain.info.feePayer } }],
      extensions: [], signers: { [network]: [chain.info.feePayer] },
    }),
    verify: async () => { calls.push('verify'); return { isValid: true }; },
    settle: async () => { calls.push('settle'); return { success: true, transaction: 'test-receipt', network }; },
  };
  const payments = await devnetPayments({ mint: chain.info.mint, facilitator });
  const url = 'https://example.org/item';
  const get = paidRoute({ payments, url, seller, amount: 150000, read: () => { calls.push('deliver'); return 1; } });
  const unpaid = await get(new Request(url));
  const required = decodePaymentRequiredHeader(unpaid.headers.get('payment-required'));
  const [accepted] = required.accepts;
  assert.equal(accepted.network, network);
  assert.equal(accepted.payTo, seller);
  assert.equal(accepted.amount, '150000');
  assert.ok(accepted.extra.memo);
  const payload = { x402Version: 2, resource: required.resource, accepted, payload: { transaction: 'test' } };
  const redeem = p => get(new Request(url, { headers: { 'payment-signature': encodePaymentSignatureHeader(p) } }));
  assert.equal((await redeem({ ...payload, accepted: { ...accepted, amount: '1' } })).status, 422);
  assert.deepEqual(calls, []);
  assert.equal((await redeem(payload)).status, 200);
  assert.deepEqual(calls, ['verify', 'settle', 'deliver']);
});
