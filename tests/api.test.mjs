import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createServer as reservePort } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { openChain } from '../chain/index.mjs';
import { startServer } from '../server.mjs';

async function useApp(t, options) {
  const app = await startServer({ port: 0, ...options });
  t.after(() => app.close());
  async function post(path, body, headers = {}) {
    const response = await fetch(app.url + path, {
      method: 'POST',
      headers: { origin: app.url, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function state() {
    const response = await fetch(app.url + '/api/state');
    assert.equal(response.status, 200);
    return response.json();
  }
  return { ...app, post, state };
}

const approve = (app, fields = {}) => app.post('/api/approve', {
  total: 500_000, perCall: 250_000, products: ['a', 'b', 'c'], ttl: 600, ...fields,
});
const buy = (app, id, productId) => app.post('/api/buy', { id, productId });

test('HTTP 402 flow settles through three independent seller wallets and safely replays', async (t) => {
  const app = await useApp(t);
  const initial = await app.state();
  assert.equal(initial.mode, 'local');
  assert.deepEqual(initial.products.map(({ id, price }) => [id, price]), [['a', 100000], ['b', 150000], ['c', 200000]]);
  assert.equal(new Set(initial.products.map((p) => p.address)).size, 3);
  assert.deepEqual(initial.products.map((p) => p.name), [
    '네이버웹툰 미리보기 1회', '카카오페이지 웹소설 1화 대여', '포스타입 유료 포스트 1편',
  ]);
  assert.equal((await buy(app, 'before-approval', 'a')).status, 403);
  assert.equal((await approve(app)).status, 200);
  const paid = await Promise.all(['a', 'b', 'c'].map((sku) => buy(app, 'purchase-' + sku, sku)));
  for (const [index, { status, body }] of paid.entries()) {
    assert.equal(status, 200);
    assert.equal(body.status, 'paid');
    assert.equal(body.challengeStatus, 402);
    assert.equal(body.settlementStatus, 200);
    assert.equal(body.balanceAfter - body.balanceBefore, initial.products[index].price);
    assert.equal(body.address, initial.products[index].address);
    assert.equal(body.finality, 'local-committed');
    assert.equal(body.entitlement.id, 'VP-' + body.id);
    assert.equal(body.entitlement.kind, initial.products[index].kind);
    assert.ok(Number.isFinite(body.entitlement.issuedAt));
    assert.match(body.transaction, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  }
  const replay = (await buy(app, 'purchase-c', 'c')).body;
  assert.equal(replay.transaction, paid[2].body.transaction);
  assert.deepEqual(replay.entitlement, paid[2].body.entitlement);
  assert.equal((await buy(app, 'purchase-c', 'a')).status, 409);
  const denied = await buy(app, 'exceeds-total', 'a');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.entitlement, undefined);
  const after = await app.state();
  assert.equal(after.policy.spent, 450_000);
  assert.equal(after.policy.remaining, 50_000);
  assert.deepEqual(after.products.map((p) => p.balance), [100_000, 150_000, 200_000]);
});

test('dynamic registration and product, per-call, expiry, and revocation gates', async (t) => {
  let time = Date.now();
  const app = await useApp(t, { now: () => time });
  const { status, body } = await app.post('/api/register', { seller: '새 판매자', name: '등록 상품', price: 125_000 });
  assert.equal(status, 201);
  const { id, address } = body.product;
  assert.ok(address);
  assert.equal(body.product.balance, 0);
  assert.equal((await approve(app, { perCall: 120_000, products: ['a', id] })).status, 200);
  assert.match((await buy(app, 'forbidden', 'b')).body.reason, /승인 범위/);
  assert.match((await buy(app, 'over-limit', id)).body.reason, /건당/);
  assert.equal((await approve(app, { ttl: 1, products: [id] })).status, 200);
  time += 1_001;
  assert.equal((await app.state()).policy.active, false);
  assert.match((await buy(app, 'late', id)).body.reason, /활성 예산/);
  assert.equal((await approve(app, { products: [id] })).status, 200);
  assert.equal((await buy(app, 'registered', id)).status, 200);
  assert.equal((await app.state()).products.find((p) => p.id === id).balance, 125_000);
  await app.post('/api/revoke', {});
  assert.equal((await app.state()).policy.active, false);
  assert.equal((await buy(app, 'revoked', id)).status, 403);
});

test('simultaneous requests reserve budget atomically, including duplicate IDs', async (t) => {
  const app = await useApp(t);
  await approve(app, { total: 150_000, perCall: 150_000 });
  const results = await Promise.all([
    buy(app, 'parallel-a', 'a'), buy(app, 'parallel-b', 'b'), buy(app, 'parallel-a', 'a'),
  ]);
  const view = await app.state();
  assert.equal(view.orders.length, 2);
  assert.equal(view.orders.filter((result) => result.status === 'paid').length, 1);
  assert.equal(results[0].status, results[2].status);
  assert.equal(results[0].body.transaction, results[2].body.transaction);
  assert.ok(view.policy.spent <= 150_000);
  assert.equal(view.policy.reserved, 0);
});

test('uncertain settlement keeps a reservation and recovers the same transaction', async (t) => {
  let transaction;
  const chainFactory = async () => {
    const chain = await openChain();
    return {
      ...chain,
      async settle(payload, requirement) {
        const result = await chain.settle(payload, requirement);
        if (!transaction) {
          transaction = result.transaction;
          throw Object.assign(new Error('Simulated missing RPC result after commitment'), {
            code: 'SETTLEMENT_PENDING', transaction,
          });
        }
        return result;
      },
    };
  };
  const app = await useApp(t, { chainFactory });
  await approve(app, { total: 100_000, perCall: 100_000 });
  const pending = await buy(app, 'uncertain', 'a');
  assert.equal(pending.status, 202);
  assert.equal(pending.body.entitlement, undefined);
  assert.equal(pending.body.transaction, transaction);
  const state = await app.state();
  assert.equal(state.policy.reserved, 100_000);
  assert.equal(state.policy.spent, 0);
  assert.equal(state.products[0].balance, 100_000);
  assert.equal((await buy(app, 'second-request', 'a')).status, 403);
  await app.post('/api/revoke', {});
  const recovered = await buy(app, 'uncertain', 'a');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.transaction, transaction);
  const after = await app.state();
  assert.equal(after.products[0].balance, 100_000);
  assert.equal(after.policy.spent, 100_000);
  assert.equal(after.policy.reserved, 0);
});

test('revocation during signing blocks submission and releases the reservation', async (t) => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let signal;
  const signing = new Promise((resolve) => { signal = resolve; });
  const chainFactory = async () => {
    const chain = await openChain();
    return {
      ...chain,
      async sign(requirement) {
        signal();
        await hold;
        return chain.sign(requirement);
      },
    };
  };
  const app = await useApp(t, { chainFactory });
  await approve(app);
  const purchase = buy(app, 'in-flight', 'a');
  try {
    await signing;
    const result = await app.post('/api/revoke', {});
    assert.equal(result.status, 200);
  } finally {
    release();
  }
  assert.equal((await purchase).status, 403);
  const after = await app.state();
  assert.equal(after.products[0].balance, 0);
  assert.equal(after.policy.reserved, 0);
});

test('mutations enforce loopback Host, same Origin, JSON, and private seller transport', async (t) => {
  const app = await useApp(t);
  assert.equal((await app.post('/api/revoke', {}, { origin: 'https://other.example' })).status, 403);
  assert.equal((await app.post('/api/revoke', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fetch(app.url + '/api/revoke', { method: 'POST' })).status, 403);
  assert.equal((await fetch(app.url + '/merchant/a')).status, 404);
  const rebinding = await new Promise((resolve, reject) => {
    const req = request(app.url + '/api/state', { headers: { host: 'other.example' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rebinding, 403);
});

test('multiple products share one merchant and payout wallet, with explicit payout registration', async (t) => {
  const app = await useApp(t);
  const demoPayout = Keypair.generate().publicKey.toBase58();
  const registered = await app.post('/api/register', {
    seller: 'Merchant A', name: 'First', price: 125_000, payoutAddress: demoPayout,
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.product.address, demoPayout);
  const additional = await Promise.all([
    app.post('/api/register', { seller: 'merchant a', name: 'Second', price: 150_000 }),
    app.post('/api/register', { seller: 'Merchant A', name: 'Third', price: 175_000 }),
  ]);
  const products = [registered, ...additional].map(({ body }) => body.product);
  assert.equal(new Set(products.map((product) => product.id)).size, 3);
  assert.equal(new Set(products.map((product) => product.sellerId)).size, 1);
  assert.ok(products.every((product) => product.address === demoPayout));
  assert.equal((await app.post('/api/register', {
    seller: 'Merchant B', name: 'Duplicate payout', price: 125_000, payoutAddress: demoPayout,
  })).status, 409);
  const seedAddress = (await app.state()).products[0].address;
  assert.equal((await app.post('/api/register', {
    seller: 'Merchant A', name: 'Reassign payout', price: 125_000, payoutAddress: seedAddress,
  })).status, 409);
  assert.equal((await app.post('/api/register', {
    seller: 'Invalid wallet', name: 'Invalid', price: 125_000, payoutAddress: 'invalid',
  })).status, 400);
  await approve(app, { products: products.map(({ id }) => id) });
  assert.equal((await buy(app, 'merchant-first', products[0].id)).body.balanceAfter, 125_000);
  assert.equal((await buy(app, 'merchant-second', products[1].id)).body.balanceAfter, 275_000);
  const state = await app.state();
  assert.ok(state.products.filter((p) => p.sellerId === products[0].sellerId).every((p) => p.balance === 275_000));
});

async function useMapSeller(t, { connect = true, ...options } = {}) {
  const port = reservePort().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const merchantPort = port.address().port;
  const merchantOrigin = 'http://127.0.0.1:' + merchantPort;
  let app;
  try {
    app = await useApp(t, { ...options, merchantOrigin });
  } finally {
    await new Promise(resolve => port.close(resolve));
  }
  const seller = spawn(process.execPath, [fileURLToPath(new URL('../packages/merchant/map-server.mjs', import.meta.url))], {
    env: { ...process.env, MERCHANT_PORT: String(merchantPort), VIBEPAY_CONSOLE_ORIGIN: app.url },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(seller, 'exit');
  t.after(async () => { seller.kill(); await exited; });
  await Promise.race([once(seller.stdout, 'data'), exited.then(() => { throw Error('Seller stopped during startup'); })]);
  if (!connect) return { app, merchantOrigin, receipts: () => fetch(merchantOrigin + '/receipts').then(r => r.json()) };
  const [one, another] = await Promise.all([app.post('/api/connect-merchant', {}), app.post('/api/connect-merchant', {})]);
  assert.equal(one.status, 200);
  const product = one.body.product;
  assert.equal(product.id, another.body.product.id);
  assert.equal(product.resourceUrl, merchantOrigin + '/maps/busan');
  assert.equal(product.address, (await fetch(merchantOrigin + '/catalog').then(r => r.json())).payoutAddress);
  return { app, product, receipts: () => fetch(merchantOrigin + '/receipts').then(r => r.json()) };
}

test('console buys a separate SDK merchant resource once and its receipt matches the seller deposit', { timeout: 25_000 }, async t => {
  const { app, product, receipts } = await useMapSeller(t);
  assert.equal((await fetch(product.resourceUrl)).status, 402);
  assert.deepEqual(await receipts(), []);
  assert.equal((await buy(app, 'no-budget', product.id)).status, 403);
  await approve(app, { total: 100_000, perCall: 100_000, products: [product.id] });
  const [one, duplicate] = await Promise.all([buy(app, 'first-map', product.id), buy(app, 'first-map', product.id)]);
  assert.equal(one.status, 200);
  assert.deepEqual(duplicate.body, one.body);
  assert.deepEqual(one.body.content, { city: '부산', coordinates: [35.18, 129.08] });
  assert.equal(one.body.challengeStatus, 402);
  assert.equal(one.body.balanceBefore, 0);
  assert.equal(one.body.balanceAfter, product.price);
  const records = await receipts();
  assert.equal(records.length, 1);
  assert.equal(records[0].seller, product.address);
  assert.equal(records[0].sellerTokenAccount, one.body.sellerTokenAccount);
  assert.equal(records[0].transaction, one.body.transaction);
  const sellerRecord = await fetch(one.body.sellerReceiptUrl);
  assert.equal(sellerRecord.status, 200);
  assert.deepEqual(await sellerRecord.json(), records[0]);
  assert.equal(records[0].balanceAfter - records[0].balanceBefore, product.price);
  assert.equal((await app.state()).policy.remaining, 0);
});

test('delayed external confirmation recovers automatically after revocation with the original signed transfer', { timeout: 25_000 }, async t => {
  let delayOnce = true;
  const { app, product, receipts } = await useMapSeller(t, { chainFactory: async () => {
    const chain = await openChain('local');
    return { ...chain, async settle(...args) {
      const receipt = await chain.settle(...args);
      if (delayOnce) {
        delayOnce = false;
        throw Object.assign(new Error('Deferred receipt'), { code: 'SETTLEMENT_PENDING', transaction: receipt.transaction });
      }
      return receipt;
    } };
  } });
  await approve(app, { products: [product.id] });
  const late = await buy(app, 'delayed-map', product.id);
  assert.equal(late.status, 202);
  assert.equal(Object.hasOwn(late.body, 'content'), false);
  await app.post('/api/revoke', {});
  let view;
  const deadline = Date.now() + 8_000;
  do {
    view = await app.state();
    if (view.orders[0].status !== 'pending') break;
    await wait(120);
  } while (Date.now() < deadline);
  const recovered = view.orders[0];
  assert.equal(recovered.status, 'paid');
  assert.equal(recovered.transaction, late.body.transaction);
  assert.deepEqual(recovered.content.coordinates, [35.18, 129.08]);
  assert.equal(view.policy.reserved, 0);
  assert.equal(view.policy.spent, product.price);
  assert.equal(view.products.find(p => p.id === product.id).balance, product.price);
  assert.equal((await buy(app, 'delayed-map', product.id)).body.transaction, recovered.transaction);
  assert.deepEqual((await receipts()).map(r => r.transaction), [recovered.transaction]);
});

test('lost merchant content never reverses a verified payout or charges it again', { timeout: 25_000 }, async t => {
  const { app, product, receipts } = await useMapSeller(t);
  const actualFetch = globalThis.fetch;
  let replies = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const result = await actualFetch(url, options);
    if (url !== product.resourceUrl || !options?.headers?.['payment-signature']) return result;
    // The first paid response is lost; the seller then reports its cached content expired.
    await result.body.cancel();
    return new Response(null, { status: ++replies === 1 ? 503 : 410 });
  });
  await approve(app, { products: [product.id] });
  assert.equal((await buy(app, 'lost-content', product.id)).status, 202);
  const { body } = await buy(app, 'lost-content', product.id);
  assert.equal(body.status, 'paid');
  assert.equal(Object.hasOwn(body, 'content'), false);
  assert.ok(body.deliveryError);
  assert.equal(body.balanceAfter - body.balanceBefore, product.price);
  assert.deepEqual((await receipts()).map(r => r.transaction), [body.transaction]);
  assert.equal((await app.state()).policy.spent, product.price);
});

test('store checkout needs only a quoted price and one confirmation; duplicate clicks settle once', async t => {
  const { app, receipts } = await useMapSeller(t, { connect: false });
  const home = await fetch(app.url).then(r => r.text());
  assert.match(home, /구매하기/);
  assert.doesNotMatch(home, /10분간 예산 승인/);
  assert.match(await fetch(app.url + '/console').then(r => r.text()), /판매자 정산 콘솔/);
  const catalog = await fetch(app.url + '/api/shop').then(r => r.json());
  assert.equal(catalog.product.priceKRW, 150);
  assert.equal(catalog.product.seller, '부산 지도 스튜디오');
  const request = { requestId: randomUUID(), productId: catalog.product.id, priceKRW: 150 };
  assert.equal((await app.post('/api/checkout/order', { ...request, priceKRW: 149 })).body.code, 'QUOTE_CHANGED');
  const ready = await app.post('/api/checkout/order', request);
  assert.equal(ready.body.paymentStatus, 'ready');
  assert.deepEqual((await app.post('/api/checkout/order', request)).body, ready.body);
  assert.deepEqual(await receipts(), []);
  const ref = { orderId: ready.body.orderId };
  assert.equal((await app.post('/api/buy', { id: ref.orderId, productId: catalog.product.id })).status, 400);
  const confirmations = await Promise.all([app.post('/api/checkout/confirm', ref), app.post('/api/checkout/confirm', ref)]);
  assert.ok(confirmations.some(r => r.body.paymentStatus === 'approved'));
  const result = (await app.post('/api/checkout/confirm', ref)).body;
  assert.equal(result.deliveryStatus, 'delivered');
  assert.deepEqual(result.content, { city: '부산', coordinates: [35.18, 129.08] });
  assert.deepEqual((await app.post('/api/checkout/cancel', ref)).body, result);
  const proof = await receipts();
  assert.equal(proof.length, 1);
  assert.equal(proof[0].balanceAfter - proof[0].balanceBefore, 100_000);
  const state = await app.state();
  assert.equal(state.policy, null);
  assert.equal(proof[0].transaction, state.orders[0].transaction);
  assert.equal(state.orders[0].instruction, 'TransferChecked');
  assert.ok(state.orders[0].programLogs.some(line => /^Program Token.+ success$/.test(line)));
  assert.equal((await fetch(app.url + '/api/shop').then(r => r.json())).availableKRW, catalog.availableKRW - 150);
});

test('canceled and expired checkout orders do not pay or displace a console allowance', async t => {
  let time = Date.now();
  const { app, receipts } = await useMapSeller(t, { connect: false, now: () => time });
  const { product } = await fetch(app.url + '/api/shop').then(r => r.json());
  const create = async () => (await app.post('/api/checkout/order', { requestId: randomUUID(), productId: product.id, priceKRW: product.priceKRW })).body;
  await approve(app);
  const policyBefore = (await app.state()).policy.id;
  const canceled = await create();
  assert.equal((await app.post('/api/checkout/cancel', { orderId: canceled.orderId })).body.paymentStatus, 'canceled');
  assert.equal((await app.post('/api/checkout/confirm', { orderId: canceled.orderId })).body.paymentStatus, 'canceled');
  const expired = await create();
  time += 601_000;
  assert.equal((await app.post('/api/checkout/confirm', { orderId: expired.orderId })).body.paymentStatus, 'declined');
  assert.deepEqual(await receipts(), []);
  const fresh = await create();
  assert.equal((await app.post('/api/checkout/confirm', { orderId: fresh.orderId })).body.paymentStatus, 'approved');
  const state = await app.state();
  assert.equal(state.policy.id, policyBefore);
  assert.equal(state.policy.spent, 0);
  assert.equal((await receipts()).length, 1);
});

test('a shopper refreshes a pending purchase without submitting another payment', { timeout: 20_000 }, async t => {
  let hold = true;
  const { app, receipts } = await useMapSeller(t, { connect: false, chainFactory: async () => {
    const runtime = await openChain();
    return { ...runtime, async settle(...args) {
      const receipt = await runtime.settle(...args);
      if (hold) throw Object.assign(new Error('Delayed confirmation'), { code: 'SETTLEMENT_PENDING', transaction: receipt.transaction });
      return receipt;
    } };
  } });
  const { product } = await fetch(app.url + '/api/shop').then(r => r.json());
  const request = { requestId: randomUUID(), productId: product.id, priceKRW: product.priceKRW };
  const { orderId } = (await app.post('/api/checkout/order', request)).body;
  const result = await app.post('/api/checkout/confirm', { orderId });
  assert.equal(result.status, 202);
  assert.equal(result.body.paymentStatus, 'confirming');
  assert.equal(result.body.content, undefined);
  assert.equal((await app.post('/api/checkout/cancel', { orderId })).body.paymentStatus, 'confirming');
  const original = (await app.state()).orders[0].transaction;
  hold = false;
  let status;
  const deadline = Date.now() + 9_000;
  do {
    status = await fetch(app.url + '/api/checkout/status?id=' + orderId).then(r => r.json());
    if (status.paymentStatus === 'approved') break;
    await wait(150);
  } while (Date.now() < deadline);
  assert.equal(status.deliveryStatus, 'delivered');
  assert.deepEqual(status.content.coordinates, [35.18, 129.08]);
  assert.deepEqual((await receipts()).map(r => r.transaction), [original]);
});

test('insufficient shopper balance declines before the seller is paid', async t => {
  const { app, receipts } = await useMapSeller(t, { connect: false, chainFactory: async () => {
    const runtime = await openChain();
    return { ...runtime, balance: owner => owner === runtime.info.buyer ? Promise.resolve(0) : runtime.balance(owner) };
  } });
  const { availableKRW, product } = await fetch(app.url + '/api/shop').then(r => r.json());
  assert.equal(availableKRW, 0);
  const order = await app.post('/api/checkout/order', { requestId: randomUUID(), productId: product.id, priceKRW: product.priceKRW });
  const result = await app.post('/api/checkout/confirm', { orderId: order.body.orderId });
  assert.equal(result.body.paymentStatus, 'declined');
  assert.deepEqual(await receipts(), []);
});
