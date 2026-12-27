// Simulated data for the demo. It goes through the same ledger, decision
// engine and job code as live data. Nothing here touches a network.
import { ONE, parseDecimal, usdValue } from '../core/decimal.ts';
import { SOL, TOKEN_PROGRAM, USDC } from '../core/types.ts';
import type { AccountChange, NormTx, QuoteLeg } from '../core/types.ts';
import { decide } from '../core/decision.ts';
import { DEFAULT_SETTINGS } from '../core/types.ts';
import { trackRefusals } from '../record.ts';
import type { Store } from '../db.ts';
import { ProviderError } from './http.ts';
import type { Providers } from './types.ts';

export const DEMO_WALLET = 'DemoWa11etSimu1atedNotRea1';
interface Token { mint: string; symbol: string; name: string; decimals: number; jup: string; dex: string; poolUsd: string; feeBps: bigint }
const T: Record<string, Token> = {
  FJORD: { mint: 'DemoFjord', symbol: 'FJORD', name: 'Fjord (simulated)', decimals: 6, jup: '0.236', dex: '0.2364', poolUsd: '3200000', feeBps: 25n },
  PIPIT: { mint: 'DemoPipit', symbol: 'PIPIT', name: 'Pipit (simulated)', decimals: 5, jup: '0.0575', dex: '0.0571', poolUsd: '61000', feeBps: 100n },
  MOTH: { mint: 'DemoMoth', symbol: 'MOTH', name: 'Moth (simulated)', decimals: 6, jup: '0.05', dex: '0.0501', poolUsd: '840000', feeBps: 25n },
  KELP: { mint: 'DemoKelp', symbol: 'KELP', name: 'Kelp (simulated)', decimals: 9, jup: '0.78', dex: '0.89', poolUsd: '420000', feeBps: 25n },
  TALLOW: { mint: 'DemoTallow', symbol: 'TALLOW', name: 'Tallow (simulated)', decimals: 9, jup: '1.92', dex: '1.915', poolUsd: '5100000', feeBps: 25n },
};
const byMint = (m: string) => Object.values(T).find((t) => t.mint === m)!;
const SOL_PRICE = parseDecimal('60');
const DAY = 86_400;

function history(): NormTx[] {
  const base = Math.floor(Date.now() / 1000);
  const bal = new Map<string, bigint>([[USDC, 9_000_000_000n]]);
  const txs: NormTx[] = [];
  let n = 0;
  const change = (mint: string, decimals: number, delta: bigint): AccountChange => {
    const pre = bal.get(mint) ?? 0n;
    bal.set(mint, pre + delta);
    return { account: `acct-${mint}`, mint, decimals, pre, post: pre + delta };
  };
  const push = (daysAgo: number, dex: string | null, solDelta: bigint, ...changes: AccountChange[]) => {
    n++;
    txs.push({ signature: `SimulatedTx${String(n).padStart(2, '0')}`, wallet: DEMO_WALLET, slot: n, blockTime: base - daysAgo * DAY, ok: true, feeLamports: 5000n, solDelta, changes, swapProgram: dex });
  };
  const units = (t: Token, whole: bigint) => whole * 10n ** BigInt(t.decimals);
  const usdc = (v: string) => parseDecimal(v) / 10n ** 12n;
  const f = T.FJORD!, p = T.PIPIT!, m = T.MOTH!, k = T.KELP!, t = T.TALLOW!;
  push(121, 'Jupiter', 0n, change(USDC, 6, -usdc('1680')), change(f.mint, f.decimals, units(f, 4000n)));
  push(96, 'Raydium', 0n, change(USDC, 6, -usdc('1480')), change(p.mint, p.decimals, units(p, 20000n)));
  push(83, 'Jupiter', -5_000_000_000n, change(t.mint, t.decimals, units(t, 180n)));
  push(62, 'Jupiter', 0n, change(USDC, 6, -usdc('775')), change(f.mint, f.decimals, units(f, 2500n)));
  push(48, null, 0n, change(m.mint, m.decimals, units(m, 12000n)));
  push(41, 'Orca', 0n, change(USDC, 6, -usdc('910')), change(k.mint, k.decimals, units(k, 700n)));
  push(30, 'Jupiter', 0n, change(f.mint, f.decimals, -units(f, 1000n)), change(USDC, 6, usdc('300')));
  return txs;
}

function leg(inputMint: string, outputMint: string, inRaw: bigint, t: Token, slippageBps: number): QuoteLeg {
  // Constant-product pool, quoted from its current state as a live quote would be.
  const side = parseDecimal(t.poolUsd) / 2n, price = parseDecimal(t.jup);
  const value = inputMint === USDC ? inRaw * 10n ** 12n : usdValue(inRaw, t.decimals, price);
  const afterFee = (value * (10_000n - t.feeBps)) / 10_000n;
  const out = (side * afterFee) / (side + afterFee);
  const outRaw = outputMint === USDC ? out / 10n ** 12n : (out * 10n ** BigInt(t.decimals)) / price;
  return { inputMint, outputMint, inRaw, outRaw, minOutRaw: (outRaw * BigInt(10_000 - slippageBps)) / 10_000n, slippageBps, priceImpactBps: (afterFee * 10_000n) / (side + afterFee), route: ['Simulated pool'] };
}

