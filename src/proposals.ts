import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { Dataset } from './app.ts';
import { pack, unpack } from './db.ts';
import type { Store } from './db.ts';
import { SOL, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './core/types.ts';
import type { RoundTripQuote } from './core/types.ts';
import { evaluate, ledgerFor, syncHistory } from './scan.ts';
import type { HoldingRecord } from './scan.ts';

export class Refusal extends Error { constructor(m: string) { super(m); this.name = 'Refusal'; } }
const MAX_TX_BYTES = 1232, MAX_CU = 1_400_000;
const PROGRAMS: Record<string, string> = {
  ComputeBudget111111111111111111111111111111: 'Compute budget',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated token account',
  [TOKEN_PROGRAM]: 'Token program',
  [TOKEN_2022_PROGRAM]: 'Token-2022 program',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter',
};

export interface BuiltTx { txBase64: string; message: string; lastValidHeight: number; bytes: number; programs: string[] }

/** Joins both legs into one v0 transaction. Refuses anything it doesn't recognise. */
export function buildAtomic(quote: RoundTripQuote, wallet: string, units: number): BuiltTx {
  const legs = quote.legs as { sell: any; rebuy: any; cuPrice: bigint };
  const api = [legs.sell, legs.rebuy].flatMap((l) => [...(l.setupInstructions ?? []), l.swapInstruction, ...(l.cleanupInstruction ? [l.cleanupInstruction] : []), ...(l.otherInstructions ?? [])]);
  const used = new Set<string>(['Compute budget']);
  for (const ix of api) {
    const name = PROGRAMS[ix.programId];
    if (!name) throw new Refusal(`The route uses a program Axlot doesn't recognise (${ix.programId}).`);
    used.add(name);
    if (ix.accounts.some((a: any) => a.isSigner && a.pubkey !== wallet)) throw new Refusal('The route needs a signature from someone other than you.');
  }
  const payer = new PublicKey(wallet);
  const tables = new Map<string, AddressLookupTableAccount>();
  for (const l of [legs.sell, legs.rebuy]) for (const [k, addrs] of Object.entries<string[]>(l.addressesByLookupTableAddress ?? {}))
    tables.set(k, new AddressLookupTableAccount({ key: new PublicKey(k), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: addrs.map((a) => new PublicKey(a)) } }));
  const bh = legs.sell.blockhashWithMetadata;
  if (!bh) throw new Refusal('Jupiter did not return a blockhash.');
  const msg = new TransactionMessage({
    payerKey: payer, recentBlockhash: new PublicKey(Uint8Array.from(bh.blockhash.map(Number))).toBase58(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: legs.cuPrice }),
      ...api.map((x) => new TransactionInstruction({ programId: new PublicKey(x.programId), keys: x.accounts.map((a: any) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })), data: Buffer.from(x.data, 'base64') })),
    ],
  }).compileToV0Message([...tables.values()]);
  let bytes: Uint8Array;
  try { bytes = new VersionedTransaction(msg).serialize(); } catch { throw new Refusal("The sale and rebuy don't fit in one transaction."); }
  if (bytes.length > MAX_TX_BYTES) throw new Refusal("The sale and rebuy don't fit in one transaction.");
  return { txBase64: Buffer.from(bytes).toString('base64'), message: Buffer.from(msg.serialize()).toString('base64'), lastValidHeight: Number(bh.lastValidBlockHeight), bytes: bytes.length, programs: [...used] };
}

