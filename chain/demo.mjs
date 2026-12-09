import { openChain } from './index.mjs';

const chain = await openChain(process.argv[2] ?? 'local');
const receipts = [];
const buyerBalanceBefore = await chain.balance(chain.info.buyer);
for (const [sellerId, amount] of [['text-demo', 250_000], ['audio-demo', 600_000], ['data-demo', 125_000]]) {
  const seller = await chain.createSeller(sellerId);
  const required = chain.challenge({ seller: seller.address, amount, resource: `https://vibepay.example/${sellerId}` });
  const [requirement] = required.accepts;
  const payment = await chain.sign(requirement);
  const deadline = Date.now() + 90_000;
  while (true) {
    try {
      const receipt = await chain.settle(payment, requirement);
      receipts.push({ sellerId, ...receipt });
      break;
    } catch (error) {
      if (error.code !== 'SETTLEMENT_PENDING' || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }
}
console.log(JSON.stringify({
  runtime: chain.info,
  token: 'demoUSD',
  buyerBalanceBefore,
  buyerBalanceAfter: await chain.balance(chain.info.buyer),
  receipts,
}, null, 2));
