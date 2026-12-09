import { getBase58Decoder, getTransactionDecoder } from '@solana/kit';
import { Connection } from '@solana/web3.js';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';

export const LOCAL_NETWORK = 'solana:local-litesvm';
export const DEVNET_NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const DEVNET_RPC = 'https://api.devnet.solana.com';

export function transactionSignature(transaction) {
  return getBase58Decoder().decode(transaction.signatures[0]);
}

export class SettlementPendingError extends Error {
  constructor(transaction, cause) {
    super('Settlement could not yet be verified. Retry the same payment payload.', { cause });
    this.code = 'SETTLEMENT_PENDING';
    this.transaction = transaction;
  }
}

export async function openRuntime(mode, sponsor, options) {
  if (mode === 'local') {
    const svm = new LiteSVM().withSigverify(true).withBlockhashCheck(true);
    const deposit = svm.airdrop(sponsor.toBase58(), 1_000_000_000n);
    if (deposit instanceof FailedTransactionMetadata) throw new Error('Local airdrop failed');
    return {
      network: LOCAL_NETWORK,
      finality: 'local-committed',
      getBlockhash: () => svm.latestBlockhash(),
      rentExempt: (size) => Number(svm.minimumBalanceForRentExemption(BigInt(size))),
      async readTokenAccount(address) {
        const account = svm.getAccount(address.toBase58());
        return account.exists && { data: Buffer.from(account.data), owner: account.programAddress };
      },
      async execute(transaction) {
        const signature = transactionSignature(transaction);
        const result = svm.sendTransaction(getTransactionDecoder().decode(transaction.serialize()));
        if (result instanceof FailedTransactionMetadata) {
          throw new Error('LiteSVM rejected the transaction: ' + result.meta().logs().join(' | '));
        }
        if (!svm.getTransaction(signature)) throw new Error('LiteSVM did not retain the transaction');
        return { signature, logs: result.logs() };
      },
    };
  }
  if (mode !== 'devnet') throw new Error('Chain mode must be local or devnet');
  const connection = new Connection(DEVNET_RPC, { commitment: 'finalized', disableRetryOnRateLimit: true });
  if (await connection.getGenesisHash() !== DEVNET_GENESIS) {
    throw new Error('RPC identity does not match Solana Devnet');
  }
  const runtime = {
    network: DEVNET_NETWORK,
    finality: 'finalized',
    getBlockhash: async () => (await connection.getLatestBlockhash('confirmed')).blockhash,
    rentExempt: (size) => connection.getMinimumBalanceForRentExemption(size, 'finalized'),
    async readTokenAccount(address) {
      const account = await connection.getAccountInfo(address, { commitment: 'finalized' });
      return account && { data: account.data, owner: account.owner.toBase58() };
    },
    async execute(transaction, { resend = false } = {}) {
      const signature = transactionSignature(transaction);
      let submitError;
      if (!resend) {
        try {
          await connection.sendRawTransaction(transaction.serialize(), { preflightCommitment: 'confirmed' });
        } catch (error) {
          submitError = error;
        }
      }
      try {
        const statuses = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
        const status = statuses.value[0];
        if (status?.err) throw new Error('Devnet transaction failed: ' + JSON.stringify(status.err));
        if (!status && !await connection.isBlockhashValid(transaction.message.recentBlockhash, { commitment: 'finalized' }).then(({ value }) => value)) {
          // A confirmed blockhash can be ahead of the finalized tip. Check it at confirmed too.
          const { value } = await connection.isBlockhashValid(transaction.message.recentBlockhash, { commitment: 'confirmed' });
          if (!value) throw new Error('Devnet blockhash expired before settlement');
        }
        if (!status || status.confirmationStatus !== 'finalized') {
          if (resend && !status) {
            await connection.sendRawTransaction(transaction.serialize(), { preflightCommitment: 'confirmed' }).catch(() => {});
          }
          throw new SettlementPendingError(signature, submitError);
        }
        const proof = await connection.getTransaction(signature, {
          commitment: 'finalized',
          maxSupportedTransactionVersion: 0,
        });
        if (!proof?.meta) throw new SettlementPendingError(signature);
        return { signature, logs: proof.meta.logMessages ?? [], proof };
      } catch (error) {
        if (error instanceof SettlementPendingError || /^(Devnet transaction failed|Devnet blockhash expired)/.test(error.message)) throw error;
        throw new SettlementPendingError(signature, error);
      }
    },
  };

  if (options.fundDevnet) {
    await options.fundDevnet(sponsor.toBase58());
  } else {
    const response = await fetch('https://solana.com/api/devnet-airdrop', {
      method: 'POST',
      body: new URLSearchParams({ address: sponsor.toBase58() }),
      signal: AbortSignal.timeout(20_000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.signature) {
      throw new Error(`Solana Devnet faucet failed (HTTP ${response.status}): ${result.error ?? 'no signature'}`);
    }
    await connection.confirmTransaction(result.signature, 'finalized');
  }
  if (await connection.getBalance(sponsor, 'finalized') < 10_000_000) {
    throw new Error('The disposable Devnet fee payer needs at least 0.01 finalized test SOL');
  }
  return runtime;
}
