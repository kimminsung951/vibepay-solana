import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { createKeyPairSignerFromBytes } from '@solana/kit';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import {
  ComputeBudgetInstruction, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import {
  AccountLayout, MINT_SIZE, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction, createMintToCheckedInstruction,
  createTransferCheckedInstruction, decodeTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { DEVNET_NETWORK, openRuntime, SettlementPendingError } from './runtime.mjs';

const DECIMALS = 6;
const TIMEOUT_SECONDS = 90;
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const ATA = (mint, owner) => getAssociatedTokenAddressSync(mint, owner);

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

export async function openChain(mode = 'local', options = {}) {
  const sponsor = Keypair.generate();
  const buyer = Keypair.generate();
  const mintKey = Keypair.generate();
  const mint = mintKey.publicKey;
  const runtime = await openRuntime(mode, sponsor.publicKey, options);
  const network = runtime.network;
  const feePayer = sponsor.publicKey.toBase58();
  const asset = mint.toBase58();
  const buyerAddress = buyer.publicKey.toBase58();
  const buyerAta = ATA(mint, buyer.publicKey);
  const sellers = new Map();
  const registeredPayouts = new Set();
  const issued = new Map();
  const officialClient = network === DEVNET_NETWORK
    ? new ExactSvmScheme(await createKeyPairSignerFromBytes(buyer.secretKey))
    : undefined;
  let tail = Promise.resolve();

  const info = Object.freeze({
    mode, network, asset, mint: asset, buyer: buyerAddress, feePayer,
    decimals: DECIMALS, finality: runtime.finality, testOnly: true,
  });

  function makeTransaction(instructions, blockhash) {
    return new VersionedTransaction(new TransactionMessage({
      payerKey: sponsor.publicKey,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message());
  }

  async function initialize(instructions, extraSigners = []) {
    const tx = makeTransaction(instructions, await runtime.getBlockhash());
    tx.sign([sponsor, ...extraSigners]);
    const deadline = Date.now() + 90_000;
    let resend = false;
    while (true) {
      try {
        return await runtime.execute(tx, { resend });
      } catch (error) {
        if (!(error instanceof SettlementPendingError) || Date.now() >= deadline) throw error;
        resend = true;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    }
  }

  await initialize([
    SystemProgram.createAccount({
      fromPubkey: sponsor.publicKey, newAccountPubkey: mint,
      space: MINT_SIZE, lamports: await runtime.rentExempt(MINT_SIZE), programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(mint, DECIMALS, sponsor.publicKey, null),
    createAssociatedTokenAccountIdempotentInstruction(sponsor.publicKey, buyerAta, buyer.publicKey, mint),
    createMintToCheckedInstruction(mint, buyerAta, sponsor.publicKey, 100_000_000n, DECIMALS),
  ], [mintKey]);

  async function createSeller(id, payoutAddress) {
    requireValid(typeof id === 'string' && id.length > 0, 'Seller ID is required');
    const existing = sellers.get(id);
    if (existing) {
      const seller = await existing;
      requireValid(!payoutAddress || seller.address === payoutAddress, 'Seller ID already has a different payout wallet');
      return seller;
    }

    const registration = (async () => {
      const owner = payoutAddress ? new PublicKey(payoutAddress) : Keypair.generate().publicKey;
      const address = owner.toBase58();
      requireValid(address !== feePayer && address !== buyerAddress, 'Seller wallet must be independent');
      const ata = ATA(mint, owner);
      if (!await runtime.readTokenAccount(ata)) {
        await initialize([createAssociatedTokenAccountIdempotentInstruction(sponsor.publicKey, ata, owner, mint)]);
      }
      registeredPayouts.add(address);
      return Object.freeze({ id, address, tokenAccount: ata.toBase58() });
    })();
    sellers.set(id, registration);
    try {
      return await registration;
    } catch (error) {
      sellers.delete(id);
      throw error;
    }
  }

  async function balance(address) {
    const owner = new PublicKey(address);
    const ata = ATA(mint, owner);
    const account = await runtime.readTokenAccount(ata);
    if (!account) return 0;
    requireValid(account.owner === TOKEN_PROGRAM_ID.toBase58(), 'Unexpected token account program');
    const token = AccountLayout.decode(account.data);
    requireValid(token.owner.equals(owner) && token.mint.equals(mint), 'Unexpected token account owner or mint');
    return Number(token.amount);
  }

  function challenge({ seller, amount, resource, description = 'VibePay paid resource' }) {
    requireValid(Number.isSafeInteger(amount) && amount > 0, 'Amount must be a positive integer in token atoms');
    const payTo = new PublicKey(seller).toBase58();
    requireValid(registeredPayouts.has(payTo), 'Seller payout wallet is not registered');
    const target = Object.freeze(typeof resource === 'object' ? { ...resource } : { url: resource, description });
    requireValid(typeof target.url === 'string' && target.url.length > 0, 'Resource URL is required');
    const memo = randomUUID();
    const requirement = Object.freeze({
      scheme: 'exact', network, amount: String(amount), asset, payTo,
      maxTimeoutSeconds: TIMEOUT_SECONDS, extra: Object.freeze({ feePayer, memo, transactionVersions: Object.freeze([0]) }),
    });
    issued.set(memo, { requirement, target, deadline: Date.now() + TIMEOUT_SECONDS * 1000 });
    return { x402Version: 2, resource: target, accepts: [requirement] };
  }

  function matchingRequirement(first, second) {
    if (!first || !second) return false;
    return ['scheme', 'network', 'amount', 'asset', 'payTo', 'maxTimeoutSeconds']
      .every((key) => first[key] === second[key])
      && first.extra?.feePayer === second.extra?.feePayer
      && first.extra?.memo === second.extra?.memo;
  }

  function requireIssued(requirement) {
    const record = issued.get(requirement?.extra?.memo);
    requireValid(record && matchingRequirement(record.requirement, requirement), 'Payment requirement was not issued by this chain');
    return record;
  }

  async function sign(requirement) {
    const record = requireIssued(requirement);
    requireValid(Date.now() <= record.deadline, 'Payment challenge expired');
    const envelope = { x402Version: 2, resource: record.target, accepted: record.requirement };
    if (officialClient) {
      return { ...envelope, ...await officialClient.createPaymentPayload(2, record.requirement) };
    }
    const transaction = makeTransaction([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 40_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
      createTransferCheckedInstruction(
        buyerAta, mint, ATA(mint, new PublicKey(requirement.payTo)), buyer.publicKey,
        BigInt(requirement.amount), DECIMALS,
      ),
      new TransactionInstruction({
        programId: MEMO, keys: [], data: Buffer.from(requirement.extra.memo, 'utf8'),
      }),
    ], await runtime.getBlockhash());
    transaction.sign([buyer]);
    return { ...envelope, payload: { transaction: Buffer.from(transaction.serialize()).toString('base64') } };
  }

  function validatedTransaction(payload, requirement) {
    const encoded = payload.payload?.transaction;
    requireValid(typeof encoded === 'string' && encoded.length <= 1644, 'Invalid serialized payment size');
    const wire = Buffer.from(encoded, 'base64');
    requireValid(wire.toString('base64') === encoded && wire.length <= 1232, 'Invalid payment encoding');
    const tx = VersionedTransaction.deserialize(wire);
    requireValid(Buffer.from(tx.serialize()).equals(wire), 'Unexpected transaction wire data');
    const { message } = tx;
    requireValid(message.version === 0 && message.addressTableLookups.length === 0, 'Unsupported transaction shape');
    const { payerKey, instructions } = TransactionMessage.decompile(message);
    requireValid(payerKey.equals(sponsor.publicKey) && tx.signatures.length === 2
      && message.staticAccountKeys[1].equals(buyer.publicKey)
      && !tx.signatures[0].some(Boolean), 'Unexpected payment signers');
    requireValid(instructions.length === 4 && instructions.every((ix) => ix.keys.every((key) => !key.pubkey.equals(sponsor.publicKey))), 'Unexpected payment instructions');
    const [limit, price, transfer, memo] = instructions;
    requireValid(limit.keys.length === 0 && price.keys.length === 0
      && ComputeBudgetInstruction.decodeSetComputeUnitLimit(limit).units <= 100_000
      && ComputeBudgetInstruction.decodeSetComputeUnitPrice(price).microLamports <= 100_000n,
    'Unexpected SOL fee budget');
    const payment = decodeTransferCheckedInstruction(transfer);
    requireValid(transfer.keys.length === 4 && payment.keys.source.pubkey.equals(buyerAta)
      && payment.keys.mint.pubkey.equals(mint)
      && payment.keys.destination.pubkey.equals(ATA(mint, new PublicKey(requirement.payTo)))
      && payment.keys.owner.pubkey.equals(buyer.publicKey)
      && payment.data.decimals === DECIMALS && payment.data.amount === BigInt(requirement.amount),
    'Transfer does not match exact amount, mint, or seller');
    requireValid(memo.programId.equals(MEMO) && memo.keys.length === 0
      && memo.data.equals(Buffer.from(requirement.extra.memo, 'utf8')), 'Payment memo does not match challenge');
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI_ED25519, buyer.publicKey.toBuffer()]), type: 'spki', format: 'der' });
    requireValid(verify(null, message.serialize(), publicKey, tx.signatures[1]), 'Invalid buyer signature');
    return tx;
  }

  async function settlePayment(payload, requirement) {
    const record = requireIssued(requirement);
    requireValid(payload?.x402Version === 2 && matchingRequirement(payload.accepted, requirement), 'Payment payload does not match the challenge');
    requireValid(payload.resource?.url === record.target.url, 'Payment resource does not match challenge');
    const encoded = payload.payload?.transaction;
    if (record.receipt) {
      requireValid(record.encoded === encoded, 'Challenge already settled');
      return record.receipt;
    }
    requireValid(record.encoded ? record.encoded === encoded : Date.now() <= record.deadline,
      'Payment challenge expired or has a settlement in progress');
    const tx = validatedTransaction(payload, record.requirement);
    tx.sign([sponsor]);
    const resend = Boolean(record.encoded);
    const balanceBefore = record.balanceBefore ?? await balance(requirement.payTo);
    record.encoded = encoded;
    record.balanceBefore = balanceBefore;
    const outcome = await runtime.execute(tx, { resend });
    const sellerAta = ATA(mint, new PublicKey(requirement.payTo));
    const index = tx.message.staticAccountKeys.findIndex((key) => key.equals(sellerAta));
    const meta = outcome.proof?.meta;
    const before = meta ? Number(meta.preTokenBalances?.find((row) => row.accountIndex === index)?.uiTokenAmount.amount) : balanceBefore;
    const after = meta ? Number(meta.postTokenBalances?.find((row) => row.accountIndex === index)?.uiTokenAmount.amount) : await balance(requirement.payTo);
    requireValid(after - before === Number(requirement.amount), 'Committed seller token delta does not match the payment');
    const logs = outcome.logs.filter((line) => line.startsWith(`Program ${TOKEN_PROGRAM_ID}`));
    requireValid(logs.some((line) => line.endsWith(' success')), 'Missing SPL Token execution evidence');
    record.receipt = Object.freeze({
      success: true, transaction: outcome.signature, network, payer: buyerAddress,
      instruction: "TransferChecked",
      seller: requirement.payTo, sellerTokenAccount: sellerAta.toBase58(), asset,
      amount: Number(requirement.amount), balanceBefore: before, balanceAfter: after,
      finalized: mode === 'devnet', committed: true, finality: runtime.finality, executionLogs: Object.freeze(logs),
    });
    return record.receipt;
  }

  function settle(payload, requirement) {
    const settlement = tail.then(() => settlePayment(payload, requirement));
    tail = settlement.catch(() => {});
    return settlement;
  }

  return Object.freeze({ info, createSeller, balance, challenge, sign, settle });
}
