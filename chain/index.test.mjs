import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { decodeTransactionFromPayload } from '@x402/svm';
import {
  decodePaymentRequiredHeader, decodePaymentSignatureHeader,
  encodePaymentRequiredHeader, encodePaymentSignatureHeader,
} from '@x402/core/http';
import { openChain } from './index.mjs';

const resource = 'https://vibepay.example/sku';
const amount = 250_000;

test('SVM executes exact signed SPL payments to three registered owners', async () => {
  const chain = await openChain();
  const customers = await Promise.all([chain.createSeller('first'), chain.createSeller('second'), chain.createSeller('third')]);
  assert.equal(new Set(customers.map((seller) => seller.address)).size, 3);
  assert.equal(await chain.balance(chain.info.buyer), 100_000_000);
  const payments = await Promise.all(customers.map(async ({ address }, index) => {
    const challenge = chain.challenge({ seller: address, amount: amount * (index + 1), resource });
    const requirement = decodePaymentRequiredHeader(encodePaymentRequiredHeader(challenge)).accepts[0];
    const payload = decodePaymentSignatureHeader(encodePaymentSignatureHeader(await chain.sign(requirement)));
    const decoded = decodeTransactionFromPayload(payload.payload);
    assert.ok(decoded.signatures[chain.info.buyer]?.some(Boolean));
    assert.equal(decoded.signatures[chain.info.feePayer], null);
    return { requirement, payload };
  }));
  const receipts = await Promise.all(payments.map(({ payload, requirement }) => chain.settle(payload, requirement)));
  assert.equal(new Set(receipts.map((receipt) => receipt.transaction)).size, 3);
  for (const [index, receipt] of receipts.entries()) {
    assert.equal(receipt.seller, customers[index].address);
    assert.equal(receipt.balanceBefore, 0);
    assert.equal(receipt.balanceAfter, amount * (index + 1));
    assert.equal(await chain.balance(receipt.seller), receipt.balanceAfter);
    assert.equal(receipt.finality, 'local-committed');
    assert.equal(receipt.finalized, false);
    assert.equal(receipt.committed, true);
    assert.match(receipt.executionLogs.join('\n'), /Tokenkeg\S+ success/);
  }
  const { requirement, payload } = payments[0];
  assert.deepEqual(await chain.settle(payload, requirement), receipts[0]);
  assert.equal(await chain.balance(receipts[0].seller), amount);
  assert.equal(await chain.balance(chain.info.buyer), 100_000_000 - 6 * amount);
});

test('rejects unregistered sellers and modified requirements, resources, and buyer signatures', async () => {
  const chain = await openChain();
  const seller = await chain.createSeller('seller', Keypair.generate().publicKey.toBase58());
  assert.equal((await chain.createSeller('seller')).address, seller.address);
  const other = await chain.createSeller('another');
  assert.throws(() => chain.challenge({ seller: Keypair.generate().publicKey.toBase58(), amount, resource }), /not registered/);
  const requirement = chain.challenge({ seller: seller.address, amount, resource }).accepts[0];
  const payload = await chain.sign(requirement);
  await assert.rejects(chain.settle(payload, { ...requirement, payTo: other.address }), /not issued/);
  await assert.rejects(chain.settle(payload, { ...requirement, amount: '1' }), /not issued/);
  await assert.rejects(chain.settle({ ...payload, resource: { url: 'https://elsewhere.test' } }, requirement), /resource/);
  const mutated = VersionedTransaction.deserialize(Buffer.from(payload.payload.transaction, 'base64'));
  mutated.signatures[1].fill(42);
  await assert.rejects(chain.settle({
    ...payload, payload: { transaction: Buffer.from(mutated.serialize()).toString('base64') },
  }, requirement), /buyer signature/);
  assert.equal(await chain.balance(seller.address), 0);
  assert.equal(await chain.balance(other.address), 0);
  assert.equal((await chain.settle(payload, requirement)).balanceAfter, amount);
  assert.equal(await chain.balance(other.address), 0);
});

test('SVM rejects payment above buyer SPL balance without changing seller balance', async () => {
  const chain = await openChain();
  const seller = await chain.createSeller('first');
  const requirement = chain.challenge({ seller: seller.address, amount: 100_000_001, resource }).accepts[0];
  await assert.rejects(chain.settle(await chain.sign(requirement), requirement), /LiteSVM rejected/);
  assert.equal(await chain.balance(seller.address), 0);
  assert.equal(await chain.balance(chain.info.buyer), 100_000_000);
});
