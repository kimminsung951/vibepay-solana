import { createServer } from 'node:http';
import { once } from 'node:events';
import { Keypair } from '@solana/web3.js';
import { paidRoute } from '@vibepay/merchant';
import { loopbackOrigin } from '../../sdk/local-merchant.mjs';

// Only the seller owns this key. Its public address is advertised in the catalog.
const wallet = Keypair.generate();
const payoutAddress = wallet.publicKey.toBase58();
const consoleOrigin = loopbackOrigin(process.env.VIBEPAY_CONSOLE_ORIGIN ?? 'http://127.0.0.1:4371');
const product = {
  displayName: '부산 위치 데이터', description: '부산의 위도와 경도를 확인하고 지도에서 열어 볼 수 있습니다.',
  seller: '부산 지도 스튜디오', name: '부산 지도 좌표 조회', path: '/maps/busan', receiptsPath: '/receipts', price: 100_000, payoutAddress,
};
const receipts = new Map();
async function facilitator(operation, body) {
  const response = await fetch(consoleOrigin + '/local-facilitator/' + operation, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Local facilitator returned ' + response.status);
  return response.json();
}
const server = createServer();
server.listen(Number(process.env.MERCHANT_PORT ?? 4380), '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const handler = paidRoute({
  url: origin + product.path, seller: payoutAddress, amount: product.price,
  payments: {
    challenge: terms => facilitator('quote', terms),
    async settle(payload) {
      const receipt = await facilitator('settle', { payload });
      receipts.set(receipt.transaction, {
        transaction: receipt.transaction, seller: receipt.seller, sellerTokenAccount: receipt.sellerTokenAccount,
        amount: receipt.amount, balanceBefore: receipt.balanceBefore, balanceAfter: receipt.balanceAfter,
      });
      return receipt;
    },
  },
  read: () => ({ city: '부산', coordinates: [35.18, 129.08] }),
});

server.on('request', async (req, res) => {
  try {
    if (req.headers.host !== new URL(origin).host) { res.writeHead(403).end(); return; }
    if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return; }
    const url = new URL(req.url, origin);
    if (url.pathname === '/receipts' && url.searchParams.has('transaction')) {
      const record = receipts.get(url.searchParams.get('transaction'));
      res.writeHead(record ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(record ?? { error: 'Receipt not found' }));
      return;
    }
    if (req.url === '/catalog' || req.url === '/receipts') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(req.url === '/catalog' ? product : [...receipts.values()]));
      return;
    }
    if (req.url !== product.path) { res.writeHead(404).end(); return; }
    const response = await handler(new Request(origin + product.path, { headers: req.headers }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  } catch {
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Local settlement service unavailable' }));
  }
});
console.log('독립 판매자 API ' + origin);
