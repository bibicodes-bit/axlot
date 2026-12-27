import { DEFAULT_SETTINGS, SOL, TOKEN_PROGRAM, USDC } from '../src/core/types.ts';
import type { AccountChange, HoldingEvidence, MarketObs, NormTx, PriceObs, RoundTripQuote, UsdQuote } from '../src/core/types.ts';
import { ONE, parseDecimal } from '../src/core/decimal.ts';
import { buildLedger } from '../src/core/ledger.ts';

export const W = 'walletA', W2 = 'walletB', TKN = 'TokenMint';
export const NOW = 1_800_000_000_000;

/** Builds a chain of transactions whose before/after balances line up. */
export class Chain {
  bal = new Map<string, bigint>(); txs: NormTx[] = []; slot = 1;
  delta(mint: string, d: bigint, decimals = 6, wallet = W): AccountChange {
    const k = `${wallet}:${mint}`, pre = this.bal.get(k) ?? (mint === USDC ? 10n ** 12n : 0n);
    this.bal.set(k, pre + d);
    return { account: k, mint, decimals, pre, post: pre + d };
  }
  add(changes: AccountChange[], o: Partial<NormTx> = {}) {
    const s = this.slot++;
    const t: NormTx = { signature: `sig${s}`, wallet: W, slot: s, blockTime: 1_700_000_000 + s, ok: true, feeLamports: 5000n, solDelta: 0n, changes, swapProgram: 'Jupiter', ...o };
    this.txs.push(t);
    return t;
  }
  buy(tokens: bigint, usdc: bigint) { return this.add([this.delta(USDC, -usdc), this.delta(TKN, tokens)]); }
  sell(tokens: bigint, usdc: bigint) { return this.add([this.delta(TKN, -tokens), this.delta(USDC, usdc)]); }
  ledger(o: { txs?: NormTx[]; usdAt?: (m: string) => UsdQuote | null; balance?: bigint; wallets?: string[]; restriction?: string } = {}) {
    return buildLedger({
      txs: o.txs ?? this.txs, usdAt: o.usdAt ?? (() => null),
      balances: (o.wallets ?? [W]).map((w) => ({ wallet: w, accounts: [{ account: `${w}:${TKN}`, mint: TKN, decimals: 6, raw: o.balance ?? this.bal.get(`${w}:${TKN}`) ?? 0n, program: TOKEN_PROGRAM, restriction: o.restriction ?? null }] })),
    });
  }
}
export const usd = (s: string) => parseDecimal(s);
export const M = 1_000_000n;

export function evidence(over: Partial<HoldingEvidence> = {}): HoldingEvidence {
  return { wallet: W, mint: TKN, decimals: 6, balanceRaw: 1000n * M, level: 'verified', lots: [], disposals: [], costUsd: 2000n * ONE, issues: [], ...over };
}
export const price = (v = '1', over: Partial<PriceObs> = {}): PriceObs => ({ provider: 'p', via: 'v', mint: TKN, currency: 'USD', value: usd(v), retrievedAt: NOW, marketAgeMs: 1000, liquidityUsd: null, warnings: [], ...over });
export const market = (v = '1', over: Partial<MarketObs> = {}): MarketObs => ({ provider: 'm', mint: TKN, currency: 'USD', retrievedAt: NOW, value: usd(v), liquidityUsd: usd('1000000'), pairs: 1, volume24hUsd: 0n, txns24h: 100, topPair: '', url: null, symbol: 'TKN', name: 'Token', warnings: [], ...over });
export function quote(over: { sellOut?: bigint; back?: bigint; impact?: bigint; slip?: number; at?: number; inRaw?: bigint } = {}): RoundTripQuote {
  const inRaw = over.inRaw ?? 1000n * M, sellOut = over.sellOut ?? 998n * M, min = (sellOut * 995n) / 1000n, back = over.back ?? 991n * M, slip = over.slip ?? 50, imp = over.impact ?? 10n;
  return {
    provider: 'q', via: 'v', mint: TKN, retrievedAt: over.at ?? NOW, networkFeeLamports: 5000n, priorityFeeLamports: 5000n, solPrice: 100n * ONE, warnings: [],
    sell: { inputMint: TKN, outputMint: USDC, inRaw, outRaw: sellOut, minOutRaw: min, slippageBps: slip, priceImpactBps: imp, route: [] },
    rebuy: { inputMint: USDC, outputMint: TKN, inRaw: min, outRaw: back, minOutRaw: (back * 995n) / 1000n, slippageBps: slip, priceImpactBps: imp, route: [] },
  };
}
export const base = { symbol: 'TKN', walletLamports: 1_000_000_000n, settings: DEFAULT_SETTINGS, now: NOW };
export { SOL, USDC };
