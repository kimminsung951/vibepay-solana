# Solana test settlement

From the project root:

```sh
npm ci
npm run test:chain
node chain/demo.mjs local
```

The local run generates disposable in-memory keys, mints 100 demoUSD, executes SPL Token TransferChecked in LiteSVM, and reads each seller's associated token account. Each demoUSD has six decimals. The mint is created for this demo. The receipt's local signature is a transaction ID for that in-memory execution. The local runtime uses `solana:local-litesvm` and reports `committed: true`, `finalized: false`, and `finality: local-committed`. [x402 SVM exact specification](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md)

```sh
node chain/demo.mjs devnet
```

Devnet verifies the RPC genesis identity, creates a new fee payer and buyer, and requests test SOL from the documented Solana Devnet faucet. It requires at least 0.01 finalized test SOL in the fee-payer account. The Devnet branch uses the official x402 SVM signer, a demoUSD mint, finalized transaction metadata, and the seller account's exact pre/post token balance. [Solana Devnet funding quickstart](https://solana.com/developers/docs/quickstart/check-balance)

If the faucet declines, a test harness can call `openChain('devnet', { fundDevnet })`. The async callback receives the newly generated fee payer's public address, funds that address with test SOL, and resolves once the funding transaction is finalized. Solana Foundation documents the Devnet proof-of-work faucet as a programmatic funding route. The receipt verifier queries finalized Devnet metadata before returning success. An exception with code `SETTLEMENT_PENDING` carries the transaction signature. Retry with the original payload and requirement while the same process is running. [Solana Devnet faucet](https://faucet.solana.com/)

Devnet verification in this run reached its public faucet. The RPC faucet returned HTTP 410 and the quickstart faucet returned HTTP 429 with no signature. `local-evidence.json` records a local execution and contains test public addresses, signatures, and balances only.
