import { parseDecimal } from '../core/decimal.ts';
import { SOL, isCash } from '../core/types.ts';
import type { MarketObs, UsdQuote } from '../core/types.ts';
import { ProviderError, Throttle, requestJson } from './http.ts';
import type { HistoryPriceProvider, MarketProvider } from './types.ts';

export function parseDexScreener(body: any, mint: string, now: number): MarketObs | null {
  const pairs = (Array.isArray(body) ? body : []).filter((p: any) => p.chainId === 'solana' && p.baseToken?.address === mint && p.priceUsd && p.liquidity?.usd)
    .map((p: any) => ({ p, liq: parseDecimal(p.liquidity.usd) })).sort((a, b) => (b.liq > a.liq ? 1 : b.liq < a.liq ? -1 : 0));
  const top = pairs[0];
  if (!top) return null;
  const sum = (f: (p: any) => string | undefined) => pairs.reduce((s, x) => s + parseDecimal(f(x.p) ?? '0'), 0n);
  const txns = pairs.reduce((s, x) => s + Number(x.p.txns?.h24?.buys ?? 0) + Number(x.p.txns?.h24?.sells ?? 0), 0);
  return {
    provider: 'DexScreener', mint, currency: 'USD', retrievedAt: now, value: parseDecimal(top.p.priceUsd),
    liquidityUsd: sum((p) => p.liquidity.usd), volume24hUsd: sum((p) => p.volume?.h24), txns24h: txns, pairs: pairs.length,
    topPair: `${top.p.dexId} ${top.p.baseToken.symbol}/${top.p.quoteToken?.symbol}`, url: typeof top.p.url === 'string' && top.p.url.startsWith('https://dexscreener.com/') ? top.p.url : null,
    symbol: top.p.baseToken.symbol ?? null, name: top.p.baseToken.name ?? null, warnings: txns < 20 ? ['Very few trades in the last 24 hours.'] : [],
  };
}
export class DexScreener implements MarketProvider {
  name = 'DexScreener'; #t = new Throttle(250);
  async market(mint: string) {
    return parseDexScreener(await requestJson(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`, { provider: this.name, throttle: this.#t }), mint, Date.now());
  }
}

/** Historical SOL price from Coinbase's public candles. No key needed. */
export class CoinbaseHistory implements HistoryPriceProvider {
  name = 'Coinbase'; #t = new Throttle(350);
  async usdAt(mint: string, blockTime: number): Promise<UsdQuote | null> {
    if (mint !== SOL) return null;
    const minute = Math.floor(blockTime / 60) * 60;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const rows = await requestJson(`https://api.exchange.coinbase.com/products/SOL-USD/candles?granularity=60&start=${iso(minute)}&end=${iso(minute + 60)}`, { provider: this.name, throttle: this.#t, init: { headers: { 'user-agent': 'axlot' } } });
    const row = (rows as string[][]).find((r) => Number(r[0]) === minute);
    // The minute's low gives the smallest cost, so a loss is never overstated.
    return row ? { usd: parseDecimal(row[1]!), confidence: 'estimated', source: `SOL paid, valued at Coinbase's lowest price in that minute ($${row[1]})` } : null;
  }
}

const GECKO = 'https://api.geckoterminal.com/api/v2/networks/solana';
const BUCKET = 900, HISTORY_DAYS = 179;
const MIN_POOL_USD = parseDecimal('25000'), MIN_BUCKET_USD = parseDecimal('1000');
export interface PastPool { address: string; createdAt: number; reserveUsd: bigint }

/** Pools of this token against SOL or a stablecoin, deepest first. Pools of two small tokens are too easy to distort. */
export function parsePools(body: any, mint: string): PastPool[] {
  const id = (x: any) => String(x?.data?.id ?? '').replace(/^solana_/, '');
  return (Array.isArray(body?.data) ? body.data : []).filter((p: any) => {
    const sides = [id(p.relationships?.base_token), id(p.relationships?.quote_token)], other = sides.find((s) => s !== mint);
    return sides.includes(mint) && other !== undefined && isCash(other) && p.attributes?.reserve_in_usd && Number.isFinite(Date.parse(p.attributes.pool_created_at)) && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.attributes.address);
  }).map((p: any) => ({ address: p.attributes.address, createdAt: Date.parse(p.attributes.pool_created_at) / 1000, reserveUsd: parseDecimal(p.attributes.reserve_in_usd) }))
    .filter((p: PastPool) => p.reserveUsd >= MIN_POOL_USD).sort((a: PastPool, b: PastPool) => (b.reserveUsd > a.reserveUsd ? 1 : b.reserveUsd < a.reserveUsd ? -1 : 0));
}
/** The lowest price in the 15 minutes around a trade, or null when trading was too thin or too jumpy to rely on. */
export function parseCandle(body: any, mint: string, bucket: number): UsdQuote | null {
  const { base, quote } = body?.meta ?? {};
  if (base?.address !== mint && quote?.address !== mint) return null;
  const row = (body?.data?.attributes?.ohlcv_list ?? []).find((r: string[]) => Number(r[0]) === bucket);
  if (!row) return null;
  const [high, low, volume] = [row[2], row[3], row[5]].map((v: string) => parseDecimal(v)) as [bigint, bigint, bigint];
  if (low <= 0n || high < low || volume < MIN_BUCKET_USD || high * 4n > low * 5n) return null;
  return { usd: low, confidence: 'estimated', source: "Token paid, valued at GeckoTerminal's lowest price in that 15 minutes" };
}
/** Past prices of other Solana tokens, from GeckoTerminal's public API. No key needed. */
export class GeckoHistory implements HistoryPriceProvider {
  // The free service allows about ten requests a minute.
  name = 'GeckoTerminal'; #t: Throttle; #pools = new Map<string, { at: number; pools: PastPool[] }>(); #now: () => number;
  constructor(o: { gapMs?: number; now?: () => number } = {}) { this.#t = new Throttle(o.gapMs ?? 6500); this.#now = o.now ?? Date.now; }
  #get(path: string) { return requestJson(`${GECKO}${path}`, { provider: this.name, throttle: this.#t, retries: 1, timeoutMs: 10_000 }); }
  async usdAt(mint: string, blockTime: number): Promise<UsdQuote | null> {
    const now = this.#now(), bucket = Math.floor(blockTime / BUCKET) * BUCKET;
    if (now / 1000 - blockTime > HISTORY_DAYS * 86_400) return null;
    if (now / 1000 < bucket + BUCKET + 120) throw new ProviderError('That trade is too recent to price yet');
    let known = this.#pools.get(mint);
    if (!known || now - known.at > 3_600_000) this.#pools.set(mint, known = { at: now, pools: parsePools(await this.#get(`/tokens/${mint}/pools?page=1`), mint) });
    // The deepest pool can be quiet at that moment, so the next one gets a chance under the same rules.
    for (const pool of known.pools.filter((p) => p.createdAt <= bucket).slice(0, 2)) {
      const q = parseCandle(await this.#get(`/pools/${pool.address}/ohlcv/minute?aggregate=15&before_timestamp=${bucket + BUCKET}&limit=2&currency=usd&token=${mint}`), mint, bucket);
      if (q) return q;
    }
    return null;
  }
}
/** SOL from Coinbase, everything else from GeckoTerminal. */
export class PastPrices implements HistoryPriceProvider {
  name = 'Coinbase and GeckoTerminal'; #sol = new CoinbaseHistory(); #tokens = new GeckoHistory();
  usdAt(mint: string, blockTime: number) { return (mint === SOL ? this.#sol : this.#tokens).usdAt(mint, blockTime); }
}
