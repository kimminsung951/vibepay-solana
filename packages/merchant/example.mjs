// Run from a repository checkout: node packages/merchant/example.mjs
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader,
} from '@x402/core/http';
import { openChain } from '../../chain/index.mjs';
import { paidRoute } from '@vibepay/merchant';

const payments = await openChain('local');
const seller = await payments.createSeller('map-studio');
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');

try {
  const url = `http://127.0.0.1:${server.address().port}/map/one`;
  const getMap = paidRoute({
    payments, url, seller: seller.address,
    amount: 100_000, // 0.10 demoUSD at six decimals
    read: () => ({ title: 'Busan', coordinates: [35.18, 129.08] }),
  });
  server.on('request', async (req, res) => {
    try {
      const request = new Request(new URL(req.url, url), { method: req.method, headers: req.headers });
      const response = await getMap(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch {
      res.writeHead(500).end();
    }
  });

  const first = await fetch(url);
  if (first.status !== 402) throw Error('Expected an x402 challenge');
  const [terms] = decodePaymentRequiredHeader(first.headers.get('payment-required')).accepts;
  if (terms.amount !== '100000' || terms.payTo !== seller.address ||
      terms.asset !== payments.info.mint || terms.network !== payments.info.network) throw Error('Unexpected quote');
  const signature = encodePaymentSignatureHeader(await payments.sign(terms));
  const paid = await fetch(url, { headers: { 'payment-signature': signature } });
  if (!paid.ok) throw Error(`Payment request failed: ${paid.status}`);
  console.log(JSON.stringify({
    runtime: payments.info.finality,
    resource: await paid.json(),
    receipt: decodePaymentResponseHeader(paid.headers.get('payment-response')),
    sellerBalanceAtoms: await payments.balance(seller.address),
  }, null, 2));
} finally {
  server.close();
}
