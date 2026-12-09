# @vibepay/merchant

Charge for a read-only JSON endpoint on Solana. Each route has its own price and seller payout address. The buyer signs off-server. A valid payment unlocks the JSON response and carries an x402 settlement receipt.

## Run a purchase locally

From the VibePay repository root, with Node 22 or later:

```sh
npm ci
node packages/merchant/example.mjs
node --test packages/merchant/test/*.mjs
```

The example starts an HTTP server on loopback, requests a paid map, signs the 402 challenge, and requests the map again. LiteSVM executes the SPL transfer. The output includes the JSON resource, a transaction signature, and the seller's balance of 100,000 base units (0.10 demoUSD).

## Add a paid route to your app

Install the versioned GitHub release in your Node application:

```sh
npm install https://github.com/kimminsung951/vibepay-solana/releases/download/merchant-v0.1.0/vibepay-merchant-0.1.0.tgz
```

To build the same package from a checkout, run `npm pack ./packages/merchant` in the repository and install the resulting `.tgz` in your application. The archive contains the Node ES module and TypeScript declarations. It requires no registry publication.

```js
import { devnetPayments, paidRoute } from '@vibepay/merchant';

const payments = await devnetPayments({ mint: process.env.DEVNET_TOKEN_MINT });

export const GET = paidRoute({
  payments,
  url: 'https://api.example.org/maps/busan',
  seller: process.env.MAP_STUDIO_WALLET,
  amount: 100_000,
  read: () => ({ city: 'Busan', coordinates: [35.18, 129.08] }),
});
```

Mount `GET(request)` at the exact URL in the configuration. It accepts a standard Fetch `Request` and returns a `Response`. Use the public origin behind a reverse proxy. The example covers one fixed-price GET resource; query strings are part of the URL. Mount the handler once at startup so it retains issued challenges. For a second seller, register another route with that seller's owner address. Prices use integer SPL base units; check the configured mint's decimals before choosing a price.

`devnetPayments` discovers a Solana Devnet `exact` facilitator at startup. Use a facilitator-supported test mint, a funded buyer, and a seller with a receiving token account. Pass an x402 `FacilitatorClient` in the optional `facilitator` field to use your own endpoint. The local example mints its own test token and works offline. Public Devnet settlement with a funded buyer remains to be verified.

## Payment lifecycle

| Response | Client action |
| --- | --- |
| 402 + PAYMENT-REQUIRED | Verify the resource URL, mint, amount and payout address before signing. |
| 200 + PAYMENT-RESPONSE | Read the JSON result. Keep the transaction signature with the order. |
| 422 | Stop. The payment failed verification or changed the quoted terms. |
| 503 after submitting a payment | Retry the identical signed request. Do not start a new purchase while settlement is uncertain. |
| 409 or 410 | Check the existing payment before obtaining another quote. |

The handler keeps challenges and completed responses in the current process. A signed request is a bearer proof: keep it private and use HTTPS. Repeat requests with the same proof reuse the saved response for up to ten minutes from the first submission. If a JSON handler fails after settlement, it can run again without settling again. Keep `read` free of side effects. A restart or switching between replicas loses this process's receipts. Deployments that require recovery across restarts need a durable shared order store and transaction reconciliation.

For the budgeted buyer, see the repository's demo. The merchant handler checks the seller's price, recipient and settlement; the buyer's signer enforces its own spending policy.