export function demoProviders(txs = history()): Providers {
  const final = new Map<string, { mint: string; decimals: number; raw: bigint }>();
  for (const t of txs) for (const c of t.changes) final.set(c.account, { mint: c.mint, decimals: c.decimals, raw: c.post });
  return {
    wallet: {
      name: 'Simulated wallet',
      slot: async () => 1000,
      lamports: async () => 1_840_000_000n,
      tokenAccounts: async () => [...final].map(([account, v]) => ({ account, ...v, program: TOKEN_PROGRAM })),
      signatures: async (address, o) => (o.before || o.until || address !== DEMO_WALLET ? [] : [...txs].reverse().map((t) => ({ signature: t.signature, slot: t.slot, blockTime: t.blockTime, ok: t.ok }))),
      transaction: async (s) => txs.find((t) => t.signature === s) ?? null,
    },
    price: {
      name: 'Simulated prices',
      prices: async (mints) => new Map(mints.map((mint) => [mint, { provider: 'Simulated Jupiter price', via: 'Simulated', mint, currency: 'USD' as const, value: mint === SOL ? SOL_PRICE : parseDecimal(byMint(mint).jup), retrievedAt: Date.now(), marketAgeMs: 4000, liquidityUsd: null, warnings: [] }])),
    },
    market: {
      name: 'Simulated market',
      market: async (mint) => {
        const t = byMint(mint);
        return { provider: 'Simulated DexScreener', mint, currency: 'USD' as const, retrievedAt: Date.now(), value: parseDecimal(t.dex), liquidityUsd: parseDecimal(t.poolUsd), pairs: 2, volume24hUsd: parseDecimal(t.poolUsd) / 9n, txns24h: 640, topPair: `simulated ${t.symbol}/USDC`, url: null, symbol: t.symbol, name: t.name, warnings: [] };
      },
    },
    quote: {
      name: 'Simulated quotes',
      roundTrip: async (o) => {
        const t = byMint(o.mint);
        if (!t) throw new ProviderError('No simulated route');
        const sell = leg(o.mint, USDC, o.amountRaw, t, o.slippageBps);
        return { provider: 'Simulated Jupiter quote', via: 'Simulated', mint: o.mint, retrievedAt: Date.now(), sell, rebuy: leg(USDC, o.mint, sell.minOutRaw, t, o.slippageBps), networkFeeLamports: 5000n, priorityFeeLamports: 40_000n, solPrice: o.solPrice, warnings: [] };
      },
    },
    history: {
      name: 'Simulated history',
      usdAt: async (mint) => (mint === SOL ? { usd: 58n * ONE, confidence: 'estimated' as const, source: "SOL paid, valued at a simulated historical price ($58)" } : null),
    },
  };
}
export function seedDemo(store: Store) {
  store.run('INSERT OR IGNORE INTO wallets (address, label, added_at) VALUES (?, ?, ?)', DEMO_WALLET, 'Simulated wallet', Date.now());
  if (!store.get('SELECT 1 FROM refusals LIMIT 1')) store.tx(() => seedPast(store));
}
/** Simulated earlier checks of tokens since sold, scored by the real rules. One was a wrong call, on purpose. */
function seedPast(store: Store) {
  const now = Date.now(), H = 3_600_000;
  const past = (symbol: string, cost: string, first: string, second: string, poolUsd: string, hoursAgo: number) => {
    const t: Token = { mint: `Demo${symbol}`, symbol, name: symbol, decimals: 6, jup: first, dex: second, poolUsd, feeBps: 100n }, at = now - hoursAgo * H, balanceRaw = 1_000_000_000n;
    const sell = leg(t.mint, USDC, balanceRaw, t, 50), common = { mint: t.mint, currency: 'USD' as const, retrievedAt: at, warnings: [] };
    const decision = decide({
      symbol, walletLamports: 1_840_000_000n, settings: DEFAULT_SETTINGS, now: at,
      evidence: { wallet: DEMO_WALLET, mint: t.mint, decimals: 6, balanceRaw, level: 'verified', lots: [], disposals: [], costUsd: parseDecimal(cost), issues: [] },
      price: { ...common, provider: 'Simulated Jupiter price', via: 'Simulated', value: parseDecimal(first), marketAgeMs: 4000, liquidityUsd: null },
      market: { ...common, provider: 'Simulated DexScreener', value: parseDecimal(second), liquidityUsd: parseDecimal(poolUsd), pairs: 1, volume24hUsd: 0n, txns24h: 0, topPair: '', url: null, symbol, name: symbol },
      quote: { ...common, provider: 'Simulated Jupiter quote', via: 'Simulated', sell, rebuy: leg(USDC, t.mint, sell.minOutRaw, t, 50), networkFeeLamports: 5000n, priorityFeeLamports: 40_000n, solPrice: SOL_PRICE },
    });
    trackRefusals(store, [{ wallet: DEMO_WALLET, mint: t.mint, symbol, balanceRaw, decimals: 6, decision, price: parseDecimal(first), second: parseDecimal(second) }], `demo-past-${hoursAgo}`, at);
  };
  past('WREN', '900', '0.61', '0.7', '400000', 140); past('WREN', '900', '0.697', '0.7', '400000', 134);
  past('SORREL', '1400', '1.12', '1.121', '90000', 118); past('SORREL', '1400', '1.1', '1.102', '90000', 94);
  past('BRINE', '700', '0.56', '0.561', '70000', 80); past('BRINE', '700', '0.69', '0.691', '70000', 56);
}
