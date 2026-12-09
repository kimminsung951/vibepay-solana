import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { openChain } from './chain/index.mjs';
import { openLedger } from './sdk/ledger.mjs';
import { createPaymentFlow } from './sdk/payment.mjs';

const MAX_BODY_BYTES = 16_384;
const LOOPBACK = '127.0.0.1';
const ROUTES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const SEED = [
  { id: 'a', name: '네이버웹툰 미리보기 1회', seller: '테스트 판매자 A', kind: '회차 미리보기', price: 100_000 },
  { id: 'b', name: '카카오페이지 웹소설 1화 대여', seller: '테스트 판매자 B', kind: '회차 대여', price: 150_000 },
  { id: 'c', name: '포스타입 유료 포스트 1편', seller: '테스트 판매자 C', kind: '포스트 구매', price: 200_000 },
];

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

function validate(condition, message) {
  if (!condition) throw new RequestError(400, message);
}

async function jsonBody(request) {
  const buffers = [];
  let size = 0;
  // Read the bounded body without an encoding transform.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new RequestError(413, '요청이 너무 큽니다.');
    }
    buffers.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
  } catch {
    throw new RequestError(400, '올바른 JSON을 입력해 주세요.');
  }
  validate(body && typeof body === 'object' && !Array.isArray(body), 'JSON 객체가 필요합니다.');
  return body;
}

