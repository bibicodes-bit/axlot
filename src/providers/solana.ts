import { PublicKey } from '@solana/web3.js';
import { SOL, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../core/types.ts';
import type { AccountChange, NormTx, TokenBalance } from '../core/types.ts';
import { ProviderError, Throttle, requestJson, sleep } from './http.ts';
import { VIA_CONNECTOR, findGateway } from './jupiter.ts';
import type { CallLog } from './jupiter.ts';
import type { SignatureInfo, WalletProvider } from './types.ts';

const DEXES: Record<string, string> = {
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'Raydium CPMM',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'Pump.fun',
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: 'PumpSwap',
};

export function isWalletAddress(s: string): boolean {
  try { return PublicKey.isOnCurve(new PublicKey(s).toBytes()); } catch { return false; }
}

/** Turns a jsonParsed getTransaction result into a provider-independent record. */
export function normalizeTransaction(raw: any, signature: string, wallet: string): NormTx {
  const { meta, transaction, slot, blockTime } = raw;
  if (!meta) throw new ProviderError('Transaction has no status metadata');
  const keys: string[] = transaction.message.accountKeys.map((k: any) => (typeof k === 'string' ? k : k.pubkey));
  const ok = meta.err === null;
  const paid = keys[0] === wallet;
  const fee = paid ? BigInt(meta.fee) : 0n;
  const accounts = new Map<number, AccountChange>();
  const read = (rows: any[] | undefined, side: 'pre' | 'post') => {
    for (const b of rows ?? []) {
      if (b.owner !== wallet) continue;
      const i = Number(b.accountIndex);
      const c = accounts.get(i) ?? { account: keys[i]!, mint: b.mint, decimals: Number(b.uiTokenAmount.decimals), pre: 0n, post: 0n };
      c[side] = BigInt(b.uiTokenAmount.amount);
      accounts.set(i, c);
    }
  };
  read(meta.preTokenBalances, 'pre');
  read(meta.postTokenBalances, 'post');
  // Lamports in the wallet and in its own token accounts count together, so rent
  // moving between them, and wrapped SOL, both net out.
  const own = new Set([...accounts.keys()]);
  const w = keys.indexOf(wallet);
  if (w >= 0) own.add(w);
  let sol = 0n;
  for (const i of own) sol += BigInt(meta.postBalances[i] ?? 0) - BigInt(meta.preBalances[i] ?? 0);
  const programs = new Set<string>();
  for (const ix of [...transaction.message.instructions, ...(meta.innerInstructions ?? []).flatMap((x: any) => x.instructions)])
    programs.add(ix.programId ?? keys[Number(ix.programIdIndex)] ?? '');
  const dex = [...programs].find((p) => p in DEXES);
  return {
    signature, wallet, slot: Number(slot), blockTime: blockTime == null ? null : Number(blockTime), ok, feeLamports: fee,
    solDelta: ok ? sol + fee : 0n, changes: ok ? [...accounts.values()] : [], swapProgram: dex ? DEXES[dex]! : null,
  };
}

// Token-2022 extensions that only add descriptive data. Any other extension can
// tax, block, reprice or seize a transfer, so it is refused, including unknown ones.
const HARMLESS = new Set(['metadataPointer', 'tokenMetadata', 'groupPointer', 'groupMemberPointer', 'tokenGroup', 'tokenGroupMember']);
export function restrictionOf(mint: any): string | null {
  const info = mint?.data?.parsed?.info;
  if (!info) return "This token's Token-2022 rules could not be read.";
  const risky = (info.extensions ?? []).map((e: any) => String(e.extension)).filter((e: string) => !HARMLESS.has(e));
  return risky.length ? `This token has Token-2022 rules that could change what a sale or rebuy does (${risky.join(', ')}).` : null;
}

export const VIA_HELIUS = `Helius, ${VIA_CONNECTOR}`, VIA_PUBLIC = 'Public Solana RPC';
export interface SolanaOpts {
  gapMs?: number; heliusGapMs?: number; backoffMs?: number;
  /** Where to look for a Helius connector. Without one, the public RPC is used. */
  heliusUrl?: string | undefined; listUrl?: string | undefined; onCall?: (c: CallLog) => void;
}
interface Route { url: string; via: string; throttle: Throttle; until: number }
const RECHECK_MS = 10 * 60_000;

/** Reads Solana through a Helius connector when there is one, and the slower public RPC otherwise. */
export class SolanaRpc implements WalletProvider {
  name = 'Solana RPC';
  #o: SolanaOpts; #public: Route; #route: Promise<Route> | null = null; #until = 0; #logged = '';
  constructor(url: string, o: SolanaOpts = {}) { this.#o = o; this.#public = { url, via: VIA_PUBLIC, throttle: new Throttle(o.gapMs ?? 340), until: 0 }; }

  async #pick(): Promise<Route> {
    if (!this.#route || Date.now() >= this.#until) { this.#until = Date.now() + RECHECK_MS; this.#route = this.#find(); }
    return this.#route;
  }
  async #find(): Promise<Route> {
    let base = this.#o.heliusUrl ?? null;
    if (!base && this.#o.listUrl) {
      try { base = findGateway(await requestJson(this.#o.listUrl, { provider: 'Connector gateway', retries: 1, timeoutMs: 5000 }), /helius/i); } catch { /* the public RPC still works */ }
    }
    // Helius's free plan allows 10 requests a second. This stays below it.
    return base ? { ...this.#public, url: `${base.replace(/\/$/, '')}/`, via: VIA_HELIUS, throttle: new Throttle(this.#o.heliusGapMs ?? 125) } : this.#public;
  }
  async parallel() { return (await this.#pick()).via === VIA_HELIUS ? 8 : 1; }
  /** Notes which service answered: once per change, because a check can make thousands of calls. */
  #log(via: string, method: string, c: { status: number | null; ms: number; error: string | null }) {
    const key = `${via}/${c.error ? 'error' : 'ok'}`;
    if (key === this.#logged) return;
    this.#logged = key;
    this.#o.onCall?.({ ts: Date.now(), via, path: `solana/${method}`, ...c });
  }

  async call(method: string, params: unknown[], retries = 4): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const route = await this.#pick(), helius = route.via === VIA_HELIUS;
      let last: { status: number | null; ms: number; error: string | null } | null = null, r: any;
      try {
        r = await requestJson(route.url, {
        provider: helius ? 'Helius' : this.name, throttle: route.throttle, retries: helius ? Math.min(retries, 3) : retries, backoffMs: this.#o.backoffMs ?? 1000, timeoutMs: 20_000,
        onCall: (c) => { last = c; if (!c.error) this.#log(route.via, method, c); },
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) },
        });
      } catch (e) {
        if (last) this.#log(route.via, method, last);
        // Sending is never repeated elsewhere. Reads continue on the public RPC, and the page says so.
        if (!helius || method === 'sendTransaction') throw e;
        this.#route = Promise.resolve(this.#public); this.#until = Date.now() + RECHECK_MS;
        continue;
      }
      if (!r.error) return r.result;
      // Nodes also report rate limits, and storage hiccups they ask you to retry, inside a 200 response. Sending is never repeated for the second.
      const passing = Number(r.error.code) === 429 || (method !== 'sendTransaction' && /try again/i.test(String(r.error.message)));
      if (passing && attempt < retries) { await sleep((this.#o.backoffMs ?? 1000) * 2 ** attempt); continue; }
      throw new ProviderError(`Solana RPC ${method} failed: ${String(r.error.message).slice(0, 140)}`, Number(r.error.code));
    }
  }
  async slot() { return Number(await this.call('getSlot', [{ commitment: 'confirmed' }])); }
  async blockHeight() { return Number(await this.call('getBlockHeight', [{ commitment: 'confirmed' }])); }
  async lamports(wallet: string) { return BigInt((await this.call('getBalance', [wallet, { commitment: 'confirmed' }])).value); }
  async tokenAccounts(wallet: string): Promise<TokenBalance[]> {
    const out: TokenBalance[] = [];
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      const r = await this.call('getTokenAccountsByOwner', [wallet, { programId: program }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      for (const a of r.value) {
        const i = a.account.data.parsed.info;
        out.push({ account: a.pubkey, mint: i.mint, decimals: Number(i.tokenAmount.decimals), raw: BigInt(i.tokenAmount.amount), program });
      }
    }
    const newer = [...new Set(out.filter((a) => a.program === TOKEN_2022_PROGRAM && a.raw > 0n).map((a) => a.mint))];
    for (let i = 0; i < newer.length; i += 100) {
      const batch = newer.slice(i, i + 100);
      const r = await this.call('getMultipleAccounts', [batch, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      batch.forEach((mint, n) => { for (const a of out) if (a.mint === mint) a.restriction = restrictionOf(r.value[n]); });
    }
    return out.filter((a) => a.mint !== SOL);
  }
  async signatures(address: string, o: { before?: string; until?: string; limit: number }): Promise<SignatureInfo[]> {
    const r = await this.call('getSignaturesForAddress', [address, { limit: o.limit, commitment: 'finalized', ...(o.before && { before: o.before }), ...(o.until && { until: o.until }) }]);
    return r.map((s: any) => ({ signature: s.signature, slot: Number(s.slot), blockTime: s.blockTime == null ? null : Number(s.blockTime), ok: s.err === null }));
  }
  async transaction(signature: string, wallet: string) {
    // Version 1 transactions are live on mainnet; asking only for 0 would drop them.
    const r = await this.call('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'finalized' }]);
    return r ? normalizeTransaction(r, signature, wallet) : null;
  }
  async simulate(txBase64: string): Promise<{ err: unknown; units: number; logs: string[] }> {
    const r = await this.call('simulateTransaction', [txBase64, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }]);
    return { err: r.value.err, units: Number(r.value.unitsConsumed ?? 0), logs: r.value.logs ?? [] };
  }
  async send(txBase64: string): Promise<string> {
    return this.call('sendTransaction', [txBase64, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }], 0);
  }
  async status(signature: string): Promise<{ confirmation: string | null; err: unknown } | null> {
    const r = await this.call('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
    const s = r.value[0];
    return s ? { confirmation: s.confirmationStatus ?? null, err: s.err } : null;
  }
}