/** Re-reads everything, decides again, and only then builds and simulates a transaction. */
export async function prepare(d: Dataset, wallet: string, mint: string): Promise<{ id: string } | { refused: string; record?: HoldingRecord }> {
  const { store, providers: p } = d;
  if (!store.wallets().some((w) => w.address === wallet)) throw new Refusal('That wallet is not monitored.');
  if (store.get("SELECT 1 FROM proposals WHERE wallet = ? AND mint = ? AND status = 'submitted'", wallet, mint)) throw new Refusal('A harvest for this token is already waiting for confirmation.');
  const accounts = (await p.wallet.tokenAccounts(wallet)).filter((a) => a.mint === mint);
  const warnings = await syncHistory(store, p, wallet, accounts.filter((a) => a.raw > 0n), { maxTx: 60, deadline: Date.now() + 40_000, beat: () => {} });
  const evidence = ledgerFor(store, [{ wallet, accounts }], warnings).find((e) => e.mint === mint);
  if (!evidence) throw new Refusal('This wallet no longer holds that token.');
  const prices = await p.price.prices([SOL, mint], await p.wallet.slot());
  const record = await evaluate(p, store, evidence, { price: prices.get(mint) ?? null, solPrice: prices.get(SOL)?.value ?? null, lamports: await p.wallet.lamports(wallet) });
  if (record.decision.verdict !== 'eligible') {
    store.log('abstained', `${record.symbol}: stopped at review`, record.decision.explanation, `${wallet}/${mint}`);
    return { refused: record.decision.explanation, record };
  }
  const id = randomUUID(), now = Date.now();
  let built: BuiltTx | null = null, units = 0;
  if (d.rpc) {
    try {
      const draft = buildAtomic(record.quote!, wallet, MAX_CU);
      const sim = await d.rpc.simulate(draft.txBase64);
      if (sim.err) throw new Refusal('A trial run of the transaction failed, so Axlot will not offer it for signing.');
      units = Math.min(MAX_CU, Math.ceil(sim.units * 1.2));
      built = buildAtomic(record.quote!, wallet, units);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      store.log('abstained', `${record.symbol}: no safe transaction`, e.message, `${wallet}/${mint}`);
      return { refused: e.message, record };
    }
  }
  const { legs: _drop, ...quote } = record.quote!;
  store.tx(() => {
    store.run("UPDATE proposals SET status = 'replaced', updated_at = ? WHERE wallet = ? AND mint = ? AND status IN ('prepared', 'demo')", now, wallet, mint);
    store.run('INSERT INTO proposals (id, wallet, mint, status, message, body, last_valid_height, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, wallet, mint, built ? 'prepared' : 'demo', built?.message ?? null, pack({ mint, symbol: record.symbol, decimals: evidence.decimals, quote, decision: record.decision, bytes: built?.bytes ?? null, units, programs: built?.programs ?? [], tx: built?.txBase64 ?? null }), built?.lastValidHeight ?? null, now, now);
    store.log('prepared', `${record.symbol}: transaction prepared`, built ? 'It passed a trial run and is waiting for your review. Nothing has been signed.' : 'Simulated for the demo. There is nothing to sign.', id, now);
  });
  return { id };
}

const ED25519_DER = Buffer.from('302a300506032b6570032100', 'hex');
/** Accepts only the exact message Axlot prepared, signed by the wallet it was prepared for. */
export function checkSigned(signedBase64: string, message: string, wallet: string): { signature: string } {
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(signedBase64, 'base64')); } catch { throw new Refusal('The signed transaction could not be read.'); }
  const expected = Buffer.from(message, 'base64');
  if (!expected.equals(Buffer.from(tx.message.serialize()))) throw new Refusal('Your wallet changed the transaction, so it no longer matches what you reviewed. Axlot did not send it.');
  const sig = tx.signatures[0]!;
  const key = createPublicKey({ key: Buffer.concat([ED25519_DER, new PublicKey(wallet).toBytes()]), format: 'der', type: 'spki' });
  if (tx.signatures.length !== 1 || !verify(null, expected, key, sig)) throw new Refusal('The signature does not belong to this wallet.');
  return { signature: base58(sig) };
}
export function base58(b: Uint8Array): string {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = b.length ? BigInt(`0x${Buffer.from(b).toString('hex')}`) : 0n, s = '';
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x) break; s = `1${s}`; }
  return s;
}

export async function submit(d: Dataset, id: string, signed: string) {
  const { store, rpc } = d;
  const row = store.get('SELECT * FROM proposals WHERE id = ?', id);
  if (!row) throw new Refusal('That transaction was not found.');
  if (!rpc) throw new Refusal('The demo never sends transactions.');
  if (store.settings().dryRun) throw new Refusal('Dry-run mode is on, so nothing was sent. You can turn it off in Settings.');
  if (row.status !== 'prepared') throw new Refusal('This transaction was already used or replaced.');
  const body = unpack(row.body);
  if (Date.now() - body.quote.retrievedAt > store.settings().maxQuoteAgeSec * 1000) { finish(store, row, 'expired', 'The quote expired before you signed.'); throw new Refusal('The quote expired before you signed. Prepare a new one.'); }
  const { signature } = checkSigned(signed, row.message, row.wallet);
  // Saved before sending: after a crash Axlot looks this signature up and never sends a second trade.
  if (!store.run("UPDATE proposals SET status = 'submitted', signature = ?, signed_tx = ?, updated_at = ? WHERE id = ? AND status = 'prepared'", signature, signed, Date.now(), id)) throw new Refusal('This transaction was already used.');
  store.log('signed', `${body.symbol}: signed and sent`, 'Waiting for Solana to confirm.', id);
  try { await rpc.send(signed); } catch { /* it may still have landed; the status check decides */ }
  return { signature };
}

function finish(store: Store, row: any, status: string, detail: string) {
  if (store.run('UPDATE proposals SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status = ?', status, status === 'confirmed' ? null : detail, Date.now(), row.id, row.status))
    store.log(status, `${unpack(row.body).symbol}: ${status === 'confirmed' ? 'harvest confirmed' : status === 'failed' ? 'transaction failed' : 'transaction expired'}`, detail, row.id);
}
/** Settles transactions that were sent, including ones left over from before a restart. */
export async function settle(d: Pick<Dataset, 'store'> & { rpc: Pick<NonNullable<Dataset['rpc']>, 'status' | 'blockHeight'> | null }) {
  if (!d.rpc) return;
  for (const row of d.store.all("SELECT * FROM proposals WHERE status = 'submitted'")) {
    const height = await d.rpc.blockHeight(); // read first, so "not found" is judged after the deadline
    const s = await d.rpc.status(row.signature);
    if (s?.err) finish(d.store, row, 'failed', 'Solana rejected it. Your tokens did not move, apart from the network fee.');
    else if (s?.confirmation === 'finalized') finish(d.store, row, 'confirmed', 'Both the sale and the rebuy went through.');
    else if (!s && height > row.last_valid_height + 150) finish(d.store, row, 'expired', 'It was never confirmed and can no longer go through.');
  }
}