function integer(n, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

async function staticFile(response, pathname) {
  const [filename, contentType] = ROUTES.get(pathname);
  try {
    const content = await readFile(new URL(`./web/${filename}`, import.meta.url));
    response.writeHead(200, { 'content-type': contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    response.end(content);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    send(response, 404, { error: '화면 파일을 찾을 수 없습니다.' });
  }
}

export async function startServer({
  port = 4371, mode = 'local', now = Date.now, chainOptions = {}, chainFactory = openChain,
} = {}) {
  const chain = await chainFactory(mode, chainOptions);
  const merchantsByName = new Map();
  const payoutOwners = new Map();

  async function registerMerchant(seller, payoutAddress) {
    const key = seller.normalize('NFC').toLowerCase();
    let registration = merchantsByName.get(key);
    if (!registration) {
      const sellerId = randomUUID();
      if (payoutAddress && payoutOwners.has(payoutAddress)) {
        throw new RequestError(409, '이 지갑은 다른 판매자에게 등록되어 있습니다.');
      }
      if (payoutAddress) payoutOwners.set(payoutAddress, sellerId);
      registration = (async () => {
        const wallet = await chain.createSeller(sellerId, payoutAddress);
        payoutOwners.set(wallet.address, sellerId);
        return { sellerId, seller, address: wallet.address };
      })();
      merchantsByName.set(key, registration);
      try {
        await registration;
      } catch (error) {
        merchantsByName.delete(key);
        if (payoutAddress) payoutOwners.delete(payoutAddress);
        throw error;
      }
    }
    const merchant = await registration;
    if (payoutAddress && payoutAddress !== merchant.address) {
      throw new RequestError(409, '이 판매자에게 이미 다른 수취 지갑이 등록되어 있습니다.');
    }
    return merchant;
  }

  async function createProduct({ id, name, seller, price, payoutAddress, kind = '개별 상품 구매' }) {
    const merchant = await registerMerchant(seller, payoutAddress);
    return { id, name, kind, price, ...merchant };
  }
  const initialProducts = await Promise.all(SEED.map(createProduct));
  const ledger = openLedger(initialProducts, now);
  let localOrigin;
  let validHosts;
  const payment = createPaymentFlow({
    chain, ledger, now, origin: () => localOrigin, internalToken: randomBytes(32).toString('hex'),
  });

  async function route(request, response) {
    const host = request.headers.host;
    if (!validHosts.has(host) || request.socket.remoteAddress !== LOOPBACK) {
      request.resume();
      return send(response, 403, { error: '로컬 주소로만 접속할 수 있습니다.' });
    }
    validate(request.url?.startsWith('/') && !request.url.startsWith('//'), '잘못된 요청 경로입니다.');
    const { pathname } = new URL(request.url, localOrigin);
    if (pathname.startsWith('/merchant/')) return payment.merchant(request, response, pathname.slice('/merchant/'.length));

    if (request.method === 'GET' && ROUTES.has(pathname)) return staticFile(response, pathname);
    if (request.method === 'GET' && pathname === '/api/state') {
      const view = ledger.view();
      const products = await Promise.all(view.products.map(async (product) => ({
        ...product, balance: await chain.balance(product.address),
      })));
      return send(response, 200, {
        mode: chain.info.mode, network: chain.info.network, asset: chain.info.asset,
        finality: chain.info.finality, buyer: chain.info.buyer, token: 'demoUSD',
        decimals: chain.info.decimals, policy: view.policy, products, orders: view.orders,
      });
    }

    if (request.method !== 'POST' || !['/api/approve', '/api/revoke', '/api/buy', '/api/register'].includes(pathname)) {
      request.resume();
      return send(response, 404, { error: '요청 경로를 찾을 수 없습니다.' });
    }
    if (request.headers.origin !== `http://${host}`) {
      request.resume();
      return send(response, 403, { error: 'VibePay 화면과 같은 출처에서 요청해 주세요.' });
    }
    if (!/^application\/json(?:\s*;[^\r\n]*)?$/i.test(request.headers['content-type'] ?? '')) {
      request.resume();
      return send(response, 415, { error: 'Content-Type에 application/json이 필요합니다.' });
    }
    const body = await jsonBody(request);

    if (pathname === '/api/approve') {
      const { total, perCall, products, ttl } = body;
      validate(integer(total, 1) && integer(perCall, 1, total), '건당 한도와 총 예산을 확인해 주세요.');
      validate(integer(ttl, 1, 86_400), '유효 시간은 1초부터 24시간까지 설정할 수 있습니다.');
      const known = new Set(ledger.view().products.map(({ id }) => id));
      validate(Array.isArray(products) && products.length > 0 && products.every((id) => known.has(id)), '등록된 상품을 선택해 주세요.');
      return send(response, 200, { policy: ledger.approve({ total, perCall, products: [...new Set(products)], ttl }) });
    }
    if (pathname === '/api/revoke') return send(response, 200, { policy: ledger.revoke() });

    if (pathname === '/api/register') {
      const seller = typeof body.seller === 'string' ? body.seller.trim() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      validate(seller.length > 0 && seller.length <= 80 && name.length > 0 && name.length <= 80,
        '판매자와 상품 이름을 1~80자로 입력해 주세요.');
      validate(integer(body.price, 1), '상품 가격을 양의 정수로 입력해 주세요.');
      let payoutAddress;
      if (body.payoutAddress !== undefined) {
        try {
          validate(typeof body.payoutAddress === 'string', '올바른 Solana 수취 주소를 입력해 주세요.');
          const address = new PublicKey(body.payoutAddress);
          validate(PublicKey.isOnCurve(address.toBytes()), '올바른 Solana 수취 주소를 입력해 주세요.');
          payoutAddress = address.toBase58();
        } catch {
          throw new RequestError(400, '올바른 Solana 수취 주소를 입력해 주세요.');
        }
        validate(payoutAddress !== chain.info.buyer && payoutAddress !== chain.info.feePayer,
          '구매자 또는 수수료 지갑은 판매자 수취 주소로 사용할 수 없습니다.');
      }
      const product = await createProduct({ id: randomUUID(), seller, name, price: body.price, payoutAddress });
      ledger.addProduct(product);
      return send(response, 201, { product: { ...product, balance: await chain.balance(product.address) } });
    }

    const { id, productId } = body;
    validate(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id), '요청 ID를 확인해 주세요.');
    validate(typeof productId === 'string', '상품 ID를 확인해 주세요.');
    const product = ledger.view().products.find((entry) => entry.id === productId);
    if (!product) return send(response, 404, { error: '등록된 상품을 찾을 수 없습니다.' });
    let order = ledger.getOrder(id);
    if (order && order.productId !== productId) {
      return send(response, 409, { error: '같은 요청 ID가 다른 상품에 사용됐습니다.' });
    }
    if (!order) order = ledger.reserve(id, product);
    if (order.status === 'pending') order = await payment.run(id);
    const status = { paid: 200, denied: 403, pending: 202 }[order.status];
    return send(response, status, order);
  }

  const server = createServer((request, response) => {
    route(request, response).catch((error) => {
      if (response.headersSent) return response.end();
      if (error instanceof RequestError) return send(response, error.status, { error: error.message });
      console.error('Request failed', error.code ?? error.name);
      return send(response, 500, { error: '요청을 처리하지 못했습니다.' });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, resolve);
  });
  const boundPort = server.address().port;
  localOrigin = `http://${LOOPBACK}:${boundPort}`;
  validHosts = new Set([`${LOOPBACK}:${boundPort}`, `localhost:${boundPort}`]);
  if (boundPort === 80) {
    validHosts.add(LOOPBACK);
    validHosts.add('localhost');
  }
  const reconcile = setInterval(payment.reconcile, 1_500);
  reconcile.unref();
  server.on('close', () => clearInterval(reconcile));
  return {
    url: localOrigin,
    server,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = process.env.PORT ? Number(process.env.PORT) : 4371;
    const mode = process.env.CHAIN_MODE ?? 'local';
    const app = await startServer({ port, mode });
    console.log(`VibePay listening on ${app.url} (${mode})`);
  } catch (error) {
    console.error(`Could not start VibePay: ${error.message}`);
    process.exitCode = 1;
  }
}
